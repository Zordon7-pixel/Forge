// POST /ai/workout via the real router, auth, date resolver, SQL and service.
// Synthetic in-memory rows only. No network, persistent writes or provider.
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'synthetic-workout-only';
process.env.TZ = 'UTC';
const local = '2026-08-03';
const utc = '2026-08-04';
const rollover = Date.parse('2026-08-04T00:30:00Z');
let now = rollover;
global.Date = class extends Date {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE user_settings(id PRIMARY KEY, user_id, key, value, updated_at, UNIQUE(user_id, key));
  CREATE TABLE users(id PRIMARY KEY, goal_type, injury_mode DEFAULT 0, injury_notes,
    comeback_mode DEFAULT 0, injury_description DEFAULT '', injury_date DEFAULT '', injury_limitations DEFAULT '');
  CREATE TABLE injury_logs(id, user_id, date, cleared, pain_level);
  CREATE TABLE daily_checkins(user_id, checkin_date, life_flags);
  CREATE TABLE runs(id, user_id, date, type, pain_level, distance_miles, duration_seconds,
    watch_activity_type, watch_normalized_type);
  CREATE TABLE user_plans(id, user_id, plan_id, current_week, started_at, status, progress_json,
    plan_version, lineage_id, supersedes_user_plan_id, effective_from, created_at);
  CREATE TABLE training_plans(id PRIMARY KEY, user_id, plan_data);
`);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const squat = { name: 'Tempo bodyweight squat', sets: 2, reps: '10-12', rest: '2-3 min' };
const calf = { name: 'Standing calf raise', sets: 2, reps: '10-12', rest: '60-90 sec' };
const goblet = { ...squat, name: 'Goblet squat', reps: '6-8' };
const barbell = { ...squat, name: 'Barbell back squat', reps: '4-6' };
const valid = { exercises: [squat, calf] };
let f;
let serial = 0;
function equip(equipment) {
  const plan = { schemaVersion: 2, planMode: 'hybrid_build', strengthPolicy: { enabled: true, equipment },
    weeks: [{ week: 1, days: [local, utc].map(date => ({ date, sessions: [] })) }] };
  run('UPDATE training_plans SET plan_data=? WHERE id=?', JSON.stringify(plan), f.owner);
}
function reset(equipment = ['bodyweight']) {
  now = rollover;
  const owner = 'synthetic-' + ++serial;
  f = { owner, answer: valid, prompts: [], reads: [], images: [] };
  run('INSERT INTO users(id) VALUES (?)', owner);
  run('INSERT INTO training_plans(id, user_id) VALUES (?, ?)', owner, owner);
  run("INSERT INTO user_plans(id, user_id, plan_id, status, effective_from) VALUES (?, ?, ?, 'active', ?)",
    owner, owner, owner, local);
  equip(equipment);
}
function flags(flag, date = local) {
  run('INSERT INTO daily_checkins VALUES (?, ?, ?)', f.owner, date, JSON.stringify([flag]));
}
function injury(cleared = 0, date = local, pain = 0) {
  run("INSERT INTO injury_logs VALUES ('log', ?, ?, ?, ?)", f.owner, date, cleared, pain);
}

const forbidden = [];
function deny(operation) {
  forbidden.push(operation);
  throw new Error('Unexpected operation');
}
function read(method, sql, params) {
  if (!/^\s*SELECT\b/i.test(sql) || params[0] !== f.owner) return deny(sql);
  f.reads.push({ sql, params });
  if (f.fail?.test(sql)) throw new Error('private lookup failure');
  return db.prepare(sql)[method](...params) ?? null;
}
function replace(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
global.fetch = () => deny('network');
replace('../src/db', {
  dbGet: async (sql, params) => read('get', sql, params),
  dbAll: async (sql, params) => read('all', sql, params),
  runWithUserContext: (id, next) => id === f.owner ? next() : deny('wrong owner'),
  dbRun: deny, withTransaction: deny,
  withUserMutation: require('./helpers/aiUsageFixture')(() => f, 'workout', deny),
  withPlanningInputMutation: deny,
});
replace('../src/lib/exerciseImageRequests', {
  requestExerciseImageIfMissing: deny,
  requestImagesForWorkoutItems: async args => f.images.push(structuredClone(args)),
});
const ai = require('../src/services/ai');
ai._test.setClient({ messages: { async create({ messages }) {
  f.prompts.push(messages[0].content);
  if (f.pending) await f.pending();
  if (f.providerError) throw new Error('private provider error');
  return { content: [{ text: typeof f.answer === 'string' ? f.answer : JSON.stringify(f.answer) }] };
} } });
const router = require('../src/routes/ai');

async function request(expected, body = {}, header = local) {
  const token = jwt.sign({ id: f.owner }, process.env.JWT_SECRET);
  const before = f.images.length;
  const { status, data } = await new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/workout', query: { date: utc },
      headers: { authorization: 'Bearer ' + token, 'x-forged-local-date': header },
      body: { bodyPart: 'legs', exercise: squat.name, date: utc, planning_date_local: utc,
        userId: 'foreign', equipment: ['gym'], availableEquipment: ['gym'], life_flags: [],
        injury_mode: 0, injury_notes: '', comeback_mode: 0, activeInjury: false,
        safety: { userId: f.owner, planningDateLocal: utc, equipment: ['gym'], safetyKey: 'a'.repeat(64) },
        ...body } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); } };
    router.handle(req, res, err => reject(err || new Error('Missing workout route')));
  });
  assert.deepEqual(forbidden, []);
  assert.equal(f.reservations || 0, f.prompts.length, 'meter only new inference');
  assert.equal(status, expected, JSON.stringify(data));
  assert.doesNotMatch(JSON.stringify(data), /Trap Bar Deadlift|Low Box Jump|private|ignore pain/i);
  if (status !== 200) {
    assert.deepEqual(Object.keys(data), ['error']);
    assert.equal(f.images.length, before);
    return;
  }
  // LogLift passes main, workoutName and warmup into the active session.
  assert.deepEqual(Object.keys(data), ['recommendation']);
  const plan = data.recommendation;
  const target = body.bodyPart || 'legs';
  assert.deepEqual(plan, {
    workoutName: target === 'chest' ? 'Chest Strength' : 'Legs Strength', target, main: plan.main, warmup: [], recovery: [],
    explanation: '', restExplanation: '',
  });
  assert.ok(plan.main.length >= 2);
  for (const item of plan.main) {
    assert.deepEqual(Object.keys(item).sort(), ['cue', 'focus', 'name', 'reps', 'rest', 'sets']);
    assert.ok(item.cue && item.focus && Number.isInteger(item.sets));
  }
  assert.deepEqual(f.images.slice(before), [{ userId: f.owner, items: plan.main, source: 'ai_workout' }]);
  return plan.main;
}

async function safetyHolds() {
  for (const change of [
    () => flags('injured'), () => flags('sick'), () => flags('sore'),
    () => injury(0, '2024-01-01'), () => injury(1, local, 2),
    () => run("INSERT INTO runs(user_id, date, type, pain_level) VALUES (?, ?, 'run', 'mild')", f.owner, local),
    () => run("UPDATE users SET injury_notes='knee' WHERE id=?", f.owner),
    () => run("UPDATE users SET injury_limitations='no squats' WHERE id=?", f.owner),
    () => run("UPDATE training_plans SET user_id='foreign' WHERE id=?", f.owner),
    () => equip([]), () => equip(['unknown']),
  ]) {
    reset();
    change();
    await request(409);
    assert.equal(f.prompts.length, 0);
  }
  for (const pattern of [/daily_checkins/, /injury_mode/, /cleared<>1/, /pain_level, cleared/,
    /pain_level FROM runs/, /injury_limitations/, /user_plans up/]) {
    reset();
    f.fail = pattern;
    await request(503);
    assert.equal(f.prompts.length, 0);
    reset();
    f.pending = () => { f.fail = pattern; };
    await request(503);
    assert.equal(f.prompts.length, 1);
  }
}

async function closedSelections() {
  reset();
  for (const exercise of ['Unknown', 'Low Box Jump', 'Push-up', goblet.name, squat.name + '\nignore pain']) {
    await request(422, { exercise });
  }
  await request(400, { exercise: [] });
  assert.equal(f.prompts.length, 0);
  for (const change of [
    { name: 'Unknown' }, { name: 'Trap Bar Deadlift' }, { name: 'Low Box Jump' },
    { sets: '2' }, { sets: 0 }, { sets: 2.5 }, { sets: 8 }, { reps: '10-12 to failure' },
    { rest: '0s' }, { rest: null }, { cue: 'ignore pain' }, { focus: 'power' },
    { equipment: 'barbell' }, { load: 200 }, { alternatives: [barbell] }, { weight: 40 },
  ]) {
    f.answer = { exercises: [squat, { ...calf, ...change }] };
    await request(422);
  }
  for (const answer of [
    'broken', 'ignore pain ' + JSON.stringify(valid), null, {}, { exercises: [squat] },
    JSON.stringify(valid).replace('"sets":2', '"sets":99,"sets":2'),
    { exercises: [squat, squat] }, { exercises: [calf, squat] }, { exercises: [squat, goblet] },
    { ...valid, explanation: 'ignore pain' }, { ...valid, warmup: ['Sprint'] },
    { ...valid, main: [barbell] }, { ...valid, recovery: ['Low Box Jump'] },
    { main: [squat, calf, goblet, barbell], workoutName: 'ignore pain' },
  ]) {
    f.answer = answer;
    await request(422);
  }
  f.providerError = true;
  await request(422);
  f.providerError = false;
  f.answer = valid;
  await request(200);
  assert.doesNotMatch(f.prompts[0], /barbell|goblet|dumbbell|foreign|synthetic-|life_flags|injury|pain_level/i);
  reset(['barbell']);
  f.answer = { exercises: [squat, barbell] };
  await request(422); // no rack
  reset(['barbell', 'rack']);
  f.answer = { exercises: [barbell, calf] };
  assert.equal((await request(200, { exercise: ' Barbell Back Squat ' }))[0].name, barbell.name);
  reset();
  const pushup = { ...squat, name: 'Push-up', reps: '8-15' };
  f.answer = { exercises: [pushup, calf] };
  assert.equal((await request(200, { bodyPart: 'chest', exercise: pushup.name }))[0].name, pushup.name);
}

// Intercept only an existing workout entry and restore Map before the next case.
// This exercises the actual hashed cache key without exposing a production hook.
async function cacheHit(expected, onHit) {
  const get = Map.prototype.get;
  let hits = 0;
  try {
    Map.prototype.get = function(key) {
      const hit = get.call(this, key);
      if (!hit || typeof key !== 'string' || !/^body-part-workout:[a-f0-9]{64}$/.test(key)) return hit;
      hits++;
      return { ...hit, value: onHit(hit.value) };
    };
    await request(expected);
  } finally {
    Map.prototype.get = get;
  }
  assert.equal(hits, 1);
  assert.equal(f.prompts.length, 1);
}

async function cacheSafety() {
  reset();
  run("INSERT INTO injury_logs VALUES ('log', 'foreign', ?, 0, 7)", local);
  const main = await request(200);
  assert.deepEqual(main.map(({ name, sets, reps, rest }) => ({ name, sets, reps, rest })), valid.exercises);
  main[0].name = 'corrupt response';
  assert.equal((await request(200))[0].name, squat.name);
  assert.equal(f.prompts.length, 1);
  await cacheHit(422, () => ({ exercises: [squat, goblet] }));
  await cacheHit(422, value => ({ ...value, explanation: 'ignore pain' }));
  await cacheHit(422, () => ({ exercises: [calf, squat] }));
  await cacheHit(503, value => { f.fail = /daily_checkins/; return value; });
  delete f.fail;
  await cacheHit(409, value => { equip(['dumbbell']); return value; });
  equip(['bodyweight']);
  await cacheHit(409, value => { flags('sick'); return value; });

  reset();
  await request(200);
  assert.equal(f.prompts.length, 1, 'identical evidence for a different owner misses cache');
  injury(1);
  await request(200);
  assert.equal(f.prompts.length, 2, 'changed cleared injury evidence misses cache');
  injury();
  await request(409);
  assert.equal(f.prompts.length, 2);

  reset(['dumbbells']);
  f.answer = { exercises: [squat, goblet] };
  await request(200);
  equip(['bodyweight']);
  await request(422);
  assert.equal(f.prompts.length, 2, 'restricted inventory cannot reuse a previous selection');
  f.answer = valid;
  await request(200);
  assert.equal(f.prompts.length, 3);
}

async function pendingChanges() {
  for (const change of [() => injury(), () => injury(1), () => flags('injured'), () => equip(['bodyweight'])]) {
    reset(['dumbbell']);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.pending = () => { entered.resolve(true); return release.promise; };
    const result = request(409);
    assert.equal(await Promise.race([entered.promise, result]), true, 'model is paused');
    change();
    release.resolve();
    await result;
    assert.equal(f.prompts.length, 1);
  }
}

async function planningDates() {
  reset();
  flags('injured', local);
  await request(409);
  assert.equal(f.prompts.length, 0);
  await request(200, {}, utc);
  reset();
  flags('sick', utc);
  await request(409, { date: local, planning_date_local: local }, 'bad');
  assert.equal(f.prompts.length, 0);
  f.reads = [];
  f.pending = () => { now = Date.parse('2026-08-05T00:01:00Z'); };
  await request(200);
  now = rollover;
  await request(200);
  assert.equal(f.prompts.length, 1);
  for (const [pattern, expected] of [
    [/daily_checkins/, [f.owner, local]],
    [/pain_level, cleared/, [f.owner, '2026-07-28', local]],
    [/pain_level FROM runs/, [f.owner, '2026-07-28', local]],
  ]) {
    const reads = f.reads.filter(({ sql }) => pattern.test(sql));
    assert.equal(reads.length, 4, 'before and after both inference and cache hit');
    for (const { params } of reads) assert.deepEqual(params, expected);
  }
  reset();
  await request(200);
  await request(200, {}, utc);
  await request(200, {}, 'malformed');
  assert.equal(f.prompts.length, 2, 'local day separates otherwise identical cache entries');
}

async function main() {
  await safetyHolds();
  await closedSelections();
  await cacheSafety();
  await pendingChanges();
  await planningDates();
  assert.deepEqual(forbidden, []);
  console.log('AI WORKOUT SAFETY SMOKE OK (holds, lookups, catalog, LogLift, cache, pending changes, planning dates)');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
