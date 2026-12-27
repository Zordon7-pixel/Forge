import assert from 'node:assert/strict'
import { treadmillDistance, treadmillPresentation, treadmillTarget, treadmillText } from '../src/lib/treadmillPresentation.js'

function freeze(value) {
  if (value && typeof value === 'object') {
    Object.values(value).forEach(freeze)
    Object.freeze(value)
  }
  return value
}

assert.equal(treadmillText('8:00/mi', 'imperial'), '7.5 mph')
assert.equal(treadmillText('8:00 min/mile', 'metric'), '12.1 km/h')
assert.equal(treadmillText('5:00/km', 'imperial'), '7.5 mph')
assert.equal(treadmillText('5:00 per km', 'metric'), '12.0 km/h')
assert.equal(treadmillText('10:00', 'imperial', true), '6.0 mph')
assert.equal(treadmillText('8:00/mi to 10:00/mi during work', 'imperial'), '6.0–7.5 mph during work')
assert.equal(treadmillText('6:00–5:00/km', 'metric'), '10.0–12.0 km/h')
assert.equal(treadmillText('8:00-9:00/mi', 'imperial'), '6.7–7.5 mph')
assert.equal(treadmillText('No faster than 8:15/mi', 'imperial'), 'No faster than 7.2 mph')
assert.equal(treadmillText('No slower than 8:15/mi', 'imperial'), 'No slower than 7.3 mph')
assert.equal(treadmillText('8:15/mi or slower', 'metric'), '11.7 km/h or slower')
assert.equal(treadmillText('8:15/mi or faster', 'metric'), '11.8 km/h or faster')
assert.equal(treadmillText('≥ 8:15/mi', 'imperial'), '≤ 7.2 mph')
assert.equal(treadmillText('≤8:15/mi', 'imperial'), '≥7.3 mph')
assert.equal(treadmillText('Reference pace: 8:15/mi', 'imperial'), 'Reference pace: 8:15/mi')
assert.equal(treadmillDistance(3.1, '~3.1 mi estimated', 'metric'), '~5.0 km estimated')
assert.equal(treadmillTarget({ stop_ceiling: { maximum_pace_s_per_km: 301, maximum_rpe: 7 } }, 'metric'),
  'Stop ceiling: 11.9 km/h, maximum rpe: 7')
assert.equal(treadmillPresentation({ steps: [], structure: { warmup: 'Run at 6:00/km', work: '5:00/km' } }, 'metric')
  .steps.join(' / '), 'Warm-up · Run at 10.0 km/h / Work · 12.0 km/h')
for (const text of [null, undefined, '', '0:00/mi', '0:00–6:20/km', '8:75/km', '5:4/km', '-2:00/mi',
  '2:00 easy then 1:00 hard', 'Run at 5K effort', 'RPE 6/10', 'HR 130–142 bpm', '3 x 60 sec uphill', '8:00/mi–5:00/km']) {
  assert.equal(treadmillText(text, 'metric'), text)
}
for (const range of [null, {}, [null, 300], [0, 300], [-1, 300], [300], ['290', '300'], [NaN, Infinity]]) {
  assert.doesNotMatch(treadmillTarget({ pace_range_s_per_km: range }, 'imperial'), /mph/)
}
assert.equal(treadmillPresentation({}, 'metric').pace, '')
assert.equal(treadmillPresentation({}, 'metric', { pace: '5:00/km' }).pace, '')
assert.equal(treadmillPresentation({ targetPaceSecondsPerMile: 480 }, 'imperial').pace, '7.5 mph')
assert.equal(treadmillPresentation({ steps: [{ type: 'work', paceSecondsPerMile: 600 }] }, 'metric').steps[0], 'Work · 9.7 km/h')
const plan = freeze({
  canonical_workout_schema_version: 1, session_id: 'hills', session_revision: 5, plan_revision: 9,
  content_hash: 'c'.repeat(64), target_provenance: [{ canonical_unit: 's/km' }],
  title: 'Hill repeats', pace_target: '4:30/mi',
  steps: [
    { type: 'warmup', target: { duration_s: 600, pace_range_s_per_km: [360, 360] } },
    { type: 'repeat', repeat_count: 3, children: [
      { type: 'interval', pace_target: '3:00/mi', target: { distance_m: 400, pace_range_s_per_km: { minimum: 240, maximum: 300 } } },
      { type: 'recovery', target: { duration_s: 90, heart_rate_range_bpm: [120, 135] } },
    ] },
    { type: 'cooldown', target: { duration_s: 300, rpe_range: [2, 3], reference_pace_range_s_per_km: [360, 400] } },
  ],
})
const snapshot = structuredClone(plan)
const metric = treadmillPresentation(plan, 'metric')
assert.equal(metric.pace, 'See individual steps')
assert.equal(metric.steps[0], 'Warm-up · 10 min · 10.0 km/h')
assert.equal(metric.steps[1], 'Repeat × 3')
assert.match(metric.steps[2], /Interval · 400 m · 12.0–15.0 km\/h · Suggested incline/)
assert.match(metric.steps[3], /Recovery · 1 min 30 sec · heart rate range bpm: 120–135/)
assert.match(metric.steps[4], /Cool-down · 5 min · RPE: 2–3/)
assert.equal(metric.steps.filter(row => row.includes('incline')).length, 1)
assert.equal(metric.steps.filter(row => row.includes('km/h')).length, 2)
assert.match(treadmillPresentation(plan, 'imperial').steps[2], /7.5–9.3 mph/)
assert.deepEqual(plan, snapshot)
const effort = treadmillPresentation({ ...plan, steps: [plan.steps.at(-1)] }, 'metric')
assert.equal(effort.pace, 'RPE: 2–3')
assert.doesNotMatch(effort.steps.join(' '), /km\/h/)
const legacy = treadmillPresentation(freeze({ prescription: {
  pace_target: 'no faster than 8:15/mi', warmup: ['5 min at 10:00/mi'],
  structure: JSON.stringify([{ phase: 'main', description: 'Uphill at controlled effort', incline_percent: 5, paceTarget: '9:00/mi' },
    'Run uphill at 6% grade', '60 sec uphill at RPE 7', 'Jog down for 2:00']),
  recovery: 'Walk at 15:00/mi', cooldown: ['Easy at 12:00/mi'],
} }), 'imperial')
assert.equal(legacy.pace, 'no faster than 7.2 mph')
assert.match(legacy.allSteps[0], /Warm-up · 5 min at 6.0 mph/)
assert.match(legacy.steps[0], /controlled effort · 6.7 mph · Incline: 5%/)
assert.equal(legacy.steps[1], 'Run uphill at 6% grade')
assert.match(legacy.steps[2], /RPE 7 · Suggested incline/)
assert.equal(legacy.steps[3], 'Jog down for 2:00')
assert.equal(legacy.recoveries, 'Walk at 4.0 mph')
assert.equal(legacy.allSteps.at(-1), 'Cool-down · Easy at 5.0 mph')
console.log('TREADMILL PRESENTATION OK (units, bounds, effort, repeats, hills, frozen plans)')
