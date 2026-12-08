import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'gitlab-hub', version: '0.1.0' }, {});

const state = {
  instances: [],
  defaultInstanceId: 'gitlab-com',
  defaultCloneDir: '~/Projects',
  recentClones: [],
  activeInstanceId: 'gitlab-com',
  projects: [],
  groups: [],
  page: 1,
  search: '',
  groupId: '',
  membership: true,
  selectedProject: null,
  activeDetailTab: 'mrs',
  mrs: [],
  pipelines: [],
  pipelineJobsCache: new Map(),
  hostCapabilities: {},
  lastClonedPath: '',
  pendingCloneProject: null,
};

let searchTimer = null;
let toastTimer = null;

function $(id) {
  return document.getElementById(id);
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'dataset' && typeof v === 'object') {
      for (const [dk, dv] of Object.entries(v)) node.dataset[dk] = String(dv);
    } else {
      node.setAttribute(k, v === true ? '' : String(v));
    }
  }
  for (const child of Array.isArray(children) ? children : [children]) {
    if (child === undefined || child === null || child === false) continue;
    node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showToast(msg, isError = false) {
  const box = $('toast');
  box.textContent = msg;
  box.className = `toast${isError ? ' toast-err' : ''}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => box.classList.add('hidden'), isError ? 4500 : 2600);
}

function activeInstance() {
  return state.instances.find((i) => i.id === state.activeInstanceId) || state.instances[0] || null;
}

function formatTime(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return '刚刚';
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  return d.toISOString().slice(0, 10);
}

async function callTool(name, args = {}) {
  const res = await app.callServerTool({ name, arguments: args });
  const sc = res?.structuredContent;
  if (res?.isError || sc?.ok === false) {
    const text = sc?.error || res?.content?.[0]?.text || `工具 ${name} 调用失败`;
    throw new Error(text);
  }
  return sc || {};
}

async function openExternal(url) {
  if (!url) return;
  try {
    if (state.hostCapabilities?.openLinks !== false) {
      await app.openLink({ url });
      return;
    }
  } catch {
    // Fallback below.
  }
  window.open(url, '_blank', 'noopener,noreferrer');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('已复制到剪贴板');
  } catch {
    showToast(`请手动复制：${text}`);
  }
}

function canSendAgentMessage() {
  return Boolean(state.hostCapabilities?.message);
}

async function sendToAgent(promptText) {
  if (!canSendAgentMessage()) {
    showToast('当前全局页无活跃对话，请在右侧会话辅助栏中使用此功能。', true);
    return;
  }
  try {
    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: promptText }],
    });
    if (res?.isError) {
      showToast('宿主拒绝了发送对话消息。', true);
    } else {
      showToast('已发送给当前 Agent 处理');
    }
  } catch (err) {
    showToast(`发送失败：${err.message}`, true);
  }
}

function applyTheme(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function switchView(name) {
  $('view-repos').classList.toggle('hidden', name !== 'repos');
  $('view-detail').classList.toggle('hidden', name !== 'detail');
  $('view-settings').classList.toggle('hidden', name !== 'settings');
}

function renderTopbar() {
  const sel = $('instance-select');
  sel.innerHTML = '';
  for (const inst of state.instances) {
    sel.appendChild(el('option', { value: inst.id, text: inst.name }));
  }
  if (state.activeInstanceId && state.instances.some((i) => i.id === state.activeInstanceId)) {
    sel.value = state.activeInstanceId;
  } else if (state.instances[0]) {
    state.activeInstanceId = state.instances[0].id;
    sel.value = state.activeInstanceId;
  }

  const inst = activeInstance();
  const pill = $('auth-pill');
  const banner = $('auth-banner');
  if (!inst) {
    pill.textContent = '无实例';
    pill.className = 'pill pill-muted';
    return;
  }
  if (inst.hasToken) {
    const sourceLabel =
      inst.tokenSource === 'git-credential'
        ? 'git凭据'
        : inst.tokenSource === 'keychain'
          ? '钥匙串'
          : inst.tokenSource === 'file'
            ? '0600文件'
            : inst.tokenSource;
    pill.textContent = `${sourceLabel} · ${inst.proxyMode === 'direct' ? '直连' : '系统代理'}`;
    pill.className = 'pill pill-ok';
    banner.classList.add('hidden');
  } else {
    pill.textContent = '未配置凭据';
    pill.className = 'pill pill-warn';
    $('auth-banner-title').textContent = `「${inst.name}」尚未检测到可用凭据`;
    $('auth-banner-desc').textContent =
      inst.authMode === 'git-credential'
        ? `当前为「零令牌落盘」模式，未从本机 git credential 查到 ${inst.baseUrl} 凭据；可在设置中切换为 PAT 模式或先用 git 登录。`
        : `当前为 PAT 模式但尚未保存令牌，请点击「去配置」填入 Personal Access Token。`;
    banner.classList.remove('hidden');
  }
}

function renderRecentClones() {
  const bar = $('recent-clones-bar');
  const list = $('recent-clones-list');
  $('clone-dir-hint').textContent = `默认目录：${state.defaultCloneDir}`;
  const matching = state.recentClones.filter((c) => c.instanceId === state.activeInstanceId).slice(0, 4);
  if (!matching.length) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  list.innerHTML = '';
  for (const item of matching) {
    list.appendChild(
      el('div', { className: 'recent-chip' }, [
        el('span', { className: 'mono', text: item.projectPath }),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: 'Finder',
          onClick: () => revealPath(item.localPath),
        }),
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: '复制',
          onClick: () => copyText(item.localPath),
        }),
      ])
    );
  }
}

function renderGroupFilter() {
  const sel = $('group-select');
  const prev = state.groupId;
  sel.innerHTML = '';
  sel.appendChild(el('option', { value: '', text: '全部群组' }));
  for (const g of state.groups) {
    if (g.kind === 'group') {
      sel.appendChild(el('option', { value: String(g.id), text: g.fullPath }));
    }
  }
  sel.value = prev;
}

function renderProjects(loading = false, errorMsg = '') {
  const container = $('repo-list');
  const pag = $('pagination-bar');
  container.innerHTML = '';

  if (loading) {
    container.appendChild(el('div', { className: 'empty-state', text: '正在加载 GitLab 仓库列表…' }));
    pag.classList.add('hidden');
    return;
  }
  if (errorMsg) {
    container.appendChild(
      el('div', { className: 'empty-state' }, [
        el('strong', { text: '加载仓库失败' }),
        el('p', { className: 'muted', text: errorMsg }),
        el('button', {
          className: 'btn btn-secondary btn-sm',
          text: '检查实例设置',
          onClick: () => openSettingsView(),
        }),
      ])
    );
    pag.classList.add('hidden');
    return;
  }
  if (!state.projects.length) {
    container.appendChild(
      el('div', { className: 'empty-state' }, [
        el('div', { text: '未找到匹配的 GitLab 仓库' }),
        el('p', { className: 'muted', text: '可尝试清空关键词、取消「仅我参与」，或点击右上角「+ 新建仓库」。' }),
      ])
    );
    pag.classList.add('hidden');
    return;
  }

  for (const proj of state.projects) {
    const cloned = state.recentClones.find(
      (c) => c.instanceId === state.activeInstanceId && c.projectPath === proj.pathWithNamespace
    );
    const visClass =
      proj.visibility === 'public' ? 'pill-info' : proj.visibility === 'internal' ? 'pill-warn' : 'pill-muted';
    const card = el('article', { className: 'repo-card' }, [
      el('div', { className: 'repo-head' }, [
        el('div', { className: 'repo-path', text: proj.pathWithNamespace }),
        el('span', { className: `pill ${visClass}`, text: proj.visibility }),
      ]),
      proj.description ? el('p', { className: 'repo-desc', text: proj.description }) : null,
      el('div', { className: 'repo-meta' }, [
        el('span', { text: `分支: ${proj.defaultBranch}` }),
        proj.lastActivityAt ? el('span', { text: `更新: ${formatTime(proj.lastActivityAt)}` }) : null,
        cloned ? el('span', { className: 'pill pill-ok', text: '已克隆' }) : null,
      ]),
      el('div', { className: 'repo-actions' }, [
        el('button', {
          className: 'btn btn-primary btn-xs',
          text: cloned ? '重新克隆' : '克隆到本地',
          onClick: () => openCloneModal(proj),
        }),
        el('button', {
          className: 'btn btn-secondary btn-xs',
          text: 'MR / CI',
          onClick: () => openProjectDetail(proj),
        }),
        cloned
          ? el('button', {
              className: 'btn btn-ghost btn-xs',
              text: 'Finder',
              onClick: () => revealPath(cloned.localPath),
            })
          : null,
        el('button', {
          className: 'btn btn-ghost btn-xs',
          text: '网页',
          onClick: () => openExternal(proj.webUrl),
        }),
      ]),
    ]);
    container.appendChild(card);
  }

  $('page-label').textContent = `第 ${state.page} 页`;
  $('btn-prev-page').disabled = state.page <= 1;
  $('btn-next-page').disabled = state.projects.length < 25;
  pag.classList.remove('hidden');
}

async function loadGroups() {
  const inst = activeInstance();
  if (!inst || !inst.hasToken) {
    state.groups = [];
    renderGroupFilter();
    return;
  }
  try {
    const res = await callTool('gitlab_list_groups', { instanceId: inst.id, perPage: 50 });
    state.groups = Array.isArray(res.groups) ? res.groups : [];
  } catch {
    state.groups = [];
  }
  renderGroupFilter();
}

async function loadProjects() {
  const inst = activeInstance();
  if (!inst) return;
  renderProjects(true);
  try {
    const res = await callTool('gitlab_list_projects', {
      instanceId: inst.id,
      search: state.search || undefined,
      groupId: state.groupId || undefined,
      membership: state.membership,
      page: state.page,
      perPage: 25,
    });
    state.projects = Array.isArray(res.projects) ? res.projects : [];
    renderProjects(false);
  } catch (err) {
    state.projects = [];
    renderProjects(false, err.message);
  }
}

async function refreshStateAndRepos({ resetPage = false } = {}) {
  if (resetPage) state.page = 1;
  const fresh = await callTool('gitlab_ui_get_state', {});
  hydrateState(fresh);
  renderTopbar();
  renderRecentClones();
  await Promise.all([loadProjects(), loadGroups()]);
}

function hydrateState(data) {
  if (!data) return;
  if (Array.isArray(data.instances)) state.instances = data.instances;
  if (data.defaultInstanceId) state.defaultInstanceId = data.defaultInstanceId;
  if (data.defaultCloneDir) state.defaultCloneDir = data.defaultCloneDir;
  if (Array.isArray(data.recentClones)) state.recentClones = data.recentClones;
  if (!state.instances.some((i) => i.id === state.activeInstanceId)) {
    state.activeInstanceId = state.defaultInstanceId;
  }
}

async function revealPath(localPath) {
  try {
    await callTool('gitlab_ui_open_local_path', { localPath });
  } catch (err) {
    showToast(err.message, true);
  }
}

// --- Repository Detail: MRs & Pipelines ---
async function openProjectDetail(proj) {
  state.selectedProject = proj;
  state.pipelineJobsCache.clear();
  $('detail-repo-name').textContent = proj.pathWithNamespace;
  $('detail-repo-meta').textContent = `${activeInstance()?.name || ''} · 默认分支 ${proj.defaultBranch}`;
  $('trigger-ref-input').value = proj.defaultBranch || 'main';
  $('mr-target').value = proj.defaultBranch || 'main';
  switchView('detail');
  setDetailTab(state.activeDetailTab || 'mrs');
}

function setDetailTab(tabName) {
  state.activeDetailTab = tabName;
  document.querySelectorAll('.tab').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  $('tab-mrs').classList.toggle('hidden', tabName !== 'mrs');
  $('tab-pipelines').classList.toggle('hidden', tabName !== 'pipelines');
  if (tabName === 'mrs') void loadMergeRequests();
  else void loadPipelines();
}

async function loadMergeRequests() {
  const proj = state.selectedProject;
  const inst = activeInstance();
  if (!proj || !inst) return;
  const listEl = $('mr-list');
  listEl.innerHTML = '';
  listEl.appendChild(el('div', { className: 'empty-state', text: '正在加载 Merge Requests…' }));
  try {
    const res = await callTool('gitlab_list_merge_requests', {
      instanceId: inst.id,
      projectIdOrPath: proj.pathWithNamespace,
      state: $('mr-state-select').value,
    });
    state.mrs = Array.isArray(res.mergeRequests) ? res.mergeRequests : [];
    renderMergeRequests();
  } catch (err) {
    listEl.innerHTML = '';
    listEl.appendChild(el('div', { className: 'empty-state', text: `加载 MR 失败：${err.message}` }));
  }
}

function renderMergeRequests() {
  const listEl = $('mr-list');
  listEl.innerHTML = '';
  if (!state.mrs.length) {
    listEl.appendChild(el('div', { className: 'empty-state', text: '暂无符合条件的 Merge Request。' }));
    return;
  }
  const inst = activeInstance();
  const proj = state.selectedProject;
  for (const mr of state.mrs) {
    const badgeCls =
      mr.state === 'merged' ? 'pill-info' : mr.state === 'opened' ? 'pill-ok' : 'pill-muted';
    const actions = [
      canSendAgentMessage()
        ? el('button', {
            className: 'btn btn-primary btn-xs',
            text: '让 Agent 审查',
            onClick: () =>
              sendToAgent(
                `请调用 gitlab_get_merge_request（instanceId="${inst.id}", projectIdOrPath="${proj.pathWithNamespace}", mrIid=${mr.iid}）获取 MR !${mr.iid}「${mr.title}」的改动与讨论，并为我输出结构化代码审查意见。`
              ),
          })
        : null,
      el('button', {
        className: 'btn btn-ghost btn-xs',
        text: '网页查看',
        onClick: () => openExternal(mr.webUrl),
      }),
    ];
    listEl.appendChild(
      el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('span', { className: 'item-title', text: `!${mr.iid} ${mr.title}` }),
          el('span', { className: `pill ${badgeCls}`, text: mr.draft ? `${mr.state} · Draft` : mr.state }),
        ]),
        el('div', { className: 'repo-meta' }, [
          el('span', { className: 'mono', text: `${mr.sourceBranch} → ${mr.targetBranch}` }),
          mr.author ? el('span', { text: `作者: ${mr.author}` }) : null,
          mr.hasConflicts ? el('span', { className: 'pill pill-err', text: '存在冲突' }) : null,
        ]),
        el('div', { className: 'btn-group' }, actions),
      ])
    );
  }
}

async function loadPipelines() {
  const proj = state.selectedProject;
  const inst = activeInstance();
  if (!proj || !inst) return;
  const listEl = $('pipeline-list');
  listEl.innerHTML = '';
  listEl.appendChild(el('div', { className: 'empty-state', text: '正在加载 CI 流水线…' }));
  try {
    const res = await callTool('gitlab_list_pipelines', {
      instanceId: inst.id,
      projectIdOrPath: proj.pathWithNamespace,
      perPage: 15,
    });
    state.pipelines = Array.isArray(res.pipelines) ? res.pipelines : [];
    renderPipelines();
  } catch (err) {
    listEl.innerHTML = '';
    listEl.appendChild(el('div', { className: 'empty-state', text: `加载流水线失败：${err.message}` }));
  }
}

function pipelineBadgeClass(status) {
  if (status === 'success') return 'pill-ok';
  if (status === 'failed' || status === 'canceled') return 'pill-err';
  if (status === 'running' || status === 'pending' || status === 'created') return 'pill-info';
  return 'pill-muted';
}

function renderPipelines() {
  const listEl = $('pipeline-list');
  listEl.innerHTML = '';
  if (!state.pipelines.length) {
    listEl.appendChild(el('div', { className: 'empty-state', text: '该仓库暂无 CI/CD 流水线记录。' }));
    return;
  }
  const inst = activeInstance();
  const proj = state.selectedProject;

  for (const pl of state.pipelines) {
    const cachedJobs = state.pipelineJobsCache.get(pl.id);
    const jobsContainer = cachedJobs
      ? el(
          'div',
          { className: 'jobs-box' },
          cachedJobs.map((j) =>
            el('div', {}, [
              el('div', { className: 'item-head' }, [
                el('span', { className: 'mono', text: `${j.stage} / ${j.name}` }),
                el('span', { className: `pill ${pipelineBadgeClass(j.status)}`, text: j.status }),
              ]),
              j.traceTail ? el('pre', { className: 'log-pre', text: j.traceTail }) : null,
            ])
          )
        )
      : null;

    const actions = [
      el('button', {
        className: 'btn btn-secondary btn-xs',
        text: cachedJobs ? '收起作业' : '查看作业与日志',
        onClick: async () => {
          if (state.pipelineJobsCache.has(pl.id)) {
            state.pipelineJobsCache.delete(pl.id);
            renderPipelines();
            return;
          }
          try {
            const r = await callTool('gitlab_get_pipeline_jobs', {
              instanceId: inst.id,
              projectIdOrPath: proj.pathWithNamespace,
              pipelineId: pl.id,
              includeFailedTrace: true,
            });
            state.pipelineJobsCache.set(pl.id, Array.isArray(r.jobs) ? r.jobs : []);
            renderPipelines();
          } catch (err) {
            showToast(`读取作业失败：${err.message}`, true);
          }
        },
      }),
      pl.status === 'failed' || pl.status === 'canceled'
        ? el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '重试流水线',
            onClick: async () => {
              try {
                await callTool('gitlab_retry_or_trigger_pipeline', {
                  instanceId: inst.id,
                  projectIdOrPath: proj.pathWithNamespace,
                  action: 'retry',
                  pipelineId: pl.id,
                });
                showToast(`已触发重试 Pipeline #${pl.id}`);
                void loadPipelines();
              } catch (err) {
                showToast(err.message, true);
              }
            },
          })
        : null,
      pl.status === 'failed' && canSendAgentMessage()
        ? el('button', {
            className: 'btn btn-primary btn-xs',
            text: '让 Agent 排查失败',
            onClick: () =>
              sendToAgent(
                `请调用 gitlab_get_pipeline_jobs（instanceId="${inst.id}", projectIdOrPath="${proj.pathWithNamespace}", pipelineId=${pl.id}, includeFailedTrace=true）分析失败的 CI 作业日志，并定位根因给出修复建议。`
              ),
          })
        : null,
      el('button', {
        className: 'btn btn-ghost btn-xs',
        text: '网页',
        onClick: () => openExternal(pl.webUrl),
      }),
    ];

    listEl.appendChild(
      el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('span', { className: 'item-title', text: `Pipeline #${pl.id} · ${pl.ref}` }),
          el('span', { className: `pill ${pipelineBadgeClass(pl.status)}`, text: pl.status }),
        ]),
        el('div', { className: 'repo-meta' }, [
          el('span', { className: 'mono', text: `commit ${pl.sha}` }),
          pl.createdAt ? el('span', { text: formatTime(pl.createdAt) }) : null,
        ]),
        el('div', { className: 'btn-group' }, actions),
        jobsContainer,
      ])
    );
  }
}

// --- Settings & Instances Management ---
function openSettingsView() {
  $('input-default-clone-dir').value = state.defaultCloneDir || '~/Projects';
  $('instance-form').classList.add('hidden');
  renderInstancesList();
  switchView('settings');
}

function renderInstancesList() {
  const container = $('instances-list');
  container.innerHTML = '';
  for (const inst of state.instances) {
    const isDefault = inst.id === state.defaultInstanceId;
    const credBadge = inst.hasToken
      ? el('span', { className: 'pill pill-ok', text: `${inst.tokenSource}${inst.maskedToken ? ` (${inst.maskedToken})` : ''}` })
      : el('span', { className: 'pill pill-warn', text: '未检测到令牌' });

    container.appendChild(
      el('div', { className: 'item-card' }, [
        el('div', { className: 'item-head' }, [
          el('span', { className: 'item-title', text: `${inst.name}${isDefault ? '（默认）' : ''}` }),
          credBadge,
        ]),
        el('div', { className: 'mono muted', text: inst.baseUrl }),
        el('div', { className: 'repo-meta' }, [
          el('span', { text: `鉴权: ${inst.authMode}` }),
          el('span', { text: `代理: ${inst.proxyMode === 'direct' ? '直连绕过' : '跟随系统'}` }),
          el('span', { text: `默认克隆: ${inst.cloneProtocol.toUpperCase()} (SSH:${inst.sshPort})` }),
          inst.caCertPath ? el('span', { text: '自定义 CA' }) : null,
          inst.insecureSkipTlsVerify ? el('span', { className: 'pill pill-err', text: '跳过 TLS' }) : null,
        ]),
        el('div', { className: 'btn-group' }, [
          el('button', {
            className: 'btn btn-secondary btn-xs',
            text: '测试连接',
            onClick: async (e) => {
              const btn = e.currentTarget;
              btn.disabled = true;
              btn.textContent = '测试中…';
              try {
                const res = await callTool('gitlab_ui_test_instance', { instanceId: inst.id });
                showToast(`连接成功：${res.user?.username || 'OK'} (${res.version || 'GitLab'}, ${res.latencyMs}ms)`);
              } catch (err) {
                showToast(`连接失败：${err.message}`, true);
              } finally {
                btn.disabled = false;
                btn.textContent = '测试连接';
              }
            },
          }),
          el('button', {
            className: 'btn btn-ghost btn-xs',
            text: '编辑',
            onClick: () => openInstanceForm(inst),
          }),
          state.instances.length > 1
            ? el('button', {
                className: 'btn btn-danger btn-xs',
                text: '删除',
                onClick: async () => {
                  try {
                    const updated = await callTool('gitlab_ui_delete_instance', { instanceId: inst.id });
                    hydrateState(updated);
                    renderTopbar();
                    renderInstancesList();
                    showToast(`已删除实例 ${inst.name}`);
                  } catch (err) {
                    showToast(err.message, true);
                  }
                },
              })
            : null,
        ]),
      ])
    );
  }
}

function syncAuthFieldsVisibility() {
  const isPat = $('inst-auth-mode').value === 'pat';
  $('wrap-pat-input').classList.toggle('hidden', !isPat);
  $('wrap-token-storage').classList.toggle('hidden', !isPat);
}

function openInstanceForm(inst = null) {
  const form = $('instance-form');
  form.classList.remove('hidden');
  $('instance-form-title').textContent = inst ? `编辑实例：${inst.name}` : '添加企业自建 GitLab 实例';
  $('inst-id').value = inst ? inst.id : '';
  $('inst-name').value = inst ? inst.name : '';
  $('inst-url').value = inst ? inst.baseUrl : '';
  $('inst-auth-mode').value = inst ? inst.authMode : 'pat';
  $('inst-token-storage').value = inst ? inst.tokenStorage || 'auto' : 'auto';
  $('inst-token').value = '';
  $('inst-token-hint').textContent =
    inst && inst.hasToken
      ? `当前已配置凭据（${inst.tokenSource} ${inst.maskedToken}），留空则保持不变。`
      : '令牌仅由本地 MCP 服务端使用，绝不发送给 AI 模型。';
  $('inst-proxy-mode').value = inst ? inst.proxyMode : 'direct';
  $('inst-protocol').value = inst ? inst.cloneProtocol : 'ssh';
  $('inst-ssh-port').value = String(inst ? inst.sshPort : 22);
  $('inst-ca-path').value = inst ? inst.caCertPath || '' : '';
  $('inst-insecure-tls').checked = Boolean(inst && inst.insecureSkipTlsVerify);
  $('inst-default').checked = Boolean(inst && inst.id === state.defaultInstanceId);
  syncAuthFieldsVisibility();
  form.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

// --- Modals ---
function closeModal(id) {
  $(id).classList.add('hidden');
}

function updateClonePreview() {
  const proj = state.pendingCloneProject;
  if (!proj) return;
  const proto = $('clone-protocol').value;
  $('clone-url-preview').textContent = proto === 'ssh' ? proj.sshUrl : proj.httpUrl;
}

function openCloneModal(proj) {
  const inst = activeInstance();
  state.pendingCloneProject = proj;
  state.lastClonedPath = '';
  $('clone-repo-label').textContent = `${inst?.name || ''} · ${proj.pathWithNamespace}`;
  $('clone-protocol').value = inst?.cloneProtocol || 'https';
  $('clone-branch').value = '';
  $('clone-parent-dir').value = state.defaultCloneDir || '~/Projects';
  $('clone-folder-name').value = proj.path || proj.pathWithNamespace.split('/').pop();
  $('clone-result-box').classList.add('hidden');
  $('btn-clone-submit').disabled = false;
  $('btn-clone-submit').textContent = '开始克隆';
  updateClonePreview();
  $('modal-clone').classList.remove('hidden');
}

async function openCreateRepoModal() {
  const inst = activeInstance();
  if (!inst || !inst.hasToken) {
    showToast('请先为当前实例配置有效凭据再新建仓库。', true);
    openSettingsView();
    return;
  }
  const nsSel = $('create-repo-namespace');
  nsSel.innerHTML = '';
  nsSel.appendChild(el('option', { value: '', text: '加载群组与命名空间…' }));
  $('create-repo-name').value = '';
  $('create-repo-path').value = '';
  $('create-repo-desc').value = '';
  $('create-repo-visibility').value = 'private';
  $('create-repo-readme').checked = true;
  $('create-repo-and-clone').checked = true;
  $('modal-create-repo').classList.remove('hidden');

  if (!state.groups.length) {
    await loadGroups();
  }
  nsSel.innerHTML = '';
  nsSel.appendChild(el('option', { value: '', text: '默认个人命名空间' }));
  for (const g of state.groups) {
    nsSel.appendChild(el('option', { value: String(g.id), text: `${g.fullPath} (${g.kind})` }));
  }
}

// --- Event Wiring ---
function bindEvents() {
  $('instance-select').addEventListener('change', (e) => {
    state.activeInstanceId = e.target.value;
    state.groupId = '';
    state.page = 1;
    renderTopbar();
    renderRecentClones();
    switchView('repos');
    void Promise.all([loadProjects(), loadGroups()]);
  });

  $('btn-refresh').addEventListener('click', () => void refreshStateAndRepos());
  $('btn-new-repo').addEventListener('click', () => void openCreateRepoModal());
  $('btn-settings').addEventListener('click', () => openSettingsView());
  $('btn-banner-settings').addEventListener('click', () => openSettingsView());
  $('btn-back-repos').addEventListener('click', () => switchView('repos'));
  $('btn-back-from-settings').addEventListener('click', () => {
    switchView('repos');
    void refreshStateAndRepos();
  });

  $('search-input').addEventListener('input', (e) => {
    state.search = e.target.value.trim();
    state.page = 1;
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => void loadProjects(), 300);
  });

  $('group-select').addEventListener('change', (e) => {
    state.groupId = e.target.value;
    state.page = 1;
    void loadProjects();
  });

  $('membership-check').addEventListener('change', (e) => {
    state.membership = e.target.checked;
    state.page = 1;
    void loadProjects();
  });

  $('btn-prev-page').addEventListener('click', () => {
    if (state.page > 1) {
      state.page -= 1;
      void loadProjects();
    }
  });
  $('btn-next-page').addEventListener('click', () => {
    state.page += 1;
    void loadProjects();
  });

  $('btn-detail-clone').addEventListener('click', () => {
    if (state.selectedProject) openCloneModal(state.selectedProject);
  });
  $('btn-detail-web').addEventListener('click', () => {
    if (state.selectedProject) void openExternal(state.selectedProject.webUrl);
  });

  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => setDetailTab(btn.dataset.tab));
  });

  $('mr-state-select').addEventListener('change', () => void loadMergeRequests());
  $('btn-refresh-mrs').addEventListener('click', () => void loadMergeRequests());
  $('btn-open-create-mr').addEventListener('click', () => {
    $('mr-source').value = '';
    $('mr-title').value = '';
    $('mr-desc').value = '';
    $('mr-draft').checked = false;
    $('mr-remove-source').checked = false;
    $('modal-create-mr').classList.remove('hidden');
  });

  $('btn-refresh-pipelines').addEventListener('click', () => void loadPipelines());
  $('btn-trigger-pipeline').addEventListener('click', async () => {
    const inst = activeInstance();
    const proj = state.selectedProject;
    const ref = $('trigger-ref-input').value.trim() || proj?.defaultBranch || 'main';
    if (!inst || !proj) return;
    try {
      await callTool('gitlab_retry_or_trigger_pipeline', {
        instanceId: inst.id,
        projectIdOrPath: proj.pathWithNamespace,
        action: 'trigger',
        ref,
      });
      showToast(`已在分支 ${ref} 触发新流水线`);
      void loadPipelines();
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('btn-add-instance').addEventListener('click', () => openInstanceForm(null));
  $('btn-cancel-instance').addEventListener('click', () => $('instance-form').classList.add('hidden'));
  $('inst-auth-mode').addEventListener('change', syncAuthFieldsVisibility);

  $('inst-insecure-tls').addEventListener('change', (e) => {
    if (e.target.checked) {
      const ok = window.confirm(
        '确认跳过此实例的 TLS 证书校验？\n推荐优先填写「自定义 CA 证书路径」，仅在内网临时测试自签名证书时启用跳过校验。'
      );
      if (!ok) e.target.checked = false;
    }
  });

  $('btn-save-global').addEventListener('click', async () => {
    try {
      const updated = await callTool('gitlab_ui_save_settings', {
        defaultCloneDir: $('input-default-clone-dir').value.trim(),
      });
      hydrateState(updated);
      renderRecentClones();
      showToast('默认克隆目录已保存');
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('instance-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const payload = {
        id: $('inst-id').value.trim() || undefined,
        name: $('inst-name').value.trim(),
        baseUrl: $('inst-url').value.trim(),
        authMode: $('inst-auth-mode').value,
        tokenStorage: $('inst-token-storage').value,
        token: $('inst-token').value.trim() || undefined,
        proxyMode: $('inst-proxy-mode').value,
        cloneProtocol: $('inst-protocol').value,
        sshPort: Number($('inst-ssh-port').value) || 22,
        caCertPath: $('inst-ca-path').value.trim(),
        insecureSkipTlsVerify: $('inst-insecure-tls').checked,
        setAsDefault: $('inst-default').checked,
      };
      const updated = await callTool('gitlab_ui_save_instance', payload);
      hydrateState(updated);
      if (updated.savedInstanceId) state.activeInstanceId = updated.savedInstanceId;
      $('instance-form').classList.add('hidden');
      renderTopbar();
      renderInstancesList();
      showToast(
        updated.tokenStorageUsed
          ? `实例已保存（令牌存储于：${updated.tokenStorageUsed === 'keychain' ? '系统钥匙串' : '本地 0600 文件'}）`
          : '实例已保存'
      );
    } catch (err) {
      showToast(err.message, true);
    }
  });

  $('clone-protocol').addEventListener('change', updateClonePreview);
  $('clone-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inst = activeInstance();
    const proj = state.pendingCloneProject;
    if (!inst || !proj) return;
    const btn = $('btn-clone-submit');
    btn.disabled = true;
    btn.textContent = '克隆中…';
    try {
      const res = await callTool('gitlab_clone_project', {
        instanceId: inst.id,
        projectIdOrPath: proj.pathWithNamespace,
        targetParentDir: $('clone-parent-dir').value.trim(),
        folderName: $('clone-folder-name').value.trim(),
        protocol: $('clone-protocol').value,
        branch: $('clone-branch').value.trim() || undefined,
      });
      state.lastClonedPath = res.localPath;
      $('clone-result-path').textContent = res.localPath;
      $('clone-result-box').classList.remove('hidden');
      showToast('克隆成功！');
      const fresh = await callTool('gitlab_ui_get_state', {});
      hydrateState(fresh);
      renderRecentClones();
      renderProjects(false);
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '开始克隆';
    }
  });

  $('btn-clone-reveal').addEventListener('click', () => {
    if (state.lastClonedPath) void revealPath(state.lastClonedPath);
  });
  $('btn-clone-copy').addEventListener('click', () => {
    if (state.lastClonedPath) void copyText(state.lastClonedPath);
  });

  $('create-repo-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inst = activeInstance();
    if (!inst) return;
    const btn = $('btn-create-repo-submit');
    btn.disabled = true;
    btn.textContent = '创建中…';
    try {
      const res = await callTool('gitlab_create_project', {
        instanceId: inst.id,
        name: $('create-repo-name').value.trim(),
        path: $('create-repo-path').value.trim() || undefined,
        namespaceId: $('create-repo-namespace').value || undefined,
        visibility: $('create-repo-visibility').value,
        description: $('create-repo-desc').value.trim(),
        initializeWithReadme: $('create-repo-readme').checked,
      });
      closeModal('modal-create-repo');
      showToast(`远程仓库已创建：${res.project.pathWithNamespace}`);
      await loadProjects();
      if ($('create-repo-and-clone').checked && res.project) {
        openCloneModal(res.project);
      }
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '创建仓库';
    }
  });

  $('create-mr-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const inst = activeInstance();
    const proj = state.selectedProject;
    if (!inst || !proj) return;
    const btn = $('btn-create-mr-submit');
    btn.disabled = true;
    btn.textContent = '提交中…';
    try {
      const res = await callTool('gitlab_create_merge_request', {
        instanceId: inst.id,
        projectIdOrPath: proj.pathWithNamespace,
        sourceBranch: $('mr-source').value.trim(),
        targetBranch: $('mr-target').value.trim(),
        title: $('mr-title').value.trim(),
        description: $('mr-desc').value.trim(),
        draft: $('mr-draft').checked,
        removeSourceBranch: $('mr-remove-source').checked,
      });
      closeModal('modal-create-mr');
      showToast(`已创建 MR !${res.mergeRequest.iid}`);
      void loadMergeRequests();
    } catch (err) {
      showToast(err.message, true);
    } finally {
      btn.disabled = false;
      btn.textContent = '提交 MR';
    }
  });

  document.querySelectorAll('[data-close-modal]').forEach((btn) => {
    btn.addEventListener('click', () => closeModal(btn.getAttribute('data-close-modal')));
  });
}

// --- Bootstrapping MCP App Lifecycle ---
let initialHydrated = false;

async function handleInitialPayload(payload) {
  if (!payload) return;
  initialHydrated = true;
  hydrateState(payload);
  const focus = payload.initialFocus || {};
  if (focus.instanceId) state.activeInstanceId = focus.instanceId;
  if (focus.search) {
    state.search = focus.search;
    $('search-input').value = focus.search;
  }
  renderTopbar();
  renderRecentClones();
  if (focus.view === 'settings') {
    openSettingsView();
    return;
  }
  switchView('repos');
  await Promise.all([loadProjects(), loadGroups()]);
  if (focus.projectPath) {
    const matched = state.projects.find((p) => p.pathWithNamespace === focus.projectPath);
    if (matched) void openProjectDetail(matched);
  }
}

// Register handlers BEFORE connect() so no notification is missed.
app.ontoolinput = () => {};
app.ontoolresult = (result) => {
  if (result?.structuredContent) {
    void handleInitialPayload(result.structuredContent);
  }
};
app.onhostcontextchanged = (ctx) => applyTheme(ctx);

bindEvents();

async function boot() {
  try {
    await app.connect();
    state.hostCapabilities = app.getHostCapabilities() || {};
    applyTheme(app.getHostContext());
    // Fallback if opened without an immediate tool result push.
    setTimeout(() => {
      if (!initialHydrated) {
        void refreshStateAndRepos();
      }
    }, 250);
  } catch (err) {
    showToast(`MCP App 连接失败：${err.message}`, true);
  }
}

void boot();
