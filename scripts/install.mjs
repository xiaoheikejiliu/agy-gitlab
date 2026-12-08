#!/usr/bin/env node
import { spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = resolve(__dirname, '..');
const PLUGIN_DIR_NAME = 'gitlab-hub';
const DEFAULT_TARGET = join(homedir(), '.gemini', 'config', 'plugins', PLUGIN_DIR_NAME);

const RUNTIME_FILES = [
  'plugin.json',
  'mcp_config.json',
  'README.md',
  'assets/logo.svg',
  'dist/mcp-server.mjs',
  'dist/app.html',
  'scripts/install.mjs',
  'skills',
];

function parseArgs(argv) {
  const args = argv.slice(2);
  let cmd = 'install';
  let target = DEFAULT_TARGET;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (['install', 'uninstall', 'doctor', 'status', '-h', '--help'].includes(a)) {
      cmd = a;
    } else if (a === '--target' && args[i + 1]) {
      target = resolve(args[++i]);
    } else if (a.startsWith('--target=')) {
      target = resolve(a.slice('--target='.length));
    }
  }
  return { cmd, target };
}

function checkNodeVersion() {
  const major = Number(process.versions.node.split('.')[0]);
  return { ok: major >= 20, version: process.versions.node };
}

function checkBinary(name, args = ['--version']) {
  const res = spawnSync(name, args, { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) return { ok: false, version: '' };
  return { ok: true, version: String(res.stdout || '').split(/\r?\n/)[0].trim() };
}

async function smokeTestMcpServer(serverPath) {
  const scratchData = join(tmpdir(), `gitlab-hub-doctor-${Date.now()}`);
  mkdirSync(scratchData, { recursive: true });
  return new Promise((resolvePromise) => {
    const child = spawn(process.execPath, [serverPath, `--data-dir=${scratchData}`], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdoutBuf = '';
    const responses = new Map();
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      rmSync(scratchData, { recursive: true, force: true });
      resolvePromise({ ok: false, error: 'MCP handshake timed out' });
    }, 8000);

    const send = (msg) => {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    };

    const finish = (result) => {
      clearTimeout(timer);
      try { child.kill(); } catch {}
      rmSync(scratchData, { recursive: true, force: true });
      resolvePromise(result);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuf += chunk;
      let idx;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx).trim();
        stdoutBuf = stdoutBuf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id !== undefined) responses.set(msg.id, msg);
        } catch {}
      }
      if (responses.has(1) && !responses.has('sent-2')) {
        responses.set('sent-2', true);
        send({ jsonrpc: '2.0', method: 'notifications/initialized' });
        send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
        send({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'ui://gitlab-hub/app.html' } });
      }
      if (responses.has(2) && responses.has(3)) {
        const tools = responses.get(2)?.result?.tools || [];
        const contents = responses.get(3)?.result?.contents || [];
        const openTool = tools.find((t) => t.name === 'gitlab_open_panel');
        const entrypoints = openTool?._meta?.['com.google.antigravity/ui']?.entrypoints || [];
        const htmlContent = contents[0]?.text || '';
        const mimeType = contents[0]?.mimeType || '';
        finish({
          ok: tools.length > 0 && mimeType === 'text/html;profile=mcp-app' && htmlContent.length > 100,
          toolCount: tools.length,
          entrypoints: entrypoints.map((e) => e.type),
          mimeType,
          htmlBytes: Buffer.byteLength(htmlContent, 'utf8'),
        });
      }
    });

    child.on('error', (err) => finish({ ok: false, error: err.message }));
    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'gitlab-hub-doctor', version: '0.1.0' },
      },
    });
  });
}

async function runDoctor(target) {
  const nodeCheck = checkNodeVersion();
  const gitCheck = checkBinary('git');
  const curlCheck = checkBinary('curl');
  const agyCheck = checkBinary('agy', ['--version']);
  const manifestPath = join(target, 'plugin.json');
  const serverPath = join(target, 'dist', 'mcp-server.mjs');
  const htmlPath = join(target, 'dist', 'app.html');

  const manifest = existsSync(manifestPath) ? JSON.parse(readFileSync(manifestPath, 'utf8')) : null;
  const serverExists = existsSync(serverPath);
  const htmlExists = existsSync(htmlPath);
  const smoke = serverExists ? await smokeTestMcpServer(serverPath) : { ok: false, error: 'dist/mcp-server.mjs missing' };

  let validateStatus = 'SKIPPED (agy CLI not found)';
  let validateOk = true;
  if (agyCheck.ok && existsSync(target)) {
    const val = spawnSync('agy', ['plugin', 'validate', '--strict', target], {
      encoding: 'utf8',
      timeout: 10000,
    });
    validateOk = val.status === 0;
    validateStatus = validateOk
      ? 'PASSED (--strict)'
      : `FAILED: ${(val.stderr || val.stdout || '').trim()}`;
  }

  console.log('gitlab-hub health check:');
  console.log(`  - Plugin path : ${target}`);
  console.log(`  - Version     : ${manifest ? `v${manifest.version}` : 'NOT INSTALLED'}`);
  console.log(`  - Node.js     : v${nodeCheck.version} (${nodeCheck.ok ? 'OK' : 'REQUIRES >=20'})`);
  console.log(`  - git         : ${gitCheck.ok ? gitCheck.version : 'NOT FOUND'}`);
  console.log(`  - curl        : ${curlCheck.ok ? curlCheck.version : 'NOT FOUND (Node HTTPS fallback active)'}`);
  console.log(`  - dist/app    : ${htmlExists ? `OK (${(statSync(htmlPath).size / 1024).toFixed(1)} KB)` : 'MISSING'}`);
  console.log(
    `  - MCP server  : ${
      smoke.ok
        ? `OK (${smoke.toolCount} tools, entrypoints: ${smoke.entrypoints.join(', ')}, MIME: ${smoke.mimeType})`
        : `FAILED (${smoke.error || 'invalid response'})`
    }`
  );
  console.log(`  - agy validate: ${validateStatus}`);

  if (!nodeCheck.ok || !gitCheck.ok || !serverExists || !htmlExists || !smoke.ok || !validateOk) {
    process.exitCode = 1;
  }
}

async function runInstall(target) {
  const serverSrc = join(SOURCE_ROOT, 'dist', 'mcp-server.mjs');
  const htmlSrc = join(SOURCE_ROOT, 'dist', 'app.html');
  if (!existsSync(serverSrc) || !existsSync(htmlSrc)) {
    throw new Error('缺少构建产物 dist/mcp-server.mjs 或 dist/app.html，请先运行 npm run build。');
  }

  mkdirSync(target, { recursive: true });
  for (const rel of RUNTIME_FILES) {
    const src = join(SOURCE_ROOT, rel);
    const dest = join(target, rel);
    if (!existsSync(src)) continue;
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(src, dest, { recursive: true, force: true });
  }
  console.log(`Installed gitlab-hub to ${target}`);
  await runDoctor(target);
  console.log('\nNext steps:');
  console.log('  - Antigravity Desktop / IDE: Open Customizations -> Installed and ensure "GitLab Hub" is enabled.');
  console.log('  - You will see "GitLab" in both the left global sidebar and the right side pane "+" menu.');
}

function runUninstall(target) {
  if (!existsSync(target)) {
    console.log(`gitlab-hub is not installed at ${target}`);
    return;
  }
  rmSync(target, { recursive: true, force: true });
  console.log(`Removed gitlab-hub from ${target}`);
  console.log('Note: User configuration under ~/.gemini/antigravity/plugin_data/gitlab-hub was preserved.');
}

const { cmd, target } = parseArgs(process.argv);
if (cmd === '-h' || cmd === '--help') {
  console.log('Usage: node scripts/install.mjs [install|doctor|status|uninstall] [--target <dir>]');
  process.exit(0);
}
if (cmd === 'install') {
  await runInstall(target);
} else if (cmd === 'doctor' || cmd === 'status') {
  await runDoctor(target);
} else if (cmd === 'uninstall') {
  runUninstall(target);
}
