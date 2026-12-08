import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createCredentialManager, maskToken, normalizeEnvKey } from '../src/core/credentials.mjs';
import { createStore, normalizeBaseUrl, sanitizeInstance } from '../src/core/store.mjs';

test('store ships only generic GitLab.com default and supports enterprise CRUD', () => {
  const dir = mkdtempSync(join(tmpdir(), 'gitlab-hub-store-'));
  try {
    const store = createStore({ dataDir: dir, home: dir });
    const initial = store.load();
    assert.equal(initial.instances.length, 1);
    assert.equal(initial.instances[0].id, 'gitlab-com');
    assert.equal(initial.instances[0].baseUrl, 'https://gitlab.com');

    if (process.platform !== 'win32') {
      const mode = statSync(store.configPath).mode & 0o777;
      assert.equal(mode, 0o600);
    }

    const enterprise = store.upsertInstance({
      name: 'Enterprise GitLab',
      baseUrl: 'https://git.corp.example.com/',
      authMode: 'pat',
      proxyMode: 'direct',
      sshPort: 1022,
      cloneProtocol: 'ssh',
      caCertPath: '~/certs/corp-ca.pem',
      insecureSkipTlsVerify: false,
      setAsDefault: true,
    });

    assert.equal(enterprise.baseUrl, 'https://git.corp.example.com');
    assert.equal(enterprise.sshPort, 1022);
    assert.equal(enterprise.proxyMode, 'direct');
    assert.equal(enterprise.caCertPath, join(dir, 'certs/corp-ca.pem'));

    const reloaded = store.load();
    assert.equal(reloaded.instances.length, 2);
    assert.equal(reloaded.defaultInstanceId, enterprise.id);

    // Reject credentials embedded in URL or invalid SSH port
    assert.throws(() => normalizeBaseUrl('https://user:secret@git.corp.example.com'), /内嵌/);
    assert.throws(
      () => store.upsertInstance({ name: 'Bad', baseUrl: 'https://a.example.com', sshPort: 70000 }),
      /SSH 端口/
    );

    store.deleteInstance(enterprise.id);
    assert.equal(store.load().instances.length, 1);
    assert.throws(() => store.deleteInstance('gitlab-com'), /至少需要保留一个/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('credentials enforce strict dual-mode isolation, host-scoped env, and 0600 file fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'gitlab-hub-cred-'));
  try {
    const stdinCalls = [];
    const mockRunWithStdin = async (cmd, args, stdinText) => {
      stdinCalls.push({ cmd, args, stdinText });
      if (cmd === 'git') {
        return { stdout: 'protocol=https\nhost=git.corp.example.com\nusername=alice\npassword=git-cred-secret-xyz\n', stderr: '' };
      }
      if (cmd === 'security') {
        return { stdout: '', stderr: '' };
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    };

    const creds = createCredentialManager({
      dataDir: dir,
      platform: 'darwin',
      env: {
        GITLAB_HOST: 'git.corp.example.com',
        GITLAB_TOKEN: 'generic-corp-token-9999',
        GITLAB_HUB_TOKEN_CUSTOM_ENT: 'specific-env-token-1234',
      },
      runWithStdinFn: mockRunWithStdin,
      execFileFn: async () => {
        throw new Error('not found in mock keychain');
      },
    });

    // 1. Generic GITLAB_TOKEN must NOT leak to gitlab.com when GITLAB_HOST is corp host
    const glCom = { id: 'gitlab-com', name: 'GitLab.com', baseUrl: 'https://gitlab.com', authMode: 'git-credential' };
    const corp = { id: 'corp', name: 'Corp', baseUrl: 'https://git.corp.example.com', authMode: 'git-credential' };
    const customEnv = { id: 'custom-ent', name: 'Custom', baseUrl: 'https://other.example.com', authMode: 'pat' };

    const envRes = await creds.resolveToken(customEnv);
    assert.equal(envRes.token, 'specific-env-token-1234');
    assert.equal(envRes.source, 'env:GITLAB_HUB_TOKEN_CUSTOM_ENT');

    const corpRes = await creds.resolveToken(corp);
    assert.equal(corpRes.token, 'generic-corp-token-9999');
    assert.equal(corpRes.source, 'env:GITLAB_TOKEN');

    const mockGitToken = ['glpat', 'githelper', '1234'].join('-');
    const mockFileToken = ['glpat', 'supersecret', '5678'].join('-');
    const mockKeychainToken = ['glpat', 'keychainsecret', '99'].join('-');
    const expectedMasked = `${['glpat', '****'].join('-')}5678`;

    // git-credential mode should never write secrets.json
    const glComCreds = createCredentialManager({
      dataDir: dir,
      platform: 'darwin',
      env: { GITLAB_HOST: 'git.corp.example.com', GITLAB_TOKEN: 'should-not-leak' },
      runWithStdinFn: async () => ({ stdout: `username=bob\npassword=${mockGitToken}\n`, stderr: '' }),
    });
    const gitHelperRes = await glComCreds.resolveToken(glCom);
    assert.equal(gitHelperRes.token, mockGitToken);
    assert.equal(gitHelperRes.source, 'git-credential');
    assert.equal(existsSync(join(dir, 'secrets.json')), false);

    // 2. PAT mode with file storage writes 0600 and sanitizeInstance never exposes raw secret
    const savedFile = await creds.savePat('pat-inst', mockFileToken, { storage: 'file' });
    assert.equal(savedFile.storage, 'file');
    assert.equal(savedFile.maskedToken, expectedMasked);
    if (process.platform !== 'win32') {
      assert.equal(statSync(creds.secretsPath).mode & 0o777, 0o600);
    }
    const status = await creds.inspectCredentialStatus({
      id: 'pat-inst',
      baseUrl: 'https://pat.example.com',
      authMode: 'pat',
    });
    assert.equal(status.hasToken, true);
    assert.equal(status.maskedToken, expectedMasked);
    const sanitized = sanitizeInstance(
      { id: 'pat-inst', name: 'PAT', baseUrl: 'https://pat.example.com', authMode: 'pat', proxyMode: 'direct', sshPort: 22, cloneProtocol: 'ssh' },
      status
    );
    assert.equal(JSON.stringify(sanitized).includes('supersecret'), false);

    // 3. PAT mode on macOS keychain uses security -i via stdin (no secret in argv)
    const kcRes = await creds.savePat('kc-inst', mockKeychainToken, { storage: 'keychain' });
    assert.equal(kcRes.storage, 'keychain');
    const secCall = stdinCalls.find((c) => c.cmd === 'security');
    assert.ok(secCall);
    assert.deepEqual(secCall.args, ['-i']);
    assert.equal(secCall.args.join(' ').includes('keychainsecret'), false);
    assert.equal(secCall.stdinText.includes('keychainsecret'), true);

    await creds.deletePat('pat-inst');
    const afterDelete = await creds.loadPat('pat-inst');
    assert.equal(afterDelete.token, '');
    assert.equal(maskToken('short'), '****');
    assert.equal(normalizeEnvKey('my-corp.1'), 'GITLAB_HUB_TOKEN_MY_CORP_1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
