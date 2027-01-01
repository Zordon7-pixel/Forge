// Exercise the real middleware and run-brief route without a listener or provider.
const assert = require('node:assert/strict');
const { resolveEntitlement } = require('../src/lib/betaAccess');
const jwt = require('jsonwebtoken');
const fixture = require('./helpers/adaptiveShadowDb').createDb();
const { db, hooks } = fixture;
const now = new Date('2027-01-01T00:00:00.000Z');
const comp = { is_pro: 1, subscription_status: 'comp', subscription_ends_at: now.toISOString() };
for (const betaEnabled of [false, true]) {
  const decision = resolveEntitlement(comp, { now, betaEnabled });
  assert.equal(decision.compStatus, 'expired');
  assert.equal(decision.accessSource, betaEnabled ? 'beta' : 'free');
  assert.equal(decision.effectivePremiumAccess, betaEnabled);
  assert.equal(decision.isPaid, false);
  assert.equal(decision.paidTier, null);
  assert.equal(decision.effectiveAt, now.toISOString());
}
for (const [ends, premium] of [[null, true], [undefined, false], ['invalid', false]]) {
  const decision = resolveEntitlement({ ...comp, subscription_ends_at: ends }, { now, betaEnabled: false });
  assert.equal(decision.effectivePremiumAccess, premium);
}
for (const status of ['past_due', 'unpaid', 'cancelled', 'canceled']) {
  const decision = resolveEntitlement({ is_pro: 1, subscription_status: status }, { betaEnabled: false });
  assert.equal(decision.paidStatus, status);
  assert.equal(decision.effectivePremiumAccess, false);
}

process.env.JWT_SECRET = 'synthetic-j09-allowance-only';
process.env.FORGE_BETA_ACCESS = 'true';
const id = 'allowance';
db.exec('CREATE TABLE ai_usage(id TEXT PRIMARY KEY, user_id TEXT, call_type TEXT, created_at TEXT)');
db.prepare("INSERT INTO users(id,name,email,password_hash) VALUES (?,?,'usage@example.invalid','')").run(id, id);
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: {
  ...fixture.exports,
  runWithUserContext: (_id, next) => next(),
  dbAll: async () => [], // no past runs or lifts
} };
const ai = require('../src/services/ai');
let calls = 0;
ai._test.setClient({ messages: { async create() {
  calls++;
  return { content: [{ text: '{"effort":"Easy"}' }] };
} } });
const router = require('../src/routes/ai');
const { checkAiLimit } = require('../src/middleware/aiLimit');
const token = jwt.sign({ id }, process.env.JWT_SECRET);
const count = () => db.prepare('SELECT COUNT(*) AS n FROM ai_usage').get().n;
function request(kind) {
  return new Promise((resolve, reject) => {
    const req = { method: 'GET', url: '/run-brief', query: {}, headers: { authorization: 'Bearer ' + token } };
    const res = {
      statusCode: 200,
      status(status) { this.statusCode = status; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    if (kind) return checkAiLimit(kind)({ user: { id } }, res, () => res.json({ ok: true }));
    router.handle(req, res, err => reject(err || new Error('Missing run brief route')));
  });
}

async function main() {
  for (const bad of [null, undefined, -1, NaN, 'bogus', 0.5]) {
    hooks.after = (_method, sql, row) => sql.includes('FROM ai_usage') ? { cnt: bad } : row;
    const response = await request();
    assert.equal(response.status, 503);
    assert.equal(response.body.code, 'USAGE_ALLOWANCE_UNAVAILABLE');
    assert.match(response.body.error, /try again/i);
  }
  hooks.after = (_method, sql, row) => sql.includes('SELECT is_pro') ? null : row;
  assert.equal((await request()).status, 503);
  hooks.after = (_method, sql, row) => sql.includes('INSERT INTO ai_usage') ? { changes: 0 } : row;
  assert.equal((await request()).status, 503);
  assert.equal(count(), 0);
  assert.equal(calls, 0);
  delete hooks.after;
  assert.equal((await request()).status, 200);
  assert.equal((await request()).status, 200);
  assert.equal(count(), 1);
  assert.equal(calls, 1);

  for (let i = 1; i < 10; i++) assert.equal((await request('probe')).status, 200);
  const capped = await request('probe');
  assert.equal(capped.status, 429);
  assert.equal(capped.body.calls_cap, 10);
  assert.equal(count(), 10);
  process.env.FORGE_BETA_ACCESS = 'false';
  assert.equal((await request('probe')).body.limit, 'monthly_calls');
  db.exec('DELETE FROM ai_usage');
  for (let i = 0; i < 3; i++) assert.equal((await request('adjust_today')).status, 200);
  assert.equal((await request('adjust_today')).body.limit, 'weekly_calls');
  assert.equal(count(), 3);
  assert.equal((await request('probe')).status, 200);
  console.log('J09 ACCESS ALLOWANCE OK (expiry, unknown counts, rollback, cache, daily/monthly/weekly caps)');
}

main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
