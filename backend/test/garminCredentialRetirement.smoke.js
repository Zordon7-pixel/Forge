'use strict';

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const path = require('node:path');
const { retireGarminCredentials } = require('../src/lib/garminCredentialRetirement');

// Owned memory only: no application DB, env, auth, accounts, or provider modules.
const COUNT = "SELECT COUNT(*) AS count FROM user_settings WHERE key='garmin_credentials' AND user_id=?";
const REMOVE = "DELETE FROM user_settings WHERE key='garmin_credentials' AND user_id=?";

function assertRetirementSql(sql, expected) {
  // Inspect the statement sent to the adapter, never JavaScript prose/comments.
  assert.doesNotMatch(sql, /SELECT\s+(?:\*|value)\s+FROM|\bRETURNING\b/i,
    'credential values and RETURNING are forbidden in executed SQL');
  assert.equal(sql, expected, 'only exact owner COUNT or credential DELETE is permitted');
}

const owners = ['synthetic-a', 'synthetic-b', 'synthetic-empty'];
const applyOptions = (ownerId, expectedCount) => ({
  mode: 'apply', ownerId, expectedCount,
  operatorAuthorization: { authorized: true, ownerId, expectedCount,
    operatorId: 'synthetic-operator', decisionRef: 'synthetic-decision-only' },
  quiescence: { asserted: true, allConsumersStopped: true, deployedSha: 'a'.repeat(40) },
});

function fixture(credentialOwners) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE user_settings (user_id TEXT, key TEXT, value TEXT, UNIQUE(user_id,key));
    CREATE TABLE garmin_sleep (user_id TEXT, calendar_date TEXT, seconds INTEGER);
    CREATE TABLE runs (user_id TEXT, source TEXT, distance INTEGER);
    CREATE TABLE health_sync (user_id TEXT, source TEXT);
    CREATE TABLE watch_sync (user_id TEXT, source TEXT);
  `);
  for (const owner of owners) {
    db.prepare('INSERT INTO users VALUES (?,?)').run(owner, 'Synthetic');
    for (const [key, value] of [['garmin_last_sync', 'synthetic-timestamp'], ['units', 'synthetic-units'], ['other_provider', 'opaque-other']]) {
      db.prepare('INSERT INTO user_settings VALUES (?,?,?)').run(owner, key, value);
    }
    db.prepare('INSERT INTO garmin_sleep VALUES (?,?,?)').run(owner, '2026-11-01', 28800);
    db.prepare('INSERT INTO runs VALUES (?,?,?)').run(owner, 'garmin', 5000);
    db.prepare('INSERT INTO health_sync VALUES (?,?)').run(owner, 'apple_health');
    db.prepare('INSERT INTO watch_sync VALUES (?,?)').run(owner, 'garmin');
  }
  for (const owner of credentialOwners) {
    db.prepare("INSERT INTO user_settings VALUES (?,'garmin_credentials',?)").run(owner, 'opaque-synthetic-sentinel');
  }
  const trace = [], events = [];
  const faults = {};
  const snapshot = () => ({
    // Intentionally exclude credentials: even the test never selects their values.
    settings: db.prepare("SELECT * FROM user_settings WHERE key <> 'garmin_credentials' ORDER BY user_id,key").all(),
    users: db.prepare('SELECT * FROM users ORDER BY id').all(),
    sleep: db.prepare('SELECT * FROM garmin_sleep ORDER BY user_id').all(),
    runs: db.prepare('SELECT * FROM runs ORDER BY user_id').all(),
    health: db.prepare('SELECT * FROM health_sync ORDER BY user_id').all(),
    watch: db.prepare('SELECT * FROM watch_sync ORDER BY user_id').all(),
  });
  const counts = () => owners.map(owner => db.prepare(COUNT).get(owner).count);
  const adapter = { withTransaction: async work => {
    db.exec('BEGIN IMMEDIATE'); events.push('begin');
    let reads = 0;
    try {
      const result = await work({
        get: async (sql, params) => {
          assertRetirementSql(sql, COUNT);
          assert.equal(params.length, 1); assert.ok(owners.includes(params[0]));
          trace.push({ kind: 'count', owner: params[0] }); reads++;
          const row = db.prepare(sql).get(...params);
          if (faults.countValue !== undefined) return { count: faults.countValue };
          if (faults.remaining && reads === 2) return { count: 1 };
          return { count: faults.stringCount ? String(row.count) : row.count };
        },
        run: async (sql, params) => {
          assertRetirementSql(sql, REMOVE);
          assert.equal(params.length, 1); assert.ok(owners.includes(params[0]));
          trace.push({ kind: 'delete', owner: params[0] });
          const result = db.prepare(sql).run(...params);
          if (faults.afterDelete) throw new Error('opaque-driver-error-not-for-output');
          return { changes: faults.wrongChanges ? 0 : result.changes };
        },
      });
      if (faults.commit) throw new Error('opaque-commit-error-not-for-output');
      db.exec('COMMIT'); events.push('commit'); return result;
    } catch (error) {
      db.exec('ROLLBACK'); events.push('rollback'); throw error;
    }
  } };
  return { db, trace, events, faults, snapshot, counts, adapter };
}

let stage = 'initialization';
async function main() {
  stage = 'SQL oracle controls';
  assert.doesNotThrow(() => assertRetirementSql(COUNT, COUNT));
  assert.doesNotThrow(() => assertRetirementSql(REMOVE, REMOVE));
  for (const [sql, expected] of [
    [COUNT.replace('COUNT(*) AS count', 'value'), COUNT],
    [COUNT.replace('COUNT(*) AS count', '*'), COUNT],
    [COUNT.replace(' AND user_id=?', ''), COUNT],
    [REMOVE.replace(' AND user_id=?', ''), REMOVE],
    [`${REMOVE} RETURNING value`, REMOVE],
    [`${REMOVE} rEtUrNiNg *`, REMOVE],
  ]) {
    assert.throws(() => assertRetirementSql(sql, expected), { code: 'ERR_ASSERTION' });
  }

  for (const credentialOwners of [[], [owners[0]], [owners[0], owners[1]]]) {
    stage = 'zero/one/multiple owners and idempotence';
    const f = fixture(credentialOwners);
    try {
      const before = f.snapshot(), counts = f.counts();
      for (let repeat = 0; repeat < 2; repeat++) {
        for (const [index, ownerId] of owners.entries()) {
          const start = f.trace.length;
          assert.deepEqual(await retireGarminCredentials(f.adapter, { ownerId }),
            { mode: 'dry-run', before: counts[index], deleted: 0, after: counts[index] });
          assert.deepEqual(f.trace.slice(start), [{ kind: 'count', owner: ownerId }]);
        }
      }
      assert.deepEqual(f.counts(), counts); assert.deepEqual(f.snapshot(), before);
      for (const [index, ownerId] of owners.entries()) {
        const otherCounts = f.counts();
        assert.deepEqual(await retireGarminCredentials(f.adapter, applyOptions(ownerId, counts[index])),
          { mode: 'apply', before: counts[index], deleted: counts[index], after: 0 });
        otherCounts[index] = 0; assert.deepEqual(f.counts(), otherCounts);
        assert.deepEqual(f.snapshot(), before, 'all unrelated keys/users/history remain byte-for-byte equivalent');
        const start = f.trace.length;
        assert.deepEqual(await retireGarminCredentials(f.adapter, applyOptions(ownerId, 0)),
          { mode: 'apply', before: 0, deleted: 0, after: 0 });
        assert.deepEqual(f.trace.slice(start), [{ kind: 'count', owner: ownerId }], 'repeat expected zero issues no DELETE');
      }
    } finally { f.db.close(); }
  }

  stage = 'denied authorization/quiescence/scope and stale counts';
  const f = fixture([owners[0], owners[1]]);
  try {
    const before = f.snapshot(), counts = f.counts();
    const denied = [
      ['AUTHORIZATION_REQUIRED', o => { delete o.operatorAuthorization; }],
      ['AUTHORIZATION_REQUIRED', o => { o.operatorAuthorization.authorized = 'true'; }],
      ['AUTHORIZATION_REQUIRED', o => { o.operatorAuthorization.ownerId = owners[1]; }],
      ['AUTHORIZATION_REQUIRED', o => { o.operatorAuthorization.expectedCount = 0; }],
      ['AUTHORIZATION_REQUIRED', o => { o.operatorAuthorization.operatorId = ''; }],
      ['AUTHORIZATION_REQUIRED', o => { o.operatorAuthorization.decisionRef = ''; }],
      ['QUIESCENCE_REQUIRED', o => { delete o.quiescence; }],
      ['QUIESCENCE_REQUIRED', o => { o.quiescence.asserted = false; }],
      ['QUIESCENCE_REQUIRED', o => { o.quiescence.allConsumersStopped = false; }],
      ['QUIESCENCE_REQUIRED', o => { o.quiescence.deployedSha = 'short'; }],
    ];
    for (const [code, change] of denied) {
      const options = applyOptions(owners[0], 1); change(options);
      const start = f.trace.length;
      await assert.rejects(retireGarminCredentials(f.adapter, options), { code });
      assert.equal(f.events.at(-1), 'rollback'); assert.equal(f.trace.length, start);
    }
    for (const expected of [undefined, null, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await assert.rejects(retireGarminCredentials(f.adapter, applyOptions(owners[0], expected)), { code: 'EXPECTED_COUNT_REQUIRED' });
      assert.equal(f.events.at(-1), 'rollback');
    }
    for (const expected of [0, 2]) {
      const start = f.trace.length;
      await assert.rejects(retireGarminCredentials(f.adapter, applyOptions(owners[0], expected)), { code: 'STALE_COUNT' });
      assert.deepEqual(f.trace.slice(start), [{ kind: 'count', owner: owners[0] }]);
      assert.equal(f.events.at(-1), 'rollback');
    }
    for (const ownerId of [undefined, null, '', ' ', '*', '%', 'all', 'GLOBAL', ['synthetic-a'], 'synthetic-a,synthetic-b', "x' OR 1=1--"]) {
      const start = f.events.length;
      await assert.rejects(retireGarminCredentials(f.adapter, { ownerId }), { code: 'OWNER_REQUIRED' });
      assert.equal(f.events.length, start, 'invalid scope cannot start DB work');
    }
    await assert.rejects(retireGarminCredentials(f.adapter, { ownerId: owners[0], mode: 'APPLY' }), { code: 'INVALID_MODE' });
    assert.deepEqual(f.counts(), counts); assert.deepEqual(f.snapshot(), before);

    stage = 'transaction rollback after deletion, failed postcondition and failed commit';
    for (const [fault, code] of [['afterDelete', 'TRANSACTION_FAILED'], ['wrongChanges', 'DELETE_COUNT_MISMATCH'], ['remaining', 'REMAINING_COUNT_MISMATCH'], ['commit', 'TRANSACTION_FAILED']]) {
      f.faults[fault] = true;
      await assert.rejects(retireGarminCredentials(f.adapter, applyOptions(owners[0], 1)), error => error.code === code && error.message === code && !error.cause);
      delete f.faults[fault];
      assert.equal(f.events.at(-1), 'rollback');
      assert.deepEqual(f.counts(), counts, 'deleted row is restored by rollback');
      assert.deepEqual(f.snapshot(), before);
    }
    stage = 'count validation and PostgreSQL count representation';
    for (const value of [null, -1, 0.5, '01', '1.2', 'opaque', '9007199254740992']) {
      f.faults.countValue = value;
      await assert.rejects(retireGarminCredentials(f.adapter, { ownerId: owners[0] }), { code: 'INVALID_COUNT' });
      assert.equal(f.events.at(-1), 'rollback');
    }
    delete f.faults.countValue; f.faults.stringCount = true;
    assert.deepEqual(await retireGarminCredentials(f.adapter, { ownerId: owners[0] }), { mode: 'dry-run', before: 1, deleted: 0, after: 1 });
    assert.deepEqual(f.counts(), counts); assert.deepEqual(f.snapshot(), before);
  } finally { f.db.close(); }

  stage = 'no runtime/startup/migration integration';
  const root = path.resolve(__dirname, '../..');
  const helper = path.join(root, 'backend/src/lib/garminCredentialRetirement.js');
  const source = fs.readFileSync(helper, 'utf8');
  // SQL is checked at the adapter above. The helper's ordinary English comment
  // "the latter returning { changes: integer }" must not trigger a SQL failure.
  assert.doesNotMatch(source, /require\s*\(|\bimport\s|process\.env|console\.|createDecipher|\.decrypt\s*\(/i);
  for (const dir of ['backend/src', 'backend/scripts', 'frontend/src']) {
    function walk(location) {
      for (const entry of fs.readdirSync(location, { withFileTypes: true })) {
        const file = path.join(location, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (file !== helper && /\.(?:[cm]?js|jsx|ts|tsx)$/.test(file)) {
          assert.ok(!fs.readFileSync(file, 'utf8').includes('garminCredentialRetirement'), 'runtime/scripts must never import the manual helper');
        }
      }
    }
    walk(path.join(root, dir));
  }
  console.log('GARMIN CREDENTIAL RETIREMENT SMOKE OK: scoped count/apply, guards, idempotence, isolation, rollback, no runtime wiring');
}

// Never dump assertions, driver messages, snapshots or synthetic raw values.
main().catch(() => { console.error(`GARMIN CREDENTIAL RETIREMENT SMOKE FAILED: ${stage}`); process.exitCode = 1; });
