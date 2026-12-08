import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { createCredentialManager } from '../core/credentials.mjs';
import {
  buildCloneUrl,
  cloneProject,
  createMergeRequest,
  createProject,
  getMergeRequest,
  getPipelineJobs,
  listGroups,
  listMergeRequests,
  listPipelines,
  listProjects,
  requestGitLab,
  retryOrTriggerPipeline,
  summarizeProject,
  testConnection,
} from '../core/gitlab-client.mjs';
import { createStore, expandHomePath, sanitizeInstance } from '../core/store.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const APP_RESOURCE_URI = 'ui://gitlab-hub/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

const PANEL_TOOL_META = {
  ui: { resourceUri: APP_RESOURCE_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'GitLab' },
      { type: 'global', title: 'GitLab' },
    ],
  },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

function parseDataDir(argv = process.argv) {
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--data-dir' && argv[i + 1]) return resolve(argv[i + 1]);
    if (a.startsWith('--data-dir=')) return resolve(a.slice('--data-dir='.length));
  }
  if (process.env.GITLAB_HUB_DATA_DIR) {
    return resolve(process.env.GITLAB_HUB_DATA_DIR);
  }
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'gitlab-hub');
}

function loadAppHtml(customPath = '') {
  const candidates = [
    customPath,
    process.env.GITLAB_HUB_APP_HTML,
    join(__dirname, 'app.html'),
    join(__dirname, '..', '..', 'dist', 'app.html'),
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) {
      return readFileSync(p, 'utf8');
    }
  }
  return '<!DOCTYPE html><html><body><p>GitLab Hub UI bundle missing. Run npm run build.</p></body></html>';
}

function okResult(text, structuredContent) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
  };
}

function errResult(err) {
  const message = err instanceof Error ? err.message : String(err);
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    structuredContent: { ok: false, error: message },
  };
}

function openLocalDirectory(targetPath) {
  const resolved = resolve(targetPath);
  if (!existsSync(resolved)) {
    throw new Error(`本地路径不存在：${resolved}`);
  }
  const stat = statSync(resolved);
  if (!stat.isDirectory()) {
    throw new Error('仅支持在文件管理器中打开目录路径。');
  }
  const platform = process.platform;
  const cmd = platform === 'darwin' ? 'open' : platform === 'win32' ? 'explorer' : 'xdg-open';
  const args = platform === 'darwin' ? [resolved] : [resolved];
  return new Promise((resolvePromise, reject) => {
    execFile(cmd, args, { timeout: 6000 }, (err) => {
      if (err) reject(new Error(`打开目录失败：${err.message}`));
      else resolvePromise({ opened: true, path: resolved });
    });
  });
}

export function createGitLabHubServer({
  dataDir = parseDataDir(),
  appHtmlPath = '',
  store: customStore = null,
  credentials: customCredentials = null,
} = {}) {
  const store = customStore || createStore({ dataDir });
  const credentials = customCredentials || createCredentialManager({ dataDir });

  async function buildSanitizedState() {
    const config = store.load();
    const instances = await Promise.all(
      config.instances.map(async (inst) => {
        const status = await credentials.inspectCredentialStatus(inst);
        return sanitizeInstance(inst, status);
      })
    );
    return {
      defaultCloneDir: config.defaultCloneDir,
      defaultInstanceId: config.defaultInstanceId,
      instances,
      recentClones: config.recentClones,
      platform: process.platform,
    };
  }

  async function getInstanceAndToken(instanceId, { requireToken = true } = {}) {
    const instance = store.getInstance(instanceId);
    const cred = await credentials.resolveToken(instance);
    if (requireToken && !cred.token) {
      const hint = instance.authMode === 'git-credential'
        ? `请在终端通过 git 登录 ${instance.baseUrl}，或在 GitLab 面板的「实例与设置」中切换为 PAT 模式并填写令牌。`
        : `请在 GitLab 面板的「实例与设置」中为「${instance.name}」填写 Personal Access Token。`;
      throw new Error(`实例「${instance.name}」未找到可用凭据。${hint}`);
    }
    return { instance, token: cred.token, username: cred.username || 'oauth2', cred };
  }

  const server = new McpServer(
    { name: 'gitlab-hub', version: '0.1.0' },
    { capabilities: { tools: {}, resources: {} } }
  );

  // 1. Register MCP App UI Resource
  server.registerResource(
    'gitlab-hub-app',
    APP_RESOURCE_URI,
    {
      title: 'GitLab Hub',
      description: 'Multi-instance GitLab visual explorer, clone/create, Merge Requests & CI Pipelines panel.',
      mimeType: APP_MIME_TYPE,
      _meta: { ui: { prefersBorder: false } },
    },
    async () => ({
      contents: [
        {
          uri: APP_RESOURCE_URI,
          mimeType: APP_MIME_TYPE,
          text: loadAppHtml(appHtmlPath),
        },
      ],
    })
  );

  // 2. Entrypoint Tool: gitlab_open_panel (aux_pane + global)
  server.registerTool(
    'gitlab_open_panel',
    {
      title: 'GitLab',
      description:
        'Open or update the visual GitLab Hub panel (supports both GitLab.com and self-hosted Enterprise GitLab instances). All parameters are optional.',
      inputSchema: {
        instanceId: z.string().optional().describe('Optional instance ID to focus'),
        view: z.enum(['repos', 'detail', 'settings']).optional().describe('Initial view tab'),
        projectPath: z.string().optional().describe('Optional project path_with_namespace to open'),
        search: z.string().optional().describe('Optional initial repository search query'),
      },
      _meta: PANEL_TOOL_META,
    },
    async (args = {}) => {
      try {
        const state = await buildSanitizedState();
        const activeId = args.instanceId || state.defaultInstanceId;
        const summary = `已打开 GitLab Hub（共 ${state.instances.length} 个实例，当前默认：${activeId}）。`;
        return okResult(summary, {
          ...state,
          initialFocus: {
            instanceId: activeId,
            view: args.view || 'repos',
            projectPath: args.projectPath || '',
            search: args.search || '',
          },
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 3. Shared Model + App Tools
  server.registerTool(
    'gitlab_list_instances',
    {
      title: 'List GitLab Instances',
      description: 'List configured GitLab instances (GitLab.com and self-hosted enterprise instances) with sanitized auth/network status (never returns tokens).',
      inputSchema: {},
    },
    async () => {
      try {
        const state = await buildSanitizedState();
        const lines = state.instances.map(
          (i) =>
            `- ${i.name} (id=${i.id}, url=${i.baseUrl}, auth=${i.authMode}/${i.hasToken ? i.tokenSource : 'missing'}, proxy=${i.proxyMode}, sshPort=${i.sshPort})`
        );
        return okResult(`已配置 ${state.instances.length} 个 GitLab 实例：\n${lines.join('\n')}`, state);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_list_projects',
    {
      title: 'List GitLab Projects',
      description: 'Search or browse repositories on a configured GitLab instance.',
      inputSchema: {
        instanceId: z.string().optional().describe('Instance ID (defaults to default instance)'),
        search: z.string().optional().describe('Search keyword for project name or path'),
        groupId: z.union([z.string(), z.number()]).optional().describe('Filter projects within a group ID'),
        membership: z.boolean().optional().describe('Only show projects the user is a member of (default true)'),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args = {}) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        const projects = await listProjects(instance, token, {
          search: args.search,
          groupId: args.groupId !== undefined ? String(args.groupId) : '',
          membership: args.membership !== undefined ? args.membership : Boolean(token),
          page: args.page || 1,
          perPage: args.perPage || 25,
        });
        const lines = projects
          .slice(0, 20)
          .map((p) => `- ${p.pathWithNamespace} [${p.visibility}] (${p.defaultBranch}) ${p.webUrl}`);
        return okResult(
          projects.length
            ? `在「${instance.name}」找到 ${projects.length} 个仓库：\n${lines.join('\n')}`
            : `在「${instance.name}」未找到匹配仓库。`,
          { instanceId: instance.id, page: args.page || 1, projects }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_list_groups',
    {
      title: 'List GitLab Groups & Namespaces',
      description: 'List accessible groups and user namespaces on a configured GitLab instance (for filtering or creating projects).',
      inputSchema: {
        instanceId: z.string().optional(),
        search: z.string().optional(),
        minAccessLevel: z.number().int().optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(100).optional(),
      },
    },
    async (args = {}) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: true });
        const groups = await listGroups(instance, token, args);
        const lines = groups.slice(0, 30).map((g) => `- [${g.id}] ${g.fullPath} (${g.kind})`);
        return okResult(`「${instance.name}」可用命名空间与群组（${groups.length}）：\n${lines.join('\n')}`, {
          instanceId: instance.id,
          groups,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_create_project',
    {
      title: 'Create GitLab Project',
      description: 'Create a new repository on a configured GitLab instance.',
      inputSchema: {
        instanceId: z.string().optional(),
        name: z.string().min(1).describe('Project display name'),
        path: z.string().optional().describe('Optional URL slug path'),
        namespaceId: z.union([z.string(), z.number()]).optional().describe('Target group or user namespace ID'),
        visibility: z.enum(['private', 'internal', 'public']).optional(),
        description: z.string().optional(),
        initializeWithReadme: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: true });
        const project = await createProject(instance, token, args);
        return okResult(
          `已在「${instance.name}」创建仓库 ${project.pathWithNamespace}\nURL: ${project.webUrl}\nSSH: ${project.sshUrl}\nHTTPS: ${project.httpUrl}`,
          { instanceId: instance.id, project }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_clone_project',
    {
      title: 'Clone GitLab Project',
      description: 'Clone a GitLab repository to a local folder using the instance proxy, SSH port, protocol, and CA settings without writing tokens into .git/config.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1).describe('Project ID or path_with_namespace (e.g. group/repo)'),
        targetParentDir: z.string().optional().describe('Parent folder path (defaults to configured defaultCloneDir)'),
        folderName: z.string().optional().describe('Local directory name (defaults to repo slug)'),
        protocol: z.enum(['ssh', 'https']).optional(),
        branch: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const config = store.load();
        const { instance, token, username } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        let project;
        if (String(args.projectIdOrPath).includes('/') && !/^\d+$/.test(String(args.projectIdOrPath))) {
          try {
            const raw = await requestGitLab(instance, token, `/projects/${encodeURIComponent(args.projectIdOrPath)}`);
            project = summarizeProject(raw, instance);
          } catch {
            project = {
              path: String(args.projectIdOrPath).split('/').pop(),
              pathWithNamespace: String(args.projectIdOrPath).replace(/^\/+|\/+$/g, ''),
            };
          }
        } else {
          const raw = await requestGitLab(instance, token, `/projects/${encodeURIComponent(String(args.projectIdOrPath))}`);
          project = summarizeProject(raw, instance);
        }

        const protocol = args.protocol || instance.cloneProtocol || 'https';
        const cloneUrl = buildCloneUrl(instance, project, protocol);
        const parentDir = args.targetParentDir || config.defaultCloneDir;
        const folder = args.folderName || project.path || project.pathWithNamespace.split('/').pop();

        const cloned = await cloneProject({
          instance,
          token,
          username,
          cloneUrl,
          targetParentDir: parentDir,
          folderName: folder,
          protocol,
          branch: args.branch || '',
        });

        store.recordClone({
          instanceId: instance.id,
          projectPath: project.pathWithNamespace,
          localPath: cloned.localPath,
          protocol: cloned.protocol,
        });

        return okResult(
          `已克隆 ${project.pathWithNamespace} 到：\n${cloned.localPath}\n（可在 Antigravity 中点击「打开文件夹」打开该项目）`,
          {
            instanceId: instance.id,
            projectPath: project.pathWithNamespace,
            localPath: cloned.localPath,
            cloneUrl: cloned.cloneUrl,
            protocol: cloned.protocol,
          }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_list_merge_requests',
    {
      title: 'List GitLab Merge Requests',
      description: 'List Merge Requests for a GitLab project.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        state: z.enum(['opened', 'closed', 'merged', 'all']).optional(),
        search: z.string().optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        const mergeRequests = await listMergeRequests(instance, token, args.projectIdOrPath, args);
        const lines = mergeRequests.map(
          (mr) => `- !${mr.iid} [${mr.state}] ${mr.title} (${mr.sourceBranch} -> ${mr.targetBranch}) by ${mr.author}`
        );
        return okResult(
          mergeRequests.length
            ? `仓库 ${args.projectIdOrPath} 的 Merge Requests（${mergeRequests.length}）：\n${lines.join('\n')}`
            : `仓库 ${args.projectIdOrPath} 暂无符合条件的 Merge Request。`,
          { instanceId: instance.id, projectIdOrPath: args.projectIdOrPath, mergeRequests }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_get_merge_request',
    {
      title: 'Get GitLab Merge Request Details',
      description: 'Get details, trimmed file diffs, and review discussions for a specific Merge Request.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        mrIid: z.number().int().positive(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        const mr = await getMergeRequest(instance, token, args.projectIdOrPath, args.mrIid);
        const fileList = mr.changes.map((c) => `  - ${c.newPath}`).join('\n');
        return okResult(
          `MR !${mr.iid}: ${mr.title}\n分支: ${mr.sourceBranch} -> ${mr.targetBranch} | 状态: ${mr.state} | 变更文件(${mr.changesCount}):\n${fileList}`,
          { instanceId: instance.id, projectIdOrPath: args.projectIdOrPath, mergeRequest: mr }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_create_merge_request',
    {
      title: 'Create GitLab Merge Request',
      description: 'Create a new Merge Request on a GitLab project.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        sourceBranch: z.string().min(1),
        targetBranch: z.string().min(1),
        title: z.string().min(1),
        description: z.string().optional(),
        removeSourceBranch: z.boolean().optional(),
        draft: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: true });
        const mr = await createMergeRequest(instance, token, args.projectIdOrPath, args);
        return okResult(`已创建 MR !${mr.iid}: ${mr.title}\nURL: ${mr.webUrl}`, {
          instanceId: instance.id,
          projectIdOrPath: args.projectIdOrPath,
          mergeRequest: mr,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_list_pipelines',
    {
      title: 'List GitLab Pipelines',
      description: 'List recent CI/CD pipelines for a GitLab project.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        ref: z.string().optional(),
        status: z.string().optional(),
        page: z.number().int().min(1).optional(),
        perPage: z.number().int().min(1).max(50).optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        const pipelines = await listPipelines(instance, token, args.projectIdOrPath, args);
        const lines = pipelines.map((p) => `- #${p.id} [${p.status}] ref=${p.ref} sha=${p.sha} ${p.webUrl}`);
        return okResult(
          pipelines.length
            ? `仓库 ${args.projectIdOrPath} 最近流水线（${pipelines.length}）：\n${lines.join('\n')}`
            : `仓库 ${args.projectIdOrPath} 暂无 CI 流水线记录。`,
          { instanceId: instance.id, projectIdOrPath: args.projectIdOrPath, pipelines }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_get_pipeline_jobs',
    {
      title: 'Get GitLab Pipeline Jobs & Failed Traces',
      description: 'Inspect jobs of a GitLab CI/CD pipeline, including trimmed log tails for failed jobs.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        pipelineId: z.number().int().positive(),
        includeFailedTrace: z.boolean().optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: false });
        const jobs = await getPipelineJobs(instance, token, args.projectIdOrPath, args.pipelineId, {
          includeFailedTrace: args.includeFailedTrace !== false,
        });
        const lines = jobs.map(
          (j) =>
            `- [${j.status}] ${j.stage}/${j.name} (#${j.id})${j.failureReason ? ` reason=${j.failureReason}` : ''}${
              j.traceTail ? `\n--- failed trace tail ---\n${j.traceTail}` : ''
            }`
        );
        return okResult(`Pipeline #${args.pipelineId} 作业详情（${jobs.length}）：\n${lines.join('\n')}`, {
          instanceId: instance.id,
          projectIdOrPath: args.projectIdOrPath,
          pipelineId: args.pipelineId,
          jobs,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_retry_or_trigger_pipeline',
    {
      title: 'Retry or Trigger GitLab Pipeline',
      description: 'Retry a failed CI pipeline or trigger a new pipeline on a branch/tag ref.',
      inputSchema: {
        instanceId: z.string().optional(),
        projectIdOrPath: z.string().min(1),
        action: z.enum(['retry', 'trigger']),
        pipelineId: z.number().int().positive().optional(),
        ref: z.string().optional(),
      },
    },
    async (args) => {
      try {
        const { instance, token } = await getInstanceAndToken(args.instanceId, { requireToken: true });
        const pipeline = await retryOrTriggerPipeline(instance, token, args.projectIdOrPath, args);
        return okResult(
          `流水线操作（${args.action}）已提交：#${pipeline.id} [${pipeline.status}] (${pipeline.ref})\n${pipeline.webUrl}`,
          { instanceId: instance.id, projectIdOrPath: args.projectIdOrPath, pipeline }
        );
      } catch (err) {
        return errResult(err);
      }
    }
  );

  // 4. App-Only Privileged Tools (NEVER visible to the LLM)
  server.registerTool(
    'gitlab_ui_get_state',
    {
      title: 'UI: Get Sanitized State',
      description: 'App-only tool to fetch sanitized instances, credential status, and settings.',
      inputSchema: {},
      _meta: APP_ONLY_META,
    },
    async () => {
      try {
        const state = await buildSanitizedState();
        return okResult('OK', state);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_ui_save_instance',
    {
      title: 'UI: Save GitLab Instance',
      description: 'App-only tool to create or update a GitLab instance and optionally store its PAT securely.',
      inputSchema: {
        id: z.string().optional(),
        name: z.string().min(1),
        baseUrl: z.string().min(1),
        authMode: z.enum(['git-credential', 'pat']),
        tokenStorage: z.enum(['auto', 'keychain', 'file']).optional(),
        token: z.string().optional(),
        clearToken: z.boolean().optional(),
        proxyMode: z.enum(['system', 'direct']),
        sshPort: z.number().int().min(1).max(65535).optional(),
        cloneProtocol: z.enum(['ssh', 'https']),
        caCertPath: z.string().optional(),
        insecureSkipTlsVerify: z.boolean().optional(),
        setAsDefault: z.boolean().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const saved = store.upsertInstance(args);
        let tokenResult = null;
        if (args.clearToken || saved.authMode === 'git-credential') {
          if (args.clearToken) {
            await credentials.deletePat(saved.id);
          }
        }
        if (saved.authMode === 'pat' && typeof args.token === 'string' && args.token.trim()) {
          tokenResult = await credentials.savePat(saved.id, args.token.trim(), {
            storage: saved.tokenStorage || 'auto',
          });
        }
        const state = await buildSanitizedState();
        return okResult(`已保存实例 ${saved.name}`, {
          savedInstanceId: saved.id,
          tokenStorageUsed: tokenResult?.storage || null,
          ...state,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_ui_delete_instance',
    {
      title: 'UI: Delete GitLab Instance',
      description: 'App-only tool to delete a GitLab instance and purge its stored credential.',
      inputSchema: {
        instanceId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const deleted = store.deleteInstance(args.instanceId);
        await credentials.deletePat(deleted.id);
        const state = await buildSanitizedState();
        return okResult(`已删除实例 ${deleted.name}`, state);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_ui_test_instance',
    {
      title: 'UI: Test GitLab Connection',
      description: 'App-only tool to test connectivity and authentication for a GitLab instance.',
      inputSchema: {
        instanceId: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const { instance, token, cred } = await getInstanceAndToken(args.instanceId, { requireToken: true });
        const result = await testConnection(instance, token);
        return okResult(`连接成功：${result.user.username}`, {
          ...result,
          tokenSource: cred.source,
        });
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_ui_save_settings',
    {
      title: 'UI: Save Global Settings',
      description: 'App-only tool to save default clone directory and default instance.',
      inputSchema: {
        defaultCloneDir: z.string().optional(),
        defaultInstanceId: z.string().optional(),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        store.updateSettings(args);
        const state = await buildSanitizedState();
        return okResult('设置已保存', state);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  server.registerTool(
    'gitlab_ui_open_local_path',
    {
      title: 'UI: Reveal Cloned Folder',
      description: 'App-only tool to open a cloned repository directory in the OS file manager.',
      inputSchema: {
        localPath: z.string().min(1),
      },
      _meta: APP_ONLY_META,
    },
    async (args) => {
      try {
        const config = store.load();
        const resolvedTarget = resolve(expandHomePath(args.localPath));
        const allowedBase = resolve(config.defaultCloneDir);
        const inRecent = config.recentClones.some((c) => resolve(c.localPath) === resolvedTarget);
        const inCloneDir =
          resolvedTarget === allowedBase ||
          resolvedTarget.startsWith(`${allowedBase}${process.platform === 'win32' ? '\\' : '/'}`);
        if (!inRecent && !inCloneDir) {
          throw new Error('安全限制：仅允许打开插件克隆记录或默认克隆目录中的路径。');
        }
        const res = await openLocalDirectory(resolvedTarget);
        return okResult(`已在文件管理器中打开 ${res.path}`, res);
      } catch (err) {
        return errResult(err);
      }
    }
  );

  return { server, store, credentials };
}

async function main() {
  const { server } = createGitLabHubServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isDirectEntry =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isDirectEntry) {
  main().catch((err) => {
    process.stderr.write(`[gitlab-hub] fatal: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
