#!/usr/bin/env node
/*
 * T-561: the per-session chat turn lock (backend/src/chat/chat-turn-lock.ts).
 * - a second acquire while the lock is held gets null; release frees it
 * - the owner token: a holder whose lock expired cannot release the lock of
 *   the next holder
 * - an unreleased lock expires after its TTL (crashed process)
 * - a living turn renews its lock past the TTL; renewal stops after maxHoldMs
 *   and when the lock was lost
 * - Redis unreachable or too slow: the turn runs unlocked (fail open), logged
 * - the Lua scripts are registered under their own names and do what the
 *   fake emulates (checked by text)
 *
 * Fake Redis (test/fake-turn-lock-redis.cjs), no network. Loads from dist/;
 * run `npm run build` first. The controller side (409, release on error and
 * abort, pause) is covered in check-chat-dock-controller.cjs.
 */
const path = require('node:path');
const assert = require('node:assert/strict');
const { createFakeTurnLockRedis } = require('./fake-turn-lock-redis.cjs');

function loadCompiled(rel) {
  const abs = path.resolve(__dirname, '..', 'dist', rel);
  try { return require(abs); } catch (err) {
    console.error(`Failed to load ${abs}. Run \`npm run build\` first.`);
    console.error(err.message);
    process.exit(2);
  }
}
const {
  ChatTurnLocks, TURN_IN_PROGRESS, TURN_LOCK_COMMANDS, turnLockKey, turnInProgressError,
} = loadCompiled('chat/chat-turn-lock.js');

let failures = 0, total = 0;
async function check(label, fn) {
  total += 1;
  try { await fn(); console.log(`ok  ${label}`); }
  catch (err) { failures += 1; console.error(`FAIL ${label}\n    ${err && err.stack ? err.stack : err}`); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function makeLocks(opts = {}, redis = createFakeTurnLockRedis()) {
  const warnings = [];
  const locks = new ChatTurnLocks(async () => redis, { warn: (m) => warnings.push(m) }, opts);
  return { locks, redis, warnings };
}

async function main() {
  await check('second acquire while held -> null; after release free again', async () => {
    const { locks } = makeLocks();
    const a = await locks.acquire('s1');
    assert.ok(a);
    assert.equal(await locks.acquire('s1'), null);
    // Other sessions are independent.
    const other = await locks.acquire('s2');
    assert.ok(other);
    await a.release();
    const b = await locks.acquire('s1');
    assert.ok(b, 'released lock can be taken again');
    await b.release();
    await other.release();
  });

  await check('concurrent acquires: exactly one wins', async () => {
    const { locks } = makeLocks();
    const got = await Promise.all(Array.from({ length: 5 }, () => locks.acquire('s1')));
    assert.equal(got.filter(Boolean).length, 1);
    await got.find(Boolean).release();
  });

  await check('release is idempotent and never throws', async () => {
    const { locks, redis } = makeLocks();
    const a = await locks.acquire('s1');
    await a.release();
    await a.release();
    const b = await locks.acquire('s1');
    // a's second release must not free b's lock.
    await a.release();
    assert.equal(await locks.acquire('s1'), null);
    redis.fail = true;
    await b.release();
  });

  await check('TTL: an unreleased lock expires (crashed holder)', async () => {
    const { locks, redis } = makeLocks({ ttlMs: 1000, renewMs: 60_000 });
    const a = await locks.acquire('s1');
    assert.ok(a);
    redis.clock.advance(999);
    assert.equal(await locks.acquire('s1'), null);
    redis.clock.advance(2);
    const b = await locks.acquire('s1');
    assert.ok(b, 'expired lock is free');
    await b.release();
  });

  await check('owner token: an expired holder cannot release the next holder\'s lock', async () => {
    const { locks, redis } = makeLocks({ ttlMs: 1000, renewMs: 60_000 });
    const a = await locks.acquire('s1');
    redis.clock.advance(1500);
    const b = await locks.acquire('s1');
    assert.ok(b);
    await a.release();
    assert.ok(redis.holder(turnLockKey('s1')), 'b still holds the key');
    assert.equal(await locks.acquire('s1'), null);
    await b.release();
    assert.equal(redis.holder(turnLockKey('s1')), null);
  });

  await check('a living turn renews its lock past the TTL', async () => {
    const { locks, redis } = makeLocks({ ttlMs: 120, renewMs: 30 });
    const a = await locks.acquire('s1');
    await sleep(400);
    assert.equal(await locks.acquire('s1'), null, 'still held after > 3 TTLs');
    assert.ok(redis.calls.some((c) => c[0] === TURN_LOCK_COMMANDS.renew));
    await a.release();
    const renewsAtRelease = redis.calls.filter((c) => c[0] === TURN_LOCK_COMMANDS.renew).length;
    await sleep(100);
    assert.equal(redis.calls.filter((c) => c[0] === TURN_LOCK_COMMANDS.renew).length, renewsAtRelease, 'no renewal after release');
    const b = await locks.acquire('s1');
    assert.ok(b);
    await b.release();
  });

  await check('renewal stops after maxHoldMs: a hung turn frees the session after one TTL', async () => {
    const { locks, warnings } = makeLocks({ ttlMs: 100, renewMs: 25, maxHoldMs: 150 });
    const a = await locks.acquire('s1');
    await sleep(400);
    const b = await locks.acquire('s1');
    assert.ok(b, 'lock expired after the hold cap');
    assert.ok(warnings.some((w) => /no longer renewed/.test(w)), warnings.join('\n'));
    await b.release();
    await a.release();
  });

  await check('lost lock: renewal stops and does not take over the new holder\'s key', async () => {
    const { locks, redis, warnings } = makeLocks({ ttlMs: 1000, renewMs: 25 });
    const a = await locks.acquire('s1');
    redis.drop(turnLockKey('s1'));
    const b = await locks.acquire('s1');
    const bToken = redis.holder(turnLockKey('s1'));
    await sleep(100);
    assert.equal(redis.holder(turnLockKey('s1')), bToken);
    assert.ok(warnings.some((w) => /was lost/.test(w)), warnings.join('\n'));
    await a.release();
    assert.equal(redis.holder(turnLockKey('s1')), bToken);
    await b.release();
  });

  await check('Redis unreachable: fail open (turn runs unlocked), logged', async () => {
    const { locks, redis, warnings } = makeLocks();
    redis.fail = true;
    const a = await locks.acquire('s1');
    const b = await locks.acquire('s1');
    assert.ok(a && b);
    await a.release();
    assert.ok(warnings.some((w) => /running unlocked/.test(w)));
  });

  await check('Redis too slow: the command times out, fail open', async () => {
    const slow = { defineCommand() {}, runCommand: () => new Promise(() => {}) };
    const { locks, warnings } = makeLocks({ commandTimeoutMs: 50 }, slow);
    const started = Date.now();
    // The lock's own timers are unref'd; keep the event loop alive meanwhile.
    const keepAlive = setInterval(() => {}, 1000);
    const a = await locks.acquire('s1').finally(() => clearInterval(keepAlive));
    assert.ok(a);
    assert.ok(Date.now() - started < 1000);
    assert.ok(warnings.some((w) => /within 50 ms/.test(w)), warnings.join('\n'));
  });

  await check('Lua scripts: SET NX PX, compare-and-PEXPIRE, compare-and-DEL', async () => {
    const { locks, redis } = makeLocks();
    const a = await locks.acquire('s1');
    await a.release();
    const lua = (name) => redis.defined.get(name).lua;
    assert.match(lua(TURN_LOCK_COMMANDS.acquire), /'SET', KEYS\[1\], ARGV\[1\], 'NX', 'PX', ARGV\[2\]/);
    assert.match(lua(TURN_LOCK_COMMANDS.renew), /GET', KEYS\[1\]\) == ARGV\[1\] then return redis\.call\('PEXPIRE'/);
    assert.match(lua(TURN_LOCK_COMMANDS.release), /GET', KEYS\[1\]\) == ARGV\[1\] then return redis\.call\('DEL'/);
    for (const name of Object.values(TURN_LOCK_COMMANDS)) assert.equal(redis.defined.get(name).numberOfKeys, 1);
  });

  await check('409 body carries error: turn_in_progress', async () => {
    const err = turnInProgressError();
    assert.equal(err.getStatus(), 409);
    assert.equal(err.getResponse().error, TURN_IN_PROGRESS);
    assert.equal(TURN_IN_PROGRESS, 'turn_in_progress');
  });
}

(async () => {
  await main();
  console.log(`\n${total - failures}/${total} passed`);
  if (failures) process.exit(1);
})();
