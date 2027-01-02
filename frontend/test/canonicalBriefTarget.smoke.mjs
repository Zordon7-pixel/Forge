import assert from 'node:assert/strict'
import { canonicalTargetValue, canonicalRunStructure, sessionIntensity } from '../src/lib/weeklyRunBrief.js'
import { canonicalPrescribedDurationSeconds, canonicalWorkoutLabel } from '../src/lib/planCalendar.js'
assert.equal(canonicalTargetValue({ rpe_range: { minimum: 2, maximum: 4 } }), 'RPE: 2–4')
assert.equal(canonicalTargetValue({ rpe_range: { minimum: 3, maximum: 3 } }), 'RPE: 3')
assert.equal(canonicalTargetValue({ duration_s: 1200, rest_s: 90 }), '20 min · Rest: 1 min 30 sec')
assert.equal(canonicalTargetValue({ future_target: { unknown: true } }), '')
assert.ok(!canonicalTargetValue({ rpe_range: { minimum: 2, maximum: 4 }, nested: { a: {} } }).includes('[object Object]'))
const steps = [{ step_id: 'private-step-id', type: 'run', order: 1, provenance: [{ decision_id: 'private-decision-hash' }],
  target: { duration_s: 1200, rpe_range: { minimum: 2, maximum: 4 }, unexpected_internal_field: 'private-internal' } }]
assert.deepEqual(canonicalRunStructure(steps), ['Run · 20 min · RPE: 2–4'])
assert.deepEqual(canonicalRunStructure([{ type: 'repeat', repeat_count: 3, children: steps }]), ['Repeat × 3', 'Run · 20 min · RPE: 2–4'])
assert.ok(!canonicalRunStructure(steps).join(' ').includes('private'))
assert.equal(canonicalPrescribedDurationSeconds(steps), 1200)
assert.equal(canonicalPrescribedDurationSeconds([{ type: 'repeat', repeat_count: 3, children: steps }]), 3600)
assert.equal(canonicalPrescribedDurationSeconds([{ target: { distance_m: 1609 } }]), null)
assert.equal(canonicalPrescribedDurationSeconds([...steps, { target: { distance_m: 1609 } }]), null,
  'A known-duration subtotal is not an exact total duration for a mixed distance/time workout')
for (const stale of ['long_aerobic','threshold_run','interval_run','assessment','race_rhythm_run']) {
  const recovery = {kind:'run',canonical:true,workoutFamily:'recovery_run',type:'recovery',title:'Useful recovery run',raw:{workout_id:stale}}
  assert.equal(canonicalWorkoutLabel(recovery),'Recovery run')
  assert.deepEqual(sessionIntensity(recovery),{key:'recovery',label:'Recovery'})
}
assert.deepEqual(sessionIntensity({kind:'run',canonical:true,workoutFamily:'race_rhythm_run',type:'race_rhythm_run'}),{key:'quality',label:'Quality'})
console.log('CANONICAL BRIEF TARGET OK: effort ranges render as useful text, not object coercion')

// Gap2 saved criteria projection must preserve order, strings, nested objects and hash.
const { default: gap2 } = await import('../../backend/test/canonicalExecutionCriteria.smoke.js')
const { normalizeSession } = await import('../src/lib/planCalendar.js')
const { buildWeeklyRunBrief } = await import('../src/lib/weeklyRunBrief.js')
const saved = JSON.parse(gap2.LEGACY_SET_JSON).sessions[0]
const savedBefore = JSON.stringify(saved)
const normalized = normalizeSession(saved)
for (const [raw, projected] of [['success_criteria', 'successCriteria'],
  ['adjustment_criteria', 'adjustmentCriteria'], ['stop_criteria', 'stopCriteria']]) {
  assert.deepEqual(normalized[projected], saved[raw])
}
const week = { surface: { status: 'accepted' }, days: [{ dateISO: saved.scheduled_local_date,
  dayLabel: 'Sat', date: new Date('2027-01-02T12:00:00Z'), isRest: false, sessions: [normalized] }] }
const brief = buildWeeklyRunBrief({ week, todayISO: saved.scheduled_local_date, units: 'metric' })
assert.equal(brief.days[0].canonical.contentHash, saved.content_hash)
assert.deepEqual(brief.days[0].canonical.adjustmentCriteria, saved.adjustment_criteria)
assert.deepEqual(brief.days[0].canonical.stopCriteria, saved.stop_criteria)
assert.equal(JSON.stringify(saved), savedBefore)
assert.deepEqual(brief.days[0].canonical.successCriteria, saved.success_criteria,
  'Gap2 weekly brief must project saved success strings and objects unchanged')
console.log('PASS Gap2 saved brief criteria')
