import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(__dirname, '..');
const BUILT_SERVER = join(ROOT, 'dist', 'mcp-server.mjs');

function createStdioClient(dataDir) {
  const child = spawn(process.execPath, [BUILT_SERVER, `--data-dir=${dataDir}`], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let buf = '';
  let nextId = 1;
  const pending = new Map();

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve: res } = pending.get(msg.id);
        pending.delete(msg.id);
        res(msg);
      }
    }
  });

  function request(method, params = {}) {
    const id = nextId++;
    return new Promise((resolvePromise, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`RPC timeout for ${method}`));
      }, 8000);
      pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolvePromise(msg);
        },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function notify(method, params = {}) {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  function close() {
    try { child.kill(); } catch {}
  }

  return { request, notify, close };
}

test('bundled dist/mcp-server.mjs passes MCP App handshake, dual entrypoints, visibility, and secret redaction', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'gitlab-hub-mcp-'));
  const client = createStdioClient(dataDir);
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    assert.equal(init.result.serverInfo.name, 'gitlab-hub');
    client.notify('notifications/initialized');

    const toolsRes = await client.request('tools/list');
    const tools = toolsRes.result.tools;
    assert.equal(tools.length, 18);

    // Verify dual entrypoints on gitlab_open_panel
    const openTool = tools.find((t) => t.name === 'gitlab_open_panel');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://gitlab-hub/app.html');
    const entryTypes = (openTool._meta?.['com.google.antigravity/ui']?.entrypoints || []).map((e) => e.type);
    assert.deepEqual(entryTypes, ['aux_pane', 'global']);

    // Verify all UI-only tools are strictly hidden from models
    const uiTools = tools.filter((t) => t.name.startsWith('gitlab_ui_'));
    assert.equal(uiTools.length, 6);
    for (const t of uiTools) {
      assert.deepEqual(t._meta?.ui?.visibility, ['app']);
    }

    // Verify ui:// resource MIME type & zero external scripts
    const resRead = await client.request('resources/read', { uri: 'ui://gitlab-hub/app.html' });
    const content = resRead.result.contents[0];
    assert.equal(content.mimeType, 'text/html;profile=mcp-app');
    assert.ok(content.text.includes('<!DOCTYPE html>'));
    assert.equal(/<script\s+src=/i.test(content.text), false);

    // Save enterprise instance with PAT (file storage in isolated temp dir) and verify raw token NEVER leaks
    const mockPat = ['glpat', 'topsecret', 'never-leak-9876'].join('-');
    const saveRes = await client.request('tools/call', {
      name: 'gitlab_ui_save_instance',
      arguments: {
        name: 'Enterprise Self-Hosted',
        baseUrl: 'https://git.company.internal',
        authMode: 'pat',
        tokenStorage: 'file',
        token: mockPat,
        proxyMode: 'direct',
        sshPort: 1022,
        cloneProtocol: 'ssh',
      },
    });
    assert.equal(saveRes.result.isError, undefined);
    assert.equal(JSON.stringify(saveRes.result).includes('never-leak-9876'), false);

    // Model-facing gitlab_list_instances & gitlab_open_panel ({}) must never leak raw token
    const listRes = await client.request('tools/call', { name: 'gitlab_list_instances', arguments: {} });
    assert.equal(listRes.result.structuredContent.instances.length, 2);
    assert.equal(JSON.stringify(listRes.result).includes('never-leak-9876'), false);

    const openCall = await client.request('tools/call', { name: 'gitlab_open_panel', arguments: {} });
    assert.equal(openCall.result.isError, undefined);
    assert.equal(openCall.result.structuredContent.instances.length, 2);
    assert.equal(JSON.stringify(openCall.result).includes('never-leak-9876'), false);

    // Path safety check on gitlab_ui_open_local_path
    const badPath = await client.request('tools/call', {
      name: 'gitlab_ui_open_local_path',
      arguments: { localPath: '/etc' },
    });
    assert.equal(badPath.result.isError, true);
  } finally {
    client.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
