const assert = require('node:assert/strict');
const { resolveLiftSchedule } = require('../src/lib/runSchedule');

const profile = { preferred_workout_days: '[]', lift_eligible_weekdays: null, lift_days_per_week: 2 };
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
for (const preference of ['[]', [], ' [ ] ', null, undefined]) {
  const result = resolveLiftSchedule({ ...profile, preferred_workout_days: preference });
  assert.equal(result.valid, true);
  assert.equal(result.liftDaysPerWeek, 2);
  assert.deepEqual(result.liftEligibleWeekdays, weekdays);
}
const override = resolveLiftSchedule(profile, { liftDaysPerWeek: 3 });
assert.equal(override.liftDaysPerWeek, 3);
assert.deepEqual(override.liftEligibleWeekdays, weekdays);

function expectInsufficient(saved, target, requested = 2, eligible = []) {
  const result = resolveLiftSchedule(saved, target);
  assert.equal(result.valid, false);
  assert.equal(result.code, 'LIFT_FREQUENCY_EXCEEDS_WEEKDAYS');
  assert.deepEqual(result.details, {
    classification: 'MODALITY_AVAILABILITY_INSUFFICIENT', modality: 'lift',
    requested, available: eligible.length, eligible_weekdays: eligible,
  });
}

for (const key of ['liftEligibleWeekdays', 'lift_eligible_weekdays', 'trainingDays', 'training_days']) {
  expectInsufficient(profile, { [key]: [] });
}
for (const saved of [[], '[]', 'invalid']) {
  expectInsufficient({ ...profile, lift_eligible_weekdays: saved });
}
for (const preference of ['', 'garbage', '[', 'null', '{}', '"[]"', '["invalid"]', [null], {}, false]) {
  expectInsufficient({ ...profile, preferred_workout_days: preference });
}

const allowed = ['Tue', 'Thu'];
expectInsufficient(profile, { liftDaysPerWeek: 3, liftEligibleWeekdays: allowed }, 3, allowed);
expectInsufficient({ ...profile, preferred_workout_days: JSON.stringify(allowed) }, { liftDaysPerWeek: 3 }, 3, allowed);
assert.deepEqual(resolveLiftSchedule(profile, { trainingDays: allowed }).liftEligibleWeekdays, allowed);
assert.deepEqual(resolveLiftSchedule({ ...profile, lift_eligible_weekdays: allowed }).liftEligibleWeekdays, allowed);

for (const target of [{ liftDaysPerWeek: 0 }, { liftingEnabled: false }]) {
  const result = resolveLiftSchedule(profile, target);
  assert.equal(result.valid, true);
  assert.equal(result.liftDaysPerWeek, 0);
  assert.equal(result.liftingEnabled, false);
  assert.deepEqual(result.liftEligibleWeekdays, []);
}
assert.deepEqual(resolveLiftSchedule({}, { liftDaysPerWeek: 0 }).liftEligibleWeekdays, []);
console.log('ONBOARDING LIFT SCHEDULE OK: exact frequency, raw defaults, restrictions and zero lifts');
