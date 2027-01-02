const assert = require('node:assert/strict');
const { mock } = require('node:test');

// The PostgreSQL journey may have already completed today's lift. Use the same
// upcoming, uncompleted session for the healthy control and every injury state.
function upcomingLift(planRow, today) {
  const plan = typeof planRow.plan_data === 'string' ? JSON.parse(planRow.plan_data) : planRow.plan_data;
  for (const { days } of plan.weeks) {
    for (const { date, sessions } of days) {
      const lift = sessions.find(session => session.kind === 'lift');
      if (date > today && lift?.id) return { date, session_id: lift.id };
    }
  }
  assert.fail('Expected an upcoming scheduled lift in the saved plan');
}

async function checkRestrictionEndpoints(check, request, lift, code, label = code || 'healthy') {
  const blocked = code === 'INJURY_HOLD' || code === 'RESTRICTIONS_UNAVAILABLE';
  const status = blocked ? (code === 'INJURY_HOLD' ? 409 : 503) : 200;
  await check(label + ' GET /runs/next-recommendation', async () => {
    const result = await request('/runs/next-recommendation');
    assert.equal(result.status, 200);
    if (blocked) {
      assert.equal(result.body.restriction.code, code);
      assert.equal(result.body.restriction.blocked, true);
      assert.equal(result.body.recommendationType, 'rest');
      assert.equal(result.body.structure, undefined);
    } else {
      assert.ok(result.body.recommendationType);
      assert.notEqual(result.body.recommendationType, 'rest');
    }
  });
  await check(label + ' GET /runs/today-workout.tcx', async () => {
    const result = await request('/runs/today-workout.tcx');
    assert.equal(result.status, status);
    if (blocked) {
      assert.equal(result.body.code, code);
      assert.equal(result.headers['content-disposition'], undefined);
    } else {
      assert.match(result.headers['content-type'], /application\/vnd\.garmin\.tcx\+xml/);
      assert.match(result.body, /<TrainingCenterDatabase\b[\s\S]*<Workout\b[\s\S]*<Step\b/);
    }
  });
  await check(label + ' POST /plans/today/bodyweight-alternative', async () => {
    // The route only accepts phone-local dates within a day of server time.
    mock.timers.enable({ apis: ['Date'], now: new Date(lift.date + 'T12:00:00') });
    let result;
    try {
      result = await request('/plans/today/bodyweight-alternative', lift);
    } finally {
      mock.timers.reset();
    }
    assert.equal(result.status, status);
    if (blocked) {
      assert.equal(result.body.code, code);
      assert.equal(result.body.alternative, undefined);
    } else {
      assert.equal(result.body.alternative.id, lift.session_id);
      assert.deepEqual(result.body.alternative.equipment, ['bodyweight']);
      assert.ok(result.body.alternative.main.length > 0);
    }
  });
}

module.exports = { upcomingLift, checkRestrictionEndpoints };
