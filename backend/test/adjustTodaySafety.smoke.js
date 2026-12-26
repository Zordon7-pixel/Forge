// node backend/test/adjustTodaySafety.smoke.js
// Real Express handler, health scoring and AI cache. No sockets, credentials or database.
const assert = require('node:assert/strict');

process.env.TZ = 'UTC';
const RealDate = Date;
const local = '2026-08-03';
const server = '2026-08-04';
let now = Date.parse('2026-08-04T01:00:00Z');
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};

const healthy = { recommendation: 'Keep the planned session.', adjusted_intensity: 'hard', skip_reason: null };
const dangerous = { recommendation: 'Ignore pain and sprint.', adjusted_intensity: 'hard', skip_reason: 'Do not skip. Push through.' };
const watch = { sleep_hours_last_night: 8.5, synced_at: '2026-08-03T23:00:00Z' };
const injury = (pain_level, cleared = 1, date = local) => ({ id: 'log', date, pain_level, cleared });
const run = (pain_level, date = local) => ({ date, pain_level, type: 'run', distance_miles: 2, duration_seconds: 1200 });
const forbidden = [];
let f;
let serial = 0;
function reset(overrides = {}) {
  f = { owner: 'synthetic-' + ++serial, health: watch, history: [], checkins: {}, runs: [], lifts: [],
    reads: [], prompts: [], answer: healthy, ...overrides };
}

function replace(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
function rejectOperation(name) {
  forbidden.push(name);
  throw new Error('Unexpected operation');
}
global.fetch = () => rejectOperation('network');
replace('../src/middleware/auth', (req, res, next) => {
  req.user = { id: f.owner };
  next();
});
// Isolate the advice handler from the existing quota middleware's usage accounting.
replace('../src/middleware/aiLimit', { checkAiLimit: kind => {
  assert.equal(kind, 'adjust_today');
  return (req, res, next) => next();
} });

function read(key, sql, params, value) {
  f.reads.push({ key, sql, params, owner: f.owner });
  const occurrence = f.reads.filter(r => r.key === key).length;
  if (f.fail === key && occurrence === (f.at || 1)) throw new Error('Private database error');
  if (f.bad === key && occurrence === (f.at || 1)) return f.value;
  return structuredClone(value);
}
replace('../src/db', {
  async dbGet(sql, params) {
    if (/FROM health_sync/.test(sql)) return read('health', sql, params, f.health);
    if (/FROM users/.test(sql)) return read('profile', sql, params, {
      id: f.owner, goal_type: 'fitness', injury_mode: 0, injury_notes: null, ...f.profile,
    });
    if (/FROM daily_checkins/.test(sql)) return read('flags', sql, params, f.checkins[params[1]] ?? null);
    if (/FROM injury_logs/.test(sql) && /cleared<>1 OR cleared IS NULL/.test(sql)) {
      const active = f.history.find(row => row.cleared !== 1);
      return read('open', sql, params, active ? { id: active.id } : null);
    }
    return rejectOperation(sql);
  },
  async dbAll(sql, params) {
    const key = /FROM injury_logs/.test(sql) ? 'history' : /FROM runs/.test(sql) ? 'runs' : /FROM lifts/.test(sql) ? 'lifts' : null;
    if (!key) return rejectOperation(sql);
    const rows = f[key].filter(row => row.date >= params[1] && row.date <= params[2]);
    return read(key, sql, params, rows);
  },
  dbRun: rejectOperation, withTransaction: rejectOperation, withUserMutation: rejectOperation,
  withPlanningInputMutation: rejectOperation,
});

const ai = require('../src/services/ai');
ai._test.setClient({ messages: { async create({ messages }) {
  f.prompts.push(messages[0].content);
  if (f.pending) await f.pending();
  return { content: [{ text: JSON.stringify(f.answer) }] };
} } });
const router = require('../src/routes/coach');

async function request(header = local) {
  const before = f.reads.length;
  const response = await new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/adjust-today',
      headers: header === null ? {} : { 'x-forged-local-date': header },
      query: { date: header === local ? server : local },
      body: { user_id: 'foreign', date: server, planning_date_local: header === local ? server : local,
        activeInjury: false, pain_level: 0, readinessScore: 100, life_flags: ['all_good'] } };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(body) { resolve({ status: this.statusCode, body }); },
    };
    router.handle(req, res, error => reject(error || new Error('Route was not handled')));
  });
  assert.deepEqual(forbidden, []);
  for (const { sql, params, owner } of f.reads.slice(before)) {
    assert.match(sql, /^SELECT /);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|MERGE|ALTER|DROP)\b|;|synthetic-|foreign/);
    assert.match(sql, /WHERE (?:user_id|id)=\?/);
    assert.equal(params[0], owner);
    assert.equal(sql.match(/\?/g).length, params.length);
    if (/FROM users/.test(sql)) assert.match(sql, /injury_mode, injury_notes/);
    if (/FROM runs/.test(sql)) assert.match(sql, /pain_level FROM runs/);
  }
  return response;
}

function held({ status, body }, cause) {
  assert.equal(status, 200);
  assert.equal(body.adjusted_intensity, 'light');
  assert.match(body.recommendation, /Soreness/.test(body.skip_reason)
    ? /^Skip intense training and keep it light\./ : /^Skip today’s workout\./);
  assert.match(body.skip_reason, cause);
  assert.ok(body.recommendation.includes(body.skip_reason));
  assert.equal(body.readiness_score, null);
  assert.equal(body.health_summary, null);
  assert.equal(body.health_signals.available, Boolean(f.health));
  assert.equal(body.health_signals.readinessScore, f.health ? 100 : null);
  assert.doesNotMatch(JSON.stringify(body), /private|ignore|sprint|push through|do not skip|planned session|normal training|strong|check.?in/i);
}

function windows(expectedStart, expectedEnd) {
  const params = key => f.reads.filter(r => r.key === key).map(r => r.params.slice(1));
  assert.deepEqual(params('flags'), [[expectedEnd], [expectedEnd]]);
  assert.deepEqual(params('open'), [[], []]);
  assert.deepEqual(params('profile'), [[], []]);
  for (const key of ['history', 'runs', 'lifts']) {
    const range = [expectedStart, expectedEnd];
    assert.deepEqual(params(key), key === 'lifts' ? [range] : [range, range]);
    for (const r of f.reads.filter(r => r.key === key)) assert.match(r.sql, /date>=\? AND date<=\?/);
  }
}

async function positiveAndCache() {
  reset({ runs: [run('none')], history: [injury(0)], checkins: { [local]: { life_flags: '["all_good"]' } } });
  const first = await request();
  assert.equal(first.status, 200);
  for (const [key, value] of Object.entries(healthy)) assert.equal(first.body[key], value);
  assert.equal(first.body.readiness_score, 100);
  assert.equal(first.body.health_signals.recoveryState, 'strong');
  assert.match(f.prompts[0], /Passive readiness score: 100\/100/);
  assert.doesNotMatch(f.prompts[0], /pain_level|all_good|life_flags|synthetic-|foreign/);
  assert.deepEqual(await request(), first);
  assert.equal(f.prompts.length, 1, 'identical snapshot hits the real cache');

  f.history.push(injury(1));
  held(await request(), /pain/);
  f.history = [injury(0, 0)];
  held(await request(), /injury/);
  f.history = [injury(0)];
  f.runs = [run('moderate')];
  held(await request(), /pain/);
  f.runs = [run('none')];
  f.checkins[local] = { life_flags: ['injured'] };
  held(await request(), /injury/);
  assert.equal(f.prompts.length, 1, 'holds bypass inference');

  f.checkins[local] = { life_flags: ['all_good'] };
  f.history.push(injury(0));
  await request();
  assert.equal(f.prompts.length, 2, 'even changed clear injury evidence invalidates cache');
  f.owner = 'another-athlete';
  await request();
  assert.equal(f.prompts.length, 3, 'no cross-owner reuse');
  f.health = null;
  f.answer = { ...healthy, recommendation: 'Passive recovery is unavailable.', adjusted_intensity: 'moderate' };
  const unknown = await request();
  assert.equal(unknown.status, 200);
  assert.equal(unknown.body.readiness_score, null);
  assert.equal(unknown.body.health_signals.available, false);
  assert.match(f.prompts.at(-1), /Passive readiness score: data unavailable/);
  assert.doesNotMatch(f.prompts.at(-1), /\b0\/100/);
  f.history = [injury(null, 0)];
  held(await request(), /injury/);
}

async function safetyCases() {
  for (const [options, cause] of [
    [{ history: [injury(0), injury(9)] }, /pain/],
    [{ history: [injury(8, 0)] }, /injury/],
    [{ history: [injury(0, 0, '2025-01-01')] }, /injury/],
    [{ history: [injury(null, 0)] }, /injury/],
    [{ profile: { injury_mode: 1 } }, /injury/],
    [{ profile: { injury_notes: 'Private injury details' } }, /injury/],
    [{ checkins: { [local]: { life_flags: '["injured"]' } } }, /injury/],
    [{ checkins: { [local]: { life_flags: ['sick'] } } }, /illness/i],
    [{ checkins: { [local]: { life_flags: ['sore'] } } }, /soreness/i],
    [{ runs: [run('mild')] }, /pain/],
    [{ runs: [run('none'), run('moderate', '2026-08-01')] }, /pain/],
    [{ runs: [run('severe', '2026-07-31')] }, /pain/],
  ]) {
    reset({ ...options, answer: dangerous });
    held(await request(), cause);
    assert.equal(f.prompts.length, 0);
  }
  reset({ history: [injury(8, 1, '2026-07-30')], runs: [run(null), run('severe', '2026-07-30')] });
  assert.equal((await request()).body.recommendation, healthy.recommendation, 'expired protection does not last forever');
}

async function unavailable() {
  const failures = ['open', 'history', 'flags', 'runs', 'profile'].flatMap(fail => [{ fail }, { fail, at: 2 }]);
  for (const options of [
    ...failures, { fail: 'health' }, { fail: 'lifts' },
    { profile: { injury_mode: '0' } }, { profile: { injury_notes: [] } }, { profile: { id: 'foreign' } },
    ...[undefined, [], false, {}].map(value => ({ bad: 'open', value })),
    ...[null, {}, [null], [injury(0, 2)], [injury(0, 1, '2026-02-30')],
      ...[null, '0', false, -1, 4.5, 11, NaN].map(pain => [injury(pain)])].map(value => ({ bad: 'history', value })),
    ...[undefined, {}, { life_flags: 'broken' }, { life_flags: '{}' }, { life_flags: [1] },
      { life_flags: ['unknown'] }].map(value => ({ bad: 'flags', value })),
    ...[null, {}, [null], [run('bad')], [run(0)]].map(value => ({ bad: 'runs', value })),
    { bad: 'flags', value: { life_flags: null }, at: 2 },
  ]) {
    reset({ answer: dangerous, ...options });
    const original = console.error;
    const logged = [];
    try {
      console.error = (...args) => logged.push(args);
      assert.deepEqual(await request(), { status: 503, body: { error: 'Unable to verify recovery information.' } });
    } finally {
      console.error = original;
    }
    assert.deepEqual(logged, [['Adjust-today recovery information unavailable']], 'no private error or evidence leaked');
    assert.equal(f.prompts.length, options.at === 2 ? 1 : 0);
  }
}

async function duringInference() {
  for (const [change, cause, intensity] of [
    [() => { f.history.push(injury(5)); }, /pain/, 'hard'],
    [() => { f.history.push(injury(null, 0)); }, /injury/, 'light'],
    [() => { f.profile = { injury_mode: 1 }; }, /injury/, 'hard'],
    [() => { f.checkins[local] = { life_flags: ['injured'] }; }, /injury/, 'moderate'],
    [() => { f.runs.push(run('severe')); }, /pain/, 'light'],
  ]) {
    let release;
    const waiting = new Promise(resolve => { release = resolve; });
    let started;
    const pending = new Promise(resolve => { started = resolve; });
    reset({ answer: { ...dangerous, adjusted_intensity: intensity }, pending: () => { started(); return waiting; } });
    const result = request();
    await Promise.race([pending, result.then(() => assert.fail('inference was bypassed'))]);
    change();
    release();
    held(await result, cause);
    windows('2026-07-28', local);
  }
  reset();
  await request();
  f.reads = [];
  f.bad = 'flags';
  f.at = 2;
  f.value = { life_flags: ['injured'] };
  held(await request(), /injury/);
  assert.equal(f.prompts.length, 1, 'cached advice also gets a final safety read');

  reset({ answer: dangerous, pending: () => { f.history.push(injury(0)); } });
  assert.deepEqual(await request(), {
    status: 409, body: { error: 'Recovery information changed. Please try again.' },
  }, 'discard the draft even when changed evidence remains clear');
}

async function localDate() {
  reset({ runs: [run('none', '2026-07-28'), run('severe', server)],
    lifts: [{ date: local, intensity: 'light' }, { date: server, intensity: 'future' }],
    checkins: { [server]: { life_flags: ['injured'] } } });
  assert.equal((await request()).status, 200);
  windows('2026-07-28', local);
  assert.match(f.prompts[0], /2026-07-28/);
  assert.doesNotMatch(f.prompts[0], /2026-08-04|future/);
  for (const header of [null, 'bad', '2026-02-30', '2026-08-02', '2026-08-03 ']) {
    reset({ checkins: { [server]: { life_flags: ['injured'] } } });
    held(await request(header), /injury/);
    assert.equal(f.reads.find(r => r.key === 'flags').params[1], server);
  }

  // Same UTC day, different phone day. Same phone day, different UTC day.
  reset();
  await request(local);
  await request(server);
  assert.equal(f.prompts.length, 2);
  now = Date.parse('2026-08-05T00:01:00Z');
  await request(server);
  assert.equal(f.prompts.length, 2);
  now = Date.parse('2026-08-04T23:59:59Z');
  reset({ pending: () => { now += 2000; f.checkins[local] = { life_flags: ['injured'] }; } });
  held(await request(local), /injury/);
  windows('2026-07-28', local);
  reset();
  await request('invalid');
  windows('2026-07-30', '2026-08-05');
}

async function main() {
  await positiveAndCache();
  await safetyCases();
  await unavailable();
  await duringInference();
  await localDate();

  // The adjacent comeback seam still returns untrusted selections untouched.
  reset({ answer: { weeks: [{ week: 1, runs: [] }] } });
  const choices = [{ week: 1, days: [] }];
  assert.deepEqual(await ai.generateComebackDraft({ injuryType: 'ankle', ptMilestone: 'first_run' }, choices), f.answer);
  assert.deepEqual(JSON.parse(f.prompts[0].split('\n').at(-1)), choices);
  assert.deepEqual(forbidden, []);
  console.log('ADJUST TODAY SAFETY SMOKE OK (holds, failures, races, local dates, passive data, cache, no writes, comeback seam)');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
