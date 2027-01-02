import assert from 'node:assert/strict'
import { canonicalTargetValue } from '../src/lib/weeklyRunBrief.js'
import { treadmillStepTarget } from '../src/lib/treadmillPresentation.js'
import { criteriaDisplay } from '../src/lib/criteriaDisplay.js'
import { criteriaUnitSession } from './fixtures/criteriaUnits.mjs'

// MED-1 shared formatter contract for future display-only criteria conversion.
// Existing no-units callers retain their canonical serialization contract.
let failures = 0
// MED1GUIDE: same target field order as watchRunPlan's WORK step, used by
// the existing adaptive pace guide browser acceptance. Keep every target.
for (const units of ['imperial', 'metric']) {
  const target = { distance_m: 3000, duration_s: 1200, rpe_range: { minimum: 3, maximum: 4 },
    reference_pace_range_s_per_km: { minimum: 300, maximum: 320 } }
  const before = JSON.stringify(target)
  const guide = units === 'metric' ? '5:00–5:20/km' : '8:03–8:35/mi'
  for (const [name, render, expected] of [
    ['general guide contract', () => canonicalTargetValue(target, units),
      `3000 m · 20 min · RPE: 3–4 · Reference pace (guide only): ${guide}`],
    ['criteria guide opt-in', () => canonicalTargetValue(target, units, { displayUnits: true }),
      `20 min · RPE: 3–4 · ${units === 'metric' ? '3 km' : '1.86 mi'} · Reference pace (guide only): ${guide}`],
    ['legacy no-units export', () => canonicalTargetValue(target),
      '3000 m · 20 min · RPE: 3–4 · reference pace range s per km: 300–320'],
  ]) {
    try {
      assert.equal(render(), expected)
      assert.equal(JSON.stringify(target), before)
      console.log('PASS', units, name)
    } catch (error) { failures++; console.error('FAIL', units, name, error.message) }
  }
}
for (const units of ['imperial', 'metric']) for (const treadmill of [false, true]) {
  const render = target => treadmill
    ? treadmillStepTarget({ target, provenance: [] }, units, { displayUnits: true })
    : canonicalTargetValue(target, units, { displayUnits: true })
  for (const [name, target, expected] of [
    ['distance', { distance_m: 5000 }, units === 'metric' ? /5(?:\.0+)? km/ : /3\.11 mi/],
    ['load', { load_kg: 20 }, units === 'metric' ? /20(?:\.0+)? kg/ : /44(?:\.1|\.09)? lb/],
    ['duration', { duration_s: 95 }, /1 min 35 sec/],
    ['duration ceiling', { stop_ceiling: { maximum_duration_s: 95 } }, /1 min 35 sec/],
  ]) {
    const before = JSON.stringify(target)
    try {
      const text = render(target)
      assert.equal(JSON.stringify(target), before, 'formatting must not mutate canonical values')
      assert.match(text, expected)
      console.log('PASS', units, treadmill ? 'treadmill' : 'outdoor', name)
    } catch (error) {
      failures++
      console.error('FAIL', units, treadmill ? 'treadmill' : 'outdoor', name, error.message)
    }
  }
}
assert.equal(failures, 0, `${failures} display-unit contracts failed`)

for (const units of ['imperial', 'metric']) for (const treadmill of [false, true]) {
  for (const kind of ['fresh-run', 'saved-run', 'guide', 'saved-strength']) {
    const session = criteriaUnitSession({ decision_id: 'units', plan_id: 'units', plan_revision: 1,
      session_revision: 1, session_id: 'units', scheduled_local_date: '2027-01-02' }, kind)
    const before = JSON.stringify(session)
    const display = session.success_criteria.map(value => criteriaDisplay(value, units, treadmill, String)).join(' ')
    assert.doesNotMatch(display, /s\/km|5000 m|95 s|\[object Object\]|PRESCRIBED_WORK_TARGET/)
    if (kind === 'guide') { assert.match(display, /RPE: 3–4/); assert.doesNotMatch(display, /pace|speed|mph|\/km|\/mi|km\/h/i) }
    else if (kind.includes('run')) assert.ok(display.includes(treadmill
      ? units === 'metric' ? '12.7–13.3 km/h' : '7.9–8.2 mph'
      : units === 'metric' ? '4:30–4:45/km' : '7:15–7:39/mi'), display)
    if (kind.includes('strength')) assert.match(display, units === 'metric' ? /20 kg/ : /44\.09 lb/)
    assert.equal(JSON.stringify(session), before)
  }
}
assert.match(criteriaDisplay('Stop at >=301 s/km.', 'metric', true, String), /<=11\.9 km\/h/)
assert.match(criteriaDisplay('Stop at <=301 s/km.', 'metric', true, String), />=12\.0 km\/h/)
assert.equal(criteriaDisplay('Hold 3 sets; preserve unknown instruction.', 'metric', true, String), 'Hold 3 sets; preserve unknown instruction.')
assert.equal(criteriaDisplay('Reduce to 20–30 kg.', 'imperial', false, String), 'Reduce to 44.09 lb–66.14 lb.')
assert.equal(criteriaDisplay('Clock 12:30 s is not an explicit duration.', 'metric', false, String), 'Clock 12:30 s is not an explicit duration.')
const savedObject = { instruction: 'Keep this custom instruction.', load_kg: 20, duration_s: 95, extra: { unknown: 'Keep this too.' } }
const savedObjectBefore = JSON.stringify(savedObject)
const objectText = criteriaDisplay(savedObject, 'imperial', false, JSON.stringify)
assert.match(objectText, /44\.09 lb/); assert.match(objectText, /1 min 35 sec/)
assert.match(objectText, /Keep this too/); assert.equal(JSON.stringify(savedObject), savedObjectBefore)
console.log('PASS typed/saved criteria, both unit systems/modes, guide nonauthority, reciprocal bounds, no mutation')
