import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import {
  buildCloneUrl,
  createMergeRequest,
  createProject,
  getMergeRequest,
  getPipelineJobs,
  listGroups,
  listMergeRequests,
  listPipelines,
  listProjects,
  retryOrTriggerPipeline,
  testConnection,
  trimLogTail,
} from '../src/core/gitlab-client.mjs';

function startMockGitLab() {
  const seenAuth = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const auth = req.headers.authorization || '';
    const priv = req.headers['private-token'] || '';
    seenAuth.push({ path: url.pathname, auth, priv });

    // Simulate legacy GitLab CE requiring PRIVATE-TOKEN on /api/v4/user when token === 'legacy-pat'
    if (url.pathname === '/api/v4/user' && auth === 'Bearer legacy-pat') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ message: '401 Unauthorized' }));
      return;
    }

    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (code, data) => {
        res.writeHead(code, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(data));
      };

      if (url.pathname === '/api/v4/user') {
        return json(200, { id: 7, username: 'alice', name: 'Alice', email: 'alice@example.com' });
      }
      if (url.pathname === '/api/v4/version') {
        return json(200, { version: '17.8.1', revision: 'abc1234' });
      }
      if (url.pathname === '/api/v4/projects' && req.method === 'GET') {
        return json(200, [
          {
            id: 42,
            name: 'demo-service',
            path: 'demo-service',
            path_with_namespace: 'team/demo-service',
            description: 'Demo repo',
            visibility: 'private',
            default_branch: 'main',
            web_url: 'http://127.0.0.1/team/demo-service',
            last_activity_at: '2026-12-08T00:00:00Z',
          },
        ]);
      }
      if (url.pathname === '/api/v4/projects' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        return json(201, {
          id: 99,
          name: parsed.name,
          path: parsed.path || parsed.name,
          path_with_namespace: `team/${parsed.path || parsed.name}`,
          visibility: parsed.visibility,
          default_branch: 'main',
          web_url: `http://127.0.0.1/team/${parsed.path || parsed.name}`,
        });
      }
      if (url.pathname === '/api/v4/groups') {
        return json(200, [{ id: 10, name: 'Team', full_path: 'team', visibility: 'private' }]);
      }
      if (url.pathname === '/api/v4/namespaces') {
        return json(200, [{ id: 1, name: 'Alice', full_path: 'alice', kind: 'user' }]);
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/merge_requests' && req.method === 'GET') {
        return json(200, [
          {
            iid: 5,
            title: 'Add healthcheck',
            state: 'opened',
            source_branch: 'feat/health',
            target_branch: 'main',
            author: { name: 'Alice' },
            web_url: 'http://127.0.0.1/team/demo-service/-/merge_requests/5',
          },
        ]);
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/merge_requests' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        return json(201, {
          iid: 6,
          title: parsed.title,
          state: 'opened',
          source_branch: parsed.source_branch,
          target_branch: parsed.target_branch,
          web_url: 'http://127.0.0.1/team/demo-service/-/merge_requests/6',
        });
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/merge_requests/5') {
        return json(200, {
          iid: 5,
          title: 'Add healthcheck',
          description: 'Adds /healthz',
          state: 'opened',
          source_branch: 'feat/health',
          target_branch: 'main',
          author: { name: 'Alice' },
          web_url: 'http://127.0.0.1/team/demo-service/-/merge_requests/5',
        });
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/merge_requests/5/changes') {
        return json(200, { changes: [{ old_path: 'a.js', new_path: 'a.js', diff: '+console.log(1);' }] });
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/merge_requests/5/notes') {
        return json(200, [
          { id: 1, system: true, body: 'changed title' },
          { id: 2, system: false, author: { name: 'Bob' }, body: 'Looks good' },
        ]);
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/pipelines') {
        return json(200, [{ id: 500, iid: 12, status: 'failed', ref: 'main', sha: '1234567890abcdef' }]);
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/pipelines/500/jobs') {
        return json(200, [
          { id: 801, name: 'test', stage: 'test', status: 'failed', failure_reason: 'script_failure' },
        ]);
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/jobs/801/trace') {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('\x1b[31mFAIL\x1b[0m tests/app.test.js\nAssertionError: expected 1 to equal 2\n');
        return;
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/pipelines/500/retry' && req.method === 'POST') {
        return json(201, { id: 500, status: 'pending', ref: 'main', web_url: 'http://127.0.0.1/p/500' });
      }
      if (url.pathname === '/api/v4/projects/team%2Fdemo-service/pipeline' && req.method === 'POST') {
        const parsed = JSON.parse(body || '{}');
        return json(201, { id: 501, status: 'created', ref: parsed.ref, web_url: 'http://127.0.0.1/p/501' });
      }
      json(404, { message: `Not found: ${url.pathname}` });
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        seenAuth,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

test('buildCloneUrl handles standard SSH, custom SSH port, and HTTPS cleanly', () => {
  const std = { baseUrl: 'https://gitlab.com', sshPort: 22, cloneProtocol: 'ssh' };
  const ent = { baseUrl: 'https://git.corp.example.com', sshPort: 1022, cloneProtocol: 'ssh' };
  const proj = { path_with_namespace: 'org/service-a' };

  assert.equal(buildCloneUrl(std, proj, 'ssh'), 'git@gitlab.com:org/service-a.git');
  assert.equal(buildCloneUrl(ent, proj, 'ssh'), 'ssh://git@git.corp.example.com:1022/org/service-a.git');
  assert.equal(buildCloneUrl(ent, proj, 'https'), 'https://git.corp.example.com/org/service-a.git');
});

test('GitLab REST client covers test, projects, groups, create, MR, pipelines, and legacy PRIVATE-TOKEN fallback', async () => {
  const mock = await startMockGitLab();
  try {
    const inst = {
      id: 'mock',
      name: 'Mock',
      baseUrl: mock.baseUrl,
      proxyMode: 'direct',
      sshPort: 1022,
      cloneProtocol: 'ssh',
      caCertPath: '',
      insecureSkipTlsVerify: false,
    };

    // Legacy CE fallback from Bearer -> PRIVATE-TOKEN
    const conn = await testConnection(inst, 'legacy-pat');
    assert.equal(conn.ok, true);
    assert.equal(conn.user.username, 'alice');
    assert.equal(conn.version, '17.8.1');
    assert.ok(mock.seenAuth.some((h) => h.path === '/api/v4/user' && h.priv === 'legacy-pat'));

    const projects = await listProjects(inst, 'ok-token', { search: 'demo' });
    assert.equal(projects.length, 1);
    assert.equal(projects[0].sshUrl, 'ssh://git@127.0.0.1:1022/team/demo-service.git');

    const groups = await listGroups(inst, 'ok-token');
    assert.equal(groups.length, 2);
    assert.equal(groups[0].kind, 'user');
    assert.equal(groups[1].kind, 'group');

    const created = await createProject(inst, 'ok-token', { name: 'new-app', visibility: 'private' });
    assert.equal(created.pathWithNamespace, 'team/new-app');

    const mrs = await listMergeRequests(inst, 'ok-token', 'team/demo-service');
    assert.equal(mrs.length, 1);
    assert.equal(mrs[0].iid, 5);

    const mrDetail = await getMergeRequest(inst, 'ok-token', 'team/demo-service', 5);
    assert.equal(mrDetail.changes.length, 1);
    assert.equal(mrDetail.discussions.length, 1);
    assert.equal(mrDetail.discussions[0].body, 'Looks good');

    const newMr = await createMergeRequest(inst, 'ok-token', 'team/demo-service', {
      sourceBranch: 'feat/x',
      targetBranch: 'main',
      title: 'My MR',
      draft: true,
    });
    assert.equal(newMr.title, 'Draft: My MR');

    const pls = await listPipelines(inst, 'ok-token', 'team/demo-service');
    assert.equal(pls[0].id, 500);

    const jobs = await getPipelineJobs(inst, 'ok-token', 'team/demo-service', 500);
    assert.equal(jobs[0].status, 'failed');
    assert.equal(jobs[0].traceTail.includes('\x1b['), false);
    assert.equal(jobs[0].traceTail.includes('AssertionError'), true);

    const retried = await retryOrTriggerPipeline(inst, 'ok-token', 'team/demo-service', {
      action: 'retry',
      pipelineId: 500,
    });
    assert.equal(retried.status, 'pending');

    const triggered = await retryOrTriggerPipeline(inst, 'ok-token', 'team/demo-service', {
      action: 'trigger',
      ref: 'main',
    });
    assert.equal(triggered.id, 501);

    // Log tail trimmer enforces max lines & byte cap
    const longLog = Array.from({ length: 200 }, (_, i) => `line-${i}`).join('\n');
    const trimmed = trimLogTail(longLog, { maxLines: 10, maxBytes: 4096 });
    assert.equal(trimmed.split('\n').length, 10);
    assert.equal(trimmed.includes('line-199'), true);
  } finally {
    await mock.close();
  }
});
