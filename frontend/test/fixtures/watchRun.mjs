import { createRequire } from 'node:module'
import { goalBackwardV24PlanFixture } from '../e2e/support/mockApi.mjs'

const require = createRequire(import.meta.url)
const { buildCanonicalSession, TARGET_FIELD_UNITS } = require('../../../backend/src/lib/canonicalWorkout.js')

// Use the real session validator, hash, recursive totals and provenance cache.
// The same session is served through Plan and today's execution.
export function watchRunPlan({ dateISO = '2026-08-18', day = 'Tue', repeat = false, projected = false, timed = false, workTargets = {} } = {}) {
  const workoutFamily = repeat ? 'interval_run' : 'easy_run'
  const fixture = goalBackwardV24PlanFixture({
    dateISO, day, workoutFamily, featureMode: 'on', safetyAction: 'NORMAL',
    safetyScope: [], safetyReasonCodes: [], executability: 'EXECUTABLE',
  })
  const manifest = fixture.surface_manifest
  const data = fixture.plan.plan_data
  const planId = 'candidate-plan-1234567890abcdef12345678'
  fixture.plan.id = data.plan_id = manifest.identity.plan_id = planId
  const id = (projected ? 'projected-road-quality-' : 'adaptive-') + '0123456789abcdef01234567'
  function leaf(suffix, type, order, meters, seconds, minimum, maximum, work = false) {
    const target = {
      ...(timed ? {} : { distance_m: meters }), duration_s: seconds, rpe_range: { minimum, maximum },
      ...(work ? workTargets : {}),
    }
    return {
      step_id: `${id}-${suffix}`, type, order, target,
      ...(work ? { step_role: 'WORK', workout_family: workoutFamily } : {}),
      provenance: [{
        source_evidence_ids: ['watch-run-fixture'], derived_athlete_state_field: 'recent_normal_running',
        policy_id: 'goal_backward_target_hierarchy_v1', policy_version: 1, confidence: 'MEDIUM',
        derived_at: `${dateISO}T12:00:00.000Z`, decision_id: manifest.identity.decision_id,
        canonical_units: [...new Set(Object.keys(target).map(field => TARGET_FIELD_UNITS[field]))],
      }],
    }
  }
  const steps = [
    leaf(projected ? 'warmup' : '1', 'warmup', 1, 1000, 300, 2, 3),
    repeat ? {
      step_id: `${id}-${projected ? 'repeat' : '2'}`, type: 'repeat', order: 2, repeat_count: 3,
      target: {}, provenance: [], children: [
        leaf(projected ? 'work-repeat' : '2-1', 'interval', 1, 800, 240, 7, 8, true),
        leaf(projected ? 'recovery-repeat' : '2-2', 'recovery', 2, 200, 90, 2, 3),
      ],
    } : leaf('2', 'run', 2, 3000, 1200, 3, 4, true),
    leaf(projected ? 'cooldown' : '3', 'cooldown', 3, 1000, 300, 2, 3),
  ]
  const session = buildCanonicalSession({
    ...manifest.sessions[0], plan_id: planId, session_id: id, steps,
    title: repeat ? 'Intervals' : 'Aerobic run',
  })
  const run = {
    ...session, id, kind: 'run', type: repeat ? 'intervals' : 'easy', workout_type: 'run',
    duration_min: session.derived_totals.duration_s / 60,
    ...(timed ? { prescription_basis: 'time' } : { distance_miles: session.derived_totals.distance_m / 1609.344 }),
  }
  manifest.sessions = [run]
  data.weeks[0].days[0].sessions = [run]
  return fixture
}
