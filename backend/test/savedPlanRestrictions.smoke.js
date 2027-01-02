// Synthetic owner, real route handlers and an in-memory planning transaction.
// No network, PostgreSQL or model requests.
const assert = require('node:assert/strict');
const test = require('node:test');
const { upcomingLift, checkRestrictionEndpoints } = require('./helpers/restrictionEndpoints');
const { createDb } = require('./helpers/adaptiveShadowDb');
const fixture = createDb();
const { db } = fixture;
function replace(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
replace('../src/db', fixture.exports);
replace('../src/lib/exerciseImageRequests', { requestImagesForWorkoutItems: async () => {} });
let inferences = 0;
let weeklyInsight = 'Synthetic weekly coaching';
let duringInference = () => {};
replace('../src/services/ai', {
  async generateRunBrief() { return {}; },
  async generateWeeklyInsight() {
    inferences++;
    duringInference();
    return weeklyInsight;
  },
});
const plans = require('../src/routes/plans')._test;
const { heldAdjustment } = require('../src/lib/adjustTodaySafety');
const owner = 'synthetic-athlete';
const today = new Date().toISOString().slice(0, 10);
const clock = { planning_date_local: today, planning_timezone: 'UTC', timezone_offset_minutes: 0 };
const options = { goalBackwardDependencies: { mode: 'off', telemetrySink: () => {} } };

async function call(route, path, body) {
  const method = body ? 'post' : 'get';
  const handler = require('../src/routes/' + route).stack.find(item =>
    item.route?.path === path && item.route.methods[method]).route.stack.at(-1).handle;
  const res = {
    statusCode: 200, headers: {},
    status(code) { this.statusCode = code; return this; },
    setHeader(key, value) { this.headers[key] = value; },
    json(value) { this.body = value; },
    send(value) { this.body = value; },
  };
  await handler({ user: { id: owner }, body: body || {}, query: {}, headers: { 'x-forged-local-date': today } }, res);
  return res;
}

function snapshot() {
  return ['training_plans', 'user_plans', 'workout_sessions'].map(table =>
    db.prepare('SELECT * FROM ' + table + ' WHERE user_id=?').all(owner));
}

test('Saved plan restrictions, replay, outage and recovery', async t => {
  t.after(() => db.close());
  const ui = await import('../../frontend/src/lib/dailyExecutionCore.js');
  const { workoutStartDecision } = await import('../../frontend/src/lib/todayPlanAccess.js');
  const { deriveTravelTrainingChoices } = await import('../../frontend/src/lib/travelTraining.js');
  db.exec(`CREATE TABLE personal_records(user_id TEXT, label TEXT, achieved_at TEXT);
    CREATE TABLE user_hr_profile(user_id TEXT, max_hr INTEGER, resting_hr INTEGER, lthr INTEGER,
      custom_zones_json TEXT, zone_model TEXT, source TEXT, updated_at TEXT);`);
  db.prepare(`INSERT INTO users(id,name,email,password_hash,planning_input_revision,goal_type,weekly_miles_current,is_pro,subscription_status)
    VALUES (?,'Synthetic','test@example.invalid','',1,'general_fitness',10,1,'active')`).run(owner);
  db.prepare("INSERT INTO injury_logs(id,user_id,pain_level,cleared) VALUES ('foreign','other',10,0)").run();
  const preview = () => plans.previewPlanForUser(owner, clock, options);
  const apply = p => plans.applyPlanCandidate(owner, p.id, { ...clock, choice: p.choice, candidate_hash: p.candidateHash }, options);
  const first = await preview();
  const saved = await apply(first);
  assert.equal(saved.status, 200, saved.error);
  const start = () => call('plans', '/today/start-access', { ...clock, activity: { kind: 'lift' } });
  const download = () => call('runs', '/today-workout.tcx');
  assert.equal((await start()).body.allowed, true);
  assert.match((await download()).body, /TrainingCenterDatabase/);
  const pending = await preview();
  const baseline = snapshot();
  const lift = upcomingLift(baseline[0][0], today);
  async function request(url, body) {
    const [, route, ...path] = url.split('/');
    const result = await call(route, '/' + path.join('/'), body);
    const headers = Object.fromEntries(Object.entries(result.headers).map(([key, value]) => [key.toLowerCase(), value]));
    return { status: result.statusCode, body: result.body, headers };
  }
  const endpoints = (code, label) => checkRestrictionEndpoints(t.test.bind(t), request, lift, code, label);
  await endpoints(null);
  const weekly = async () => {
    const response = await call('recap', '/weekly');
    assert.equal(response.statusCode, 200);
    assert.equal(response.body.is_pro, true);
    return response.body;
  };
  const normal = await weekly();
  assert.equal(normal.insight, weeklyInsight);
  weeklyInsight = null;
  const fallback = await weekly();
  assert.match(fallback.insight, /No runs logged/);
  weeklyInsight = normal.insight;
  await fixture.exports.withPlanningInputMutation(owner, tx => tx.run(
    "INSERT INTO injury_logs(id,user_id,date,body_part,pain_level,cleared) VALUES ('report',?,?,'neck',9,0)", [owner, today]));
  assert.equal((await call('checkin', '/today')).body.restriction.blocked, true);
  const rejected = await apply(pending);
  assert.equal(rejected.status, 409);
  assert.match(rejected.error, /injury/i);
  assert.equal((await apply(first)).replay, true);
  db.prepare('INSERT INTO daily_checkins(id,user_id,checkin_date,life_flags) VALUES (?,?,?,?)')
    .run('checkin', owner, today, '["traveling"]');

  async function verifyHold(status) {
    const revision = () => db.prepare('SELECT planning_input_revision FROM users WHERE id=?').get(owner).planning_input_revision;
    const before = revision();
    const auth = await start();
    assert.equal(auth.statusCode, status);
    assert.equal(auth.body.allowed, false);
    const rec = await call('runs', '/next-recommendation');
    assert.equal(rec.body.recommendationType, 'rest');
    assert.equal(rec.body.structure, undefined);
    const tcx = await download();
    assert.equal(tcx.statusCode, status);
    assert.equal(tcx.headers['Content-Disposition'], undefined);
    assert.match(tcx.body.error, /hold/i);
    const direct = await call('workouts', '/start', { muscle_groups: ['shoulders'] });
    assert.equal(direct.statusCode, status);
    assert.equal(revision(), before);
    assert.deepEqual(snapshot(), baseline);
  }

  for (const level of [1, 2, 3, 4, 5, 6, 7, 8, 9, null]) {
    db.prepare("UPDATE injury_logs SET pain_level=? WHERE id='report'").run(level);
    const checkinData = (await call('checkin', '/today')).body;
    assert.equal(checkinData.life_flags, '["traveling"]');
    const blocked = level === null || level >= 8;
    const code = level === null ? 'RESTRICTIONS_UNAVAILABLE' : blocked ? 'INJURY_HOLD' : 'ACTIVE_INJURY';
    assert.equal(checkinData.restriction.code, code);
    assert.equal(checkinData.restriction.blocked, blocked);
    await endpoints(code, code + ' pain=' + level);
    const execution = ui.normalizeExecution((await call('plans', '/today')).body);
    assert.equal(execution.hasPlan, true);
    assert.deepEqual(execution.restriction, checkinData.restriction);
    await t.test('travel choices pain=' + level, () => {
      const context = { readiness: { available: true, score: 95 }, travelContext: { status: 'away' } };
      const travel = deriveTravelTrainingChoices({ ...context, execution, checkinData });
      const unrestricted = deriveTravelTrainingChoices({ ...context,
        execution: { ...execution, restriction: null }, checkinData: { ...checkinData, restriction: null } });
      assert.deepEqual(travel.choices, blocked ? [] : unrestricted.choices);
    });
    const before = inferences;
    const recap = await weekly();
    await t.test('weekly insight and inference count pain=' + level, () => {
      assert.deepEqual([recap.insight, inferences - before], blocked
        ? [checkinData.restriction.message, 0] : [normal.insight, 1]);
    });
    if (!blocked) {
      await t.test('weekly warning stays available pain=' + level, () => {
        assert.deepEqual(recap.restriction, checkinData.restriction);
      });
      if (level === 1 || level === 7) {
        await t.test('weekly fallback with no model output pain=' + level, async () => {
          weeklyInsight = null;
          try {
            const result = await weekly();
            assert.equal(result.insight, fallback.insight);
            assert.deepEqual(result.restriction, checkinData.restriction);
          } finally { weeklyInsight = normal.insight; }
        });
      }
    }
    if (blocked) {
      assert.equal(workoutStartDecision({ execution }).allowed, false);
      assert.equal(ui.hasExecutableSession(execution), false);
      assert.equal(ui.runRouteState(execution), null);
      assert.equal(ui.scheduledLiftFromExecution(execution), null);
      await verifyHold(level === null ? 503 : 409);
    }
  }
  await t.test('a warning that becomes a hold during inference vetoes the late insight', async () => {
    db.exec("UPDATE injury_logs SET pain_level=7 WHERE id='report'");
    duringInference = () => db.exec("UPDATE injury_logs SET pain_level=9 WHERE id='report'");
    const before = inferences;
    const result = await weekly();
    assert.equal(inferences - before, 1);
    assert.match(result.insight, /safety hold/i);
    assert.doesNotMatch(result.insight, /Synthetic weekly coaching/);
  });
  const conflict = heldAdjustment({ hold: 'Active injury' }, { available: true, readinessScore: 95 });
  assert.equal(conflict.policy_conflict.review_required, true);
  assert.equal(conflict.readiness_score, null);
  const day = new Date(today).getUTCDay();
  const preferred = [0, 2, 4].map(offset => ['Sun','Mon','Tue','Wed','Thu','Fri','Sat'][(day + offset) % 7]);
  db.prepare('UPDATE users SET preferred_workout_days=? WHERE id=?').run(JSON.stringify(preferred), owner);
  db.exec("UPDATE injury_logs SET pain_level=9 WHERE id='report'");
  db.prepare("INSERT INTO injury_logs(id,user_id,pain_level,cleared) VALUES ('mild',?,3,0)").run(owner);
  await verifyHold(409);
  db.exec('ALTER TABLE injury_logs RENAME TO hidden_reports');
  for (const route of ['plans', 'checkin']) {
    const { body } = await call(route, '/today');
    assert.equal((body.execution || body).restriction.code, 'RESTRICTIONS_UNAVAILABLE');
  }
  await verifyHold(503);
  await endpoints('RESTRICTIONS_UNAVAILABLE', 'missing injury table');
  assert.equal((await apply(pending)).status, 503);
  db.exec('ALTER TABLE hidden_reports RENAME TO injury_logs');
  db.prepare('UPDATE injury_logs SET cleared=1 WHERE user_id=?').run(owner);
  assert.equal((await start()).body.allowed, true);
  assert.equal((await call('checkin', '/today')).body.restriction, undefined);
  // A fresh injury during inference must also veto a late recommendation.
  duringInference = () => db.exec("UPDATE injury_logs SET cleared=0 WHERE id='report'");
  const beforeLate = inferences;
  const late = await call('recap', '/weekly');
  assert.equal(inferences - beforeLate, 1);
  assert.match(late.body.insight, /safety hold/i);
  db.exec("UPDATE injury_logs SET cleared=1 WHERE id='report'");
  assert.deepEqual(snapshot(), baseline);
  assert.equal((await call('workouts', '/start', { muscle_groups: ['shoulders'] })).statusCode, 201);
});
