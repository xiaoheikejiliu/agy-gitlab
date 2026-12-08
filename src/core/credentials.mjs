import { execFile } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const KEYCHAIN_SERVICE = 'agy-gitlab-hub';

export function normalizeEnvKey(instanceId) {
  const clean = String(instanceId || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return clean ? `GITLAB_HUB_TOKEN_${clean}` : '';
}

export function maskToken(token) {
  const clean = String(token || '').trim();
  if (!clean) return '';
  if (clean.length <= 8) return '****';
  if (clean.startsWith('glpat-') && clean.length > 12) {
    return `glpat-****${clean.slice(-4)}`;
  }
  return `${clean.slice(0, 3)}****${clean.slice(-4)}`;
}

function assertSafeSecret(secret) {
  if (typeof secret !== 'string' || !secret.trim()) {
    throw new Error('Token cannot be empty.');
  }
  if (/[\r\n\0]/.test(secret)) {
    throw new Error('Token cannot contain newline or NUL characters.');
  }
  return secret.trim();
}

function escapeSecurityArg(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function runWithStdin(cmd, args, stdinText, { timeout = 8000, env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(
      cmd,
      args,
      { encoding: 'utf8', timeout, env, maxBuffer: 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout;
          error.stderr = stderr;
          reject(error);
          return;
        }
        resolve({ stdout: stdout || '', stderr: stderr || '' });
      }
    );
    if (child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(stdinText);
    }
  });
}

function readSecretsFile(secretsPath) {
  if (!existsSync(secretsPath)) return {};
  try {
    const parsed = JSON.parse(readFileSync(secretsPath, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Ignore corrupted file; caller treats as empty.
  }
  return {};
}

function writeSecretsFileAtomic(secretsPath, secretsObj) {
  const dir = dirname(secretsPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmpPath = join(dir, `.secrets-${randomUUID()}.tmp`);
  try {
    writeFileSync(tmpPath, `${JSON.stringify(secretsObj, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
    try {
      chmodSync(tmpPath, 0o600);
    } catch {
      // Best effort on non-POSIX filesystems.
    }
    renameSync(tmpPath, secretsPath);
  } finally {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
  }
}

export function parseGitCredentialOutput(stdout) {
  const result = {};
  for (const line of String(stdout || '').split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    const val = line.slice(idx + 1).trim();
    if (key) result[key] = val;
  }
  return result;
}

export function createCredentialManager({
  dataDir,
  platform = process.platform,
  env = process.env,
  runWithStdinFn = runWithStdin,
  execFileFn = execFileAsync,
} = {}) {
  const secretsPath = join(dataDir, 'secrets.json');

  async function saveToKeychain(instanceId, token) {
    if (platform === 'darwin') {
      const cmdLine = [
        'add-generic-password',
        '-U',
        '-s',
        escapeSecurityArg(KEYCHAIN_SERVICE),
        '-a',
        escapeSecurityArg(instanceId),
        '-w',
        escapeSecurityArg(token),
      ].join(' ');
      await runWithStdinFn('security', ['-i'], `${cmdLine}\n`, { timeout: 8000, env });
      return 'keychain';
    }
    if (platform === 'linux') {
      await runWithStdinFn(
        'secret-tool',
        [
          'store',
          `--label=Antigravity GitLab Hub (${instanceId})`,
          'service',
          KEYCHAIN_SERVICE,
          'account',
          instanceId,
        ],
        `${token}\n`,
        { timeout: 8000, env }
      );
      return 'keychain';
    }
    throw new Error('OS keychain helper is not configured for this platform.');
  }

  async function readFromKeychain(instanceId) {
    if (platform === 'darwin') {
      try {
        const { stdout } = await execFileFn(
          'security',
          ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', instanceId, '-w'],
          { encoding: 'utf8', timeout: 6000, env }
        );
        const token = String(stdout || '').trim();
        return token || '';
      } catch {
        return '';
      }
    }
    if (platform === 'linux') {
      try {
        const { stdout } = await execFileFn(
          'secret-tool',
          ['lookup', 'service', KEYCHAIN_SERVICE, 'account', instanceId],
          { encoding: 'utf8', timeout: 6000, env }
        );
        const token = String(stdout || '').trim();
        return token || '';
      } catch {
        return '';
      }
    }
    return '';
  }

  async function deleteFromKeychain(instanceId) {
    if (platform === 'darwin') {
      try {
        await execFileFn(
          'security',
          ['delete-generic-password', '-s', KEYCHAIN_SERVICE, '-a', instanceId],
          { encoding: 'utf8', timeout: 6000, env }
        );
      } catch {
        // Ignore if entry does not exist.
      }
    } else if (platform === 'linux') {
      try {
        await execFileFn(
          'secret-tool',
          ['clear', 'service', KEYCHAIN_SERVICE, 'account', instanceId],
          { encoding: 'utf8', timeout: 6000, env }
        );
      } catch {
        // Ignore if entry does not exist.
      }
    }
  }

  async function savePat(instanceId, rawToken, { storage = 'auto' } = {}) {
    const token = assertSafeSecret(rawToken);
    if (storage === 'keychain' || storage === 'auto') {
      try {
        await saveToKeychain(instanceId, token);
        // Remove stale file copy when keychain succeeds.
        const current = readSecretsFile(secretsPath);
        if (Object.prototype.hasOwnProperty.call(current, instanceId)) {
          delete current[instanceId];
          writeSecretsFileAtomic(secretsPath, current);
        }
        return { storage: 'keychain', maskedToken: maskToken(token) };
      } catch (err) {
        if (storage === 'keychain') {
          throw new Error(`系统钥匙串写入失败：${err.message}`);
        }
      }
    }
    const current = readSecretsFile(secretsPath);
    current[instanceId] = token;
    writeSecretsFileAtomic(secretsPath, current);
    return { storage: 'file', maskedToken: maskToken(token) };
  }

  async function loadPat(instanceId) {
    const keychainToken = await readFromKeychain(instanceId);
    if (keychainToken) {
      return { token: keychainToken, storage: 'keychain' };
    }
    const current = readSecretsFile(secretsPath);
    const fileToken = typeof current[instanceId] === 'string' ? current[instanceId].trim() : '';
    if (fileToken) {
      return { token: fileToken, storage: 'file' };
    }
    return { token: '', storage: 'none' };
  }

  async function deletePat(instanceId) {
    await deleteFromKeychain(instanceId);
    const current = readSecretsFile(secretsPath);
    if (Object.prototype.hasOwnProperty.call(current, instanceId)) {
      delete current[instanceId];
      writeSecretsFileAtomic(secretsPath, current);
    }
  }

  async function readGitCredential(baseUrl) {
    let parsed;
    try {
      parsed = new URL(baseUrl);
    } catch {
      return { username: '', token: '' };
    }
    const protocol = parsed.protocol.replace(/:$/, '');
    const host = parsed.host;
    const input = `protocol=${protocol}\nhost=${host}\n\n`;
    try {
      const { stdout } = await runWithStdinFn('git', ['credential', 'fill'], input, {
        timeout: 6000,
        env: { ...env, GIT_TERMINAL_PROMPT: '0' },
      });
      const kv = parseGitCredentialOutput(stdout);
      return {
        username: kv.username || '',
        token: kv.password || '',
      };
    } catch {
      return { username: '', token: '' };
    }
  }

  function readEnvToken(instance) {
    const specificKey = normalizeEnvKey(instance.id);
    if (specificKey && typeof env[specificKey] === 'string' && env[specificKey].trim()) {
      return { token: env[specificKey].trim(), envVar: specificKey };
    }
    // Only honor generic GITLAB_TOKEN when GITLAB_HOST explicitly matches this instance's host
    // so an enterprise token is never accidentally sent to gitlab.com or another host.
    const genericHost = String(env.GITLAB_HOST || '').trim();
    const genericToken = String(env.GITLAB_TOKEN || env.GITLAB_PRIVATE_TOKEN || '').trim();
    if (genericHost && genericToken) {
      try {
        const instanceHost = new URL(instance.baseUrl).host.toLowerCase();
        const normalizedGenericHost = genericHost.includes('://')
          ? new URL(genericHost).host.toLowerCase()
          : genericHost.replace(/\/.*$/, '').toLowerCase();
        if (instanceHost === normalizedGenericHost) {
          return {
            token: genericToken,
            envVar: env.GITLAB_TOKEN ? 'GITLAB_TOKEN' : 'GITLAB_PRIVATE_TOKEN',
          };
        }
      } catch {
        // Ignore invalid URL.
      }
    }
    return { token: '', envVar: '' };
  }

  async function resolveToken(instance) {
    const fromEnv = readEnvToken(instance);
    if (fromEnv.token) {
      return {
        token: fromEnv.token,
        source: `env:${fromEnv.envVar}`,
        storage: 'env',
        username: '',
      };
    }
    if (instance.authMode === 'pat') {
      const pat = await loadPat(instance.id);
      if (pat.token) {
        return {
          token: pat.token,
          source: pat.storage === 'keychain' ? 'keychain' : 'file',
          storage: pat.storage,
          username: 'oauth2',
        };
      }
      return { token: '', source: 'none', storage: 'none', username: '' };
    }
    // authMode === 'git-credential' (zero token stored on disk by plugin)
    const gitCred = await readGitCredential(instance.baseUrl);
    if (gitCred.token) {
      return {
        token: gitCred.token,
        source: 'git-credential',
        storage: 'git-credential',
        username: gitCred.username || 'oauth2',
      };
    }
    return { token: '', source: 'none', storage: 'none', username: '' };
  }

  async function inspectCredentialStatus(instance) {
    const resolved = await resolveToken(instance);
    return {
      hasToken: Boolean(resolved.token),
      source: resolved.source,
      storage: resolved.storage,
      maskedToken: maskToken(resolved.token),
      envVarName: normalizeEnvKey(instance.id),
    };
  }

  return {
    secretsPath,
    savePat,
    loadPat,
    deletePat,
    readGitCredential,
    resolveToken,
    inspectCredentialStatus,
  };
}
