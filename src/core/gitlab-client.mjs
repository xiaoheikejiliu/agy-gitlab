import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expandHomePath } from './store.mjs';

const STATUS_SENTINEL = '\n__AGY_GL_HTTP_STATUS__:';

function sanitizeFolderName(name) {
  const clean = String(name || '').trim();
  if (!clean) throw new Error('目标目录名称不能为空。');
  if (clean.startsWith('-')) throw new Error('目标目录名称不能以 - 开头。');
  if (/[\\/\0]/.test(clean) || clean === '.' || clean === '..') {
    throw new Error(`非法的目标目录名称：${clean}`);
  }
  return clean;
}

export function buildCloneUrl(instance, project, protocolOverride) {
  const protocol = protocolOverride || instance.cloneProtocol || 'https';
  const parsed = new URL(instance.baseUrl);
  const pathWithNs = String(project.path_with_namespace || project.pathWithNamespace || '').replace(/^\/+/, '');
  if (!pathWithNs) {
    throw new Error('仓库缺少 path_with_namespace，无法构建克隆地址。');
  }
  const basePath = parsed.pathname.replace(/\/+$/, '');
  const fullRepoPath = basePath ? `${basePath}/${pathWithNs}` : pathWithNs;

  if (protocol === 'ssh') {
    const port = Number(instance.sshPort || 22);
    if (port === 22) {
      return `git@${parsed.hostname}:${fullRepoPath.replace(/^\/+/, '')}.git`;
    }
    return `ssh://git@${parsed.hostname}:${port}/${fullRepoPath.replace(/^\/+/, '')}.git`;
  }
  return `${parsed.origin}/${fullRepoPath.replace(/^\/+/, '')}.git`;
}

function escapeCurlConfigValue(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/[\r\n]/g, '');
}

function runCurlRequest({ url, method, headers, body, instance, timeoutMs }) {
  return new Promise((resolvePromise, reject) => {
    const args = [
      '--silent',
      '--show-error',
      '--max-time',
      String(Math.max(3, Math.ceil(timeoutMs / 1000))),
      '--request',
      method,
      '--write-out',
      `${STATUS_SENTINEL}%{http_code}`,
      '--config',
      '-',
    ];

    if (instance.proxyMode === 'direct') {
      args.push('--noproxy', '*');
    }
    if (instance.caCertPath) {
      args.push('--cacert', instance.caCertPath);
    }
    if (instance.insecureSkipTlsVerify) {
      args.push('--insecure');
    }
    args.push('--', url);

    const configLines = [];
    for (const [k, v] of Object.entries(headers)) {
      if (v === undefined || v === null || v === '') continue;
      configLines.push(`header = "${escapeCurlConfigValue(`${k}: ${v}`)}"`);
    }
    if (body !== undefined && body !== null) {
      const payload = typeof body === 'string' ? body : JSON.stringify(body);
      configLines.push(`data-raw = "${escapeCurlConfigValue(payload)}"`);
    }

    const child = execFile(
      'curl',
      args,
      {
        encoding: 'utf8',
        timeout: timeoutMs + 2000,
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          if (error.code === 'ENOENT') {
            reject(Object.assign(new Error('curl not found'), { code: 'ENOENT' }));
            return;
          }
          const detail = String(stderr || error.message || '').trim();
          reject(new Error(`请求 GitLab 失败：${detail}`));
          return;
        }
        const raw = String(stdout || '');
        const idx = raw.lastIndexOf(STATUS_SENTINEL);
        if (idx === -1) {
          reject(new Error('解析 GitLab 响应状态码失败。'));
          return;
        }
        const responseBody = raw.slice(0, idx);
        const status = Number.parseInt(raw.slice(idx + STATUS_SENTINEL.length).trim(), 10) || 0;
        resolvePromise({ status, body: responseBody });
      }
    );

    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(`${configLines.join('\n')}\n`);
    }
  });
}

function runNodeHttpRequest({ url, method, headers, body, instance, timeoutMs }) {
  return new Promise((resolvePromise, reject) => {
    const parsed = new URL(url);
    const isHttps = parsed.protocol === 'https:';
    const lib = isHttps ? https : http;
    let agent;
    if (isHttps) {
      const ca = instance.caCertPath ? readFileSync(instance.caCertPath) : undefined;
      agent = new https.Agent({
        ca,
        rejectUnauthorized: !instance.insecureSkipTlsVerify,
      });
    }
    const payload = body !== undefined && body !== null
      ? (typeof body === 'string' ? body : JSON.stringify(body))
      : null;
    const finalHeaders = { ...headers };
    if (payload !== null) {
      finalHeaders['Content-Length'] = Buffer.byteLength(payload, 'utf8');
    }
    const req = lib.request(
      parsed,
      { method, headers: finalHeaders, agent, timeout: timeoutMs },
      (res) => {
        let chunks = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { chunks += chunk; });
        res.on('end', () => {
          resolvePromise({ status: res.statusCode || 0, body: chunks });
        });
      }
    );
    req.on('timeout', () => {
      req.destroy(new Error('请求 GitLab 超时'));
    });
    req.on('error', (err) => {
      reject(new Error(`请求 GitLab 失败：${err.message}`));
    });
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

export async function requestGitLab(
  instance,
  token,
  apiPath,
  {
    method = 'GET',
    query = null,
    body = undefined,
    acceptText = false,
    timeoutMs = 15000,
    transport = 'auto',
  } = {}
) {
  const cleanApi = apiPath.startsWith('/api/v4')
    ? apiPath
    : `/api/v4${apiPath.startsWith('/') ? '' : '/'}${apiPath}`;
  const url = new URL(`${instance.baseUrl}${cleanApi}`);
  if (query && typeof query === 'object') {
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null || v === '') continue;
      url.searchParams.set(k, String(v));
    }
  }

  const execOnce = async (authHeaderName, authHeaderValue) => {
    const headers = {
      Accept: acceptText ? 'text/plain' : 'application/json',
      'User-Agent': 'agy-gitlab-hub/0.1.0',
    };
    if (body !== undefined && body !== null) {
      headers['Content-Type'] = 'application/json';
    }
    if (authHeaderName && authHeaderValue) {
      headers[authHeaderName] = authHeaderValue;
    }

    if (transport === 'node') {
      return runNodeHttpRequest({ url: url.toString(), method, headers, body, instance, timeoutMs });
    }
    try {
      return await runCurlRequest({ url: url.toString(), method, headers, body, instance, timeoutMs });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return runNodeHttpRequest({ url: url.toString(), method, headers, body, instance, timeoutMs });
      }
      throw err;
    }
  };

  let res = token
    ? await execOnce('Authorization', `Bearer ${token}`)
    : await execOnce('', '');

  // Older GitLab CE instances sometimes reject Bearer for PATs; fall back once to PRIVATE-TOKEN.
  if (token && res.status === 401) {
    const fallback = await execOnce('PRIVATE-TOKEN', token);
    if (fallback.status !== 401) {
      res = fallback;
    }
  }

  if (res.status < 200 || res.status >= 300) {
    let detail = res.body.trim().slice(0, 300);
    try {
      const parsedErr = JSON.parse(res.body);
      detail =
        (typeof parsedErr.message === 'string'
          ? parsedErr.message
          : JSON.stringify(parsedErr.message || parsedErr.error || parsedErr)) || detail;
    } catch {
      // Keep raw snippet.
    }
    const hint = res.status === 401
      ? '（请检查令牌是否过期、权限是否包含 api/read_api，或切换鉴权模式）'
      : res.status === 403
        ? '（权限不足，请检查当前账号/令牌权限范围）'
        : '';
    throw new Error(`GitLab API HTTP ${res.status}: ${detail}${hint}`);
  }

  if (acceptText) {
    return res.body;
  }
  if (!res.body.trim()) return null;
  try {
    return JSON.parse(res.body);
  } catch {
    throw new Error('GitLab 返回了非 JSON 响应，请检查实例地址是否正确（如是否指向了登录页）。');
  }
}

export function encodeProjectRef(projectIdOrPath) {
  const raw = String(projectIdOrPath || '').trim();
  if (!raw) throw new Error('项目 ID 或路径不能为空。');
  return /^\d+$/.test(raw) ? raw : encodeURIComponent(raw);
}

export function trimLogTail(text, { maxLines = 120, maxBytes = 8192 } = {}) {
  const raw = String(text || '');
  if (!raw) return '';
  // Strip ANSI escape codes for clean model and UI reading.
  const cleaned = raw.replace(/\x1b\[[0-9;]*[a-zA-Z]/g, '');
  const lines = cleaned.split(/\r?\n/);
  const tailLines = lines.length > maxLines ? lines.slice(-maxLines) : lines;
  let joined = tailLines.join('\n');
  if (Buffer.byteLength(joined, 'utf8') > maxBytes) {
    const buf = Buffer.from(joined, 'utf8');
    joined = buf.subarray(buf.length - maxBytes).toString('utf8');
  }
  return joined;
}

export function summarizeProject(p, instance) {
  return {
    id: p.id,
    name: p.name,
    path: p.path,
    pathWithNamespace: p.path_with_namespace,
    description: p.description || '',
    visibility: p.visibility || 'private',
    defaultBranch: p.default_branch || 'main',
    webUrl: p.web_url,
    httpUrl: buildCloneUrl(instance, p, 'https'),
    sshUrl: buildCloneUrl(instance, p, 'ssh'),
    lastActivityAt: p.last_activity_at || '',
    archived: Boolean(p.archived),
    emptyRepo: Boolean(p.empty_repo),
    namespace: p.namespace
      ? {
          id: p.namespace.id,
          name: p.namespace.name,
          fullPath: p.namespace.full_path,
          kind: p.namespace.kind,
        }
      : null,
  };
}

export async function testConnection(instance, token, opts = {}) {
  const started = Date.now();
  const user = await requestGitLab(instance, token, '/user', opts);
  let versionInfo = null;
  try {
    versionInfo = await requestGitLab(instance, token, '/version', opts);
  } catch {
    // /version may require auth or be restricted on some instances.
  }
  return {
    ok: true,
    latencyMs: Date.now() - started,
    user: {
      id: user?.id,
      username: user?.username || '',
      name: user?.name || '',
      email: user?.email || '',
      webUrl: user?.web_url || '',
    },
    version: versionInfo?.version || '',
    revision: versionInfo?.revision || '',
  };
}

export async function listProjects(
  instance,
  token,
  { search = '', groupId = '', membership = true, page = 1, perPage = 25 } = {},
  opts = {}
) {
  const safePerPage = Math.min(100, Math.max(1, Number(perPage) || 25));
  const safePage = Math.max(1, Number(page) || 1);
  const path = groupId
    ? `/groups/${encodeURIComponent(String(groupId))}/projects`
    : '/projects';
  const query = {
    search: search || undefined,
    order_by: 'last_activity_at',
    sort: 'desc',
    simple: 'false',
    archived: 'false',
    page: safePage,
    per_page: safePerPage,
  };
  if (groupId) {
    query.include_subgroups = 'true';
  } else if (membership) {
    query.membership = 'true';
  }
  const items = await requestGitLab(instance, token, path, { ...opts, query });
  const list = Array.isArray(items) ? items : [];
  return list.map((p) => summarizeProject(p, instance));
}

export async function listGroups(
  instance,
  token,
  { search = '', minAccessLevel = '', page = 1, perPage = 50 } = {},
  opts = {}
) {
  const safePerPage = Math.min(100, Math.max(1, Number(perPage) || 50));
  const [groupsRes, namespacesRes] = await Promise.all([
    requestGitLab(instance, token, '/groups', {
      ...opts,
      query: {
        search: search || undefined,
        min_access_level: minAccessLevel || undefined,
        all_available: 'false',
        order_by: 'path',
        sort: 'asc',
        page: Math.max(1, Number(page) || 1),
        per_page: safePerPage,
      },
    }),
    requestGitLab(instance, token, '/namespaces', {
      ...opts,
      query: {
        search: search || undefined,
        per_page: 20,
      },
    }).catch(() => []),
  ]);

  const seen = new Set();
  const merged = [];
  for (const ns of Array.isArray(namespacesRes) ? namespacesRes : []) {
    if (ns.kind === 'user' && !seen.has(ns.id)) {
      seen.add(ns.id);
      merged.push({
        id: ns.id,
        name: `${ns.name} (个人空间)`,
        fullPath: ns.full_path,
        kind: 'user',
        webUrl: ns.web_url || '',
      });
    }
  }
  for (const g of Array.isArray(groupsRes) ? groupsRes : []) {
    if (seen.has(g.id)) continue;
    seen.add(g.id);
    merged.push({
      id: g.id,
      name: g.name,
      fullPath: g.full_path,
      kind: 'group',
      visibility: g.visibility || 'private',
      webUrl: g.web_url || '',
    });
  }
  return merged;
}

export async function createProject(
  instance,
  token,
  {
    name,
    path = '',
    namespaceId = '',
    visibility = 'private',
    description = '',
    initializeWithReadme = true,
  },
  opts = {}
) {
  const cleanName = String(name || '').trim();
  if (!cleanName) throw new Error('仓库名称不能为空。');
  const payload = {
    name: cleanName,
    visibility: ['private', 'internal', 'public'].includes(visibility) ? visibility : 'private',
    description: String(description || ''),
    initialize_with_readme: Boolean(initializeWithReadme),
  };
  if (path && String(path).trim()) {
    payload.path = String(path).trim();
  }
  if (namespaceId !== '' && namespaceId !== null && namespaceId !== undefined) {
    const numId = Number(namespaceId);
    if (!Number.isInteger(numId) || numId <= 0) {
      throw new Error('namespaceId 必须为正整数。');
    }
    payload.namespace_id = numId;
  }
  const created = await requestGitLab(instance, token, '/projects', {
    ...opts,
    method: 'POST',
    body: payload,
  });
  return summarizeProject(created, instance);
}

export async function listMergeRequests(
  instance,
  token,
  projectIdOrPath,
  { state = 'opened', search = '', page = 1, perPage = 20 } = {},
  opts = {}
) {
  const ref = encodeProjectRef(projectIdOrPath);
  const items = await requestGitLab(instance, token, `/projects/${ref}/merge_requests`, {
    ...opts,
    query: {
      state: ['opened', 'closed', 'merged', 'all'].includes(state) ? state : 'opened',
      search: search || undefined,
      order_by: 'updated_at',
      sort: 'desc',
      page: Math.max(1, Number(page) || 1),
      per_page: Math.min(50, Math.max(1, Number(perPage) || 20)),
    },
  });
  return (Array.isArray(items) ? items : []).map((mr) => ({
    iid: mr.iid,
    title: mr.title,
    state: mr.state,
    draft: Boolean(mr.draft || mr.work_in_progress),
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    author: mr.author?.name || mr.author?.username || '',
    webUrl: mr.web_url,
    updatedAt: mr.updated_at || '',
    mergeStatus: mr.detailed_merge_status || mr.merge_status || '',
    hasConflicts: Boolean(mr.has_conflicts),
  }));
}

export async function getMergeRequest(instance, token, projectIdOrPath, mrIid, opts = {}) {
  const ref = encodeProjectRef(projectIdOrPath);
  const iid = Number(mrIid);
  if (!Number.isInteger(iid) || iid <= 0) throw new Error('MR IID 必须为正整数。');
  const [mr, changesRes, notesRes] = await Promise.all([
    requestGitLab(instance, token, `/projects/${ref}/merge_requests/${iid}`, opts),
    requestGitLab(instance, token, `/projects/${ref}/merge_requests/${iid}/changes`, opts).catch(() => null),
    requestGitLab(instance, token, `/projects/${ref}/merge_requests/${iid}/notes`, {
      ...opts,
      query: { per_page: 30, sort: 'desc' },
    }).catch(() => []),
  ]);

  const rawChanges = Array.isArray(changesRes?.changes) ? changesRes.changes : [];
  let diffBudget = 24 * 1024;
  const changes = rawChanges.slice(0, 40).map((c) => {
    let diff = String(c.diff || '');
    if (diffBudget <= 0) {
      diff = '[diff omitted due to size budget]';
    } else if (Buffer.byteLength(diff, 'utf8') > Math.min(4096, diffBudget)) {
      diff = `${diff.slice(0, Math.min(3500, diffBudget))}\n... [truncated]`;
    }
    diffBudget -= Buffer.byteLength(diff, 'utf8');
    return {
      oldPath: c.old_path,
      newPath: c.new_path,
      newFile: Boolean(c.new_file),
      renamedFile: Boolean(c.renamed_file),
      deletedFile: Boolean(c.deleted_file),
      diff,
    };
  });

  const discussions = (Array.isArray(notesRes) ? notesRes : [])
    .filter((n) => !n.system)
    .slice(0, 20)
    .map((n) => ({
      id: n.id,
      author: n.author?.name || n.author?.username || '',
      body: String(n.body || '').slice(0, 1000),
      createdAt: n.created_at || '',
      resolvable: Boolean(n.resolvable),
      resolved: Boolean(n.resolved),
    }));

  return {
    iid: mr.iid,
    title: mr.title,
    description: mr.description || '',
    state: mr.state,
    draft: Boolean(mr.draft || mr.work_in_progress),
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    author: mr.author?.name || mr.author?.username || '',
    webUrl: mr.web_url,
    updatedAt: mr.updated_at || '',
    hasConflicts: Boolean(mr.has_conflicts),
    mergeStatus: mr.detailed_merge_status || mr.merge_status || '',
    changesCount: rawChanges.length,
    changes,
    discussions,
  };
}

export async function createMergeRequest(
  instance,
  token,
  projectIdOrPath,
  { sourceBranch, targetBranch, title, description = '', removeSourceBranch = false, draft = false },
  opts = {}
) {
  const ref = encodeProjectRef(projectIdOrPath);
  const cleanSource = String(sourceBranch || '').trim();
  const cleanTarget = String(targetBranch || '').trim();
  let cleanTitle = String(title || '').trim();
  if (!cleanSource || !cleanTarget || !cleanTitle) {
    throw new Error('创建 MR 需提供 sourceBranch、targetBranch 与 title。');
  }
  if (draft && !/^draft:/i.test(cleanTitle)) {
    cleanTitle = `Draft: ${cleanTitle}`;
  }
  const mr = await requestGitLab(instance, token, `/projects/${ref}/merge_requests`, {
    ...opts,
    method: 'POST',
    body: {
      source_branch: cleanSource,
      target_branch: cleanTarget,
      title: cleanTitle,
      description: String(description || ''),
      remove_source_branch: Boolean(removeSourceBranch),
    },
  });
  return {
    iid: mr.iid,
    title: mr.title,
    state: mr.state,
    sourceBranch: mr.source_branch,
    targetBranch: mr.target_branch,
    webUrl: mr.web_url,
  };
}

export async function listPipelines(
  instance,
  token,
  projectIdOrPath,
  { ref = '', status = '', page = 1, perPage = 15 } = {},
  opts = {}
) {
  const projRef = encodeProjectRef(projectIdOrPath);
  const items = await requestGitLab(instance, token, `/projects/${projRef}/pipelines`, {
    ...opts,
    query: {
      ref: ref || undefined,
      status: status || undefined,
      page: Math.max(1, Number(page) || 1),
      per_page: Math.min(50, Math.max(1, Number(perPage) || 15)),
    },
  });
  return (Array.isArray(items) ? items : []).map((pl) => ({
    id: pl.id,
    iid: pl.iid,
    status: pl.status,
    ref: pl.ref,
    sha: String(pl.sha || '').slice(0, 8),
    source: pl.source || '',
    webUrl: pl.web_url,
    createdAt: pl.created_at || '',
    updatedAt: pl.updated_at || '',
  }));
}

export async function getPipelineJobs(
  instance,
  token,
  projectIdOrPath,
  pipelineId,
  { includeFailedTrace = true } = {},
  opts = {}
) {
  const projRef = encodeProjectRef(projectIdOrPath);
  const pid = Number(pipelineId);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error('Pipeline ID 必须为正整数。');
  const jobs = await requestGitLab(instance, token, `/projects/${projRef}/pipelines/${pid}/jobs`, {
    ...opts,
    query: { per_page: 50 },
  });
  const list = (Array.isArray(jobs) ? jobs : []).map((j) => ({
    id: j.id,
    name: j.name,
    stage: j.stage,
    status: j.status,
    duration: j.duration,
    failureReason: j.failure_reason || '',
    webUrl: j.web_url,
    traceTail: '',
  }));

  if (includeFailedTrace) {
    const failed = list.filter((j) => j.status === 'failed').slice(0, 2);
    for (const job of failed) {
      try {
        const rawTrace = await requestGitLab(instance, token, `/projects/${projRef}/jobs/${job.id}/trace`, {
          ...opts,
          acceptText: true,
        });
        job.traceTail = trimLogTail(rawTrace, { maxLines: 120, maxBytes: 8192 });
      } catch (err) {
        job.traceTail = `[无法获取作业日志: ${err.message}]`;
      }
    }
  }
  return list;
}

export async function retryOrTriggerPipeline(
  instance,
  token,
  projectIdOrPath,
  { action = 'retry', pipelineId = '', ref = '' },
  opts = {}
) {
  const projRef = encodeProjectRef(projectIdOrPath);
  if (action === 'retry') {
    const pid = Number(pipelineId);
    if (!Number.isInteger(pid) || pid <= 0) throw new Error('重试流水线需要有效的 pipelineId。');
    const pl = await requestGitLab(instance, token, `/projects/${projRef}/pipelines/${pid}/retry`, {
      ...opts,
      method: 'POST',
    });
    return {
      id: pl.id,
      status: pl.status,
      ref: pl.ref,
      webUrl: pl.web_url,
    };
  }
  if (action === 'trigger') {
    const cleanRef = String(ref || '').trim();
    if (!cleanRef) throw new Error('触发新流水线需要提供分支或标签 ref。');
    const pl = await requestGitLab(instance, token, `/projects/${projRef}/pipeline`, {
      ...opts,
      method: 'POST',
      body: { ref: cleanRef },
    });
    return {
      id: pl.id,
      status: pl.status,
      ref: pl.ref,
      webUrl: pl.web_url,
    };
  }
  throw new Error(`不支持的流水线操作：${action}`);
}

export async function cloneProject({
  instance,
  token = '',
  username = 'oauth2',
  cloneUrl,
  targetParentDir,
  folderName,
  protocol = '',
  branch = '',
  home = homedir(),
  timeoutMs = 120000,
}) {
  const effectiveProtocol = protocol || instance.cloneProtocol || 'https';
  const safeFolder = sanitizeFolderName(folderName);
  const expandedParent = expandHomePath(targetParentDir, home);
  if (!expandedParent || !isAbsolute(expandedParent)) {
    throw new Error('目标父目录必须为绝对路径（支持 ~ 开头）。');
  }
  const parentDir = resolve(expandedParent);
  const targetDir = resolve(parentDir, safeFolder);
  if (targetDir === parentDir || !targetDir.startsWith(`${parentDir}${process.platform === 'win32' ? '\\' : '/'}`)) {
    throw new Error('目标克隆路径越界。');
  }

  if (existsSync(targetDir)) {
    const entries = readdirSync(targetDir);
    if (entries.length > 0) {
      throw new Error(`目标目录已存在且非空：${targetDir}`);
    }
  } else {
    mkdirSync(parentDir, { recursive: true });
  }

  const gitArgs = [];
  if (instance.proxyMode === 'direct') {
    gitArgs.push('-c', 'http.proxy=', '-c', 'https.proxy=');
  }
  if (instance.caCertPath) {
    gitArgs.push('-c', `http.sslCAInfo=${instance.caCertPath}`);
  }
  if (instance.insecureSkipTlsVerify) {
    gitArgs.push('-c', 'http.sslVerify=false');
  }

  gitArgs.push('clone');
  if (branch && String(branch).trim()) {
    gitArgs.push('--branch', String(branch).trim());
  }
  gitArgs.push('--', cloneUrl, targetDir);

  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  if (instance.proxyMode === 'direct') {
    delete env.HTTP_PROXY;
    delete env.HTTPS_PROXY;
    delete env.ALL_PROXY;
    delete env.http_proxy;
    delete env.https_proxy;
    delete env.all_proxy;
    env.NO_PROXY = '*';
    env.no_proxy = '*';
  }

  let askpassPath = '';
  const needsAskpass = effectiveProtocol === 'https' && Boolean(token) && instance.authMode === 'pat';
  if (needsAskpass) {
    const isWin = process.platform === 'win32';
    askpassPath = join(tmpdir(), `agy-gl-askpass-${randomUUID()}${isWin ? '.cmd' : '.sh'}`);
    const scriptBody = isWin
      ? '@echo off\r\necho %~1 | findstr /I "Username" >nul && (echo %AGY_GL_ASKPASS_USER%) || (echo %AGY_GL_ASKPASS_SECRET%)\r\n'
      : '#!/bin/sh\ncase "$1" in\n  *[Uu]sername*) printf \'%s\\n\' "$AGY_GL_ASKPASS_USER" ;;\n  *) printf \'%s\\n\' "$AGY_GL_ASKPASS_SECRET" ;;\nesac\n';
    writeFileSync(askpassPath, scriptBody, { encoding: 'utf8', mode: 0o700 });
    if (!isWin) {
      try {
        chmodSync(askpassPath, 0o700);
      } catch {
        // Best effort.
      }
    }
    env.GIT_ASKPASS = askpassPath;
    env.AGY_GL_ASKPASS_USER = username || 'oauth2';
    env.AGY_GL_ASKPASS_SECRET = token;
  }

  try {
    await new Promise((resolvePromise, reject) => {
      execFile(
        'git',
        gitArgs,
        { encoding: 'utf8', env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 },
        (error, stdout, stderr) => {
          if (error) {
            const msg = String(stderr || stdout || error.message || '').trim();
            reject(new Error(`git clone 失败：${msg}`));
            return;
          }
          resolvePromise({ stdout, stderr });
        }
      );
    });
  } finally {
    if (askpassPath) {
      try {
        if (existsSync(askpassPath)) unlinkSync(askpassPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
  }

  return {
    localPath: targetDir,
    cloneUrl,
    protocol: effectiveProtocol,
  };
}
