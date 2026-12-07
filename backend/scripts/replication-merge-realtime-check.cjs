#!/usr/bin/env node
/*
 * M-41 (T-368, T-369): pure helpers of the business-key merge and the
 * wake-up socket, plus one real socket round trip.
 *
 * Merge: name normalisation, the case/whitespace-tolerant name regex, the
 * deterministic winner (both sides decide alone and agree), which slots are
 * contested, renumbered display numbers, exempt collections.
 *
 * Realtime: backoff 1 s → 60 s, peer URL → ws URL, the socket permission
 * rule, message parsing, the coalescer (wake-ups during a run → ONE follow-up),
 * and two ReplicationRealtimeService instances over a real HTTP server:
 * client connects with the peer's API key, syncs on connect, syncs again on
 * the server's `changed`, and goes to backoff when the server goes away.
 *
 * Loads from dist/; run `npm run build` first.
 */
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}
require(path.resolve(__dirname, '..', 'node_modules', '@nestjs/common')).Logger.overrideLogger(['error']);

const M = loadCompiled('replication/replication-merge.helpers.js');
const R = loadCompiled('replication/replication-realtime.helpers.js');
const { ReplicationRealtimeService } = loadCompiled('replication/replication-realtime.service.js');
const { entryRefs } = loadCompiled('replication/replication-sync-cursor.helpers.js');
const C = loadCompiled('replication/replication.constants.js');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`✓ ${label}`); }
  catch (err) { failures += 1; console.error(`✗ ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, ms = 3000, label = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (pred()) return;
    await sleep(20);
  }
  throw new Error(`timeout waiting for ${label}`);
}

(async () => {
  // ── merge helpers ─────────────────────────────────────────
  await check('normalizeBusinessKey: trim, Kleinschreibung, Innenraum zusammengefasst', () => {
    assert.equal(M.normalizeBusinessKey('  ACME   GmbH '), 'acme gmbh');
    assert.equal(M.normalizeBusinessKey(42), '');
    assert.equal(M.normalizeBusinessKey(null), '');
  });

  await check('businessKeyRegex: trifft Groß/klein und Leerraum, aber keine Teilstrings', () => {
    const re = M.businessKeyRegex(M.normalizeBusinessKey('Acme GmbH'));
    assert.ok(re.test('acme gmbh'));
    assert.ok(re.test('  ACME    GmbH'));
    assert.ok(!re.test('Acme GmbH & Co'));
    assert.ok(!re.test('Big Acme GmbH'));
  });

  await check('businessKeyRegex: Regex-Sonderzeichen im Namen sind maskiert', () => {
    const re = M.businessKeyRegex(M.normalizeBusinessKey('a.b (c)+'));
    assert.ok(re.test('A.B (C)+'));
    assert.ok(!re.test('axb (c)+'), 'der Punkt darf kein Joker sein');
  });

  await check('pickWinner / contestedSlotWinner: beide Seiten entscheiden gleich', () => {
    const a = '0a0000000000000000000000';
    const b = '0b0000000000000000000000';
    assert.equal(M.pickWinner(a, b), a);
    assert.equal(M.pickWinner(b, a), a);
    assert.equal(M.contestedSlotWinner(a, b), 'local');
    assert.equal(M.contestedSlotWinner(b, a), 'incoming');
    assert.equal(M.pickWinner('0A0000000000000000000000', b).toLowerCase(), a, 'Groß/klein egal');
  });

  await check('Re-key: System- und Engine-Collections bleiben unberührt, Zugriffslisten nicht', () => {
    assert.ok(M.isRekeyExempt('system.views'));
    assert.ok(M.isRekeyExempt('replication_log'));
    assert.ok(!M.isRekeyExempt('todos'));
    assert.ok(M.CONTAINER_REF_FIELDS.project.includes('allowedProjectIds'));
    assert.ok(M.CONTAINER_REF_FIELDS.customer.includes('allowedCustomerIds'));
    assert.ok(M.CONTAINER_REF_FIELDS.project.includes('scope.projectIds'));
  });

  await check('renumberedDisplay: Projektmuster wie bei Anlage, Kunden-Todo CT-n', () => {
    assert.equal(M.renumberedDisplay('todo', 7, { name: 'Grim', todoNumberFormat: '{type}-{n}' }), 'T-7');
    assert.equal(M.renumberedDisplay('milestone', 3, { name: 'Grim' }), 'M-3');
    assert.equal(M.renumberedDisplay('todo', 9, null), 'CT-9');
  });

  await check('Konfliktklassen: Nummern vs. gleiche Entität', () => {
    assert.equal(M.NUMBERED_COLLECTIONS.todos, 'todo');
    assert.equal(M.NUMBERED_COLLECTIONS.milestones, 'milestone');
    for (const c of ['souls', 'harnesses', 'environments', 'secrets', 'customerprojectlinks']) {
      assert.ok(M.SAME_ENTITY_UNIQUE_COLLECTIONS.has(c), c);
    }
    assert.ok(!M.SAME_ENTITY_UNIQUE_COLLECTIONS.has('todos'));
  });

  await check('entryRefs: customerId vom Log-Eintrag, sonst aus dem Dokument (älterer Peer)', () => {
    const base = { collection: 'contacts', projectId: null, projectIds: null };
    assert.equal(entryRefs({ ...base, customerId: 'c1', document: { customerId: 'c2' } }).customerId, 'c1');
    assert.equal(entryRefs({ ...base, document: { customerId: 'c2' } }).customerId, 'c2');
    assert.equal(entryRefs({ ...base, document: null }).customerId, null);
  });

  // ── realtime helpers ──────────────────────────────────────
  await check('realtimeBackoffMs: 1 s verdoppelnd bis 60 s, robust gegen Unsinn', () => {
    assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 7, 50].map(R.realtimeBackoffMs),
      [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000]);
    assert.equal(R.realtimeBackoffMs(-3), 1000);
    assert.equal(R.realtimeBackoffMs(NaN), 1000);
  });

  await check('realtimeUrl: http→ws, https→wss, Pfadpräfix bleibt, Müll → null', () => {
    assert.equal(R.realtimeUrl('http://peer:3200'), 'ws://peer:3200/api/ws/replication');
    assert.equal(R.realtimeUrl('https://x.example/dg/'), 'wss://x.example/dg/api/ws/replication');
    assert.equal(R.realtimeUrl('https://x.example?a=1#f'), 'wss://x.example/api/ws/replication');
    assert.equal(R.realtimeUrl('ftp://x'), null);
    assert.equal(R.realtimeUrl('kein url'), null);
    assert.equal(R.realtimeUrl(null), null);
    assert.ok(R.REALTIME_ROUTE.test('/api/ws/replication'));
    assert.ok(!R.REALTIME_ROUTE.test('/api/ws/replication/x'));
  });

  await check('mayUseReplicationSocket: nur unbeschränkter Admin mit Replikationsrecht', () => {
    const ok = { role: 'admin', projectScopeMode: 'all', customerScopeMode: 'all', hasToolAllowlist: false, mayManageReplication: true };
    assert.equal(R.mayUseReplicationSocket(ok), true);
    assert.equal(R.mayUseReplicationSocket({ ...ok, role: 'user' }), false);
    assert.equal(R.mayUseReplicationSocket({ ...ok, projectScopeMode: 'list' }), false);
    assert.equal(R.mayUseReplicationSocket({ ...ok, customerScopeMode: 'none' }), false);
    assert.equal(R.mayUseReplicationSocket({ ...ok, hasToolAllowlist: true }), false);
    assert.equal(R.mayUseReplicationSocket({ ...ok, mayManageReplication: false }), false);
    assert.equal(R.mayUseReplicationSocket({ ...ok, projectScopeMode: undefined }), true, 'fehlend = all');
  });

  await check('parseRealtimeMessage: nur changed/hello, alles andere null', () => {
    assert.deepEqual(R.parseRealtimeMessage('{"type":"changed","at":"x"}'), { type: 'changed' });
    assert.deepEqual(R.parseRealtimeMessage(Buffer.from('{"type":"hello"}')), { type: 'hello' });
    assert.equal(R.parseRealtimeMessage('{"type":"drop-db"}'), null);
    assert.equal(R.parseRealtimeMessage('nicht json'), null);
    assert.equal(R.parseRealtimeMessage('null'), null);
    assert.equal(R.parseRealtimeMessage(42), null);
  });

  await check('Coalescer: Weckrufe während eines Laufs ergeben genau EINEN Folgelauf', async () => {
    let runs = 0;
    let release;
    const c = new R.Coalescer(async () => {
      runs += 1;
      if (runs === 1) await new Promise((r) => { release = r; });
    });
    const first = c.trigger();
    c.trigger(); c.trigger(); c.trigger();
    await waitFor(() => typeof release === 'function', 1000, 'first run');
    release();
    await first;
    assert.equal(runs, 2);
    await c.trigger();
    assert.equal(runs, 3, 'nach dem Leerlauf startet ein neuer Lauf');
  });

  await check('Coalescer: ein Fehler im Lauf stoppt den Folgelauf nicht', async () => {
    let runs = 0;
    const c = new R.Coalescer(async () => { runs += 1; if (runs === 1) throw new Error('boom'); });
    const p = c.trigger();
    c.trigger();
    await p;
    assert.equal(runs, 2);
  });

  // ── real socket round trip ────────────────────────────────
  await check('WS-Rundreise: Verbinden → Sync, „changed" → Sync, Server weg → Backoff', async () => {
    const noopWriter = { setAppendListener: () => {} };
    let appendListener = null;
    const serverWriter = { setAppendListener: (fn) => { appendListener = fn; } };
    const serverSettings = { get: async (k) => (k === C.REPL_ENGINE ? 'log' : null) };
    const server = new ReplicationRealtimeService(serverSettings, serverWriter, { runCycle: async () => ({}) }, { runPull: async () => ({}) });
    server.onModuleInit();

    let seenAuth = null;
    const httpServer = http.createServer();
    httpServer.on('upgrade', (req, socket, head) => {
      seenAuth = req.headers.authorization;
      server.acceptUpgrade(req, socket, head);
    });
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;

    const cycles = [];
    const clientSettings = {
      get: async (k) => ({
        [C.REPL_ROLE]: 'peer',
        [C.REPL_REALTIME]: 'true',
        [C.REPL_PEER_URL]: `http://127.0.0.1:${port}`,
        [C.REPL_PEER_API_KEY]: 'cv_testkey',
        [C.REPL_ENGINE]: 'log',
      })[k] ?? null,
    };
    const client = new ReplicationRealtimeService(
      clientSettings, noopWriter, { runCycle: async (t) => { cycles.push(t); return {}; } }, { runPull: async () => ({}) },
    );
    client.onModuleInit();
    try {
      await waitFor(() => client.getStatus().state === 'connected', 3000, 'connect');
      assert.equal(seenAuth, 'Bearer cv_testkey', 'der Peer-Key geht im Header mit');
      await waitFor(() => cycles.length >= 1, 2000, 'sync on connect');
      assert.equal(cycles[0], 'realtime');
      assert.equal(server.getStatus().serverClients, 1);

      // A REMOTE-origin append must not wake anyone (it came from the peer).
      const before = cycles.length;
      appendListener(false);
      await sleep(R.REALTIME_DEBOUNCE_MS + 200);
      assert.equal(cycles.length, before, 'fremder Ursprung weckt nicht');

      // Several local appends within the debounce window → one wake-up.
      appendListener(true); appendListener(true); appendListener(true);
      await waitFor(() => cycles.length === before + 1, 3000, 'sync on changed');
      await sleep(R.REALTIME_DEBOUNCE_MS + 200);
      assert.equal(cycles.length, before + 1, 'entprellt: ein Weckruf');
      assert.ok(client.getStatus().lastWakeAt, 'lastWakeAt gesetzt');

      // Server goes away → client lands in backoff with a retry time.
      server.onModuleDestroy();
      httpServer.close();
      await waitFor(() => client.getStatus().state === 'backoff', 3000, 'backoff');
      assert.ok(client.getStatus().nextRetryAt);
    } finally {
      client.onModuleDestroy();
      server.onModuleDestroy();
      httpServer.close();
    }
  });

  await check('WS-Client: aus bei Rolle ≠ peer oder Schalter aus — kein Verbindungsversuch', async () => {
    for (const [role, rt] of [['master', 'true'], ['peer', 'false'], ['peer', null]]) {
      const settings = { get: async (k) => ({ [C.REPL_ROLE]: role, [C.REPL_REALTIME]: rt, [C.REPL_PEER_URL]: 'http://127.0.0.1:9', [C.REPL_PEER_API_KEY]: 'cv_x' })[k] ?? null };
      const svc = new ReplicationRealtimeService(settings, { setAppendListener: () => {} }, { runCycle: async () => ({}) }, { runPull: async () => ({}) });
      await svc.reconcile();
      const st = svc.getStatus();
      svc.onModuleDestroy();
      assert.equal(st.state, 'disabled', `${role}/${rt}`);
      assert.equal(st.enabled, false, `${role}/${rt}`);
    }
  });

  await check('WS-Client: Legacy-Engine weckt per Pull statt Sync-Zyklus', async () => {
    let appendListener = null;
    const server = new ReplicationRealtimeService(
      { get: async (k) => (k === C.REPL_ENGINE ? 'legacy' : null) },
      { setAppendListener: (fn) => { appendListener = fn; } }, { runCycle: async () => ({}) }, { runPull: async () => ({}) },
    );
    const httpServer = http.createServer();
    httpServer.on('upgrade', (req, socket, head) => server.acceptUpgrade(req, socket, head));
    await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
    const port = httpServer.address().port;
    const pulls = [];
    const cycles = [];
    const client = new ReplicationRealtimeService(
      { get: async (k) => ({ [C.REPL_ROLE]: 'peer', [C.REPL_REALTIME]: 'true', [C.REPL_PEER_URL]: `http://127.0.0.1:${port}`, [C.REPL_PEER_API_KEY]: 'cv_k', [C.REPL_ENGINE]: 'legacy' })[k] ?? null },
      { setAppendListener: () => {} },
      { runCycle: async () => { cycles.push(1); return {}; } },
      { runPull: async () => { pulls.push(1); return {}; } },
    );
    try {
      await client.reconcile();
      await waitFor(() => pulls.length >= 1, 3000, 'pull on connect');
      // Legacy server side: a container-bound change event wakes, a global one not.
      await server.onProjectChanged({ entity: 'settings', projectId: null, customerId: null, action: 'updated' });
      await sleep(R.REALTIME_DEBOUNCE_MS + 200);
      assert.equal(pulls.length, 1, 'globales Ereignis weckt nicht');
      await server.onProjectChanged({ entity: 'todo', projectId: 'p1', action: 'updated' });
      await waitFor(() => pulls.length === 2, 3000, 'pull on change');
      assert.equal(cycles.length, 0);
      assert.equal(appendListener, null, 'onModuleInit lief nicht — kein Listener erwartet');
    } finally {
      client.onModuleDestroy();
      server.onModuleDestroy();
      httpServer.close();
    }
  });

  console.log(`\n${total - failures}/${total} passed`);
  process.exit(failures > 0 ? 1 : 0);
})();
