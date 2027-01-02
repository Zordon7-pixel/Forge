#!/usr/bin/env node
'use strict';
const assert = require('node:assert/strict');
const { materializeCanonicalSession, validateCanonicalSession, canonicalWorkoutHash,
  TARGET_FIELD_UNITS } = require('../src/lib/canonicalWorkout');
const STOP = 'Stop for pain, dizziness, chest discomfort, or unusual breathlessness.';
const RECOVERY = 'Do not make up omitted work on a recovery day.';
const criteria = session => ['success_criteria', 'adjustment_criteria', 'stop_criteria'].map(k => session[k]);
const prose = values => values.map(v => typeof v === 'string' ? v : JSON.stringify(v)).join(' ');

// Owned synthetic resolved graphs enter the CURRENT exported materialization seam.
// The misleading title and bookend targets must never become WORK authority.
function inputFor(family = 'easy_run', { adaptive = true, repeat = false, nested = false,
  target = { duration_s: 1200, rpe_range: { minimum: 3, maximum: 4 } }, source = {} } = {}) {
  const decision = { decision_id: 'g2-decision', decision_hash: 'a'.repeat(64), phase: 'DEVELOPMENT',
    timezone: 'UTC', plan_revision: 1, active_goals: [], evidence_used: ['g2-owned'] };
  const leaf = (id, type, order, target, work = false) => ({ step_id: id, type, order, target,
    ...(work ? { step_role: 'WORK', workout_family: family } : {}),
    provenance: [{ source_evidence_ids: ['g2-owned'], derived_athlete_state_field: 'synthetic.work',
      policy_id: 'target-policy-v1', policy_version: 1, confidence: 'HIGH',
      derived_at: '2027-01-01T12:00:00.000Z', decision_id: decision.decision_id,
      canonical_units: [...new Set(Object.keys(target).map(k => TARGET_FIELD_UNITS[k]))] }] });
  let work = leaf('work', repeat ? 'interval' : 'run', 2, target, true);
  if (repeat) work = { step_id: 'repeats', type: 'repeat', order: 2, repeat_count: 3, target: {}, provenance: [],
    children: [{ ...work, order: 1 }, leaf('recover', 'recovery', 2,
      { duration_s: 90, rpe_range: { minimum: 1, maximum: 2 } })] };
  if (nested) work = { step_id: 'outer', type: 'repeat', order: 2, repeat_count: 2,
    target: {}, provenance: [], children: [{ ...work, order: 1 }] };
  return { decision, plan_id: 'g2-plan', plan_revision: 2, session_revision: 1,
    planning_instant: '2027-01-01T12:00:00.000Z', training_age_class: 'ESTABLISHED',
    skeleton: { session_id: 'g2-' + family, role: family === 'rest' ? 'REST' : 'SUPPORTING',
      workout_family: family, scheduled_local_date: '2027-01-02' },
    source: { title: 'Misleading 99 reps at 2:00/km', duration_min: 40,
      ...(adaptive ? { adaptive_prescription: { version: 'adaptive-prescription-v1', objective_ids: [],
        steps: [leaf('warmup', 'warmup', 1, { duration_s: 300, rpe_range: { minimum: 1, maximum: 2 } }),
          work, leaf('cooldown', 'cooldown', 3, { duration_s: 300, rpe_range: { minimum: 1, maximum: 2 } })] } } : {}),
      ...source } };
}
function fresh(family, options) { return materializeCanonicalSession(inputFor(family, options)); }
function checkSafety(s) {
  assert.equal(s.stop_criteria[0], STOP, s.workout_family + ': universal stop sentence must be first');
  assert.ok(s.adjustment_criteria.includes(RECOVERY), s.workout_family + ': retain full recovery no-makeup warning');
}
function checkBound(s) {
  const notes = [...s.adjustment_criteria, ...s.stop_criteria].map(String).join(' ');
  assert.ok(Buffer.byteLength(notes, 'utf8') <= 254, s.workout_family + ': new Watch notes exceed 254 UTF8 bytes');
  assert.ok(notes.includes(STOP) && notes.includes(RECOVERY), 'new notes retain full safety and recovery');
}
function run() {
  let failures = 0, checks = 0;
  const check = (name, fn) => { checks++; try { fn(); console.log('PASS', name); }
    catch (e) { failures++; console.error('FAIL', name, e.stack); } };
  check('fresh criteria persist typed targets, never preformatted unit text', () => {
    const target = { duration_s: 95, distance_m: 5000,
      pace_range_s_per_km: { minimum: 270, maximum: 285 }, stop_ceiling: { maximum_duration_s: 95 } };
    const s = fresh('steady_run', { target });
    const criterion = s.success_criteria[0];
    assert.equal(criterion.code, 'PRESCRIBED_WORK_TARGET');
    assert.deepEqual(criterion.target, target);
    assert.equal(typeof criterion.text, 'string');
    assert.doesNotMatch(criterion.text, /\d|s\/km|\bkg\b|\bmph\b/);
    assert.equal(canonicalWorkoutHash(s), s.content_hash);
  });
  for (const family of ['easy_run', 'recovery_run', 'long_aerobic', 'steady_run', 'threshold_run',
    'race_rhythm_run', 'interval_run']) {
    check(family + ' deterministic/no mutation/valid hash', () => {
      const input = inputFor(family), before = JSON.stringify(input);
      const first = materializeCanonicalSession(input);
      assert.deepEqual(first, materializeCanonicalSession(input));
      assert.equal(JSON.stringify(input), before);
      assert.equal(validateCanonicalSession(first).valid, true);
      assert.equal(canonicalWorkoutHash(first), first.content_hash);
    });
    for (const adaptive of [false, true]) check(family + ' safety/bounds adaptive=' + adaptive,
      () => { const s = fresh(family, { adaptive }); checkSafety(s); checkBound(s); });
  }
  for (const family of ['easy_run', 'recovery_run', 'long_aerobic']) {
    check(family + ' actual effort ceiling and dose, reference pace is not authority', () => {
      const target = { duration_s: 1200, rpe_range: { minimum: 3, maximum: 4 },
        reference_pace_range_s_per_km: { minimum: 241, maximum: 259 } };
      const s = fresh(family, { target }), done = prose(s.success_criteria);
      assert.equal(s.success_criteria[0].target.duration_s, 1200, 'Done binds actual WORK duration without formatting it');
      assert.match(done, /(?:RPE|effort).*4/i, 'Done must identify actual effort ceiling');
      assert.doesNotMatch(done, /241|259|4:01|4:19|99|2:00/);
      assert.match(prose(s.adjustment_criteria), /slow|walk/i);
      const changedGuide = fresh(family, { target: { ...target,
        reference_pace_range_s_per_km: { minimum: 280, maximum: 300 } } });
      assert.deepEqual(criteria(changedGuide), criteria(s), 'reference-only changes cannot change execution criteria');
      const changedWork = fresh(family, { target: { ...target, duration_s: 1800, rpe_range: { minimum: 4, maximum: 5 } } });
      assert.notDeepEqual(changedWork.success_criteria, s.success_criteria, 'actual WORK changes must change Done');
    });
    check(family + ' actual prescribed pace/distance', () => {
      const s = fresh(family, { target: { distance_m: 5000,
        pace_range_s_per_km: { minimum: 300, maximum: 330 } } });
      assert.match(prose(s.success_criteria), /5000|5[.,]000|5\s*km/i);
      assert.match(prose(s.success_criteria), /300|5:00/);
      assert.match(prose(s.success_criteria), /330|5:30/);
    });
  }
  for (const family of ['steady_run', 'threshold_run', 'race_rhythm_run', 'interval_run']) {
    for (const repeat of [false, true]) check(family + ' work target/structure repeat=' + repeat, () => {
      const s = fresh(family, { repeat, target: { duration_s: 600,
        pace_range_s_per_km: { minimum: 270, maximum: 285 } } });
      const done = prose(s.success_criteria), adjust = prose(s.adjustment_criteria);
      assert.match(done, /270|4:30/, 'Done must name actual pace lower bound');
      assert.match(done, /285|4:45/, 'Done must name actual pace upper bound');
      if (repeat) {
        assert.match(done, /3\s*(?:work|rep|interval)|(?:rep|interval).*3/i);
        assert.match(adjust, family === 'interval_run' ? /extend.*recover|recover.*extend/i : /ease|reduce|slow/i);
        assert.match(adjust, /omit|cut|skip/i);
      } else assert.doesNotMatch(done + ' ' + adjust, /rep(?:etition)?s?|intervals/i,
        'continuous work must not receive repetition instructions');
    });
  }
  check('nested repeats count WORK leaves, not recovery leaves', () => {
    const s = fresh('interval_run', { repeat: true, nested: true });
    assert.match(prose(s.success_criteria), /6\s*(?:work|rep|interval)|(?:rep|interval).*6/i);
    assert.doesNotMatch(prose(s.success_criteria), /99|12\s*reps/i);
  });
  check('mixed WORK targets are not flattened into one uniform target', () => {
    const input = inputFor('threshold_run', { repeat: true });
    input.source.adaptive_prescription.steps.splice(2, 0, {
      ...structuredClone(input.source.adaptive_prescription.steps[1].children[0]),
      step_id: 'second-work', order: 3, target: { duration_s: 480, rpe_range: { minimum: 6, maximum: 7 } } });
    input.source.adaptive_prescription.steps.at(-1).order = 4;
    const done = prose(materializeCanonicalSession(input).success_criteria);
    assert.match(done, /(?:each|respective|own|per[- ](?:step|work)|segment).*target|3.*4.*6.*7/i,
      'mixed work needs per-step authority or both actual ranges');
  });
  for (const family of ['rest', 'mobility', 'manual_recovery', 'race', 'assessment']) {
    check(family + ' fallback safety and deterministic preservation', () => {
      const input = inputFor(family, { adaptive: false }), before = JSON.stringify(input);
      const s = materializeCanonicalSession(input);
      assert.equal(validateCanonicalSession(s).valid, true);
      assert.deepEqual(s, materializeCanonicalSession(input));
      assert.equal(JSON.stringify(input), before);
      checkSafety(s); checkBound(s);
    });
  }
  for (const family of ['strength_lower', 'strength_upper', 'strength_full_body']) {
    check(family + ' meaningful technique/dose and safety', () => {
      const s = fresh(family, { adaptive: false, source: { main: [
        { name: family === 'strength_upper' ? 'Push-up' : 'Goblet squat', sets: 3, reps: '5', rest: '90 sec', rpe: 7 },
        { name: family === 'strength_lower' ? 'Romanian deadlift' : 'One-arm dumbbell row', sets: 3, reps: '8', rest: '90 sec', rpe: 7 } ] } });
      assert.match(prose(s.success_criteria), /sets?|reps?|repetitions?|technique|form/i);
      assert.match(prose(s.adjustment_criteria), /load|form|technique|reps?|sets?/i);
      checkSafety(s); checkBound(s);
    });
  }
  for (const family of ['hyrox_station_skill', 'hyrox_station_strength', 'hyrox_compromised', 'hyrox_full_simulation']) {
    check(family + ' family guidance and universal safety', () => {
      const s = fresh(family, { adaptive: false, source: {
        runSequenceMeters: Array(family === 'hyrox_full_simulation' ? 8 : 2).fill(1000),
        stationSequence: Array.from({ length: family === 'hyrox_full_simulation' ? 8 : 2 },
          (_, i) => ({ id: 'synthetic-station-' + i, repetitions: 20 })),
      } });
      assert.equal(validateCanonicalSession(s).valid, true);
      assert.match(prose(s.success_criteria), /station|run|pair|technique|form/i);
      checkSafety(s); checkBound(s);
    });
  }
  check('partial HYROX retains ordered-pair object rather than generic default', () => {
    const s = fresh('hyrox_partial_simulation', { adaptive: false, source: { pair_count: 2,
      main_work_duration_s: 1200, main_set_rpe_range: { minimum: 6, maximum: 7 } } });
    assert.ok(s.success_criteria.some(v => v?.code === 'PAIRS_COMPLETED_IN_ORDER'
      && JSON.stringify(v.station_ids) === JSON.stringify(s.partial_race_order_cluster.station_ids)),
      'partial cluster must retain its meaningful ordered-pair success object');
    assert.match(prose(s.adjustment_criteria), /station|contribution/i);
    checkSafety(s); checkBound(s);
  });
  check('supplied family criteria objects survive fresh materialization', () => {
    const success = [{ code: 'CONTROLLED_STATION', instruction: 'Keep station technique controlled.' }];
    const s = fresh('hyrox_station_skill', { adaptive: false, source: { success_criteria: success,
      adjustment_criteria: ['Reduce station volume when form fades.'],
      stop_criteria: ['Stop when station control is lost.'] } });
    assert.deepEqual(s.success_criteria, success);
    assert.ok(s.adjustment_criteria.includes('Reduce station volume when form fades.'));
    assert.ok(s.stop_criteria.includes('Stop when station control is lost.'));
    checkSafety(s); checkBound(s);
  });
  for (const repeat of [false, true]) {
    check('eight distinct WORK targets stay concise and segment-specific repeat=' + repeat, () => {
      const input = inputFor('threshold_run', { repeat, target: { duration_s: 600,
        pace_range_s_per_km: { minimum: 270, maximum: 285 }, rpe_range: { minimum: 3, maximum: 4 } } });
      const steps = input.source.adaptive_prescription.steps;
      const template = repeat ? steps[1].children[0] : steps[1];
      const work = Array.from({ length: 8 }, (_, i) => ({ ...structuredClone(template),
        step_id: 'distinct-work-' + i, order: i + (repeat ? 1 : 2),
        target: { ...structuredClone(template.target), duration_s: 300 + i * 60,
          pace_range_s_per_km: { minimum: 270 + i * 10, maximum: 285 + i * 10 },
          rpe_range: { minimum: 3 + i * 0.5, maximum: 4 + i * 0.5 } } }));
      if (repeat) steps[1].children = [...work, { ...steps[1].children[1], order: 9 }];
      else {
        steps.splice(1, 1, ...work);
        steps.at(-1).order = 10;
      }
      const before = JSON.stringify(input), s = materializeCanonicalSession(input);
      const validation = validateCanonicalSession(s);
      assert.equal(validation.valid, true, JSON.stringify(validation));
      assert.equal(JSON.stringify(input), before);
      const actualWork = repeat ? s.steps[1].children.slice(0, 8) : s.steps.slice(1, 9);
      assert.deepEqual(actualWork.map(step => step.target), work.map(step => step.target));
      assert.equal(new Set(actualWork.map(step => JSON.stringify(step.target))).size, 8);
      const done = prose(s.success_criteria);
      assert.ok(done.length <= 240, `new default success is ${done.length} chars: ${done}`);
      assert.match(done, /each.*(?:own|respective|prescribed).*target/i);
      assert.doesNotMatch(done, /\bRPE\s*\d|\bpace\s*\d|\d+\s*s\/km|uniform|same target/i,
        'mixed WORK must refer to segment targets without inventing a session-wide pace or effort');
      if (repeat) assert.match(done, /24\s+work repetitions/i, 'retain repeat count across all WORK leaves');
      else assert.match(done, /work segment/i);
      checkSafety(s); checkBound(s);
    });
  }
  check('eight strength exercises use concise prescribed sets/reps and controlled technique', () => {
    const main = ['Goblet squat', 'Romanian deadlift', 'Split squat', 'Standing calf raise',
      'Push-up', 'One-arm dumbbell row', 'Lat pulldown', 'Standing dumbbell overhead press']
      .map((name, i) => ({ name, sets: 2 + i % 3, reps: String(5 + i), rest: '90 sec', rpe: 6 + i % 3 }));
    const s = fresh('strength_full_body', { adaptive: false, source: { main } });
    const validation = validateCanonicalSession(s);
    assert.equal(validation.valid, true, JSON.stringify(validation));
    assert.equal(s.steps.filter(step => step.type === 'strength_exercise' && step.step_role === 'WORK').length, 8);
    const done = prose(s.success_criteria);
    assert.ok(done.length <= 240, `new strength success is ${done.length} chars: ${done}`);
    assert.match(done, /each exercise.*prescribed sets.*(?:reps|repetitions)/i);
    assert.match(done, /controlled technique/i);
    assert.doesNotMatch(done, /\bRPE\s*\d/i);
    checkSafety(s); checkBound(s);
  });
  for (const family of ['hyrox_station_skill', 'hyrox_full_simulation']) {
    check(family + ' eight stations use concise sequence/technique and per-segment targets', () => {
      const s = fresh(family, { adaptive: false, source: {
        runSequenceMeters: Array(8).fill(1000),
        stationSequence: Array.from({ length: 8 }, (_, i) => ({ id: 'synthetic-station-' + i,
          repetitions: 10 + i * 5 })),
      } });
      const validation = validateCanonicalSession(s);
      assert.equal(validation.valid, true, JSON.stringify(validation));
      assert.equal(s.steps.filter(step => step.type === 'station' && step.step_role === 'WORK').length, 8);
      const done = prose(s.success_criteria);
      assert.ok(done.length <= 240, `new HYROX success is ${done.length} chars: ${done}`);
      assert.match(done, /station/i);
      if (family === 'hyrox_full_simulation') assert.match(done, /run\/station sequence/i);
      assert.match(done, /controlled technique/i);
      assert.match(done, /each.*(?:own|respective|prescribed).*target/i);
      assert.doesNotMatch(done, /\bRPE\s*\d|\bpace\s*\d|\d+\s*s\/km/i);
      checkSafety(s); checkBound(s);
    });
  }
  check('long supplied family strings and objects are preserved without a default length cap', () => {
    const source = {
      success_criteria: ['Keep each prescribed station instruction. '.repeat(10).trim(),
        { code: 'CUSTOM_STATION', instruction: 'Follow the supplied technique cue. '.repeat(10) }],
      adjustment_criteria: ['Reduce the station load when technique fades. '.repeat(10).trim()],
      stop_criteria: [{ instruction: 'Stop when station control is lost. '.repeat(10) }],
    };
    const before = JSON.stringify(source);
    const s = fresh('hyrox_station_skill', { adaptive: false, source });
    assert.equal(validateCanonicalSession(s).valid, true);
    assert.equal(JSON.stringify(source), before);
    assert.ok(prose(source.success_criteria).length > 240);
    assert.deepEqual(s.success_criteria, source.success_criteria);
    assert.deepEqual(s.adjustment_criteria, [...source.adjustment_criteria, RECOVERY]);
    assert.deepEqual(s.stop_criteria, [STOP, ...source.stop_criteria]);
  });
  console.log(`Gap2 criteria: ${checks - failures}/${checks} passed; ${failures} failed`);
  if (failures) process.exitCode = 1;
}
// Pinned once from base 2d2c6e08be76650570b5777608d45e5e295a2485 with existing
// constructors/hash functions. Synthetic historical strings/objects deliberately lack new text.
// Never regenerate this fixture from the implementation under test.
const LEGACY_SET_JSON = "{\"canonical_workout_schema_version\":1,\"canonical_sessions_materialized\":true,\"plan_id\":\"g2-plan\",\"plan_revision\":2,\"decision_id\":\"g2-decision\",\"decision_hash\":\"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\",\"candidate_id\":\"g2-old-preview\",\"candidate_skeleton_hash\":\"bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb\",\"candidate_hash\":\"3fa8a745d8987f9f2bb1e58c3953695a4b29d5477ff1a2ad789cc1d73a1cb9db\",\"material_change_baseline_binding_hash\":\"4c32a19982e64ea193035c39c9f02dc5884a300f56d8bcfef8d2e418a5548ee9\",\"sessions\":[{\"session_id\":\"g2-recovery_run\",\"session_revision\":1,\"plan_id\":\"g2-plan\",\"plan_revision\":2,\"decision_id\":\"g2-decision\",\"goal_ids\":[],\"phase\":\"DEVELOPMENT\",\"role\":\"SUPPORTING\",\"workout_family\":\"recovery_run\",\"title\":\"Misleading 99 reps at 2:00/km\",\"purpose_reason_codes\":[\"DEVELOPMENT_ENTRY\"],\"scheduled_local_date\":\"2027-01-02\",\"timezone\":\"UTC\",\"steps\":[{\"step_id\":\"g2-recovery_run-work\",\"type\":\"run\",\"order\":1,\"target\":{\"duration_s\":2400,\"rpe_range\":{\"minimum\":1,\"maximum\":3}},\"provenance\":[{\"source_evidence_ids\":[],\"derived_athlete_state_field\":\"UNKNOWN_PACE_EVIDENCE\",\"policy_id\":\"target-policy-v1\",\"policy_version\":1,\"confidence\":\"INSUFFICIENT\",\"derived_at\":\"2027-01-01T12:00:00.000Z\",\"decision_id\":\"g2-decision\",\"canonical_units\":[\"rpe\"]},{\"source_evidence_ids\":[\"g2-owned\"],\"derived_athlete_state_field\":\"candidate_material.prescribed_dosage\",\"policy_id\":\"target-policy-v1\",\"policy_version\":1,\"confidence\":\"MEDIUM\",\"derived_at\":\"2027-01-01T12:00:00.000Z\",\"decision_id\":\"g2-decision\",\"canonical_units\":[\"s\"],\"derivation\":\"canonical-materialization-v1\"}],\"workout_family\":\"recovery_run\",\"step_role\":\"WORK\"}],\"success_criteria\":[\"Finish the saved recovery duration.\",{\"text\":\"Keep conversation comfortable.\",\"ceiling\":{\"rpe\":4}}],\"adjustment_criteria\":[{\"instruction\":\"Walk if effort rises.\",\"reason\":\"Saved café guidance — 恢復\"},\"Saved adjustment remains second.\"],\"stop_criteria\":[\"Stop for sharp pain.\",{\"instruction\":\"Stop if balance changes.\",\"flags\":[\"gait\",\"dizziness\"]},\"Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération. Ancienne consigne — récupération.\"],\"safety_scope\":[],\"executability\":\"EXECUTABLE\",\"canonical_workout_schema_version\":1,\"stress_taxonomy_version\":1,\"stress_vector\":[1,1,1,0,0,0,0,0],\"derived_totals\":{\"distance_m\":0,\"duration_s\":2400,\"work_distance_m\":0,\"work_duration_s\":2400,\"repetitions\":0,\"sets\":0,\"station_distance_m\":0},\"target_provenance\":[{\"source_evidence_ids\":[],\"derived_athlete_state_field\":\"UNKNOWN_PACE_EVIDENCE\",\"policy_id\":\"target-policy-v1\",\"policy_version\":1,\"confidence\":\"INSUFFICIENT\",\"derived_at\":\"2027-01-01T12:00:00.000Z\",\"decision_id\":\"g2-decision\",\"canonical_units\":[\"rpe\"]},{\"source_evidence_ids\":[\"g2-owned\"],\"derived_athlete_state_field\":\"candidate_material.prescribed_dosage\",\"policy_id\":\"target-policy-v1\",\"policy_version\":1,\"confidence\":\"MEDIUM\",\"derived_at\":\"2027-01-01T12:00:00.000Z\",\"decision_id\":\"g2-decision\",\"canonical_units\":[\"s\"],\"derivation\":\"canonical-materialization-v1\"}],\"capability\":{\"classification\":\"FULLY_STRUCTURED\",\"manual_step_ids\":[],\"unsupported_step_ids\":[]},\"content_hash\":\"1c6d8c30955ce528334188bb116a3752bf267037c2d3b27c5c8fd2425c8cc20c\",\"kind\":\"run\",\"id\":\"g2-recovery_run\",\"type\":\"recovery\",\"workout_type\":\"run\",\"duration_min\":40}],\"session_content_hashes\":[{\"session_id\":\"g2-recovery_run\",\"content_hash\":\"1c6d8c30955ce528334188bb116a3752bf267037c2d3b27c5c8fd2425c8cc20c\"}],\"derived_totals\":{\"distance_m\":0,\"duration_s\":2400,\"work_distance_m\":0,\"work_duration_s\":2400,\"repetitions\":0,\"sets\":0,\"station_distance_m\":0},\"content_hash\":\"ab2ac4022f48618c6f6cabf38e08efe0662e4d90209e8b8664778005b5f7eb77\"}";
module.exports = { LEGACY_SET_JSON, inputFor, fresh, criteria, prose, STOP, RECOVERY, checkSafety, checkBound };
if (require.main === module) run();
