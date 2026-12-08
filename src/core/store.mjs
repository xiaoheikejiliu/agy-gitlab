import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

export const DEFAULT_INSTANCE_ID = 'gitlab-com';
const VALID_AUTH_MODES = new Set(['git-credential', 'pat']);
const VALID_TOKEN_STORAGE = new Set(['auto', 'keychain', 'file']);
const VALID_PROXY_MODES = new Set(['system', 'direct']);
const VALID_PROTOCOLS = new Set(['ssh', 'https']);

export function expandHomePath(inputPath, home = homedir()) {
  const trimmed = String(inputPath || '').trim();
  if (!trimmed) return '';
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

export function normalizeBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    throw new Error('GitLab 地址不能为空。');
  }
  const withScheme = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed;
  try {
    parsed = new URL(withScheme);
  } catch {
    throw new Error(`无效的 GitLab URL：${rawUrl}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('仅支持 http:// 或 https:// 协议。');
  }
  if (parsed.username || parsed.password) {
    throw new Error('请勿在 GitLab URL 中内嵌用户名或密码，请使用鉴权配置项。');
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${cleanPath}`;
}

export function slugifyInstanceId(raw) {
  const slug = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || `gitlab-${randomUUID().slice(0, 8)}`;
}

export function validateInstanceInput(input, { existingId = '', home = homedir() } = {}) {
  if (!input || typeof input !== 'object') {
    throw new Error('实例配置格式无效。');
  }
  const baseUrl = normalizeBaseUrl(input.baseUrl);
  const hostLabel = new URL(baseUrl).host;
  const name = String(input.name || hostLabel).trim().slice(0, 80);
  if (!name) {
    throw new Error('实例名称不能为空。');
  }
  const id = existingId || slugifyInstanceId(input.id || name || hostLabel);
  const authMode = VALID_AUTH_MODES.has(input.authMode) ? input.authMode : 'git-credential';
  const tokenStorage = VALID_TOKEN_STORAGE.has(input.tokenStorage) ? input.tokenStorage : 'auto';
  const proxyMode = VALID_PROXY_MODES.has(input.proxyMode) ? input.proxyMode : 'system';
  const cloneProtocol = VALID_PROTOCOLS.has(input.cloneProtocol) ? input.cloneProtocol : 'https';

  const rawPort = input.sshPort === undefined || input.sshPort === '' || input.sshPort === null
    ? 22
    : Number(input.sshPort);
  if (!Number.isInteger(rawPort) || rawPort < 1 || rawPort > 65535) {
    throw new Error('SSH 端口必须为 1–65535 之间的整数。');
  }

  let caCertPath = String(input.caCertPath || '').trim();
  if (caCertPath) {
    const expanded = expandHomePath(caCertPath, home);
    if (!isAbsolute(expanded)) {
      throw new Error('自定义 CA 证书路径必须为绝对路径（支持 ~ 开头）。');
    }
    caCertPath = expanded;
  }

  const insecureSkipTlsVerify = Boolean(input.insecureSkipTlsVerify);

  return {
    id,
    name,
    baseUrl,
    authMode,
    tokenStorage,
    proxyMode,
    sshPort: rawPort,
    cloneProtocol,
    caCertPath,
    insecureSkipTlsVerify,
    builtIn: Boolean(input.builtIn),
  };
}

export function createDefaultConfig(home = homedir()) {
  return {
    version: 1,
    defaultCloneDir: join(home, 'Projects'),
    defaultInstanceId: DEFAULT_INSTANCE_ID,
    instances: [
      {
        id: DEFAULT_INSTANCE_ID,
        name: 'GitLab.com',
        baseUrl: 'https://gitlab.com',
        authMode: 'git-credential',
        tokenStorage: 'auto',
        proxyMode: 'system',
        sshPort: 22,
        cloneProtocol: 'https',
        caCertPath: '',
        insecureSkipTlsVerify: false,
        builtIn: true,
      },
    ],
    recentClones: [],
  };
}

function writeJsonAtomic(filePath, data) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.config-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best effort on non-POSIX filesystems.
    }
    renameSync(tmpPath, filePath);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function sanitizeInstance(instance, credStatus = null) {
  return {
    id: instance.id,
    name: instance.name,
    baseUrl: instance.baseUrl,
    authMode: instance.authMode,
    tokenStorage: instance.tokenStorage || 'auto',
    proxyMode: instance.proxyMode,
    sshPort: instance.sshPort,
    cloneProtocol: instance.cloneProtocol,
    caCertPath: instance.caCertPath || '',
    insecureSkipTlsVerify: Boolean(instance.insecureSkipTlsVerify),
    builtIn: Boolean(instance.builtIn),
    ...(credStatus
      ? {
          hasToken: Boolean(credStatus.hasToken),
          tokenSource: credStatus.source || 'none',
          activeTokenStorage: credStatus.storage || 'none',
          maskedToken: credStatus.maskedToken || '',
          envVarName: credStatus.envVarName || '',
        }
      : {}),
  };
}

export function createStore({ dataDir, home = homedir() } = {}) {
  if (!dataDir) {
    throw new Error('dataDir is required');
  }
  const configPath = join(resolve(dataDir), 'config.json');

  function load() {
    if (!existsSync(configPath)) {
      const defaults = createDefaultConfig(home);
      writeJsonAtomic(configPath, defaults);
      return defaults;
    }
    try {
      const raw = JSON.parse(readFileSync(configPath, 'utf8'));
      const defaults = createDefaultConfig(home);
      const instances = Array.isArray(raw.instances) && raw.instances.length > 0
        ? raw.instances.map((item) =>
            validateInstanceInput(item, { existingId: item?.id, home })
          )
        : defaults.instances;
      const defaultInstanceId = instances.some((i) => i.id === raw.defaultInstanceId)
        ? raw.defaultInstanceId
        : instances[0].id;
      return {
        version: 1,
        defaultCloneDir: expandHomePath(raw.defaultCloneDir || defaults.defaultCloneDir, home),
        defaultInstanceId,
        instances,
        recentClones: Array.isArray(raw.recentClones) ? raw.recentClones.slice(0, 50) : [],
      };
    } catch {
      const defaults = createDefaultConfig(home);
      writeJsonAtomic(configPath, defaults);
      return defaults;
    }
  }

  function save(config) {
    writeJsonAtomic(configPath, config);
    return config;
  }

  function getInstance(instanceId) {
    const config = load();
    if (!instanceId) {
      return config.instances.find((i) => i.id === config.defaultInstanceId) || config.instances[0];
    }
    const found = config.instances.find((i) => i.id === instanceId);
    if (!found) {
      throw new Error(`未找到 GitLab 实例：${instanceId}`);
    }
    return found;
  }

  function upsertInstance(input) {
    const config = load();
    const existingIdx = input.id ? config.instances.findIndex((i) => i.id === input.id) : -1;
    const existing = existingIdx >= 0 ? config.instances[existingIdx] : null;
    const validated = validateInstanceInput(
      {
        ...input,
        builtIn: existing ? existing.builtIn : false,
      },
      { existingId: existing ? existing.id : '', home }
    );

    if (existingIdx >= 0) {
      config.instances[existingIdx] = validated;
    } else {
      // Ensure unique ID
      let candidateId = validated.id;
      let suffix = 2;
      while (config.instances.some((i) => i.id === candidateId)) {
        candidateId = `${validated.id.slice(0, 42)}-${suffix++}`;
      }
      validated.id = candidateId;
      config.instances.push(validated);
    }

    if (input.setAsDefault) {
      config.defaultInstanceId = validated.id;
    }
    save(config);
    return validated;
  }

  function deleteInstance(instanceId) {
    const config = load();
    const target = config.instances.find((i) => i.id === instanceId);
    if (!target) {
      throw new Error(`未找到 GitLab 实例：${instanceId}`);
    }
    if (config.instances.length <= 1) {
      throw new Error('至少需要保留一个 GitLab 实例。');
    }
    config.instances = config.instances.filter((i) => i.id !== instanceId);
    if (config.defaultInstanceId === instanceId) {
      config.defaultInstanceId = config.instances[0].id;
    }
    save(config);
    return target;
  }

  function updateSettings({ defaultCloneDir, defaultInstanceId } = {}) {
    const config = load();
    if (defaultCloneDir !== undefined) {
      const expanded = expandHomePath(defaultCloneDir, home);
      if (!expanded || !isAbsolute(expanded)) {
        throw new Error('默认克隆目录必须为绝对路径（支持 ~ 开头）。');
      }
      config.defaultCloneDir = expanded;
    }
    if (defaultInstanceId !== undefined) {
      if (!config.instances.some((i) => i.id === defaultInstanceId)) {
        throw new Error(`默认实例不存在：${defaultInstanceId}`);
      }
      config.defaultInstanceId = defaultInstanceId;
    }
    save(config);
    return config;
  }

  function recordClone({ instanceId, projectPath, localPath, protocol }) {
    const config = load();
    const resolvedLocal = resolve(localPath);
    const filtered = config.recentClones.filter((item) => item.localPath !== resolvedLocal);
    filtered.unshift({
      instanceId,
      projectPath,
      localPath: resolvedLocal,
      protocol,
      clonedAt: new Date().toISOString(),
    });
    config.recentClones = filtered.slice(0, 50);
    save(config);
    return config.recentClones[0];
  }

  return {
    configPath,
    load,
    save,
    getInstance,
    upsertInstance,
    deleteInstance,
    updateSettings,
    recordClone,
  };
}
