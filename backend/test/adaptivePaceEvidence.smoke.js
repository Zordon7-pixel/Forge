// Real reconciler, target resolver, ON preparation and import SQL. Synthetic activities only.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const fixture = require('./helpers/adaptiveShadowDb').createDb();
const { db } = fixture;
function stub(name, exports) {
  const id = require.resolve(name);
  require.cache[id] = { id, filename: id, loaded: true, exports };
}
stub('../src/db', fixture.exports);
stub('../src/services/prAuto', async () => {});
const { buildEvidenceSnapshot } = require('../src/lib/goalBackwardEvidence');
const { plannedRunSnapshot } = require('../src/lib/plannedRunMatch');
const { buildAdaptiveWorkoutMaterial } = require('../src/lib/adaptiveCoachingWorkouts');
const { buildCanonicalMaterialTarget } = require('../src/lib/goalBackwardTargets');
const { addDays } = require('../src/lib/racePlanPolicy');
const pace = require('../src/lib/adaptivePaceEvidence');
const today = '2026-09-14', now = today + 'T12:00:00Z';
const owner = '11111111-1111-4111-8111-111111111111';
const hard = ['interval_run', 'threshold_run', 'race_rhythm_run'];
const lap = { step_id: 'work', distance_m: 1000, duration_s: 285 };
const session = (id, family) => ({ id, type: family === 'easy_run' ? 'easy' : 'quality', workout_family: family,
  duration_min: 60, pace_target: '2:00', steps: [
    { type: 'warmup' }, { type: hard.includes(family) ? 'interval' : 'run', step_id: 'work', step_role: 'WORK',
      target: { duration_s: 100, pace_range_s_per_km: { minimum: 90, maximum: 100 } } }, { type: 'cooldown' }] });
function runs(family = 'easy_run', ages = [2, 32, 35]) {
  return ages.map((age, i) => {
    const date = addDays(today, -age), id = 'session-' + i;
    return { id: 'run-' + i, user_id: owner, date, type: 'easy', distance_miles: 10000 / 1609.344,
      duration_seconds: 3600, watch_normalized_type: 'run_outdoor', perceived_effort: 5,
      plan_session_id: id, planned_session_json: plannedRunSnapshot(session(id, family), date, 'plan-' + i),
      pace_splits: hard.includes(family) ? [lap] : [] };
  });
}
const snapshot = (rows, corrections = [], measured_receipts = null) => buildEvidenceSnapshot({
  athleteId: owner, planningInstant: now, timezone: 'UTC', runs: rows,
  physicalSources: { pace_sources: pace.preparePaceSources(rows, corrections, measured_receipts), measured_receipts } });
const comparable = rows => pace.buildPaceEvidence(snapshot(rows), []);
const target = (rows, family = 'easy_run') => buildCanonicalMaterialTarget({
  planning_instant: now, workout_family: family, comparable_sessions: comparable(rows) });
const fallback = target([]);
function checkRules() {
  for (const family of ['easy_run', 'long_aerobic', 'recovery_run', 'steady_run', ...hard]) {
    const rows = runs(family);
    const result = target(rows, family);
    assert.equal(result.authority_level, 2, family);
    const steps = buildAdaptiveWorkoutMaterial({ selection_id: 'next', workout_family: family,
      dose_basis: { source_evidence_ids: ['dose'] }, duration_s: 3600, quality_work_s: hard.includes(family) ? 900 : null,
      distance_m: null, target_inputs: { comparable_sessions: comparable(rows) } },
    { decision_id: 'decision' }, now).source_session.adaptive_prescription.steps;
    const work = steps.find(s => s.step_role === 'WORK');
    const reference = ['easy_run', 'long_aerobic', 'recovery_run'].includes(family);
    const expected = hard.includes(family) ? 285 : 360;
    assert.deepEqual(work.target[reference ? 'reference_pace_range_s_per_km' : 'pace_range_s_per_km'],
      { minimum: expected, maximum: expected });
    if (reference) { assert.ok(work.target.rpe_range); assert.equal(work.target.pace_range_s_per_km, undefined); }
    assert.deepEqual(work.provenance.find(p => p.authority_level === 2).source_evidence_ids, rows.map(r => r.id));
    if (hard.includes(family)) {
      const missing = target(rows.map(r => ({ ...r, pace_splits: [] })), family);
      assert.deepEqual(missing, target([], family));
      assert.ok(missing.target.rpe_range && !missing.target.pace_range_s_per_km);
      assert.equal(missing.authority_level, family === 'race_rhythm_run' ? 4 : 5);
      assert.equal(target(runs(family, [2, 31, 42]), family).authority_level, 2);
      assert.ok(target(runs(family, [2, 31, 43]), family).reason_codes.includes('PACE_EVIDENCE_STALE'));
    }
  }
  assert.deepEqual(target(runs().slice(1)), fallback);
  assert.deepEqual(target(runs('easy_run', [2, 2, 2])), fallback);
  assert.equal(target(runs('easy_run', [2, 2, 56])).authority_level, 2);
  assert.ok(target(runs('easy_run', [2, 2, 57])).reason_codes.includes('PACE_EVIDENCE_STALE'));
  assert.ok(fallback.reason_codes.includes('PACE_EVIDENCE_MISSING'));
  const old = runs();
  for (const row of old) {
    delete row.planned_session_json.workout_family;
    delete row.planned_session_json.pace_structure;
  }
  assert.equal(target(old).authority_level, 2);
  for (const patch of [{ matchSource: null }, { date: today }, { planId: '' }, { sessionId: 'other' },
    { steps: ['8 intervals'] }, { type: 'quality' }, { planMatchMode: 'explicit_none' }]) {
    assert.deepEqual(target(old.map(r => ({ ...r, planned_session_json: { ...r.planned_session_json, ...patch } }))), fallback);
  }
  const mixed = runs();
  mixed[0].watch_normalized_type = 'run_indoor';
  assert.deepEqual(target(mixed), fallback);
  for (const patch of [{ duration_seconds: 100 }, { distance_miles: 0 }, { planned_session_json: 'bad' },
    { pace_splits: [lap] }, { treadmill_speed: 6 }, { watch_normalized_type: null, surface: 'road', run_surface: 'outdoor' }]) {
    assert.deepEqual(target(runs().map(r => ({ ...r, ...patch }))), fallback);
  }
  const corrected = snapshot(runs(), [{ raw_evidence_ref: 'run-1' }]);
  assert.equal(pace.buildPaceEvidence(corrected, []).length, 2);
  for (const patch of [{ correction_id: 'correction' }, { correction_evidence_ids: ['correction'] },
    { quality_state: 'PARTIAL' }, { quality_state: 'CONFLICT' }, { heart_rate_resolution: { quality_state: 'CONFLICT' } },
    { evidence_ids: ['run-1', 'run-2'] }, { observed_at: '2026-10-01' }]) {
    const s = structuredClone(snapshot(runs()));
    Object.assign(s.canonical_activities[0], patch);
    assert.equal(pace.buildPaceEvidence(s, []).length, 2);
  }
  console.log('ok - seven families, measured pace/provenance, dates, freshness, old links, incomplete/conflicting/corrected runs');
}
function surfacesAndSplits() {
  for (const row of [{ surface: 'treadmill' }, { run_surface: 'treadmill' }, { treadmill_speed: 7 },
    { watch_normalized_type: 'run_indoor' }, { watch_normalized_type: 'treadmill' },
    { detected_surface_type: 'indoor' }, { detected_surface_type: 'treadmill' }]) assert.equal(pace.surfaceClass(row), 'indoor');
  for (const row of [{ detected_surface_type: 'trail' }, { watch_normalized_type: 'run_outdoor' },
    { route_coords: '[{"lat":1,"lng":2},{"lat":1,"lng":3}]' }]) assert.equal(pace.surfaceClass(row), 'outdoor');
  for (const row of [{ route_coords: [[null, 1], [1, 1]] }, { route_coords: [[1, 1]] },
    { route_coords: [[1, 2], [1, 2]] }, { surface: 'road' }, { run_surface: 'outdoor' },
    { surface: 'treadmill', detected_surface_type: 'road' }]) assert.equal(pace.surfaceClass(row), null);
  const rows = runs('threshold_run');
  for (const v of [285, '4:45', { pace: 285 }, { distance_m: 1000 }, { duration_s: 285 }, { ...lap, distance_m: 0 },
    { ...lap, step_id: 'other' }, { ...lap, step_role: 'RECOVERY' }, { ...lap, duration_s: '285' },
    { ...lap, step_id: null }, { ...lap, paused: true }, { ...lap, quality_state: 'PARTIAL' },
    { ...lap, conflict: true }, { ...lap, downsampled: true }, { ...lap, target: lap }, { ...lap, durationSeconds: 100 }]) {
    assert.equal(comparable(rows.map(r => ({ ...r, pace_splits: [v] }))).length, 0);
  }
  const repeated = session('repeats', 'threshold_run');
  repeated.steps = [{ type: 'repeat', repeat_count: 2, children: [repeated.steps[1], { type: 'recovery' }] }];
  const repRow = { ...rows[0], plan_session_id: repeated.id,
    planned_session_json: plannedRunSnapshot(repeated, rows[0].date, 'plan-0') };
  assert.deepEqual(comparable([repRow]), []);
  assert.deepEqual(comparable([{ ...repRow, pace_splits: [lap, { ...lap, duration_s: 300 }] }])[0].work_segment_paces_s_per_km, [285, 300]);
  assert.deepEqual(comparable([{ ...rows[0], pace_splits: [{ ...lap, duration_s: 3600, distance_m: 10000 }] }]), []);
  assert.deepEqual(comparable([{ ...rows[0], pace_splits: [lap, lap] }]), []);
  assert.deepEqual(pace.measuredSplits({ splits: [{ distance_miles: 1, elapsed_seconds: 550 }] }),
    [{ distance_m: 1609.344, duration_s: 550 }]);
  assert.deepEqual(pace.measuredSplits({ laps: [lap], splits: [{ ...lap, duration_s: 260 }] }), []);
  assert.deepEqual(pace.measuredSplits({ laps: [{ ...lap, source: 'prescribed' }] }), []);
  assert.deepEqual(pace.measuredSplits({ laps: [{ ...lap, type: 'recovery', step_role: 'WORK' }] }), []);
  assert.deepEqual(pace.measuredSplits({ laps: [{ ...lap, distance_miles: 1 }] }), []);
  const offsets = { ...lap, step_id: undefined, start_offset_s: 10, end_offset_s: 295 };
  const row = { ...rows[0], pace_splits: [offsets] };
  const receipt = { id: 'receipt', activity_kind: 'run', activity_id: row.id, session_id: row.plan_session_id, plan_id: 'plan-0' };
  const payload = { completeness: 'COMPLETE', binding: { work_intervals: [{ start_offset_s: 10, end_offset_s: 295 }] } };
  const receipts = { rows: [receipt], usable: [{ row: receipt, payload }] };
  const pair = { prescribed_session: { ...session(row.plan_session_id, 'threshold_run'), session_id: row.plan_session_id, plan_id: 'plan-0' },
    observation: { evidence_id: row.id, measured_receipt_id: receipt.id, completed: true, quality_state: 'COMPLETE' } };
  const measured = (r, pairs = [pair]) => pace.buildPaceEvidence(snapshot([r], [], receipts), pairs);
  assert.deepEqual(measured(row)[0].work_segment_paces_s_per_km, [285]);
  assert.deepEqual(measured({ ...row, pace_splits: [] }), []);
  assert.deepEqual(measured(rows[0], []), []);
  assert.deepEqual(measured({ ...rows[0], id: 'other-activity' }, []), []);
  assert.deepEqual(measured(row, [{ ...pair, observation: { ...pair.observation, measured_receipt_revision: 2 } }]), []);
  assert.deepEqual(measured(row, [{ ...pair, observation: { ...pair.observation, completed: false } }]), []);
  const warmup = { start_offset_s: 0, end_offset_s: 10, duration_s: 10, distance_m: 20 };
  assert.deepEqual(measured({ ...row, pace_splits: [warmup, offsets] })[0].work_segment_paces_s_per_km, [285]);
  assert.deepEqual(measured({ ...row, pace_splits: [{ ...offsets, start_offset_s: 20, end_offset_s: 305 }] }), []);
  const stream = { running_speed_mps: [[0, 3], [300, 4]] };
  assert.deepEqual(pace.measuredSplits({ workoutMetricStreams: stream }), []);
  assert.deepEqual(pace.measuredSplits({ workout_metric_streams_json: JSON.stringify({ ...stream, laps: [lap] }) }), [lap]);
  assert.deepEqual(pace.measuredSplits({ laps: [{ distance: 1000, duration: 285 }] }, 'garmin'), [{ distance_m: 1000, duration_s: 285 }]);
  const unlinked = runs().map(r => ({ ...r, planned_session_json: '{}', plan_session_id: null,
    health_start_at: r.date + 'T10:00:00Z', health_end_at: r.date + 'T11:00:00Z',
    avg_heart_rate: 129, heart_rate_zones: { z1: 600, z2: 3000 } }));
  assert.equal(target(unlinked).authority_level, 2);
  assert.equal(target(unlinked, 'steady_run').authority_level, 4);
  for (const patch of [{ avg_heart_rate: null }, { heart_rate_zones: {} }, { heart_rate_zones: { z2: 3300, z3: 300 } },
    { type: 'race' }, { health_end_at: null }, { pace_splits: [lap] }]) {
    assert.deepEqual(target(unlinked.map(r => ({ ...r, ...patch }))), fallback);
  }
  console.log('ok - conservative surfaces, measured splits, exact receipt offsets, unlinked continuity and easy HR');
}
function structuredPlan() {
  const { fixture: athlete, withObservedWork, windows } = require('./adaptiveCoachingSolver.smoke');
  const input = withObservedWork(athlete(4, 0, 300, owner), { quality: true });
  input.goals = [{ goal_id: 'road', race_id: 'event', athlete_id: owner, event_kind: 'ROAD_SHORT',
    distance_miles: 5000 / 1609.344, event_local_date: '2026-11-15', event_state: 'SCHEDULED', event_revision: 2, source_revision: 3 }];
  // One recent authorized dose and two older links. None of the prescribed
  // intensities, warmup or recovery times establish the measured 300 s/km.
  const [quality, long] = input.completionPairs;
  const recent = quality.prescribed_session;
  const rows = runs('threshold_run').map((r, i) => {
    const id = i ? r.plan_session_id : recent.session_id;
    const planned = plannedRunSnapshot({ ...recent, id, session_id: id, duration_min: 40 }, r.date, i ? 'prior-' + i : recent.plan_id);
    return { ...r, id: i ? r.id : quality.observation.evidence_id, plan_session_id: id, planned_session_json: planned,
      duration_seconds: 2400, distance_miles: 5520 / 1609.344,
      pace_splits: planned.pace_structure.work_step_ids.map(step_id => ({ step_id, distance_m: 2000, duration_s: 600 })) };
  });
  rows.push({ id: long.observation.evidence_id, date: long.prescribed_session.scheduled_local_date,
    type: 'long', distance_miles: 9660 / 1609.344, duration_seconds: 4200 });
  // Retain the solver fixture's readiness and recent aerobic training history.
  for (const activity of input.snapshot.canonical_activities) {
    if (!rows.some(r => r.id === activity.evidence_ids[0])) rows.push({ id: activity.evidence_ids[0],
      date: activity.local_activity_date, type: 'easy', distance_miles: activity.distance_m / 1609.344, duration_seconds: activity.duration_s });
  }
  input.snapshot = buildEvidenceSnapshot({ athleteId: owner, planningInstant: input.snapshot.created_at, timezone: 'UTC',
    checkIns: [{ id: 'ready', date: today, feeling: 4 }], runs: rows,
    physicalSources: { pace_sources: pace.preparePaceSources(rows) } });
  const result = require('../src/lib/adaptiveCoachingSolver').buildAdaptiveCoachingCandidate({ foundationInput: input, availability: windows() });
  assert.ok(result.selected_candidate, JSON.stringify(result.deferred_objectives));
  const threshold = result.selected_candidate.sessions.find(s => s.workout_family === 'threshold_run');
  assert.equal(result.selected_candidate.validation.valid, true);
  assert.deepEqual(threshold.target_provenance.find(p => p.authority_level === 2).source_evidence_ids,
    rows.slice(0, 3).map(r => r.id).sort());
  for (const step of threshold.steps) {
    if (step.step_role === 'WORK') assert.deepEqual(step.target.pace_range_s_per_km, { minimum: 300, maximum: 300 });
    else assert.equal(step.target.pace_range_s_per_km, undefined);
  }
  console.log('ok - validated threshold plan combines recent dose and full-window measured work only');
}
async function planRoundTrip() {
  const plans = require('../src/routes/plans')._test;
  const request = { planning_date_local: today, planning_timezone: 'UTC', timezone_offset_minutes: 0,
    target: { runDaysPerWeek: 2, liftDaysPerWeek: 0, trainingDays: ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'] } };
  const options = { goalBackwardDependencies: { mode: 'on', audience: 'all', telemetrySink: () => {} } };
  const insert = db.prepare(`INSERT INTO runs(id,user_id,date,type,distance_miles,duration_seconds,
    plan_session_id,planned_session_json,route_coords) VALUES (?,?,?,'easy',?,?,?,?,?)`);
  for (const [i, id] of [owner, '22222222-2222-4222-8222-222222222222'].entries()) {
    db.prepare(`INSERT INTO users(id,name,email,password_hash,timezone,training_age_class,planning_input_revision)
      VALUES (?,'Synthetic',?,'','UTC','BEGINNER',1)`).run(id, id + '@example.invalid');
    db.prepare('INSERT INTO daily_checkins(id,user_id,checkin_date,feeling,time_available) VALUES (?,?,?,4,60)')
      .run('ready-' + i, id, today);
    for (const r of runs()) insert.run(i + r.id, id, r.date, r.distance_miles, r.duration_seconds, r.plan_session_id,
      JSON.stringify(r.planned_session_json), i && r.id === 'run-2' ? '[]' : '[[10.123456,1],[10.123456,2]]');
    const candidate = await plans.previewPlanForUser(id, request, options);
    const run = candidate.surfaceManifest.sessions.find(s => s.workout_family === 'easy_run');
    const work = run.steps.find(s => s.step_role === 'WORK');
    assert.ok(work.target.rpe_range);
    if (i) assert.equal(work.target.reference_pace_range_s_per_km, undefined);
    else {
      assert.deepEqual(work.target.reference_pace_range_s_per_km, { minimum: 360, maximum: 360 });
      assert.deepEqual(work.provenance.find(p => p.authority_level === 2).source_evidence_ids, runs().map(r => i + r.id));
    }
    const evidence = db.prepare("SELECT payload_json FROM planning_pipeline_artifacts WHERE plan_generation_candidate_id=? AND artifact_kind='evidence_snapshot'").get(candidate.id);
    assert.ok(!evidence.payload_json.includes('10.123456'));
    const body = { ...candidate.applyBindings, candidate_hash: candidate.candidateHash,
      choice: 'train_for_target', planning_date_local: today };
    if (!i) {
      const change = db.prepare("UPDATE runs SET detected_surface_type=? WHERE user_id=? AND id='0run-2'");
      change.run('treadmill', id);
      assert.equal((await plans.applyPlanCandidate(id, candidate.id, body, options)).status, 409);
      assert.equal(db.prepare('SELECT count(*) n FROM training_plans WHERE user_id=?').get(id).n, 0);
      change.run(null, id);
    }
    const applied = await plans.applyPlanCandidate(id, candidate.id, body, options);
    assert.equal(applied.status, 200);
    const stored = db.prepare('SELECT plan_json FROM training_plans WHERE user_id=?').get(id);
    assert.deepEqual(JSON.parse(stored.plan_json), candidate.plan);
  }
  const before = runs('threshold_run');
  const after = before.map(r => ({ ...r, pace_splits: [{ ...lap, duration_s: 300 }] }));
  assert.notEqual(snapshot(before).canonical_hash, snapshot(after).canonical_hash);
  assert.equal(snapshot(before).canonical_hash, snapshot([...before].reverse()).canonical_hash);
  console.log('ok - real ON plan with/without historical evidence, provenance, apply/readback, bound inputs and GPS exclusion');
}
async function imports() {
  const ddl = require('node:fs').readFileSync(require.resolve('../src/db/schema.pg.sql'), 'utf8');
  for (const name of ['activity_import_claims', 'run_import_tombstones']) {
    const start = ddl.indexOf('CREATE TABLE IF NOT EXISTS ' + name + ' (');
    db.exec(ddl.slice(start, ddl.indexOf(');', start) + 2));
  }
  for (const column of ['calories_burned INTEGER', 'calories_watch INTEGER', 'shoe_id TEXT', 'gps_available INTEGER']) {
    if (!db.prepare('PRAGMA table_info(runs)').all().some(r => r.name === column.split(' ')[0])) db.exec('ALTER TABLE runs ADD COLUMN ' + column);
  }
  const stored = date => JSON.parse(db.prepare('SELECT pace_splits FROM runs WHERE date=? AND user_id=?').get(date, owner).pace_splits);
  const { importRows } = require('../src/routes/import')._test;
  const health = { type: 'running', source: 'apple_health', sourceWorkoutId: 'health-1', startDate: '2026-08-02T10:00:00Z',
    distanceMiles: 3, durationSeconds: 1800, workoutMetricStreams: { running_speed_mps: [[0, 2], [30, 3]] } };
  for (const extra of [{}, { workout_metric_streams_json: JSON.stringify({ laps: [lap] }), workoutMetricStreams: undefined }, {}]) {
    assert.deepEqual((await importRows(owner, [{ ...health, ...extra }])).errors, []);
  }
  assert.deepEqual(stored('2026-08-02'), [lap]);
  const second = { ...health, startDate: '2026-08-03T10:00:00Z', sourceWorkoutId: 'health-2',
    laps: [{ distanceMeters: 1000, durationSeconds: 285, stepId: 'work' }] };
  assert.equal((await importRows(owner, [second])).imported, 1);
  assert.deepEqual(stored('2026-08-03'), [lap]);
  const { ingestActivity } = require('../src/routes/watchSync');
  await ingestActivity(owner, { date: '2026-08-04', activity_type: 'outdoor run',
    distance_miles: 4, duration_seconds: 2400, pace_splits: ['4:45'], workoutMetricStreams: { splits: [lap] } });
  assert.deepEqual(stored('2026-08-04'), [lap]);
  await ingestActivity(owner, { date: '2026-08-06', activity_type: 'outdoor run',
    distance_miles: 4, duration_seconds: 2400, pace_splits: [lap], laps: [{ ...lap, duration_s: 300 }] });
  assert.deepEqual(stored('2026-08-06'), []);
  await ingestActivity(owner, { date: '2026-08-07', activity_type: 'outdoor run',
    distance_miles: 4, duration_seconds: 2400, pace_splits: ['4:45'] });
  assert.deepEqual(stored('2026-08-07'), ['4:45']);
  const strava = require('../src/routes/strava')._test;
  const activity = { type: 'Run', id: 314, distance: 5000, moving_time: 1800, start_date: '2026-08-05T10:00:00Z' };
  assert.equal((await strava.syncStravaActivitiesForUser(owner, [activity])).imported, 1);
  const splits_metric = [{ distance: 1000, moving_time: 285 }];
  assert.equal((await strava.syncStravaActivitiesForUser(owner, [{ ...activity, splits_metric }])).enriched, 1);
  assert.deepEqual(stored('2026-08-05'), [{ distance_m: 1000, duration_s: 285 }]);
  console.log('ok - in-memory health insert/enrichment, watch stream laps and Strava exact-id enrichment');
}
async function main() {
  mock.timers.enable({ apis: ['Date'], now: Date.parse(now) });
  checkRules();
  surfacesAndSplits();
  structuredPlan();
  await planRoundTrip();
  await imports();
}
main().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => { mock.timers.reset(); db.close(); });
