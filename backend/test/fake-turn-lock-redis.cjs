/*
 * In-memory stand-in for the Redis commands of the chat turn lock (T-561):
 * the three Lua commands of chat-turn-lock.ts, emulated by name with the same
 * semantics (SET NX PX, compare-and-PEXPIRE, compare-and-DEL).
 *
 * `clock.now()` drives expiry; tests can move it forward (`advance`) instead
 * of sleeping. `fail` makes every command reject (Redis unreachable).
 */
function createFakeTurnLockRedis() {
  let offsetMs = 0;
  const clock = { now: () => Date.now() + offsetMs, advance: (ms) => { offsetMs += ms; } };
  const keys = new Map();
  const defined = new Map();
  const calls = [];
  const live = (key) => {
    const e = keys.get(key);
    if (e && e.expiresAt <= clock.now()) { keys.delete(key); return undefined; }
    return e;
  };
  const redis = {
    fail: false,
    calls,
    clock,
    defined,
    holder: (key) => live(key)?.value ?? null,
    drop: (key) => keys.delete(key),
    defineCommand(name, def) {
      defined.set(name, def);
    },
    async runCommand(name, args) {
      calls.push([name, ...args]);
      if (redis.fail) throw new Error('connect ECONNREFUSED');
      if (!defined.has(name)) throw new Error(`ERR unknown command '${name}'`);
      const [key, token, ttl] = args;
      const e = live(key);
      switch (name) {
        case 'dgChatTurnAcquire':
          if (e) return null;
          keys.set(key, { value: token, expiresAt: clock.now() + Number(ttl) });
          return 'OK';
        case 'dgChatTurnRenew':
          if (!e || e.value !== token) return 0;
          e.expiresAt = clock.now() + Number(ttl);
          return 1;
        case 'dgChatTurnRelease':
          if (!e || e.value !== token) return 0;
          keys.delete(key);
          return 1;
        default:
          throw new Error(`ERR unknown command '${name}'`);
      }
    },
  };
  return redis;
}

module.exports = { createFakeTurnLockRedis };
