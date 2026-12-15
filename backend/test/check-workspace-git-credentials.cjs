#!/usr/bin/env node
/*
 * T-541: the Git token must not travel inside the clone URL (git stored it as
 * the `origin` URL in the workspace's `.git/config`). The backend resolves
 * credentials separately; since T-545 they go only to the git service, never
 * to the sidecar, and the URL the sidecar sees is always the plain one.
 *
 * Runs against dist/ — `npm run build` first.
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const DIST = path.resolve(__dirname, '..', 'dist');
const SRC = path.resolve(__dirname, '..', 'src');
const load = (rel) => require(path.join(DIST, rel));

let failures = 0, total = 0;
async function t(label, fn) {
  total += 1;
  try { await fn(); console.log(`✓ ${label}`); }
  catch (err) { failures += 1; console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`); }
}

async function main() {
  const { WorkspaceGitTokensService } = load('workspaces/workspace-git-tokens.service.js');
  const { WorkspaceClient } = load('workspaces/workspace-client.service.js');

  const repos = [
    { _id: 'r-gh', provider: 'github', tokenSecretId: 's-gh' },
    { _id: 'r-gl', provider: 'gitlab', baseUrl: 'https://git.corp.example', tokenSecretId: 's-gl' },
  ];
  const tokens = { 's-gh': 'ghp_TOKEN/with+chars', 's-gl': 'glpat-TOKEN' };
  const projects = { findById: () => Promise.resolve({ gitRepositories: repos }) };
  const secrets = { findValueForOwner: (id) => Promise.resolve(tokens[id] ?? null) };
  const svc = new WorkspaceGitTokensService(projects, secrets);
  const ws = { _id: 'w1', projectId: 'p1', location: 'container' };

  await t('the URL-embedding builder is gone', () => {
    assert.equal(typeof svc.buildAuthenticatedCloneUrl, 'undefined');
  });

  await t('GitHub: x-access-token + raw token, not URL-encoded', async () => {
    assert.deepEqual(await svc.resolveCloneAuth(ws, 'https://github.com/o/r.git'), { username: 'x-access-token', password: 'ghp_TOKEN/with+chars' });
  });

  await t('GitLab (self-hosted host match): oauth2', async () => {
    assert.deepEqual(await svc.resolveCloneAuth(ws, 'https://git.corp.example/g/r.git'), { username: 'oauth2', password: 'glpat-TOKEN' });
  });

  await t('explicit gitRepoId pin wins over host match', async () => {
    assert.deepEqual(await svc.resolveCloneAuth({ ...ws, gitRepoId: 'r-gl' }, 'https://github.com/o/r.git'), { username: 'oauth2', password: 'glpat-TOKEN' });
  });

  await t('URL that already carries userinfo / non-http / garbage: no auth', async () => {
    assert.equal(await svc.resolveCloneAuth(ws, 'https://u:p@github.com/o/r.git'), null);
    assert.equal(await svc.resolveCloneAuth(ws, 'ssh://github.com/o/r.git'), null);
    assert.equal(await svc.resolveCloneAuth(ws, 'http://github.com/o/r.git'), null, 'token over plain http');
    assert.equal(await svc.resolveCloneAuth(ws, 'not a url'), null);
  });

  await t('no token configured: no auth', async () => {
    const empty = new WorkspaceGitTokensService({ findById: () => Promise.resolve({ gitRepositories: [] }) }, secrets);
    assert.equal(await empty.resolveCloneAuth(ws, 'https://github.com/o/r.git'), null);
  });

  await t('ssh workspace is refused', async () => {
    await assert.rejects(svc.resolveCloneAuth({ ...ws, location: 'ssh' }, 'https://github.com/o/r.git'), (e) => e.getStatus() === 409);
  });

  await t('pull auth: only for the exact configured host, over https, host attached', async () => {
    assert.deepEqual(await svc.resolvePullAuth(ws, 'https://github.com/o/r.git'), { username: 'x-access-token', password: 'ghp_TOKEN/with+chars', host: 'github.com' });
    assert.deepEqual(await svc.resolvePullAuth(ws, 'https://git.corp.example/g/r.git'), { username: 'oauth2', password: 'glpat-TOKEN', host: 'git.corp.example' });
    // origin is workspace-writable: no provider fallback, no pin across hosts.
    assert.equal(await svc.resolvePullAuth(ws, 'https://evil.example/o/r.git'), null);
    assert.equal(await svc.resolvePullAuth({ ...ws, gitRepoId: 'r-gl' }, 'https://evil.example/o/r.git'), null);
    assert.deepEqual(await svc.resolvePullAuth({ ...ws, gitRepoId: 'r-gl' }, 'https://github.com/o/r.git'), { username: 'x-access-token', password: 'ghp_TOKEN/with+chars', host: 'github.com' });
    assert.equal(await svc.resolvePullAuth(ws, 'http://github.com/o/r.git'), null);
    assert.equal(await svc.resolvePullAuth(ws, 'https://u:p@github.com/o/r.git'), null);
    assert.equal(await svc.resolvePullAuth(ws, null), null);
    await assert.rejects(svc.resolvePullAuth({ ...ws, location: 'ssh' }, 'https://github.com/o/r.git'), (e) => e.getStatus() === 409);
  });

  // A client whose two HTTP legs are recorded: `post` = sidecar, `postGit` = git service.
  const recordingClient = (gitReplies = {}, sidecarReplies = {}) => {
    const calls = [];
    const client = Object.create(WorkspaceClient.prototype);
    client.cloneTimeoutMs = 1;
    client.logger = { warn: () => {} };
    client.post = (endpoint, body) => {
      calls.push({ to: 'sidecar', endpoint, body });
      const reply = sidecarReplies[endpoint];
      return reply instanceof Error ? Promise.reject(reply) : Promise.resolve(reply ?? { ok: true, stdout: 'S', stderr: '' });
    };
    client.postGit = (endpoint, body) => {
      calls.push({ to: 'git', endpoint, body });
      return Promise.resolve(gitReplies[endpoint] ?? { ok: true, stageId: 'dg-stage-' + 'a'.repeat(24), sha: 'b'.repeat(40), stdout: 'G', stderr: '' });
    };
    return { client, calls };
  };
  const sidecarCalls = (calls) => calls.filter((c) => c.to === 'sidecar');
  const STAGE = 'dg-stage-' + 'a'.repeat(24);

  await t('T-545 clone with auth: token only to the git service, sidecar gets the stage, stage deleted', async () => {
    const { client, calls } = recordingClient();
    const r = await client.clone('w1', 'https://github.com/o/r.git', 'main', { username: 'x-access-token', password: 'tok' });
    assert.deepEqual(calls, [
      { to: 'git', endpoint: '/stage/clone', body: { url: 'https://github.com/o/r.git', branch: 'main', auth: { username: 'x-access-token', password: 'tok' } } },
      { to: 'sidecar', endpoint: '/clone', body: { workspaceId: 'w1', repoUrl: 'https://github.com/o/r.git', branch: 'main', stageId: STAGE } },
      { to: 'git', endpoint: '/stage/delete', body: { stageId: STAGE } },
    ]);
    assert.equal(r.stdout, 'GS');
  });

  await t('T-545 clone: userinfo in the URL is split off and wins; the sidecar never sees it', async () => {
    const { client, calls } = recordingClient();
    await client.clone('w1', 'https://oauth2:p%40ss@git.corp.example/g/r.git', undefined, { username: 'x', password: 'other' });
    assert.deepEqual(calls[0].body.auth, { username: 'oauth2', password: 'p@ss' });
    assert.equal(calls[0].body.url, 'https://git.corp.example/g/r.git');
    assert.ok(!JSON.stringify(sidecarCalls(calls)).includes('p@ss') && !JSON.stringify(sidecarCalls(calls)).includes('p%40ss'));
  });

  await t('T-545 clone without credential: sidecar only, no git service', async () => {
    const { client, calls } = recordingClient();
    await client.clone('w1', 'https://github.com/o/public.git');
    assert.deepEqual(calls, [{ to: 'sidecar', endpoint: '/clone', body: { workspaceId: 'w1', repoUrl: 'https://github.com/o/public.git', branch: undefined } }]);
  });

  await t('T-545 clone: a failing take-over still deletes the stage', async () => {
    const { client, calls } = recordingClient({}, { '/clone': new Error('sidecar 409') });
    await assert.rejects(client.clone('w1', 'https://github.com/o/r.git', undefined, { username: 'u', password: 'tok' }), /sidecar 409/);
    assert.deepEqual(calls.at(-1), { to: 'git', endpoint: '/stage/delete', body: { stageId: STAGE } });
  });

  await t('T-545 pull with auth: origin target -> git service fetch -> sidecar takes over -> delete', async () => {
    const head = 'c'.repeat(40);
    const { client, calls } = recordingClient({}, {
      '/origin': { url: 'https://github.com/o/r.git', pull: { mergeRef: 'refs/heads/main', head } },
    });
    const auth = { username: 'x-access-token', password: 'tok', host: 'github.com' };
    await client.pull('w1', auth);
    assert.deepEqual(calls, [
      { to: 'sidecar', endpoint: '/origin', body: { workspaceId: 'w1' } },
      { to: 'git', endpoint: '/stage/fetch', body: { workspaceId: 'w1', url: 'https://github.com/o/r.git', mergeRef: 'refs/heads/main', head, auth } },
      { to: 'sidecar', endpoint: '/pull', body: { workspaceId: 'w1', stageId: STAGE, sha: 'b'.repeat(40) } },
      { to: 'git', endpoint: '/stage/delete', body: { stageId: STAGE } },
    ]);
    assert.ok(!JSON.stringify(sidecarCalls(calls)).includes('tok'), 'token reached the sidecar');
  });

  await t('T-545 pull: a workspace that cannot be fast-forwarded -> 409, git service not called', async () => {
    const { client, calls } = recordingClient({}, { '/origin': { url: 'https://github.com/o/r.git', pull: { error: 'workspace is not on a branch' } } });
    await assert.rejects(client.pull('w1', { username: 'u', password: 'tok', host: 'github.com' }), (e) => e.getStatus() === 409);
    assert.ok(!calls.some((c) => c.to === 'git'));
  });

  await t('T-545 pull without auth: sidecar only', async () => {
    const { client, calls } = recordingClient();
    await client.pull('w1', null);
    assert.deepEqual(calls, [{ to: 'sidecar', endpoint: '/pull', body: { workspaceId: 'w1' } }]);
  });

  await t('MCP and chat clone/pull pass credentials, never a token URL', () => {
    for (const rel of ['mcp-tools.ts', 'chat/chat-tools.ts']) {
      const src = fs.readFileSync(path.join(SRC, rel), 'utf8');
      assert.ok(!src.includes('buildAuthenticatedCloneUrl'), `${rel} still builds a token URL`);
      assert.match(src, /resolveCloneAuth\(/, `${rel} does not resolve clone auth`);
      assert.ok(/orkspaceClient\.pull\(\w+\._id\.toString\(\), pullAuth\)/.test(src), `${rel} pull without host-bound auth`);
      assert.match(src, /resolvePullAuth\(\w+, originUrl\)/, `${rel} does not bind pull auth to the origin`);
    }
  });

  console.log(`\n${total - failures}/${total} passed`);
  if (failures) process.exit(1);
}

main().catch((err) => { console.error(err); process.exit(1); });
