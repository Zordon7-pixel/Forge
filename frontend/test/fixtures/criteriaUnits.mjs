import canonical from '../../../backend/src/lib/canonicalWorkout.js'
import gap2 from '../../../backend/test/canonicalExecutionCriteria.smoke.js'

// Real fresh materialization, or an explicitly saved raw-text prescription.
// Bind to the existing accepted day-view fixture without changing its identity.
export function criteriaUnitSession(base, kind) {
  const strength = kind.includes('strength')
  const hyrox = kind === 'saved-hyrox'
  const guide = kind === 'guide'
  const input = gap2.inputFor(hyrox ? 'hyrox_station_skill' : strength ? 'strength_upper' : guide ? 'easy_run' : 'steady_run', {
    adaptive: !strength && !hyrox,
    target: { duration_s: 95, distance_m: 5000, rpe_range: { minimum: 3, maximum: 4 },
      [guide ? 'reference_pace_range_s_per_km' : 'pace_range_s_per_km']: { minimum: 270, maximum: 285 },
      stop_ceiling: { maximum_rpe: 5, maximum_duration_s: 95 } },
    source: hyrox ? { duration_min: 95 / 60,
      stationSequence: [{ id: 'synthetic-carry', distance_m: 5000, load_kg: 20 }] }
      : strength ? { main: [{ name: 'One-arm dumbbell row', sets: 3, reps: '8', rest: '95 sec', rpe: 7,
      load: '20 kg starting load', loadSource: 'Conservative estimate from a recent synthetic lift' },
      { name: 'Push-up', sets: 3, reps: '8', rest: '95 sec', rpe: 7 }] } : {},
  })
  input.decision.decision_id = base.decision_id
  input.plan_id = base.plan_id
  input.plan_revision = base.plan_revision
  input.session_revision = base.session_revision
  input.skeleton.session_id = base.session_id
  input.skeleton.scheduled_local_date = base.scheduled_local_date
  for (const step of input.source.adaptive_prescription?.steps || []) {
    for (const p of step.provenance) {
      p.decision_id = base.decision_id
      if (step.step_role === 'WORK') p.authority_level = 2
    }
  }
  const generated = canonical.materializeCanonicalSession(input)
  if (!kind.startsWith('saved')) return generated
  const saved = structuredClone(generated)
  delete saved.content_hash
  delete saved.canonical_workout_schema_version
  return canonical.buildCanonicalSession({ ...saved,
    success_criteria: hyrox ? ['Complete the station work: 95 s, 5000 m, 20 kg.']
      : strength ? ['Complete 3 sets, 8 repetitions, 20 kg.'] : ['Finish 95 s, 5000 m, pace 270–285 s/km.'],
    adjustment_criteria: hyrox ? ['Rest 95 s; reduce station load below 20 kg if control fades.']
      : strength ? ['Rest 95 s; reduce load below 20 kg if technique fades.'] : ['Ease effort after 95 s if pace 270–285 s/km cannot be held.'],
    stop_criteria: ['Stop for pain, dizziness, chest discomfort, or unusual breathlessness.',
      'Stop at ceiling 95 s or ceiling 5 RPE.'],
  })
}
