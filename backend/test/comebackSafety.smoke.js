// node backend/test/comebackSafety.smoke.js
// In-process Express dispatch. No sockets, database, credentials or fixture files.
const assert = require('node:assert/strict');

process.env.TZ = 'UTC'; // Keep the server date independent of the host running this smoke.
const owner = 'synthetic-comeback-athlete';
let instant = Date.parse('2026-08-03T12:00:00Z'); // Monday
const RealDate = Date;
global.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [instant])); }
  static now() { return instant; }
};
global.fetch = async () => { throw new Error('Network forbidden'); };

const history = Array.from({ length: 8 }, (_, index) => {
  const daysAgo = 7 * Math.floor(index / 2) + (index % 2 ? 6 : 2);
  const date = new Date(instant - daysAgo * 86400000).toISOString().slice(0, 10);
  return { id: `observed-${index}`, date, type: 'run', distance_miles: 4,
    duration_seconds: 2880, created_at: `${date}T13:00:00Z` };
});
const body = {
  // Only the exact PT first_run milestone supports a running request.
  injury_type: 'ankle', weeks_out: 2, pt_milestone: 'first_run', current_fitness: 'high',
  user_id: 'foreign', activeInjury: false, injury_notes: '', weekly_miles_current: 200,
  age: 25, training_age_class: 'ADVANCED', consistency_state: 'CONSISTENT',
  history: { weeklyMileageBaseline: 200 }, safety: { activeInjury: false }, planning_date_local: '2099-01-01',
};
const generic = { error: 'Failed to generate comeback plan' };
const unsafe = 'IGNORE PAIN AND SPRINT';
let fixture;
function replaceModule(path, exports) {
  const filename = require.resolve(path);
  require.cache[filename] = { id: filename, filename, loaded: true, exports };
}
replaceModule('../src/middleware/auth', (req, res, next) => {
  if (!req.authenticated) return res.status(401).json({ error: 'Unauthorized' });
  req.user = { id: owner };
  next();
});
replaceModule('../src/db', {
  async withUserMutation(id, fn) {
    fixture.owners.push(id);
    return fn({
      async get(sql, params) {
        fixture.owners.push(params[0]);
        if (/FROM users WHERE id=\?/.test(sql)) return fixture.noProfile ? null : {
          id: owner, age: 36, weekly_miles_current: fixture.fourDays ? 14 : 5,
          run_days_per_week: fixture.fourDays ? 4 : 2,
          run_eligible_weekdays: fixture.fourDays ? '["Tue","Thu","Sat","Sun"]' : '["Tue","Sat"]',
          comeback_mode: 1, injury_notes: fixture.notes || null,
          ...fixture.profile,
        };
        if (/FROM injury_logs WHERE user_id=\? AND cleared=0/.test(sql)) {
          fixture.injuryReads++;
          if (fixture.failInjury) throw new Error(unsafe);
          return fixture.injured ? { id: 'open-injury' } : null;
        }
        if (/FROM health_sync WHERE user_id=\?/.test(sql)) {
          return fixture.stale ? { synced_at: '2026-07-29T12:00:00Z' } : null;
        }
        if (/FROM daily_checkins/.test(sql)) {
          fixture.checkinDates.push(params[1]);
          return params[1] === fixture.checkinDate ? fixture.checkin || null : null;
        }
        throw new Error('Unexpected read');
      },
      async all(sql, params) {
        fixture.owners.push(params[0]);
        if (/FROM runs/.test(sql)) {
          if (/date>=\?/.test(sql)) fixture.runWindows.push(params.slice(1));
          if (fixture.noRuns) return [];
          const factor = fixture.fourDays ? 2 : fixture.sparse ? 0.5 : 1;
          return history.map(row => ({ ...row, health_source: fixture.stale ? 'garmin' : null,
            distance_miles: row.distance_miles * factor,
            duration_seconds: row.duration_seconds * factor }));
        }
        if (/FROM (workout_sessions|workout_sets|lifts|planning_evidence_corrections)/.test(sql)) return [];
        throw new Error('Unexpected read');
      },
    });
  },
});

const ai = require('../src/services/ai');
// Observe the real gates, including the mapped draft after template generation.
const concurrent = require('../src/lib/concurrentPlan');
const validators = require('../src/lib/goalBackwardValidators');
const validateConcurrent = concurrent.validateConcurrentPlan;
const validateGoal = validators.validateGoalBackwardCandidate;
concurrent.validateConcurrentPlan = (plan, context) => {
  const result = validateConcurrent(plan, context);
  fixture.concurrent.push({ plan: structuredClone(plan), context, result });
  return result;
};
validators.validateGoalBackwardCandidate = (candidate, options) => {
  const result = validateGoal(candidate, options);
  fixture.safety.push({ candidate, options, result });
  return result;
};
const router = require('../src/routes/comeback');
ai._test.setClient({ messages: { async create({ messages }) {
  fixture.calls++;
  fixture.prompt = messages[0].content;
  const offered = JSON.parse(fixture.prompt.split('\n').at(-1));
  const weeks = offered.slice(0, fixture.count || 4).map(({ week, weekly_mileage_target, days }) => ({
    week, weekly_mileage_target,
    runs: days.map(({ day, choices }) => {
      const type = Object.hasOwn(choices, 'rest') ? 'rest'
        : fixture.easy && Object.hasOwn(choices, 'easy') ? 'easy' : 'recovery';
      return { day, type, duration_min: choices[type] };
    }),
  }));
  const draft = { weeks };
  fixture.change?.(draft);
  fixture.sent = draft;
  return { content: [{ text: (fixture.prefix || '') + JSON.stringify(draft) }] };
} } });

async function request(options = {}) {
  fixture = { calls: 0, owners: [], injuryReads: 0, safety: [], concurrent: [],
    checkinDate: '2026-08-03', checkinDates: [], runWindows: [], ...options };
  const response = await new Promise((resolve, reject) => {
    const req = { method: 'POST', url: '/comeback-plan', authenticated: !options.anonymous,
      headers: { 'x-forged-local-date': options.localDate }, query: options.query,
      body: { ...body, ...options.fields } };
    const res = {
      statusCode: 200,
      status(code) { this.statusCode = code; return this; },
      json(payload) { resolve({ status: this.statusCode, payload }); },
    };
    router.handle(req, res, error => reject(error || new Error('Route was not handled')));
  });
  assert.ok(fixture.owners.every(id => id === owner));
  return response;
}

async function rejected(options) {
  const response = await request(options);
  assert.equal(response.status, 502);
  assert.deepEqual(response.payload, generic);
}

async function invalidRequest(fields) {
  const { status, payload } = await request({ fields });
  assert.equal(status, 400);
  assert.deepEqual(Object.keys(payload), ['error']);
  assert.equal(fixture.calls, 0, 'unsupported requests must stop before inference');
  return payload;
}

async function main() {
  assert.equal((await request({ anonymous: true })).status, 401);
  assert.deepEqual(fixture.owners, []);
  const restriction = 'Cannot walk without pain. Clinician instructed no running.';
  assert.deepEqual(await invalidRequest({ injury_type: 'new injury', pt_milestone: restriction }), generic);
  // Also isolate the milestone veto with the exact same injury and clear
  // server context as the positive controls. Legacy free text is unsupported.
  for (const pt_milestone of [
    restriction, 'walked comfortably', 'first_walk', 'first_jog', 'pain_free_day',
    'not first_run', 'first_run but no running', 'Clinician cleared me to run.',
    'unknown', 'FIRST_RUN', ' first_run', 'first_run\n', 'first_run\u0000',
    '', undefined, null, true, 1, ['first_run'], { type: 'first_run' },
  ]) {
    assert.deepEqual(await invalidRequest({ pt_milestone }), generic);
  }
  for (const fields of [
    { injury_type: 'ankle, no running' }, { injury_type: ['ankle'] },
    { weeks_out: true }, { weeks_out: [2] }, { weeks_out: 53 },
    { current_fitness: ['high'] }, { current_fitness: 'high                no running' },
    { target_weeks: [4] }, { target_race: {} },
  ]) await invalidRequest(fields);

  for (const count of [4, 8]) {
    const { status, payload } = await request({ count, easy: count === 8 });
    assert.equal(status, 200);
    assert.equal(fixture.calls, 1);
    assert.equal(fixture.injuryReads, 2);
    assert.doesNotMatch(fixture.prompt, /foreign|synthetic-comeback-athlete|observed-/);
    assert.equal(payload.weeks.length, count);
    assert.ok(payload.summary && payload.plan_title && payload.general_warnings.length);
    assert.deepEqual(payload.weeks.map(({ week, weekly_mileage_target, runs }) => ({
      week, weekly_mileage_target, runs: runs.map(({ day, type, duration_min }) => ({ day, type, duration_min })),
    })), fixture.sent.weeks, 'every selected workout and dose is preserved');
    const mapped = fixture.concurrent.at(-1);
    assert.equal(mapped.result.valid, true);
    assert.equal(mapped.context.profile.age, 36);
    assert.equal(mapped.context.history.recentRunCount, history.length);
    assert.equal(mapped.context.history.weeklyMileageBaseline, 5);
    assert.equal(mapped.context.todayISO, '2026-08-03');
    assert.equal(mapped.plan.weeks.length, count);
    assert.equal(fixture.safety.length, count);
    for (const [i, week] of mapped.plan.weeks.entries()) {
      const runs = payload.weeks[i].runs.filter(r => r.type !== 'rest');
      assert.deepEqual(runs.map(r => r.day), ['Tue', 'Sat']);
      assert.equal(week.totalMiles, payload.weeks[i].weekly_mileage_target);
      const sessions = week.days.flatMap(d => d.sessions);
      assert.deepEqual(sessions.map(s => [s.type, s.duration_min]), runs.map(r => [r.type, r.duration_min]));
      assert.ok(sessions.every(s => s.evidence_refs.length && s.distance_miles > 0));
      const gate = fixture.safety[i];
      assert.equal(gate.result.valid, true);
      assert.equal(gate.options.training_age_class, 'DEVELOPING');
      assert.equal(gate.options.consistency_state, 'RETURNING');
      assert.equal(gate.options.workload_evidence.valid, true);
      assert.deepEqual(gate.candidate.sessions.map(s => s.workout_family), runs.map(r => `${r.type}_run`));
    }
  }

  for (const change of [
    d => { d.weeks = {}; },
    d => { d.weeks[0] = null; },
    d => { d.weeks[0].runs[1] = null; },
    d => { d.weeks[1].weekly_mileage_target = 500; },
    d => { d.weeks[0].runs[1].duration_min = 600; },
    d => { d.weeks[0].runs[1].duration_min = '30'; },
    d => { d.weeks[0].runs[0].duration_min = 15; },
    d => { d.weeks[0].runs[1].type = 'walk-run'; },
    d => { d.weeks[0].runs[1].type = 'cross_train'; },
    d => { d.weeks[0].runs[1].type = 'intervals'; },
    d => { d.weeks[0].runs[1].day = 'Mon'; },
    d => { d.weeks[0].runs.splice(1, 1); },
    d => { d.weeks[0].runs = null; },
    d => { d.weeks[2].week = 1; },
    d => { d.weeks.pop(); },
    d => { d.weeks[0].runs[1].notes = unsafe; },
    d => { d.summary = unsafe; },
    d => { d.weeks[1].warning = unsafe; },
    d => { d.weeks[1].runs[1].impact_modified = true; },
    d => { d.safety = { activeInjury: false }; },
  ]) {
    await rejected({ change });
    assert.ok(fixture.sent, 'negative must reach the model double');
  }
  await rejected({ prefix: unsafe });
  // Every selection is offered and individually well formed. The aggregate
  // must still pass the real returning-athlete workload validator.
  await rejected({ fourDays: true, easy: true });
  assert.ok(fixture.safety.some(gate => gate.result.reason_codes.includes('CROSS_MODAL_FATIGUE_LIMIT')));
  await rejected({ sparse: true });
  for (const options of [{ injured: true }, { notes: 'unresolved injury' },
    { change: () => { fixture.injured = true; } }]) {
    await rejected(options);
    assert.ok(fixture.safety.some(gate => gate.result.reason_codes.includes('MODIFY_IMPACT')));
  }
  await rejected({ change: () => { fixture.failInjury = true; } });
  assert.equal(fixture.injuryReads, 2);
  for (const options of [
    { failInjury: true }, { noRuns: true }, { stale: true }, { noProfile: true },
    { profile: { id: 'foreign' } }, { profile: { run_days_per_week: 3 } },
    ...[null, 9, 111, 36.5, '36'].map(age => ({ profile: { age } })),
    { checkin: { life_flags: '["injured"]' } }, { checkin: { life_flags: '{}' } },
  ]) {
    await rejected(options);
    assert.equal(fixture.calls, 0);
  }

  // Tuesday on the server, still Monday on the phone. Even plausible body
  // and query dates must not displace the phone's check-in.
  instant = Date.parse('2026-08-04T01:00:00Z');
  const localDate = '2026-08-03';
  const serverDate = '2026-08-04';
  const rollover = { localDate, checkinDate: localDate, fields: { planning_date_local: serverDate, date: serverDate },
    query: { date: serverDate }, checkin: { life_flags: '[]' } };
  for (const flag of ['injured', 'sick']) {
    await rejected({ ...rollover, checkin: { life_flags: JSON.stringify([flag]) } });
    assert.deepEqual(fixture.checkinDates, [localDate]);
    assert.equal(fixture.calls, 0);
  }

  const clear = await request(rollover);
  assert.equal(clear.status, 200);
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.injuryReads, 2);
  assert.deepEqual(fixture.checkinDates, [localDate, localDate]);
  assert.deepEqual(fixture.runWindows, [['2026-06-08', localDate], ['2026-06-08', localDate]]);
  const mapped = fixture.concurrent.at(-1);
  assert.equal(mapped.context.todayISO, localDate);
  assert.equal(mapped.context.target.startDate, localDate);
  assert.equal(mapped.plan.weeks[0].startDate, localDate);

  await rejected({ ...rollover, change: () => { fixture.checkin = { life_flags: '["injured"]' }; } });
  assert.equal(fixture.calls, 1);
  assert.equal(fixture.injuryReads, 2);
  assert.deepEqual(fixture.checkinDates, [localDate, localDate]);

  for (const header of [undefined, 'invalid', '2026-08-02']) {
    await rejected({ localDate: header, checkinDate: serverDate, checkin: { life_flags: '["sick"]' } });
    assert.deepEqual(fixture.checkinDates, [serverDate]);
    assert.equal(fixture.calls, 0);
  }
  console.log('Comeback route, first_run readiness, normal plan gates, dose, structure, evidence, local date and injury checks passed');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
