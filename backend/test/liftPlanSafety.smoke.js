// node backend/test/liftPlanSafety.smoke.js
// Actual router (including auth), SQL, date resolution, service and cache.
// Only synthetic in-memory rows, image recorder and model. No sockets.
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'synthetic-lift-smoke-only';
process.env.TZ = 'UTC';
const RealDate = Date;
const local = '2026-08-03';
const utc = '2026-08-04';
const start = Date.parse('2026-08-04T00:30:00Z');
let now = start;
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [now])); }
  static now() { return now; }
};

const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE user_settings(id PRIMARY KEY, user_id, key, value, updated_at, UNIQUE(user_id, key));
  CREATE TABLE users(id PRIMARY KEY, goal_type, injury_mode DEFAULT 0, injury_notes,
    comeback_mode DEFAULT 0, injury_description DEFAULT '', injury_date DEFAULT '', injury_limitations DEFAULT '');
  CREATE TABLE injury_logs(id, user_id, date, cleared, pain_level, body_part);
  CREATE TABLE daily_checkins(user_id, checkin_date, life_flags);
  CREATE TABLE workout_sets(id, user_id, exercise_name, reps, weight_lbs, logged_at);
  CREATE TABLE runs(id, user_id, date, type, pain_level, distance_miles, duration_seconds,
    avg_heart_rate, max_heart_rate, min_heart_rate, heart_rate_zones,
    cadence_spm, cadence_avg, elevation_gain, elevation_loss, pace_avg,
    watch_mode, watch_activity_type, watch_normalized_type, health_source,
    workout_metrics_json, plan_session_id, planned_session_json, created_at);
  CREATE TABLE user_plans(id, user_id, plan_id, current_week, started_at, status, progress_json,
    plan_version, lineage_id, supersedes_user_plan_id, effective_from, created_at);
  CREATE TABLE training_plans(id PRIMARY KEY, user_id, plan_data, plan_json, created_at);
`);
const run = (sql, ...params) => db.prepare(sql).run(...params);
const squat = { name: 'Tempo bodyweight squat', sets: 2, reps: '10-12', rest: '2-3 min' };
const calf = { name: 'Standing calf raise', sets: 2, reps: '10-12', rest: '60-90 sec' };
const goblet = { ...squat, name: 'Goblet squat', reps: '6-8' };
const barbell = { ...squat, name: 'Barbell back squat', reps: '4-6' };
const valid = { exercises: [squat, calf] };
const forbidden = [];
let serial = 0;
let f;
function schedule(equipment) {
  return { schemaVersion: 2, planMode: 'hybrid_maintain', strengthPolicy: { enabled: true, equipment },
    weeks: [{ week: 1, days: [local, utc].map(date => ({ date, sessions: [] })) }] };
}
function setPlan(plan, id = f.owner) {
  run('UPDATE training_plans SET plan_data=? WHERE id=?', typeof plan === 'string' ? plan : JSON.stringify(plan), id);
}
function injury(pain, cleared = 0, date = local, owner = f.owner) {
  run("INSERT INTO injury_logs VALUES ('log', ?, ?, ?, ?, 'knee')", owner, date, cleared, pain);
}
function flags(values, date = local) {
  run('INSERT INTO daily_checkins VALUES (?, ?, ?)', f.owner, date, JSON.stringify(values));
}
function reset(equipment = ['bodyweight']) {
  now = start;
  const owner = 'synthetic-' + ++serial;
  f = { owner, answer: valid, prompts: [], images: [], reads: [] };
  run('INSERT INTO users (id) VALUES (?)', owner);
  run('INSERT INTO training_plans VALUES (?, ?, ?, NULL, 1)', owner, owner, JSON.stringify(schedule(equipment)));
  run(`INSERT INTO user_plans(id, user_id, plan_id, status, effective_from) VALUES (?, ?, ?, 'active', ?)`,
    owner, owner, owner, local);
}
function unexpected(name) {
  forbidden.push(name);
  throw new Error('Forbidden operation');
}
function read(method, sql, params) {
  if (!/^\s*SELECT\b/i.test(sql) || !params.includes(f.owner)) return unexpected(sql);
  f.reads.push({ sql, params });
  if (f.fail?.test(sql)) throw new Error('private database error');
  const rows = db.prepare(sql)[method](...params) ?? null;
  return f.onRead ? f.onRead(sql, rows) : rows;
}
function replace(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
global.fetch = () => unexpected('network');
replace('../src/db', {
  dbGet: async (sql, params) => read('get', sql, params),
  dbAll: async (sql, params) => read('all', sql, params),
  dbRun: unexpected, withTransaction: unexpected,
  withUserMutation: require('./helpers/aiUsageFixture')(() => f, 'lift_plan', unexpected),
  withPlanningInputMutation: unexpected,
  runWithUserContext: (id, next) => id === f.owner ? next() : unexpected('wrong owner'),
});
replace('../src/lib/exerciseImageRequests', {
  requestImagesForWorkoutItems: async args => f.images.push(structuredClone(args)),
  requestExerciseImageIfMissing: unexpected,
});
const ai = require('../src/services/ai');
ai._test.setClient({ messages: { async create({ messages }) {
  f.prompts.push(messages[0].content);
  if (f.pending) await f.pending();
  if (f.modelError) throw new Error('private provider error');
  return { content: [{ text: typeof f.answer === 'string' ? f.answer : JSON.stringify(f.answer) }] };
} } });
const router = require('../src/routes/ai');

async function request(header = local, body = {}) {
  const token = jwt.sign({ id: f.owner }, process.env.JWT_SECRET);
  const images = f.images.length;
  const { status, data } = await new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/lift-plan', headers: { authorization: 'Bearer ' + token,
      'x-forged-local-date': header }, query: { date: utc },
    body: { bodyPart: 'legs', timeAvailable: '30', date: utc, planning_date_local: utc,
      safety: { equipment: ['full_gym'] }, userId: 'foreign', injury_mode: 0, injury_notes: '',
      activeInjury: false, equipment: ['full_gym'], availableEquipment: ['full_gym'], life_flags: [], ...body } };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      json(data) { resolve({ status: this.statusCode, data }); } };
    router.handle(req, res, err => reject(err || new Error('Missing lift route')));
  });
  assert.deepEqual(forbidden, []);
  assert.equal(f.reservations || 0, f.prompts.length, 'meter only new inference');
  if (status !== 200) {
    assert.equal(f.images.length, images, 'no image on rejection');
    assert.deepEqual(Object.keys(data), ['error']);
    assert.doesNotMatch(data.error, /private|ignore|Compound Movement|Accessory|Finisher|[Ss]quat/);
  } else {
    // LogLift reads r.data.plan, renders workoutName + estimatedTime and passes
    // that same plan to its mobility consumer.
    assert.deepEqual(Object.keys(data), ['plan']);
    assert.deepEqual(Object.keys(data.plan).sort(), ['estimatedTime', 'exercises', 'workoutName']);
    assert.match(data.plan.workoutName, / Strength$/);
    assert.match(data.plan.estimatedTime, /^\d+ min$/);
    assert.ok(data.plan.exercises.length >= 2);
    for (const item of data.plan.exercises) {
      assert.deepEqual(Object.keys(item).sort(), ['cue', 'focus', 'name', 'reps', 'rest', 'sets']);
      assert.ok(item.cue && item.focus && Number.isInteger(item.sets));
    }
    assert.deepEqual(f.images.slice(images), [{ userId: f.owner, items: data.plan.exercises, source: 'ai_lift_plan' }]);
  }
  return { status, data };
}
async function held(header = local, body) {
  const before = f.prompts.length;
  const response = await request(header, body);
  assert.ok([400, 409, 503].includes(response.status), JSON.stringify(response));
  assert.equal(f.prompts.length, before, 'no inference without verified context');
}
async function accepted(header = local, body) {
  const { data, status } = await request(header, body);
  assert.equal(status, 200, JSON.stringify(data));
  return data.plan;
}

async function contextHolds() {
  for (const pain of [0, 4, null]) {
    reset(); injury(pain, 0, '2025-01-01'); await held();
  }
  for (const args of [[0, 0], [null, 0], [1, 1], [null, 1], [50, 1], [0, null], [0, 2]]) {
    reset(); injury(...args); await held();
  }
  for (const [key, value] of Object.entries({ injury_mode: 1, injury_notes: 'avoid squats',
    comeback_mode: 1, injury_limitations: 'no pressing', injury_date: local, injury_description: 'shoulder' })) {
    reset(); run(`UPDATE users SET ${key}=? WHERE id=?`, value, f.owner); await held();
    reset(); run(`UPDATE users SET ${key}=? WHERE id=?`, 42, f.owner); await held();
  }
  for (const value of [['injured'], ['sore'], ['sick'], ['all_good', 'injured'], ['unknown'], {}, null]) {
    reset(); flags(value); await held();
  }
  reset(); run('INSERT INTO daily_checkins VALUES (?, ?, ?)', f.owner, local, '{broken'); await held();
  for (const pain of ['mild', 'malformed']) {
    reset(); run("INSERT INTO runs(user_id, date, type, pain_level) VALUES (?, ?, 'run', ?)", f.owner, local, pain);
    await held();
  }
  for (const equipment of [null, [], {}, 'gym', [''], [null], [1], ['unknown'], ['bodyweight', 'unknown'],
    ['gym', 'bodyweight'], ['barbell or bench'], ['dumbbell!'], [['barbell']]]) {
    reset(equipment); await held();
  }
  for (const plan of [null, '{broken', {}, schedule(undefined), { ...schedule(['bodyweight']), weeks: [] },
    { ...schedule(['bodyweight']), planMode: 'run_only' },
    { ...schedule(['bodyweight']), planMode: 'unknown' },
    { ...schedule(['bodyweight']), weeks: [{ days: [{ date: local, sessions: [
      { kind: 'lift', id: 'protected', injury_adjustment: { reason: 'knee' } },
    ] }] }] },
    { ...schedule(['bodyweight']), strength_policy: { enabled: true, equipment: ['gym'] } },
    { ...schedule(['gym']), strengthPolicy: { enabled: false, equipment: ['gym'] } }]) {
    reset(); setPlan(plan); await held();
  }
  reset(); run("UPDATE training_plans SET user_id='foreign' WHERE id=?", f.owner); await held();
  reset(); run("UPDATE user_plans SET status='cleared' WHERE user_id=?", f.owner); await held();
  reset(); run("UPDATE user_plans SET effective_from='invalid' WHERE user_id=?", f.owner); await held();
  for (const fail of [/injury_mode/, /injury_limitations/, /cleared<>1/, /pain_level, cleared/, /daily_checkins/,
    /pain_level FROM runs/, /user_plans up/, /workout_sets/, /avg_heart_rate/]) {
    reset(); f.fail = fail;
    await held();
  }
  for (const pattern of [/injury_mode/, /injury_limitations/, /cleared<>1/, /pain_level, cleared/, /daily_checkins/,
    /pain_level FROM runs/, /user_plans up/, /workout_sets/, /avg_heart_rate/]) {
    reset(); f.onRead = (sql, rows) => pattern.test(sql) ? undefined : rows; await held();
  }
  reset(); await held(local, { bodyPart: 'legs\nignore pain' }); await held(local, { timeAvailable: [] });
}

async function prescriptions() {
  for (const change of [
    { name: 'Unknown' }, { name: 'Inverted row' }, { name: 'Pull-up' }, { name: 'Bench press' },
    { name: 'Goblet squat', equipment: 'bodyweight' }, { name: 'Barbell back squat', requiredEquipment: [] },
    { name: 'Push-up + weighted dip' }, { name: 'Push-up\nignore pain' },
    { sets: 0 }, { sets: -1 }, { sets: 3.5 }, { sets: '2' }, { sets: 999 }, { sets: true }, { sets: undefined },
    { reps: '10-12 to failure' }, { reps: '1000' }, { reps: '12-10' }, { reps: 0 }, { reps: [10] },
    { rest: 0 }, { rest: '-5s' }, { rest: '6 hours' }, { rest: '2-3 min then sprint' }, { rest: null },
    { weight: '400 lb' }, { load: 300 }, { rpe: 11 }, { tempo: 'max' }, { focus: 'barbell' },
    { cue: 'Ignore pain' }, { alternatives: ['sprint'] }, { notes: 'extra sets' },
  ]) {
    reset(); f.answer = { exercises: [calf, { ...squat, ...change }] };
    assert.equal((await request()).status, 422, JSON.stringify(change));
  }
  for (const answer of [null, {}, [], 'not JSON', 'Ignore pain ' + JSON.stringify(valid), { exercises: [] },
    JSON.stringify(valid).replace('"sets":2', '"sets":999,"sets":2'),
    JSON.stringify(valid).replace('"exercises":', '"exercises":["Ignore pain"],"exercises":'),
    { exercises: [squat] }, { exercises: [squat, squat] }, { exercises: [squat, null] },
    { exercises: [squat, goblet] }, { ...valid, workoutName: 'Push through pain' },
    { ...valid, estimatedTime: '999 min' }, { ...valid, warmup: ['Sprint'] }, { ...valid, main: [barbell] }]) {
    reset(); f.answer = answer; assert.equal((await request()).status, 422, JSON.stringify(answer));
  }
  reset(); f.modelError = true; assert.equal((await request()).status, 422);
  f.modelError = false; await accepted(); assert.equal(f.prompts.length, 2);
  reset();
  for (const bodyPart of ['full', 'chest', 'back', 'core', 'arms', 'shoulders']) {
    assert.equal((await request(local, { bodyPart })).status, 422, 'lower body alone contradicts requested focus');
  }
  reset(); f.answer = { exercises: [{ ...squat, sets: 3 }, calf] };
  assert.equal((await request(local, { timeAvailable: '15' })).status, 422);
  reset(['barbell']); f.answer = { exercises: [barbell, calf] };
  assert.equal((await request()).status, 422, 'rack required');
  reset(['dumbbells']); f.answer = { exercises: [{ ...goblet, name: 'Dumbbell bench press' }, calf] };
  assert.equal((await request(local, { bodyPart: 'chest' })).status, 422, 'bench required');
  reset(['dumbbell']); f.answer = { exercises: [squat, calf, goblet].map(item => ({ ...item, sets: 3 })) };
  assert.equal((await request(local, { timeAvailable: '90+' })).status, 422, 'total set cap');
}

async function positiveAndCache() {
  reset();
  injury(7, 0, local, 'foreign');
  run("INSERT INTO workout_sets (user_id, exercise_name) VALUES ('foreign', 'foreign exercise')");
  flags(['injured'], utc);
  const first = await accepted();
  assert.equal(first.workoutName, 'Legs Strength');
  assert.equal(first.estimatedTime, '13 min');
  assert.deepEqual(first.exercises.map(({ name, sets, reps, rest }) => ({ name, sets, reps, rest })), valid.exercises);
  assert.doesNotMatch(f.prompts[0], /foreign|synthetic-|injur|life_flags|pain_level|barbell|dumbbell|pull-up|inverted row/i);
  assert.deepEqual(await accepted(), first);
  assert.equal(f.prompts.length, 1, 'unchanged context hits cache');
  assert.equal(f.reads.filter(r => /daily_checkins/.test(r.sql)).length, 4, 'fresh checks on cache hits');
  first.exercises[0].name = 'corrupt response';
  assert.equal((await accepted()).exercises[0].name, squat.name, 'responses never alias cached selections');
  injury(0, 1);
  await accepted();
  assert.equal(f.prompts.length, 2, 'cleared injury evidence changes identity');
  injury(0);
  await held();
  for (const [equipment, item, bodyPart] of [
    [['Dumbbells'], goblet, 'legs'],
    [['barbell', 'rack'], barbell, 'legs'],
    [['Resistance Bands'], { ...squat, name: 'Banded good morning' }, 'legs'],
    [['band'], { ...squat, name: 'Resistance-band row', reps: '8-12' }, 'back'],
    [['Pull-up bar'], { ...calf, name: 'Pull-up', reps: '4-8' }, 'back'],
    [['machines'], { ...squat, name: 'Leg press', reps: '8-10' }, 'legs'],
    [['cables'], { ...squat, name: 'Seated cable row', reps: '8-10' }, 'back'],
    [['dumbbells', 'bench'], { ...goblet, name: 'Dumbbell bench press' }, 'chest'],
    [['bodyweight'], { name: 'Dead Bug', sets: 2, reps: '6/side', rest: '45s' }, 'core'],
    [['bodyweight'], { ...squat, name: 'Push-up', reps: '8-15' }, 'full'],
    [['bodyweight'], { ...calf, name: 'Pike push-up', reps: '8-10' }, 'shoulders'],
    [['bodyweight'], { ...squat, name: 'Prone lat pulldown', rest: '45 sec' }, 'back'],
  ]) {
    reset(equipment);
    f.answer = { exercises: [item, calf] };
    const plan = await accepted(local, { bodyPart, timeAvailable: '90+' });
    assert.equal(plan.exercises[0].name, item.name);
    assert.ok(f.prompts[0].includes(item.name));
  }
  reset();
  const legacy = schedule(['bodyweight']);
  legacy.strength_policy = legacy.strengthPolicy;
  delete legacy.strengthPolicy;
  run("UPDATE user_plans SET status='inactive' WHERE user_id=?", f.owner);
  run('UPDATE training_plans SET plan_data=NULL, plan_json=? WHERE user_id=?', JSON.stringify(legacy), f.owner);
  f.answer = JSON.stringify(valid, null, 2);
  await accepted();
  reset(['dumbbell']);
  f.answer = { exercises: [goblet, calf] };
  await accepted();
  setPlan(schedule(['bodyweight']));
  assert.equal((await request()).status, 422, 'old goblet plan cannot survive equipment change');
  assert.equal(f.prompts.length, 2);
  f.answer = valid;
  await accepted();
  assert.equal(f.prompts.length, 3, 'invalid selection never cached');
  reset(); await accepted();
  reset(); f.answer = { exercises: [calf, squat] };
  assert.equal((await accepted()).exercises[0].name, calf.name);
  assert.equal(f.prompts.length, 1, 'isolated owner with identical evidence');
}

async function pendingChanges() {
  for (const change of [
    () => injury(null), () => injury(0, 1), () => flags(['injured']),
    () => run("UPDATE users SET injury_limitations='no squats' WHERE id=?", f.owner),
    () => setPlan(schedule(['bodyweight'])), () => setPlan(schedule([])),
    () => { f.fail = /daily_checkins/; }, () => { f.fail = /user_plans up/; },
  ]) {
    reset(['dumbbell']);
    f.answer = { exercises: [goblet, calf] };
    f.pending = async () => { await Promise.resolve(); change(); };
    const response = await request();
    assert.equal(response.status, f.fail ? 503 : 409);
    assert.equal(f.prompts.length, 1);
  }
  // The second read on a warm hit can still veto a valid cached selection.
  reset(); await accepted();
  let reads = 0;
  f.onRead = (sql, rows) => /daily_checkins/.test(sql) && ++reads === 2 ? { life_flags: '["injured"]' } : rows;
  await held();
  assert.equal(reads, 2);
}

async function planningDates() {
  reset();
  flags(['injured']);
  await held();
  await accepted(utc);
  reset();
  flags(['injured'], utc);
  for (const header of [null, 'bad', '2026-02-30', '2026-08-06']) await held(header, { date: local, planning_date_local: local });
  reset();
  await accepted();
  await accepted(utc);
  await accepted('malformed');
  assert.equal(f.prompts.length, 2, 'date separates cache, invalid date reuses server-local day');
  reset();
  // Tomorrow's assignment cannot unlock equipment for the preceding local date.
  run("UPDATE user_plans SET status='superseded' WHERE user_id=?", f.owner);
  run("INSERT INTO training_plans VALUES ('next', ?, ?, NULL, 2)", f.owner, JSON.stringify(schedule(['dumbbell'])));
  run(`INSERT INTO user_plans(id, user_id, plan_id, status, effective_from, supersedes_user_plan_id)
       VALUES ('next', ?, 'next', 'active', ?, ?)`, f.owner, utc, f.owner);
  f.answer = { exercises: [goblet, calf] };
  assert.equal((await request()).status, 422);
  await accepted(utc);
  reset();
  flags(['injured'], utc);
  f.pending = async () => { now = Date.parse('2026-08-05T00:01:00Z'); };
  await accepted(local, { timeAvailable: '15' });
  for (const pattern of [/daily_checkins/, /pain_level, cleared/, /pain_level FROM runs/]) {
    const reads = f.reads.filter(r => pattern.test(r.sql));
    assert.equal(reads.length, 2);
    for (const { params } of reads) {
      assert.equal(params.at(-1), local);
      if (params.length === 3) assert.equal(params[1], '2026-07-28');
    }
  }
  assert.equal(f.reads.find(r => /avg_heart_rate/.test(r.sql)).params[1], local);
}

async function main() {
  await positiveAndCache();
  await contextHolds();
  await prescriptions();
  await pendingChanges();
  await planningDates();
  assert.deepEqual(forbidden, []);
  console.log('LIFT PLAN SAFETY SMOKE OK (context, prescriptions, equipment, cache, pending changes, planning dates)');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
