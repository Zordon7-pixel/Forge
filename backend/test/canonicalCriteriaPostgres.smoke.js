#!/usr/bin/env node
'use strict';
// Gap2: established j01J03J08 disposable PG17 Unix-socket pattern, no app/env loading.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:net');
const { execFileSync, spawnSync } = require('node:child_process');
const { Client } = require('pg');
const { LEGACY_SET_JSON, inputFor, criteria, STOP } = require('./canonicalExecutionCriteria.smoke');
const { materializeCanonicalSessionSet, validateCanonicalSessionSet, canonicalWorkoutHash } = require('../src/lib/canonicalWorkout');
const { normalizeSession } = require('../src/lib/planSchema');
const { repairPlanPrescriptions, attachValidatedExplanation } = require('../src/lib/prescriptionIntegrity');

async function main() {
  assert.ok(process.env.TMPDIR && path.isAbsolute(process.env.TMPDIR), 'controller must provide absolute TMPDIR');
  const env = { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, LC_ALL: 'C', TZ: 'UTC' };
  function binary(name) {
    for (const dir of [...(env.PATH || '').split(path.delimiter), '/opt/homebrew/opt/postgresql@17/bin', '/opt/homebrew/bin']) {
      if (!dir) continue;
      const file = path.resolve(dir, name);
      if (!fs.existsSync(file)) continue;
      const result = spawnSync(file, ['--version'], { env, encoding: 'utf8' });
      if (result.status === 0 && /PostgreSQL\) 17\./.test(result.stdout)) return file;
    }
    throw Error('PostgreSQL 17 required: ' + name);
  }
  const initdb = binary('initdb'), pgCtl = binary('pg_ctl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2-'));
  const data = path.join(dir, 'd'), log = path.join(dir, 'pg.log');
  const options = { env, encoding: 'utf8', stdio: 'pipe', timeout: 30000 };
  const ctl = (...args) => execFileSync(pgCtl, ['-D', data, '-w', '-t', '15', ...args], options);
  const role = 'gap2_synthetic', socket = path.join(dir, '.s.PGSQL.5432');
  const originalConnect = net.Socket.prototype.connect;
  let client;
  try {
    assert.ok(Buffer.byteLength(socket) < 104, 'controller TMPDIR must allow a short Unix socket path');
    execFileSync(initdb, ['-D', data, '-U', role, '-A', 'trust', '--no-locale', '-E', 'UTF8'], options);
    const quotedDir = "'" + dir.replaceAll("'", "'\\''") + "'";
    ctl('-l', log, '-o', `-k ${quotedDir} -c listen_addresses='' -p 5432`, 'start');
    net.Socket.prototype.connect = function (...args) {
      const option = Array.isArray(args[0]) ? args[0][0] : args[0];
      assert.equal(typeof option === 'string' ? option : option?.path, socket, 'only owned Unix socket allowed');
      return originalConnect.apply(this, args);
    };
    const connect = async () => {
      const connection = new Client({ host: dir, port: 5432, user: role, database: 'postgres',
        password: '', ssl: false, connectionTimeoutMillis: 5000 });
      await connection.connect();
      return connection;
    };
    client = await connect();
    const { rows: [server] } = await client.query(`SELECT current_setting('data_directory') AS data,
      current_setting('server_version') AS version, current_setting('listen_addresses') AS tcp, inet_server_addr() AS address`);
    assert.equal(fs.realpathSync(server.data), fs.realpathSync(data));
    assert.match(server.version, /^17\./); assert.equal(server.tcp, ''); assert.equal(server.address, null);
    console.log('PASS owned PostgreSQL 17 verified; TCP disabled');
    // Apply the unchanged repository schema ONLY to this owned, empty cluster.
    await client.query(fs.readFileSync(path.join(__dirname, '../src/db/schema.pg.sql'), 'utf8'));
    await client.query("INSERT INTO users (id,name,email,password_hash) VALUES ('g2-owner','Synthetic','gap2@example.invalid','not-a-login')");
    const old = JSON.parse(LEGACY_SET_JSON), input = inputFor('easy_run', { adaptive: false });
    const fresh = materializeCanonicalSessionSet({ ...input, candidate: {
      candidate_skeleton_id: 'g2-new', candidate_hash: 'c'.repeat(64),
      sessions: [{ ...input.skeleton, candidate_material_id: 'g2-material' }],
      candidate_material: [{ material_id: 'g2-material', source_session: input.source }],
    } });
    for (const [id, set] of [['old', old], ['new', fresh]]) {
      const plan = { schemaVersion: 2, weeks: [{ days: [{ sessions: set.sessions }] }] };
      await client.query(`INSERT INTO training_plans (id,user_id,name,plan_json,plan_data)
        VALUES ($1,'g2-owner','Synthetic',$2::text,$2::text::jsonb)`, ['g2-' + id, JSON.stringify(plan)]);
      await client.query(`INSERT INTO planning_pipeline_artifacts
        (id,user_id,artifact_kind,decision_id,schema_version,policy_version,revision,content_hash,payload_json)
        VALUES ($1,'g2-owner','canonical_session_set',$2,'1','synthetic',1,$3,$4::jsonb)`,
        ['g2-' + id, set.decision_id, set.content_hash, JSON.stringify(set)]);
    }
    await client.query(`INSERT INTO plan_generation_candidates
      (id,user_id,planning_input_revision,planning_date_local,timezone_offset_minutes,input_hash,candidate_hash,
       engine_version,policy_version,invariant_version,planning_snapshot_json,candidate_plan_json,generation_trace_json,expires_at)
      VALUES ('g2-preview','g2-owner',1,'2027-01-02',0,$1,$2,'synthetic','synthetic','synthetic','{}',$3::jsonb,'{}','2099-01-01')`,
      ['a'.repeat(64), old.candidate_hash, LEGACY_SET_JSON]);
    await client.end(); client = await connect(); // committed readback through a new connection
    for (const [id, expected] of [['old', old], ['new', fresh]]) {
      const { rows: [row] } = await client.query('SELECT content_hash,payload_json FROM planning_pipeline_artifacts WHERE id=$1', ['g2-' + id]);
      const read = row.payload_json;
      assert.deepEqual(read, expected);
      assert.equal(row.content_hash, expected.content_hash);
      assert.equal(validateCanonicalSessionSet(read).valid, true);
      const { rows: [planRow] } = await client.query('SELECT plan_json,plan_data FROM training_plans WHERE id=$1', ['g2-' + id]);
      const plan = JSON.parse(planRow.plan_json);
      assert.deepEqual(planRow.plan_data, plan);
      const session = planRow.plan_data.weeks[0].days[0].sessions[0];
      for (const result of [normalizeSession(session),
        repairPlanPrescriptions(planRow.plan_data).weeks[0].days[0].sessions[0],
        attachValidatedExplanation(session, 'Complete the saved work.')]) {
        assert.deepEqual(criteria(result), criteria(expected.sessions[0]));
        assert.equal(canonicalWorkoutHash(result), expected.sessions[0].content_hash);
      }
      console.log('PASS', id, 'PG JSON/JSONB criteria/hash witness', row.content_hash);
    }
    const { rows: [preview] } = await client.query("SELECT status,candidate_hash,candidate_plan_json FROM plan_generation_candidates WHERE id='g2-preview'");
    assert.equal(preview.status, 'preview'); assert.equal(preview.candidate_hash, old.candidate_hash);
    assert.equal(validateCanonicalSessionSet(preview.candidate_plan_json).valid, true);
    assert.deepEqual(preview.candidate_plan_json, old);
    console.log('PASS historical pending preview persisted unchanged');
    const { rows: [stored] } = await client.query("SELECT payload_json FROM planning_pipeline_artifacts WHERE id='g2-new'");
    assert.equal(stored.payload_json.sessions[0].stop_criteria[0], STOP,
      'persisted newly generated session must carry universal first stop sentence');
  } finally {
    try { if (client) await client.end(); }
    finally {
      net.Socket.prototype.connect = originalConnect;
      if (fs.existsSync(path.join(data, 'postmaster.pid'))) ctl('-m', 'fast', 'stop');
      assert.ok(!fs.existsSync(path.join(data, 'postmaster.pid')), 'owned PostgreSQL must stop before cleanup');
      fs.rmSync(dir, { recursive: true, force: true });
      console.log('PASS owned PostgreSQL stopped and directory removed');
    }
  }
}
if (require.main === module) main().catch(error => { console.error('FAIL Gap2 PostgreSQL', error.stack); process.exitCode = 1; });
