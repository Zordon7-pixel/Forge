// Real JWT/router, in-memory SQL, daily resolution, services and cache. No sockets.
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const jwt = require('jsonwebtoken');
process.env.JWT_SECRET = 'synthetic-lift-equipment';
const { localISODate } = require('../src/lib/requestPlanningDate');
const { addDays } = require('../src/lib/recentRunLoad');
const date = localISODate();
const db = new DatabaseSync(':memory:');
db.exec(`
  CREATE TABLE users(id PRIMARY KEY, goal_type, injury_mode DEFAULT 0, injury_notes,
    comeback_mode DEFAULT 0, injury_description DEFAULT '', injury_date DEFAULT '', injury_limitations DEFAULT '');
  CREATE TABLE user_settings(id PRIMARY KEY, user_id, key, value, updated_at, UNIQUE(user_id,key));
  CREATE TABLE injury_logs(id, user_id, date, cleared, pain_level);
  CREATE TABLE daily_checkins(user_id, checkin_date, life_flags);
  CREATE TABLE workout_sessions(id, user_id, started_at, ended_at, muscle_groups, total_seconds);
  CREATE TABLE workout_sets(id, session_id, user_id, exercise_name, muscle_group, set_number, reps, weight_lbs, logged_at);
  CREATE TABLE runs(id, user_id, date, type, pain_level, distance_miles, duration_seconds,
    avg_heart_rate, max_heart_rate, min_heart_rate, heart_rate_zones, cadence_spm, cadence_avg,
    elevation_gain, elevation_loss, pace_avg, watch_mode, watch_activity_type, watch_normalized_type,
    health_source, workout_metrics_json, plan_session_id, planned_session_json, created_at);
  CREATE TABLE user_plans(id, user_id, plan_id, current_week, started_at, status, progress_json,
    plan_version, lineage_id, supersedes_user_plan_id, effective_from, created_at);
  CREATE TABLE training_plans(id PRIMARY KEY, user_id, plan_data, plan_json, created_at);
  INSERT INTO user_settings VALUES ('other', 'foreign', 'lift_equipment', '["gym"]', CURRENT_TIMESTAMP);
`);
const run = (sql, ...params) => db.prepare(sql).run(...params);
let serial = 0;
let f;
function reset() {
  f = { owner: 'test-' + ++serial, prompts: [], reads: [], writes: 0, images: 0 };
  run('INSERT INTO users(id) VALUES (?)', f.owner);
}
const runDay = { date, sessions: [{ id: 'run', kind: 'run', type: 'easy' }] };
const rest = { date, sessions: [] };
const runOnly = day => ({ schemaVersion: 2, planMode: 'run_only', strengthPolicy: { enabled: false },
  weeks: [{ days: [day] }] });
const hybrid = equipment => ({ ...runOnly(rest), planMode: 'hybrid_build', strengthPolicy: { enabled: true, equipment } });
function assign(plan, owner = f.owner) {
  run('INSERT INTO training_plans(id,user_id,plan_data) VALUES (?,?,?)',
    f.owner, owner, typeof plan === 'string' ? plan : JSON.stringify(plan));
  run("INSERT INTO user_plans(id,user_id,plan_id,status,effective_from) VALUES (?,?,?,'active',?)",
    f.owner, f.owner, f.owner, date);
}
function injury() {
  run("INSERT INTO injury_logs VALUES ('old',?,'2020-01-01',0,0)", f.owner);
}
const forbidden = [];
function deny(operation) {
  forbidden.push(operation);
  throw new Error('Unexpected operation');
}
function read(method, sql, params) {
  if (!/^\s*SELECT\b/i.test(sql) || params[0] !== f.owner) return deny(sql);
  f.reads.push(sql);
  const row = db.prepare(sql)[method](...params) ?? null;
  return f.onRead ? f.onRead(sql, row) : row;
}
function replace(path, exports) {
  const id = require.resolve(path);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
global.fetch = () => deny('network');
replace('../src/db', {
  dbGet: async (sql, params) => read('get', sql, params),
  dbAll: async (sql, params) => read('all', sql, params),
  dbRun: deny, withTransaction: deny, withPlanningInputMutation: deny,
  runWithUserContext: (id, next) => id === f.owner ? next() : deny('owner'),
  async withUserMutation(id, fn, options) {
    if (options?.userLock === 'update') {
      return require('./helpers/aiUsageFixture')(() => f, f.callType, deny)(id, fn, options);
    }
    if (id !== f.owner || !f.saving) return deny('unguarded mutation');
    db.exec('BEGIN');
    try {
      const result = await fn({ get(sql, params) {
        if (!/^INSERT INTO user_settings/.test(sql) || params[1] !== id || params[2] !== 'lift_equipment') return deny(sql);
        f.writes++;
        const saved = db.prepare(sql).get(...params);
        return f.lost ? undefined : saved;
      } });
      if (f.failCommit) throw new Error('synthetic write failure');
      db.exec('COMMIT');
      return result;
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  },
});
replace('../src/lib/exerciseImageRequests', {
  requestExerciseImageIfMissing: deny, requestImagesForWorkoutItems: async () => { f.images++; },
});
const ai = require('../src/services/ai');
ai._test.setClient({ messages: { async create({ messages }) {
  f.prompts.push(messages[0].content);
  if (f.pending) await f.pending();
  return { content: [{ text: JSON.stringify({ exercises: f.answer }) }] };
} } });
const router = require('../src/routes/ai');

async function request(method, url, body = {}, authenticated = true) {
  const headers = { 'x-forged-local-date': date };
  if (authenticated) headers.authorization = 'Bearer ' + jwt.sign({ id: f.owner }, process.env.JWT_SECRET);
  const result = await new Promise((resolve, reject) => {
    const req = { method, url, headers, body, query: {} };
    const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
      set(key, value) { this[key] = value; },
      json(data) { resolve({ status: this.statusCode, data, cache: this['Cache-Control'] }); } };
    router.handle(req, res, err => reject(err || new Error('Route missing')));
  });
  assert.deepEqual(forbidden, []);
  if (result.status !== 200) assert.deepEqual(Object.keys(result.data), ['error']);
  return result;
}
const endpoint = '/lift-equipment';
async function save(equipment, status = 200) {
  f.saving = true;
  const result = await request('PUT', endpoint, { equipment, userId: 'foreign' });
  f.saving = false;
  assert.equal(result.status, status, JSON.stringify(result.data));
  return result.data.equipment;
}
async function load(expected) {
  const result = await request('GET', endpoint);
  assert.equal(result.status, 200);
  assert.match(result.cache, /no-store/);
  assert.deepEqual(result.data, { equipment: expected });
}

const push = { name: 'Push-up', sets: 2, reps: '8-15', rest: '2-3 min' };
const dead = { name: 'Dead Bug', sets: 2, reps: '6/side', rest: '45s' };
const squat = { ...push, name: 'Tempo bodyweight squat', reps: '10-12' };
const goblet = { ...push, name: 'Goblet squat', reps: '6-8' };
const upper = [push, dead, { ...dead, name: 'Bird Dog' }, { ...push, name: 'Pike push-up', reps: '8-10', rest: '60-90 sec' }];
const full = [push, dead, squat, upper[3]];
const routes = ['/lift-plan', '/workout', '/workout-recommendation'];
async function workout(url, expected, answer = full, bodyPart = 'chest') {
  const images = f.images;
  f.callType = url.slice(1).replaceAll('-', '_');
  f.answer = answer;
  const { status, data } = await request(url === routes[2] ? 'GET' : 'POST', url,
    { bodyPart, timeAvailable: '30', exercise: push.name, equipment: ['gym'] });
  assert.equal(f.reservations || 0, f.prompts.length, 'meter only new inference');
  assert.ok([expected].flat().includes(status), JSON.stringify({ url, expected, status, data }));
  if (status !== 200) assert.equal(f.images, images);
  else assert.deepEqual((data.plan?.exercises || data.recommendation.main).map(e => e.name), answer.map(e => e.name));
}

async function persistence() {
  reset();
  for (const method of ['GET', 'PUT']) assert.equal((await request(method, endpoint, { equipment: ['gym'] }, false)).status, 401);
  await load(null);
  for (const value of [null, 'gym', [], [42], ['bodyweight', 'unknown'], ['gym', 'rack'], ['barbell!']]) {
    await save(value, 400);
  }
  assert.equal(f.writes, 0);
  assert.deepEqual(await save(['Dumbbells']), ['bodyweight', 'dumbbell']);
  await load(['bodyweight', 'dumbbell']);
  for (const failure of ['lost', 'failCommit']) {
    f[failure] = true;
    await save(['gym'], 503);
    f[failure] = false;
    await load(['bodyweight', 'dumbbell']);
  }
  await save(['bodyweight']);
  await load(['bodyweight']);
  assert.equal(db.prepare("SELECT value FROM user_settings WHERE user_id='foreign'").get().value, '["gym"]');
}

async function availability(url) {
  reset();
  await workout(url, 409);
  assert.equal(f.prompts.length, 0);
  await save(['bodyweight']);
  await load(['bodyweight']);
  const restricted = [push, dead, goblet, upper[3]];
  await workout(url, 422, restricted);
  assert.doesNotMatch(f.prompts[0], /Goblet squat|Barbell|Dumbbell/i);
  await workout(url, 200);
  await save(['dumbbell']);
  await load(['bodyweight', 'dumbbell']);
  await workout(url, 200, restricted);
  await save(['bodyweight']);
  injury();
  f.reads = [];
  await workout(url, 409);
  assert.equal(f.reads.filter(sql => /cleared<>1/.test(sql)).length, 1);
  assert.equal(f.writes, 3);

  for (const plan of [runOnly(rest), runOnly({ ...runDay, date: addDays(date, 1) }), hybrid(undefined),
    hybrid(['barbell', 'dumbbell']), hybrid(['barbell', 'dumbbell', 'rack', 'bench']),
    hybrid(['barbell', 'dumbbell', 'rack', 'bench', 'cable', 'machines'])]) {
    reset();
    assign(plan);
    await load(null);
    await workout(url, 409);
    await save(['bodyweight']);
    await workout(url, 200);
    assert.doesNotMatch(f.prompts[0], /Goblet squat|Barbell|Dumbbell/i);
  }
  reset();
  assign({ ...hybrid(['dumbbell']), weeks: [{ days: [{ ...rest, date: addDays(date, 1) }] }] });
  await workout(url, 200, restricted);
  await save(['bodyweight']);
  await workout(url, 422, restricted);

  reset();
  await save(['bodyweight']);
  await workout(url, 200);
  assign(runOnly(rest));
  await workout(url, 200);
  assert.equal(f.prompts.length, 2, 'an otherwise equivalent assignment changes cache identity');
  run('UPDATE training_plans SET plan_data=? WHERE id=?', JSON.stringify(runOnly(runDay)), f.owner);
  await workout(url, 422);
  assert.equal(f.prompts.length, 3, 'a scheduled run retires a warm full-body menu');

  reset();
  assign(runOnly(runDay));
  await save(['bodyweight']);
  await workout(url, 422, full);
  assert.doesNotMatch(f.prompts[0], /squat|calf raise|"legs"/i);
  await workout(url, 200, upper);
  if (url !== routes[2]) {
    await workout(url, 422, full, 'legs');
    await workout(url, 422, full, 'full');
    assert.equal(f.prompts.length, 2);
  }
}

async function invalidEvidence(url) {
  for (const plan of [null, '{', {}, { weeks: [] }, runOnly({}), runOnly({ date, sessions: {} }),
    runOnly({ date: 'invalid', sessions: [] }), runOnly({ date, sessions: [null] }),
    runOnly({ date, sessions: [{ kind: 'unknown' }] }), hybrid(['unknown']), hybrid([]),
    { ...runOnly(rest), planMode: 'unknown' }, { ...runOnly(rest), schemaVersion: 'bad' },
    runOnly({ ...rest, injury_adjustment: { reason: 'protected' } })]) {
    reset();
    await save(['bodyweight']);
    assign(plan);
    await workout(url, [409, 503]);
    assert.equal(f.prompts.length, 0);
  }
  reset();
  await save(['bodyweight']);
  assign(runOnly(rest), 'foreign');
  await workout(url, 409);
  for (const pattern of [/user_plans up/, /SELECT \* FROM training_plans/, /user_settings/, /daily_checkins/]) {
    for (const fail of [() => undefined, () => { throw new Error('lookup failed'); }]) {
      reset();
      await save(['bodyweight']);
      f.onRead = (sql, row) => pattern.test(sql) ? fail() : row;
      await workout(url, 503);
      assert.equal(f.prompts.length, 0);
    }
  }
  for (const patch of [{ user_id: 'foreign' }, { key: 'other' }, { value: 'broken' }, { value: '["unknown"]' }]) {
    reset();
    assign(hybrid(['bodyweight']));
    await save(['bodyweight']);
    f.onRead = (sql, row) => /user_settings/.test(sql) ? { ...row, ...patch } : row;
    await workout(url, 503);
    assert.equal(f.prompts.length, 0);
  }
}

async function drift(url) {
  for (const change of [
    () => run('UPDATE user_settings SET value=? WHERE user_id=?', '["dumbbell"]', f.owner),
    () => assign(runOnly(rest)), () => assign(runOnly(runDay)), injury,
    () => run("INSERT INTO runs(user_id,date,type,pain_level) VALUES (?,?,'run','none')", f.owner, date),
  ]) {
    for (const cached of [false, true]) {
      reset();
      await save(['bodyweight']);
      const expected = url === routes[2] ? [409, 422] : 409;
      if (!cached) {
        f.pending = change;
        await workout(url, expected);
      } else {
        await workout(url, 200);
        const get = Map.prototype.get;
        let hits = 0;
        try {
          Map.prototype.get = function(key) {
            const hit = get.call(this, key);
            if (hit && typeof key === 'string' && /^(lift-plan|body-part-workout|workout-recommendation):[a-f0-9]{64}$/.test(key)) {
              hits++;
              change();
            }
            return hit;
          };
          await workout(url, expected);
        } finally {
          Map.prototype.get = get;
        }
        assert.equal(hits, 1);
      }
      assert.equal(f.prompts.length, 1);
    }
  }
}

async function main() {
  await persistence();
  for (const url of routes) {
    await availability(url);
    await invalidEvidence(url);
    await drift(url);
  }
  assert.deepEqual(forbidden, []);
  console.log('LIFT EQUIPMENT SMOKE OK (owner save/rollback, absence, restricted menus, run days, inference and cache drift on all three routes)');
}
main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
