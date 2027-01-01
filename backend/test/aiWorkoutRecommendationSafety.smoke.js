// GET /ai/workout-recommendation. Real auth, router, date resolution, SQL,
// plan visibility, model selection and cache. No sockets or persistent data.
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'synthetic-recommendation-only';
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
  CREATE TABLE workout_sessions(id, user_id, started_at, ended_at, muscle_groups, total_seconds);
  CREATE TABLE workout_sets(session_id, user_id, exercise_name, muscle_group, set_number, reps, weight_lbs, logged_at);
  CREATE TABLE runs(id, user_id, date, type, pain_level, distance_miles, duration_seconds,
    avg_heart_rate, max_heart_rate, min_heart_rate, heart_rate_zones, cadence_spm, cadence_avg,
    elevation_gain, elevation_loss, pace_avg, watch_mode, watch_activity_type, watch_normalized_type,
    health_source, workout_metrics_json, plan_session_id, planned_session_json, created_at);
  CREATE TABLE user_plans(id, user_id, plan_id, current_week, started_at, status, progress_json,
    plan_version, lineage_id, supersedes_user_plan_id, effective_from, created_at);
  CREATE TABLE training_plans(id PRIMARY KEY, user_id, plan_data, created_at);
`);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const squat = { name: 'Tempo bodyweight squat', sets: 2, reps: '10-12', rest: '2-3 min' };
const push = { ...squat, name: 'Push-up', reps: '8-15' };
const calf = { ...squat, name: 'Standing calf raise', rest: '60-90 sec' };
const deadBug = { name: 'Dead Bug', sets: 2, reps: '6/side', rest: '45s' };
const goblet = { ...squat, name: 'Goblet squat', reps: '6-8' };
const barbell = { ...squat, name: 'Barbell back squat', reps: '4-6' };
const valid = { exercises: [squat, push, calf, deadBug] };
const withFirst = item => ({ exercises: [item, push, calf, deadBug] });
const scheduledRun = { kind: 'run', type: 'quality', id: 'scheduled', distance_miles: 4 };
let f;
let serial = 0;
function schedule(equipment, sessions = []) {
  const plan = { schemaVersion: 2, planMode: 'hybrid_build', strengthPolicy: { enabled: true, equipment },
    weeks: [{ week: 1, days: [{ date: local, sessions }, { date: utc, sessions: [] }] }] };
  run('UPDATE training_plans SET plan_data=? WHERE id=?', JSON.stringify(plan), f.owner);
}
function reset(equipment = ['bodyweight']) {
  now = rollover;
  const owner = 'synthetic-' + ++serial;
  f = { owner, answer: valid, prompts: [], reads: [] };
  run('INSERT INTO users(id) VALUES (?)', owner);
  run('INSERT INTO training_plans(id,user_id) VALUES (?,?)', owner, owner);
  run("INSERT INTO user_plans(id,user_id,plan_id,status,effective_from) VALUES (?,?,?,'active',?)",
    owner, owner, owner, local);
  schedule(equipment);
}
function flags(flag, date = local) {
  run('INSERT INTO daily_checkins VALUES (?,?,?)', f.owner, date, JSON.stringify([flag]));
}
function injury(cleared = 0, pain = 0, date = local) {
  run("INSERT INTO injury_logs VALUES ('log',?,?,?,?)", f.owner, date, cleared, pain);
}

const forbidden = [];
function deny(operation) {
  forbidden.push(operation);
  throw new Error('Unexpected operation');
}
function read(method, sql, params) {
  if (!/^\s*SELECT\b/i.test(sql) || params[0] !== f.owner) return deny(sql);
  f.reads.push({ sql, params });
  if (f.fail?.test(sql)) throw new Error('private database failure');
  const result = db.prepare(sql)[method](...params) ?? null;
  return f.onRead ? f.onRead(sql, result) : result;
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
  withUserMutation: require('./helpers/aiUsageFixture')(() => f, 'workout_recommendation', deny),
  withPlanningInputMutation: deny,
});
replace('../src/lib/exerciseImageRequests', {
  requestImagesForWorkoutItems: deny, requestExerciseImageIfMissing: deny,
});
const ai = require('../src/services/ai');
ai._test.setClient({ messages: { async create({ messages }) {
  f.prompts.push(messages[0].content);
  if (f.pending) await f.pending();
  if (f.modelError) throw new Error('private model failure');
  const text = typeof f.answer === 'string' ? f.answer : JSON.stringify(f.answer);
  return { content: f.content || [{ text }] };
} } });
const router = require('../src/routes/ai');

async function request(expected, header = local, queryDate = utc) {
  const token = jwt.sign({ id: f.owner }, process.env.JWT_SECRET);
  const { status, data, cacheControl } = await new Promise((resolve, reject) => {
    const req = { method: 'GET', url: '/workout-recommendation',
      headers: { authorization: 'Bearer ' + token, 'x-forged-local-date': header },
      query: { date: queryDate, planning_date_local: utc, equipment: ['gym'], userId: 'foreign' },
      body: { date: utc, planning_date_local: utc, activeInjury: false, life_flags: [],
        userId: 'foreign', safety: { userId: f.owner, planningDateLocal: utc, equipment: ['gym'], safetyKey: 'a'.repeat(64) } } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      set(key, value) { if (key === 'Cache-Control') this.cacheControl = value; },
      json(data) { resolve({ status: this.statusCode, data, cacheControl: this.cacheControl }); } };
    router.handle(req, res, err => reject(err || new Error('Missing recommendation route')));
  });
  assert.deepEqual(forbidden, []);
  assert.equal(f.reservations || 0, f.prompts.length, 'meter only new inference');
  assert.equal(status, expected, JSON.stringify(data));
  assert.match(cacheControl, /no-store/);
  assert.doesNotMatch(JSON.stringify(data), /Trap Bar Deadlift|Low Box Jump|private|ignore pain|foreign|synthetic-/i);
  if (expected !== 200) {
    assert.deepEqual(Object.keys(data), ['error']);
    return;
  }
  // Exact LogLift envelope, watch steps and active workout fields.
  assert.deepEqual(Object.keys(data), ['recommendation']);
  const plan = data.recommendation;
  assert.deepEqual(plan, {
    workoutName: plan.workoutName, target: plan.target, main: plan.main,
    warmup: [], recovery: [], explanation: '', restExplanation: '',
  });
  assert.equal(plan.main.length, 4);
  for (const item of plan.main) {
    assert.deepEqual(Object.keys(item).sort(), ['cue', 'focus', 'name', 'reps', 'rest', 'sets']);
    assert.ok(item.cue && item.focus && item.name && item.reps && item.rest);
    assert.equal(item.sets, 2);
  }
  return plan;
}

async function holdsAndLookups() {
  for (const change of [
    () => flags('injured'), () => flags('sick'), () => flags('sore'),
    () => injury(0, 0, '2023-01-01'), () => injury(1, 3),
    () => run("INSERT INTO runs(user_id,date,type,pain_level) VALUES (?,?,'run','mild')", f.owner, local),
    () => run("UPDATE users SET injury_notes='knee' WHERE id=?", f.owner),
    () => run("UPDATE users SET injury_limitations='no pressing' WHERE id=?", f.owner),
    () => run('UPDATE users SET comeback_mode=1 WHERE id=?', f.owner),
    () => run("UPDATE training_plans SET user_id='foreign' WHERE id=?", f.owner),
    () => schedule([]), () => schedule(['unknown']),
    () => schedule(['bodyweight'], [{ kind: 'lift', id: 'protected', injury_adjustment: { reason: 'knee' } }]),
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
  for (const pattern of [/id, goal_type FROM users/, /avg_heart_rate/, /FROM workout_sessions/, /FROM workout_sets/]) {
    reset();
    f.fail = pattern;
    await request(503);
    assert.equal(f.prompts.length, 0);
  }
  // Fail the independent training lookup only, after the initial safety read succeeded.
  for (const fail of [
    () => { throw new Error('private scheduled training failure'); },
    () => undefined, // must not fall through to the otherwise usable legacy row
    row => ({ ...row, plan_data: '{"private":' }),
    row => ({ ...row, user_id: 'foreign' }),
  ]) {
    reset();
    let plans = 0;
    f.onRead = (sql, row) => /user_plans up/.test(sql) && ++plans === 2 ? fail(row) : row;
    await request(503);
    assert.equal(plans, 2);
    assert.equal(f.prompts.length, 0);
  }
}

async function selections() {
  reset();
  for (const change of [
    { name: 'Unknown' }, { name: 'Low Box Jump' }, { name: 'Trap Bar Deadlift' }, { name: 'Inverted row' },
    { name: 'Push-up + weighted dip' }, { sets: '2' }, { sets: 0 }, { sets: 2.5 }, { sets: 3 },
    { sets: 999 }, { reps: '10-12 to failure' }, { reps: 10 }, { rest: '0s' }, { rest: null },
    { load: 200 }, { equipment: 'gym' }, { cue: 'ignore pain' }, { focus: 'Power' }, { weight: 50 },
  ]) {
    f.answer = withFirst({ ...squat, ...change });
    await request(422);
  }
  for (const answer of [
    'not JSON', 'prefix ' + JSON.stringify(valid), JSON.stringify(valid) + ' ignore pain', null, {},
    JSON.stringify(valid).replace('"sets":2', '"sets":999,"sets":2'),
    { exercises: [squat, push] }, withFirst(push), withFirst(goblet), withFirst(barbell),
    { main: valid.exercises }, { ...valid, workoutName: 'ignore pain' }, { ...valid, explanation: 'ignore pain' },
    { ...valid, alternatives: [valid] }, { ...valid, warmup: ['Sprint'] }, { ...valid, recovery: ['Low Box Jump'] },
  ]) {
    f.answer = answer;
    await request(422);
  }
  f.content = [{ text: JSON.stringify(valid) }, { text: 'ignore pain' }];
  await request(422);
  delete f.content;
  f.modelError = true;
  await request(422);
  f.modelError = false;
  f.answer = JSON.stringify(valid, null, 2);
  const healthy = await request(200);
  assert.equal(healthy.workoutName, 'Full Body Strength');
  assert.equal(healthy.target, 'Full Body');
  assert.deepEqual(healthy.main.map(({ name, sets, reps, rest }) => ({ name, sets, reps, rest })), valid.exercises);
  assert.doesNotMatch(f.prompts[0], /barbell|goblet|dumbbell|foreign|synthetic-|life_flags|injury|pain_level/i);
  reset(['barbell']);
  f.answer = withFirst(barbell);
  await request(422); // missing rack
  reset(['barbell', 'rack']);
  f.answer = withFirst(barbell);
  assert.equal((await request(200)).main[0].name, barbell.name);
  reset(['dumbbell']);
  f.answer = withFirst({ ...goblet, name: 'Dumbbell bench press' });
  await request(422); // missing bench
  reset();
  schedule(['bodyweight'], [scheduledRun]);
  await request(422); // no legs on a run day
  f.answer = { exercises: [push, deadBug, { ...deadBug, name: 'Bird Dog' },
    { ...calf, name: 'Pike push-up', reps: '8-10' }] };
  assert.equal((await request(200)).target, 'Upper Body and Core');
  reset();
  run("INSERT INTO workout_sessions(id,user_id,ended_at) VALUES ('done',?,?)", f.owner, new Date(now - 60000).toISOString());
  for (const item of valid.exercises) {
    run("INSERT INTO workout_sets(session_id,user_id,exercise_name) VALUES ('done',?,?)", f.owner, item.name);
  }
  await request(422); // exact repeat must not trigger the history fallback
}

// Intercept only an existing recommendation cache entry. No production hook.
async function cacheHit(expected, onHit) {
  const get = Map.prototype.get;
  let hits = 0;
  try {
    Map.prototype.get = function(key) {
      const entry = get.call(this, key);
      if (!entry || typeof key !== 'string' || !/^workout-recommendation:[a-f0-9]{64}$/.test(key)) return entry;
      hits++;
      return { ...entry, value: onHit(entry.value) };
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
  run("INSERT INTO injury_logs VALUES ('log','foreign',?,0,8)", local);
  const first = await request(200);
  first.main[0].name = 'corrupt response';
  assert.equal((await request(200)).main[0].name, squat.name);
  for (const corrupt of [null, {}, withFirst(goblet), withFirst({ ...squat, rest: '0s' }),
    withFirst({ ...squat, cue: 'ignore pain' }), { ...valid, explanation: 'ignore pain' }]) {
    await cacheHit(422, () => corrupt);
  }
  await cacheHit(503, value => { f.fail = /daily_checkins/; return value; });
  delete f.fail;
  await cacheHit(503, value => { f.fail = /user_plans up/; return value; });
  delete f.fail;
  await cacheHit(422, value => { schedule(['dumbbell']); return value; });
  schedule(['bodyweight']);
  await cacheHit(409, value => { flags('sick'); return value; });

  reset();
  await request(200);
  assert.equal(f.prompts.length, 1, 'identical evidence for another owner misses cache');
  injury(1);
  await request(200);
  assert.equal(f.prompts.length, 2, 'cleared injury evidence changes cache identity');
  injury();
  await request(409);
  assert.equal(f.prompts.length, 2);

  reset(['dumbbells']);
  f.answer = withFirst(goblet);
  await request(200);
  schedule(['bodyweight']);
  await request(422);
  assert.equal(f.prompts.length, 2, 'restricted equipment cannot reuse a previous selection');
  f.answer = valid;
  await request(200);
  assert.equal(f.prompts.length, 3, 'invalid output was not cached');
}

async function pendingChanges() {
  for (const [expected, change] of [
    [409, () => injury()], [409, () => flags('injured')], [409, () => flags('sick')],
    [422, () => injury(1)], [422, () => schedule(['bodyweight'])],
    [422, () => schedule(['dumbbell'], [scheduledRun])],
  ]) {
    reset(['dumbbell']);
    f.answer = withFirst(goblet);
    const entered = Promise.withResolvers();
    const release = Promise.withResolvers();
    f.pending = () => { entered.resolve(true); return release.promise; };
    const result = request(expected);
    assert.equal(await Promise.race([entered.promise, result]), true, 'inference paused');
    change();
    release.resolve();
    await result;
    assert.equal(f.prompts.length, 1);
  }
}

async function planningDates() {
  reset();
  flags('injured', local);
  await request(409, local, utc);
  assert.equal(f.prompts.length, 0);
  await request(200, utc, local);
  reset();
  flags('sick', utc);
  await request(409, 'malformed', local);
  await request(409, null, local);
  await request(400, local, '2026-07-01');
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
    [/injury_limitations/, [f.owner]], [/injury_mode/, [f.owner]], [/cleared<>1/, [f.owner]],
  ]) {
    const reads = f.reads.filter(({ sql }) => pattern.test(sql));
    assert.equal(reads.length, 4, 'before and after both inference and cache hit');
    for (const { params } of reads) assert.deepEqual(params, expected);
  }
  const assignments = f.reads.filter(({ sql }) => /user_plans up/.test(sql));
  assert.equal(assignments.length, 8, 'safety and scheduled training before and after both requests');
  for (const { params } of assignments) assert.deepEqual(params, [f.owner]);
  for (const { sql, params } of f.reads) {
    if (/avg_heart_rate/.test(sql)) assert.deepEqual(params, [f.owner, local]);
    if (/FROM workout_sets/.test(sql)) assert.deepEqual(params, [f.owner, f.owner]);
  }
  reset();
  await request(200);
  await request(200, utc, local);
  await request(200, 'malformed', local);
  assert.equal(f.prompts.length, 2, 'local date separates otherwise identical evidence');
}

// Exercise the actual page handlers and Watch payload builder without React,
// native plugins, network requests or workout writes.
async function logLiftConsumer() {
  const { readFileSync } = require('node:fs');
  const { join } = require('node:path');
  const { runInNewContext } = require('node:vm');
  const source = file => readFileSync(join(__dirname, '../../frontend/src', file), 'utf8');
  const page = source('pages/LogLift.jsx').split('export default function LogLift() {')[1];
  const watch = source('services/WatchWorkoutService.js');
  const section = (text, start, end) => {
    const from = text.indexOf(start);
    const to = text.indexOf(end, from);
    assert.ok(from >= 0 && to > from, start);
    return text.slice(from, to);
  };
  reset();
  const recommendation = await request(200);
  const steps = runInNewContext([
    section(watch, 'function toNumber(', 'function parseMiles('),
    section(watch, 'function cleanTitle(', 'const METERS_PER_MILE'),
    '({' + section(watch, 'buildStrengthWorkout(', 'buildCanonicalWorkoutPayload(')
      + '}).buildStrengthWorkout(recommendation).steps',
  ].join('\n'), { recommendation });
  assert.deepEqual(structuredClone(steps), valid.exercises);

  const pending = Promise.withResolvers();
  let manual = recommendation;
  let automatic = recommendation;
  let navigation;
  const context = {
    equipmentReady: true, selectedMuscleGroup: 'legs', selectedExercise: squat, aiRecommendation: recommendation,
    navigator: { onLine: true }, muscleGroupsFromTarget: () => ['full'],
    api: { post: url => url === '/workouts/start' ? { data: { session: { id: 'synthetic' } } } : pending.promise },
    navigate: (url, { state }) => { navigation = { url, state: structuredClone(state) }; },
    useRef: current => ({ current }), setManualAiPlan: plan => { manual = plan; },
    setAiRecommendation: plan => { automatic = plan; },
    setManualAiError() {}, setManualAiLoading() {}, setAiLoading() {}, setLiftPlan() {},
    setLoading() {}, setFeedback() {}, setError() {}, track() {},
  };
  const handlers = runInNewContext([
    section(page, 'const aiRequests =', 'useEffect('),
    section(page, 'const beginAI =', 'const beginScheduled ='),
    section(page, 'const generateManualWorkout =', 'const acceptManualAiWorkout ='),
    '({ beginAI, generateManualWorkout, clearManualWorkout })',
  ].join('\n;'), context);
  await handlers.beginAI();
  assert.deepEqual(navigation, { url: '/workout/active/synthetic', state: {
    workoutName: recommendation.workoutName, exercises: recommendation.main, warmup: recommendation.warmup,
  } });
  const result = handlers.generateManualWorkout();
  assert.equal(manual, null, 'regeneration immediately retires the previous workout');
  handlers.clearManualWorkout();
  pending.resolve({ data: { recommendation } });
  await result;
  assert.equal(manual, null, 'late response cannot restore the old exercise selection');
  context.api.post = async () => { throw { response: { status: 409 } }; };
  await handlers.generateManualWorkout();
  assert.equal(automatic, null, 'a new safety hold retires the GET recommendation too');
}

async function main() {
  reset();
  const args = { userId: f.owner, recentRuns: [], recentWorkouts: [],
    todayTraining: { date: local, availableEquipment: ['bodyweight'], todayRun: null } };
  const safety = { userId: f.owner, planningDateLocal: local, safetyKey: 'a'.repeat(64), equipment: ['bodyweight'] };
  for (const bad of [null, { ...safety, userId: 'foreign' }, { ...safety, planningDateLocal: utc },
    { ...safety, safetyKey: '' }, { ...safety, hold: true }, { ...safety, equipment: [] },
    { ...safety, equipment: ['bodyweight', 'dumbbell'] }]) {
    assert.equal(await ai.generateWorkoutRecommendation({ ...args, safety: bad }), null);
  }
  assert.equal(f.prompts.length, 0);
  await holdsAndLookups();
  await selections();
  await cacheSafety();
  await pendingChanges();
  await planningDates();
  await logLiftConsumer();
  assert.deepEqual(forbidden, []);
  console.log('AI WORKOUT RECOMMENDATION SAFETY SMOKE OK (holds, lookups, catalog, LogLift, cache, drift, local dates, read-only)');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
