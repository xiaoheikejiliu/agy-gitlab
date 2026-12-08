import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { cloneProject } from '../src/core/gitlab-client.mjs';

test('cloneProject clones cleanly, blocks traversal/non-empty dirs, and leaves zero tokens in .git/config', async () => {
  const work = mkdtempSync(join(tmpdir(), 'gitlab-hub-clone-'));
  try {
    const bareRepo = join(work, 'origin.git');
    const seedRepo = join(work, 'seed');
    const cloneParent = join(work, 'clones');
    mkdirSync(cloneParent, { recursive: true });

    execFileSync('git', ['init', '--bare', bareRepo], { stdio: 'ignore' });
    execFileSync('git', ['clone', bareRepo, seedRepo], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedRepo, 'config', 'user.email', 'test@example.com'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedRepo, 'config', 'user.name', 'Test'], { stdio: 'ignore' });
    writeFileSync(join(seedRepo, 'README.md'), '# hello\n', 'utf8');
    execFileSync('git', ['-C', seedRepo, 'add', '.'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedRepo, 'commit', '-m', 'init'], { stdio: 'ignore' });
    execFileSync('git', ['-C', seedRepo, 'push', 'origin', 'HEAD'], { stdio: 'ignore' });

    const inst = {
      id: 'local-test',
      baseUrl: 'https://git.example.com',
      authMode: 'pat',
      proxyMode: 'direct',
      cloneProtocol: 'https',
      caCertPath: '',
      insecureSkipTlsVerify: false,
    };

    const mockToken = ['glpat', 'do-not-write', 'disk'].join('-');
    const res = await cloneProject({
      instance: inst,
      token: mockToken,
      cloneUrl: bareRepo,
      targetParentDir: cloneParent,
      folderName: 'cloned-repo',
      protocol: 'https',
    });

    assert.equal(existsSync(join(res.localPath, 'README.md')), true);
    const gitConfig = readFileSync(join(res.localPath, '.git', 'config'), 'utf8');
    assert.equal(gitConfig.includes(mockToken), false);

    // Ensure no leaked askpass scripts remain in tmpdir
    const leaked = readdirSync(tmpdir()).filter((f) => f.startsWith('agy-gl-askpass-'));
    assert.equal(leaked.length, 0);

    // Non-empty directory must be rejected
    await assert.rejects(
      () =>
        cloneProject({
          instance: inst,
          cloneUrl: bareRepo,
          targetParentDir: cloneParent,
          folderName: 'cloned-repo',
        }),
      /已存在且非空/
    );

    // Traversal and flag-like folder names must be rejected
    await assert.rejects(
      () => cloneProject({ instance: inst, cloneUrl: bareRepo, targetParentDir: cloneParent, folderName: '../escape' }),
      /非法/
    );
    await assert.rejects(
      () => cloneProject({ instance: inst, cloneUrl: bareRepo, targetParentDir: cloneParent, folderName: '-bad' }),
      /不能以 - 开头/
    );
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
});
