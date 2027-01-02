import assert from 'node:assert/strict'
import { canonicalTargetValue } from '../src/lib/weeklyRunBrief.js'
import { treadmillStepTarget } from '../src/lib/treadmillPresentation.js'

// MED-1 shared formatter contract for future display-only criteria conversion.
// Existing no-units callers retain their canonical serialization contract.
let failures = 0
for (const units of ['imperial', 'metric']) for (const treadmill of [false, true]) {
  const render = target => treadmill
    ? treadmillStepTarget({ target, provenance: [] }, units)
    : canonicalTargetValue(target, units)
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
