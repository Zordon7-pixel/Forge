// Use real adaptive generation and SQL transactions. Only the returned row changes.
const assert = require('node:assert/strict');
const { mock } = require('node:test');
const { createDb } = require('./helpers/adaptiveShadowDb');
const fixture = createDb({ syntheticProfileFields: false });
const { db, hooks } = fixture;
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fixture.exports };
const { previewPlanForUser } = require('../src/routes/plans')._test;

const owner = '11111111-1111-4111-8111-111111111111';
const clock = { planning_date_local: '2026-12-28', planning_timezone: 'America/New_York', timezone_offset_minutes: 300 };
const counts = () => ['plan_generation_candidates', 'planning_pipeline_artifacts']
  .map(table => db.prepare(`SELECT COUNT(*) n FROM ${table}`).get().n);

async function main() {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T09:37:27.992Z') });
  db.prepare(`INSERT INTO users(id,name,email,password_hash,run_days_per_week,lift_days_per_week,weekly_miles_current)
    VALUES (?,'Synthetic','readback@example.invalid','',4,0,14)`).run(owner);
  const run = db.prepare(`INSERT INTO runs(id,user_id,date,type,distance_miles,duration_seconds)
    VALUES (?,?,?,'easy',2,1680)`);
  for (let i = 0; i < 24; i++) {
    run.run(`easy-${i}`, owner, new Date(Date.UTC(2026, 11, 26 - i)).toISOString().slice(0, 10));
  }

  let observed;
  const generate = () => previewPlanForUser(owner, clock, { goalBackwardDependencies: {
    mode: 'on', audience: 'all', telemetrySink: () => {}, inspectFailure: error => { observed = error; },
  } });
  const pgText = '2026-12-29 04:37:27.992-05';
  let changes = {};
  hooks.after = (method, sql, row) => {
    if (method !== 'get' || !sql.includes('SELECT * FROM plan_generation_candidates') || !row) return row;
    assert.equal(row.expires_at, '2026-12-29T09:37:27.992Z');
    return { ...row, expires_at: pgText, ...changes };
  };
  const preview = await generate();
  assert.equal(preview.plan.engineVersion, 'adaptive-joint-solver-v1');
  assert.deepEqual(counts(), [1, 7]);
  for (const [label, mismatch] of [
    ['one millisecond later', { expires_at: '2026-12-29 04:37:27.993-05' }],
    ['invalid timestamp', { expires_at: 'not a timestamp' }],
    ['scalar type changed', { timezone_offset_minutes: '300' }],
  ]) {
    observed = undefined;
    changes = mismatch;
    await assert.rejects(generate(), { code: 'GOAL_BACKWARD_GENERATION_FAILED' }, label);
    assert.equal(observed?.code, 'READBACK_INVALID', label);
    assert.deepEqual(counts(), [1, 7], `${label} must roll back`);
  }
  console.log('ok - equivalent PostgreSQL expiry accepted, changed instant, invalid timestamp and scalar tampering rejected');
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  mock.timers.reset();
  db.close();
});
