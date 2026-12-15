'use strict';

/**
 * Git service for DevGrimoire workspaces (T-545).
 *
 * The only process that ever holds a Git token. It runs in its own container
 * under its own UID, so nothing a workspace runs (terminal, workspace_exec,
 * IDE agent) can see its processes, their environment or their files: the
 * sidecar shares neither the PID namespace nor the UID, and it cannot even
 * reach this service (separate network, only the backend can).
 *
 * Remote work happens in a stage under STAGING_ROOT, a volume the sidecar
 * mounts read-only:
 *
 *   POST /stage/clone   authenticated `git clone --bare --depth 1` into a stage
 *   POST /stage/fetch   authenticated fetch of one branch into a stage whose
 *                       object store borrows the workspace's objects
 *                       (alternates, WORKSPACE_ROOT is mounted read-only), so
 *                       only new objects travel and the shallow boundary of
 *                       the workspace is honoured
 *   POST /stage/delete  removes a stage; stale stages are swept regularly
 *
 * WORKSPACE_ROOT must be mounted at the same path as in the sidecar: the
 * alternates entry of a fetch stage names the workspace's object directory,
 * and the sidecar follows it when it reads the stage.
 *
 * The sidecar then takes the objects over from the stage with plain, local
 * git — no credential involved. A stage is mode 0700 while git with the token
 * works in it and only opened for reading once that process has exited.
 *
 * No dependencies beyond Node itself: this file and git-credential-dg.sh are
 * the whole image.
 */

const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { spawn } = require('node:child_process');

function positiveIntEnv(name, fallback) {
  const n = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const PORT = positiveIntEnv('PORT', 9100);
const TOKEN = process.env.GIT_SERVICE_TOKEN || '';
const STAGING_ROOT = process.env.STAGING_ROOT || '/staging';
const WORKSPACE_ROOT = process.env.WORKSPACE_ROOT || '/workspaces';
const GIT_TIMEOUT_MS = positiveIntEnv('GIT_TIMEOUT_MS', 5 * 60_000);
const STAGE_MAX_AGE_MS = positiveIntEnv('STAGE_MAX_AGE_MS', 30 * 60_000);
const SWEEP_INTERVAL_MS = positiveIntEnv('SWEEP_INTERVAL_MS', 5 * 60_000);
const BODY_LIMIT_BYTES = 64 * 1024;
const SHALLOW_MAX_BYTES = 1024 * 1024;
// Test-only escape hatch: lets the checks use a local plain-http git server.
// Never set in production; without it credentials only ever go over https.
const GIT_ALLOW_HTTP = process.env.DG_GIT_ALLOW_HTTP === '1';
const GIT_CREDENTIAL_HELPER = process.env.GIT_CREDENTIAL_HELPER || path.join(__dirname, 'git-credential-dg.sh');
const GIT_CREDENTIAL_MAX_LEN = 4096;

const WORKSPACE_ID_PATTERN = /^[a-f0-9]{24}$|^[a-z0-9][a-z0-9_-]{0,63}$/i;
const STAGE_ID_PATTERN = /^dg-stage-[a-f0-9]{24}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]{1,128}$/;
const GIT_REF_PATTERN = /^refs\/heads\/[A-Za-z0-9._/-]{1,200}$/;
const SHA_PATTERN = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

if (TOKEN.length < 16) {
  console.error('GIT_SERVICE_TOKEN must be set (>= 16 chars)');
  process.exit(1);
}

// ── git invocation ───────────────────────────────────────────────────────

function shellSingleQuote(value) {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * `-c` options for every git process here. The empty `credential.helper=`
 * resets every helper configured so far before the env-only helper is added;
 * only https (plus http in test mode) is allowed as a transport, so `ext::`,
 * `file://`, ssh and friends cannot be reached through a rewritten URL.
 */
function gitCredentialArgs() {
  return [
    '-c', 'protocol.allow=never',
    '-c', 'protocol.https.allow=always',
    ...(GIT_ALLOW_HTTP ? ['-c', 'protocol.http.allow=always'] : []),
    '-c', 'credential.helper=',
    '-c', `credential.helper=!${shellSingleQuote(GIT_CREDENTIAL_HELPER)}`,
    '-c', 'core.askPass=',
    '-c', 'core.sshCommand=',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'core.fsmonitor=false',
    '-c', 'http.proxy=',
    '-c', 'http.sslVerify=true',
    '-c', 'gc.auto=0',
    '-c', 'maintenance.auto=false',
    '-c', 'fetch.writeCommitGraph=false',
  ];
}

/** Environment of a git process: no global/system config, at most one credential. */
function gitEnv(credentials) {
  return {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
    HOME: STAGING_ROOT,
    LANG: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    ...(GIT_ALLOW_HTTP ? { DG_GIT_ALLOW_HTTP: '1' } : {}),
    ...(credentials ? {
      DG_GIT_HOST: credentials.host,
      DG_GIT_USERNAME: credentials.username || 'oauth2',
      DG_GIT_PASSWORD: credentials.password,
    } : {}),
  };
}

function runGit(args, { cwd, credentials, timeoutMs = 30_000, maxOutputBytes = 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    const child = spawn('git', args, { cwd, env: gitEnv(credentials), stdio: ['ignore', 'pipe', 'pipe'] });
    let spawnError = null;
    child.on('error', (err) => { spawnError = err; });
    const out = { stdout: '', stderr: '' };
    let truncated = false;
    const collect = (key) => (chunk) => {
      if (out[key].length >= maxOutputBytes) { truncated = true; return; }
      out[key] += chunk.toString('utf8');
    };
    child.stdout.on('data', collect('stdout'));
    child.stderr.on('data', collect('stderr'));
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }, timeoutMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({
        exitCode: spawnError ? null : code,
        signal,
        timedOut,
        truncated,
        stdout: out.stdout,
        stderr: spawnError ? `${out.stderr}${spawnError.message}` : out.stderr,
      });
    });
  });
}

/** Masks userinfo of any URL plus every secret verbatim (raw and URL-encoded). */
function redact(text, secrets) {
  let out = String(text).replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@'"]*@/gi, '$1***@');
  for (const secret of secrets) {
    if (typeof secret !== 'string' || secret.length < 4) continue;
    for (const form of new Set([secret, encodeURIComponent(secret)])) {
      out = out.split(form).join('***');
    }
  }
  return out;
}

function processResult(result, secrets) {
  return {
    exitCode: result.exitCode,
    signal: result.signal,
    timedOut: result.timedOut,
    truncated: result.truncated,
    stdout: redact(result.stdout, secrets),
    stderr: redact(result.stderr, secrets),
  };
}

// ── input validation ─────────────────────────────────────────────────────

/** True for a string git's credential protocol can carry (no NUL/CR/LF). */
function isCredentialValue(value, maxLen) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLen && !/[\0\r\n]/.test(value);
}

/**
 * `{ url, credentials }` for a remote URL plus its credential, or `{ error }`.
 * The credential is bound to the URL's own host and only ever goes over
 * https; a URL carrying userinfo is refused (the backend splits it off).
 */
function parseRemote(body, { withHost }) {
  const url = body?.url;
  const auth = body?.auth;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return { error: 'url must be an http(s) URL' };
  }
  const httpsOk = parsed.protocol === 'https:' || (GIT_ALLOW_HTTP && parsed.protocol === 'http:');
  if (!httpsOk) return { error: 'credentials are only sent over https' };
  if (parsed.username || parsed.password) return { error: 'url must not carry credentials' };
  if (!auth || typeof auth !== 'object'
    || !isCredentialValue(auth.username, 256)
    || !isCredentialValue(auth.password, GIT_CREDENTIAL_MAX_LEN)
    || (withHost && !isCredentialValue(auth.host, 256))) {
    return { error: `auth must be { username, password${withHost ? ', host' : ''} } as non-empty single-line strings` };
  }
  if (withHost && auth.host !== parsed.host) return { error: 'auth is bound to another host' };
  return { url: parsed.toString(), credentials: { host: parsed.host, username: auth.username, password: auth.password } };
}

// ── stages ───────────────────────────────────────────────────────────────

async function createStage() {
  const id = `dg-stage-${crypto.randomBytes(12).toString('hex')}`;
  const dir = path.join(STAGING_ROOT, id);
  // 0700 while the credential is in use: nobody else may look or write.
  await fsp.mkdir(dir, { mode: 0o700 });
  return { id, dir, repo: path.join(dir, 'repo') };
}

/**
 * Opens a finished stage for reading by the sidecar: directories 0755,
 * files 0644. Symlinks are left alone (git writes none into a bare repo).
 */
async function publishStage(dir) {
  const entries = await fsp.readdir(dir, { withFileTypes: true, recursive: true });
  for (const entry of entries) {
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    if (entry.isDirectory()) await fsp.chmod(full, 0o755);
    else if (entry.isFile()) await fsp.chmod(full, 0o644);
  }
  await fsp.chmod(dir, 0o755);
}

async function removeStage(id) {
  if (!STAGE_ID_PATTERN.test(id)) return false;
  await fsp.rm(path.join(STAGING_ROOT, id), { recursive: true, force: true });
  return true;
}

async function sweepStages() {
  let names;
  try {
    names = await fsp.readdir(STAGING_ROOT);
  } catch {
    return;
  }
  const cutoff = Date.now() - STAGE_MAX_AGE_MS;
  for (const name of names) {
    if (!STAGE_ID_PATTERN.test(name)) continue;
    try {
      const st = await fsp.lstat(path.join(STAGING_ROOT, name));
      if (st.mtimeMs < cutoff) await removeStage(name);
    } catch (err) {
      console.error(JSON.stringify({ type: 'stage-sweep-failed', stage: name, error: String(err?.message || err) }));
    }
  }
}

/**
 * The workspace's object directory, resolved and verified to lie inside the
 * workspace — the workspace is untrusted, its `.git` may be a symlink.
 */
async function workspaceObjectsDir(workspaceId) {
  const root = await fsp.realpath(path.join(WORKSPACE_ROOT, workspaceId));
  const objects = await fsp.realpath(path.join(root, '.git', 'objects'));
  if (!objects.startsWith(`${root}${path.sep}`)) return null;
  const st = await fsp.stat(objects);
  return st.isDirectory() ? objects : null;
}

/**
 * The workspace's `.git/shallow`, validated: a regular file (no symlink) of
 * object ids, one per line. `''` when the workspace is not shallow.
 */
async function workspaceShallow(workspaceId) {
  const file = path.join(WORKSPACE_ROOT, workspaceId, '.git', 'shallow');
  let handle;
  try {
    handle = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  } catch (err) {
    if (err?.code === 'ENOENT') return '';
    throw new Error('workspace .git/shallow is not a plain file', { cause: err });
  }
  try {
    const st = await handle.stat();
    if (!st.isFile() || st.size > SHALLOW_MAX_BYTES) throw new Error('workspace .git/shallow is not usable');
    const text = await handle.readFile('utf8');
    const lines = text.split('\n').filter((l) => l.length > 0);
    if (!lines.every((l) => SHA_PATTERN.test(l))) throw new Error('workspace .git/shallow is malformed');
    return lines.length ? `${lines.join('\n')}\n` : '';
  } finally {
    await handle.close();
  }
}

// ── routes ───────────────────────────────────────────────────────────────

async function stageClone(body) {
  const remote = parseRemote(body, { withHost: false });
  if (remote.error) return { status: 400, body: { error: remote.error } };
  const branch = body.branch;
  if (branch !== undefined && (typeof branch !== 'string' || !BRANCH_PATTERN.test(branch))) {
    return { status: 400, body: { error: 'branch must match [A-Za-z0-9._/-]{1,128}' } };
  }
  const secrets = [remote.credentials.password];
  const stage = await createStage();
  let keep = false;
  try {
    const args = [...gitCredentialArgs(), 'clone', '--bare', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push('--', remote.url, stage.repo);
    const clone = await runGit(args, { credentials: remote.credentials, timeoutMs: GIT_TIMEOUT_MS });
    if (clone.exitCode !== 0) {
      return { status: 500, body: { error: 'git clone failed', ...processResult(clone, secrets) } };
    }
    await publishStage(stage.dir);
    keep = true;
    return { status: 200, body: { ok: true, stageId: stage.id, ...processResult(clone, secrets) } };
  } finally {
    if (!keep) await removeStage(stage.id);
  }
}

async function stageFetch(body) {
  const remote = parseRemote(body, { withHost: true });
  if (remote.error) return { status: 400, body: { error: remote.error } };
  const { workspaceId, mergeRef, head } = body;
  if (typeof workspaceId !== 'string' || !WORKSPACE_ID_PATTERN.test(workspaceId)) {
    return { status: 400, body: { error: 'workspaceId must be a slug-compatible string' } };
  }
  if (typeof mergeRef !== 'string' || !GIT_REF_PATTERN.test(mergeRef)) {
    return { status: 400, body: { error: 'mergeRef must be refs/heads/<branch>' } };
  }
  if (head !== undefined && head !== null && (typeof head !== 'string' || !SHA_PATTERN.test(head))) {
    return { status: 400, body: { error: 'head must be an object id' } };
  }
  let objects;
  let shallow;
  try {
    objects = await workspaceObjectsDir(workspaceId);
    shallow = await workspaceShallow(workspaceId);
  } catch (err) {
    return { status: 409, body: { error: String(err?.message || 'workspace repository not readable') } };
  }
  if (!objects) return { status: 409, body: { error: 'workspace .git/objects must be a directory inside the workspace' } };

  const secrets = [remote.credentials.password];
  const stage = await createStage();
  let keep = false;
  try {
    const init = await runGit(['init', '-q', '--bare', '--template=', stage.repo]);
    if (init.exitCode !== 0) return { status: 500, body: { error: 'git init failed', ...processResult(init, secrets) } };
    // Borrow the workspace's objects: what it already has is not fetched again.
    await fsp.mkdir(path.join(stage.repo, 'objects', 'info'), { recursive: true });
    await fsp.writeFile(path.join(stage.repo, 'objects', 'info', 'alternates'), `${objects}\n`);
    if (shallow) await fsp.writeFile(path.join(stage.repo, 'shallow'), shallow);
    if (head) {
      const have = await runGit(['update-ref', 'refs/dg/have', head], { cwd: stage.repo });
      if (have.exitCode !== 0) return { status: 409, body: { error: 'workspace HEAD is not in its object store', ...processResult(have, secrets) } };
    }
    const fetch = await runGit([
      ...gitCredentialArgs(),
      '-c', 'fetch.unpackLimit=1',
      'fetch', '--no-tags', '--no-auto-gc', '--', remote.url, `+${mergeRef}:refs/dg/fetched`,
    ], { cwd: stage.repo, credentials: remote.credentials, timeoutMs: GIT_TIMEOUT_MS });
    if (fetch.exitCode !== 0) {
      return { status: 500, body: { error: 'git fetch failed', ...processResult(fetch, secrets) } };
    }
    const fetched = await runGit(['rev-parse', '--verify', 'refs/dg/fetched^{commit}'], { cwd: stage.repo });
    const sha = fetched.stdout.trim();
    if (fetched.exitCode !== 0 || !SHA_PATTERN.test(sha)) {
      return { status: 500, body: { error: 'fetched ref is not a commit', ...processResult(fetched, secrets) } };
    }
    await publishStage(stage.dir);
    keep = true;
    return { status: 200, body: { ok: true, stageId: stage.id, sha, ...processResult(fetch, secrets) } };
  } finally {
    if (!keep) await removeStage(stage.id);
  }
}

async function stageDelete(body) {
  const id = body?.stageId;
  if (typeof id !== 'string' || !STAGE_ID_PATTERN.test(id)) {
    return { status: 400, body: { error: 'stageId is malformed' } };
  }
  await removeStage(id);
  return { status: 200, body: { ok: true } };
}

const ROUTES = {
  '/stage/clone': stageClone,
  '/stage/fetch': stageFetch,
  '/stage/delete': stageDelete,
};

function authorized(req) {
  const match = /^Bearer (.+)$/.exec(req.headers.authorization || '');
  if (!match) return false;
  const given = Buffer.from(match[1]);
  const expected = Buffer.from(TOKEN);
  return given.length === expected.length && crypto.timingSafeEqual(given, expected);
}

function send(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) });
  res.end(text);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_LIMIT_BYTES) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('body must be JSON'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

const server = http.createServer((req, res) => {
  if (req.method === 'GET' && req.url === '/health') return send(res, 200, { ok: true });
  const handler = req.method === 'POST' && Object.hasOwn(ROUTES, req.url) ? ROUTES[req.url] : undefined;
  if (!handler) return send(res, 404, { error: 'not found' });
  if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
  readJson(req)
    .then((body) => handler(body))
    .then(({ status, body }) => send(res, status, body))
    .catch((err) => {
      const status = err?.status || 500;
      if (status === 500) console.error(JSON.stringify({ type: 'git-service-error', route: req.url, error: String(err?.message || err) }));
      if (!res.headersSent) send(res, status, { error: status === 500 ? 'internal error' : err.message });
    });
  return undefined;
});

server.requestTimeout = GIT_TIMEOUT_MS + 60_000;
server.listen(PORT, () => {
  console.log(JSON.stringify({ type: 'git-service-listening', port: PORT, staging: STAGING_ROOT }));
});

void sweepStages();
setInterval(() => { void sweepStages(); }, SWEEP_INTERVAL_MS).unref();
