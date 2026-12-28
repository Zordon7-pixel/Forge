// Use real adaptive generation and SQL transactions. Only the returned row changes.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mock } = require('node:test');
const { createDb } = require('./helpers/adaptiveShadowDb');
const fixture = createDb({ syntheticProfileFields: false });
const { db, hooks } = fixture;
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fixture.exports };
const { previewPlanForUser } = require('../src/routes/plans')._test;

const owner = '11111111-1111-4111-8111-111111111111';
const clock = { planning_date_local: '2026-12-28', planning_timezone: 'America/New_York', timezone_offset_minutes: 300 };
const counts = userId => ['plan_generation_candidates', 'planning_pipeline_artifacts']
  .map(table => db.prepare(`SELECT COUNT(*) n FROM ${table} WHERE user_id=?`).get(userId).n);

function seed(userId) {
  db.prepare(`INSERT INTO users(id,name,email,password_hash,run_days_per_week,lift_days_per_week,weekly_miles_current)
    VALUES (?,'Synthetic',?,'',4,0,14)`).run(userId, `${userId}@example.invalid`);
  const run = db.prepare(`INSERT INTO runs(id,user_id,date,type,distance_miles,duration_seconds)
    VALUES (?,?,?,'easy',2,1680)`);
  for (let i = 0; i < 24; i++) {
    run.run(`${userId}-easy-${i}`, userId, new Date(Date.UTC(2026, 11, 26 - i)).toISOString().slice(0, 10));
  }
}

async function main() {
  mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-12-28T09:37:27.992Z') });
  let observed;
  const generate = userId => previewPlanForUser(userId, clock, { goalBackwardDependencies: {
    mode: 'on', audience: 'all', telemetrySink: () => {}, inspectFailure: error => { observed = error; },
  } });
  const pgText = '2026-12-29 04:37:27.992-05';
  let changes = {}, rewriteArtifact, candidateReads, artifactReads;
  hooks.after = (method, sql, row) => {
    if (method === 'all' && sql.includes('SELECT * FROM planning_pipeline_artifacts')) {
      artifactReads++;
      return row.map(rewriteArtifact);
    }
    if (method !== 'get' || !sql.includes('SELECT * FROM plan_generation_candidates') || !row) return row;
    candidateReads++;
    assert.equal(row.expires_at, '2026-12-29T09:37:27.992Z');
    return { ...row, expires_at: pgText, ...changes };
  };
  const createdAt = value => row => ({ ...row, created_at: value });
  let accepted = 0, rolledBack = 0;
  for (const [label, userId, rewrite] of [
    ['equivalent PostgreSQL expiry', owner, row => row],
    ['PostgreSQL created_at -05', randomUUID(), createdAt('2026-12-28 04:37:27.992-05')],
    ['PostgreSQL created_at +00', randomUUID(), createdAt('2026-12-28 09:37:27.992+00')],
    ['finite Date', randomUUID(), row => ({ ...row, created_at: new Date(row.created_at) })],
  ]) {
    seed(userId);
    rewriteArtifact = rewrite;
    candidateReads = 0;
    artifactReads = 0;
    const preview = await generate(userId);
    assert.equal(candidateReads, 1, label);
    assert.equal(artifactReads, 1, label);
    assert.equal(preview.plan.engineVersion, 'adaptive-joint-solver-v1', label);
    assert.deepEqual(counts(userId), [1, 7], label);
    accepted++;
  }

  async function rejected(label, code, detail) {
    observed = undefined;
    candidateReads = 0;
    artifactReads = 0;
    await assert.rejects(generate(owner), { code: 'GOAL_BACKWARD_GENERATION_FAILED' }, label);
    assert.equal(candidateReads, 1, label);
    assert.equal(observed?.code, code, label);
    if (detail) {
      const invalid = observed.details.filter(error => error.code === 'PIPELINE_ARTIFACT_INVALID');
      assert.equal(invalid.length, 7, label);
      for (const error of invalid) assert.equal(error.details[0].code, detail, label);
    }
    assert.deepEqual(counts(owner), [1, 7], `${label} must roll back`);
    rolledBack++;
  }
  for (const [label, mismatch] of [
    ['one millisecond later', { expires_at: '2026-12-29 04:37:27.993-05' }],
    ['invalid timestamp', { expires_at: 'not a timestamp' }],
    ['scalar type changed', { timezone_offset_minutes: '300' }],
  ]) {
    changes = mismatch;
    await rejected(label, 'READBACK_INVALID');
    assert.equal(artifactReads, 0, label);
  }
  changes = {};
  for (const [label, rewrite, detail] of [
    ['unparseable created_at', createdAt('not a timestamp'), 'ARTIFACT_CREATED_AT_INVALID'],
    ['null created_at', createdAt(null), 'ARTIFACT_CREATED_AT_INVALID'],
    ['missing created_at', ({ created_at, ...rest }) => rest, 'ARTIFACT_CREATED_AT_INVALID'],
    ['invalid Date', createdAt(new Date(NaN)), 'ARTIFACT_CREATED_AT_INVALID'],
    ['numeric created_at', createdAt(0), 'ARTIFACT_CREATED_AT_INVALID'],
    ['string revision', row => ({ ...row, revision: String(row.revision) }), 'ARTIFACT_REVISION_INVALID'],
    ['tampered content_hash', row => ({ ...row, content_hash: 'sha256:' + '0'.repeat(64) })],
  ]) {
    rewriteArtifact = rewrite;
    await rejected(label, detail ? 'INVALID_PIPELINE_LINKS' : 'READBACK_INVALID', detail);
    assert.equal(artifactReads, 1, label);
  }
  console.log(`ok - ${accepted + rolledBack} adaptive readback cases passed (${accepted} accepted, ${rolledBack} rolled back)`);
}

main().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => {
  mock.timers.reset();
  db.close();
});
