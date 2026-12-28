import assert from 'node:assert/strict'
import workouts from '../../backend/src/lib/adaptiveCoachingWorkouts.js'
import targets from '../../backend/src/lib/goalBackwardTargets.js'
import { buildWeeklyRunBrief, canonicalRunStructure, canonicalTargetValue, isPaceSource, paceSourceLabel } from '../src/lib/weeklyRunBrief.js'
import { treadmillPresentation, treadmillTarget } from '../src/lib/treadmillPresentation.js'
import { previewSteps } from '../src/lib/adaptivePreviewView.js'

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

// Exercise the actual builder, including the position of RPE after reference pace.
function workout(family, paces = [290, 310, 330]) {
  const comparable_sessions = paces.map((pace, i) => ({
    evidence_id: 'run-' + i, observed_local_date: '2026-08-0' + (i + 1),
    quality_state: 'COMPLETE', conflict_state: 'RESOLVED', surface_class: 'outdoor',
    workout_family: family, target_type: targets.targetTypeForWorkoutFamily(family),
    work_segment_paces_s_per_km: [pace],
  }))
  const { steps } = workouts.buildAdaptiveWorkoutMaterial({
    selection_id: 'next', workout_family: family, dose_basis: { source_evidence_ids: ['dose'] },
    duration_s: 3600, quality_work_s: family === 'interval_run' ? 900 : null, distance_m: null,
    target_inputs: { comparable_sessions },
  }, { decision_id: 'decision' }, '2026-08-14T12:00:00Z').source_session.adaptive_prescription
  return freeze({
    canonical_workout_schema_version: 1, workout_family: family, steps,
    target_provenance: steps.flatMap(step => step.provenance), content_hash: 'a'.repeat(64),
    pace_target: '3:00/mi', targetPaceSecondsPerMile: 180, derived_totals: { duration_s: 3600, distance_m: 10000 },
  })
}

function brief(raw, units) {
  const session = { kind: 'run', canonical: true, raw, workoutFamily: raw.workout_family, steps: raw.steps,
    targetProvenance: raw.target_provenance, contentHash: raw.content_hash }
  const week = { days: [{ dateISO: '2026-08-14', sessions: [session] }] }
  return buildWeeklyRunBrief({ week, units }).days[0]
}

for (const [units, pace, speed] of [
  ['metric', '5:00–5:20/km', '11.3–12.0 km/h'],
  ['imperial', '8:03–8:35/mi', '7.0–7.4 mph'],
]) {
  for (const family of ['easy_run', 'recovery_run', 'long_aerobic', 'steady_run', 'interval_run']) {
    const raw = workout(family)
    const before = structuredClone(raw)
    const work = raw.steps[1]
    const reference = ['easy_run', 'recovery_run', 'long_aerobic'].includes(family)
    const effort = family === 'recovery_run' ? '1–3' : '2–4'
    const outdoor = reference ? 'RPE: ' + effort + ' · Reference pace (guide only): ' + pace : 'Pace: ' + pace
    const indoor = reference ? 'RPE: ' + effort + ' · Reference speed (guide only): ' + speed : speed
    const day = brief(raw, units)
    assert.ok(day.effortTarget.includes(outdoor), family)
    assert.equal(day.canonical.contentHash, raw.content_hash)
    assert.equal(day.canonical.steps, raw.steps)
    assert.equal(day.canonical.targetProvenance, raw.target_provenance)
    assert.equal(paceSourceLabel(day.canonical.targetProvenance.find(isPaceSource)),
      'Pace · Level 2 · Evidence IDs: run-0, run-1, run-2')
    const nested = [{ type: 'repeat', repeat_count: 2, children: [work] }]
    assert.ok(canonicalRunStructure(nested, units)[1].endsWith(outdoor))
    assert.ok(previewSteps(nested, 0, units)[1].endsWith(outdoor.replace('RPE:', 'Effort (RPE):')))
    const view = treadmillPresentation(raw, units)
    assert.equal(view.pace, 'See individual steps')
    assert.ok(view.steps[1].endsWith(indoor))
    for (const [index, step] of raw.steps.entries()) {
      if (step.target.reference_pace_range_s_per_km) assert.ok(view.steps[index].endsWith(indoor))
      else if (step.target.pace_range_s_per_km) assert.ok(view.steps[index].endsWith(speed))
      else assert.doesNotMatch(view.steps[index], /mph|km\/h/)
    }
    assert.equal(treadmillPresentation({ ...raw, steps: [work] }, units).pace, indoor)
    assert.deepEqual(raw, before)
  }
  const missing = workout('easy_run', [290, 310])
  assert.deepEqual(brief(missing, units), brief(missing))
  assert.equal(canonicalRunStructure(missing.steps, units)[1], 'Run · 50 min · RPE: 2–4')
  assert.equal(previewSteps(missing.steps, 0, units)[1], 'Run · 50 min · Effort (RPE): 2–4')
  assert.doesNotMatch(treadmillPresentation(missing, units).allSteps.join(' '), /mph|km\/h/)
}

const range = { minimum: 300, maximum: 320 }
const old = freeze({ steps: [
  { type: 'run', target: { pace_range_s_per_km: range } },
  { type: 'run', target: { rpe_range: { minimum: 2, maximum: 4 }, reference_pace_range_s_per_km: range },
    provenance: [{ canonical_units: ['s/km'], source_evidence_ids: ['old'] }] },
] })
assert.deepEqual(brief(old, 'metric'), brief(old))
assert.deepEqual(canonicalRunStructure(old.steps, 'imperial'), ['Run · pace range s per km: 300–320', 'Run · RPE: 2–4'])
assert.deepEqual(previewSteps(old.steps, 0, 'metric'), ['Run · Pace (seconds/km): 300–320', 'Run · Effort (RPE): 2–4'])
assert.equal(treadmillPresentation(old, 'metric').steps[1], 'Run · RPE: 2–4 · Reference only (sec/km): 300–320')
const guide = workout('easy_run').steps[1]
assert.equal(canonicalTargetValue(guide.target), '50 min · reference pace range s per km: 300–320 · RPE: 2–4')
assert.equal(canonicalRunStructure(workout('interval_run').steps)[1], 'Interval · 7 min 30 sec · pace range s per km: 300–320')
assert.equal(canonicalRunStructure([guide])[0], 'Run · 50 min · RPE: 2–4')
assert.equal(treadmillTarget(guide.target, 'metric'), '50 min · RPE: 2–4 · Reference only (sec/km): 300–320')
assert.equal(canonicalTargetValue({ pace_range_s_per_km: { minimum: 320, maximum: 300 } }, 'metric'), 'Pace: 5:00–5:20/km')
assert.equal(canonicalTargetValue({ pace_range_s_per_km: { minimum: 360, maximum: 360 } }, 'imperial'), 'Pace: 9:39/mi')
for (const invalid of [{ minimum: 0, maximum: 300 }, { minimum: 300 }, { minimum: '300', maximum: 360 }]) {
  assert.equal(canonicalTargetValue({ reference_pace_range_s_per_km: invalid }, 'metric'), '')
}
console.log('ADAPTIVE PACE OK (builder, units, guides, sources, preview, frozen and stored plans)')
