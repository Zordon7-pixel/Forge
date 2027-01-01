const assert = require('node:assert/strict');

// Keep safety fixtures read-only apart from recording synthetic reservations.
// Every request must reserve exactly once per actual model call, including zero
// for safety holds, invalid requests and cached results.
module.exports = (fixture, kind, forbid) => async (owner, fn, options) => {
  const state = fixture();
  if (owner !== state.owner || options?.userLock !== 'update') return forbid('unexpected mutation');
  return fn({
    async get(sql, params) {
      if (params[0] !== owner) return forbid('foreign usage');
      if (/^SELECT is_pro, subscription_status, subscription_ends_at FROM users /.test(sql)) {
        return { is_pro: 0, subscription_status: 'free', subscription_ends_at: null };
      }
      if (/^SELECT COUNT\(\*\) as cnt FROM ai_usage /.test(sql)) return { cnt: 0 };
      return forbid(sql);
    },
    async run(sql, params) {
      if (!/^INSERT INTO ai_usage /.test(sql)) return forbid(sql);
      assert.equal(params[1], owner);
      assert.equal(params[2], kind);
      state.reservations = (state.reservations || 0) + 1;
      return { changes: 1 };
    },
  });
};
