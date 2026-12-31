#!/usr/bin/env node
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { ACCOUNT_EXPORT_TABLES, buildExportSql } = require('../src/lib/accountDataCoverage');

const categories = ACCOUNT_EXPORT_TABLES.map(({ key }) => key);
const providers = ['strava_tokens', 'whoop_data', 'whoop_tokens', 'oura_data', 'oura_tokens'];
const exportPath = '/api/auth/me/export';
const role = 'forge_j08';
const pgEnv = { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' };

function findPostgres17(name) {
  for (const dir of [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin']) {
    if (!dir) continue;
    const file = path.resolve(dir, name);
    if (!fs.existsSync(file)) continue;
    const version = spawnSync(file, ['--version'], { env: pgEnv, encoding: 'utf8' });
    if (version.status === 0 && /PostgreSQL\) 17\./.test(version.stdout)) return file;
  }
  throw new Error(`PostgreSQL 17 required: cannot find executable ${name} in PATH or /opt/homebrew/bin`);
}

async function verifyPool(pool, dir, data) {
  // Check resolved socket parameters before connecting, then the actual server before any DDL.
  const { connectionParameters } = new pool.Client(pool.options);
  assert.equal(connectionParameters.host, dir);
  assert.equal(connectionParameters.user, role);
  const { rows: [server] } = await pool.query(`
    SELECT current_setting('data_directory') AS data, current_setting('server_version') AS version,
           current_setting('listen_addresses') AS tcp, inet_server_addr() AS address`);
  assert.equal(fs.realpathSync(server.data), fs.realpathSync(data));
  assert.match(server.version, /^17\./);
  assert.equal(server.tcp, '');
  assert.equal(server.address, null);
  return server.version;
}

function get(socketPath, url, owner) {
  return new Promise((resolve, reject) => {
    const headers = owner ? { Authorization: `Bearer ${owner.jwt}` } : {};
    const req = http.get({ socketPath, path: url, agent: false, headers }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try {
          resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(raw) });
        } catch (err) { reject(err); }
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error(`Timed out requesting ${url}`)));
    req.on('error', reject);
  });
}

// Build independent expectations from the inserted rows, never from the export queries.
// Only test constants supply SQL identifiers. Values always use parameters.
async function insert(db, table, values, returning = '*') {
  const columns = Object.keys(values).join(', ');
  const params = Object.values(values);
  return db.dbGet(`INSERT INTO ${table} (${columns}) VALUES (${params.map(() => '?').join(', ')})
    RETURNING ${returning}`, params);
}

async function seedOwner(db, letter) {
  const id = `j08-owner-${letter}`;
  const email = `${id}@example.invalid`;
  const name = `Owner ${letter}`;
  await insert(db, 'users', { id, name, email, password_hash: 'j08-secret-password' }, 'id');
  const expected = Object.fromEntries(categories.map(key => [key, []]));
  const add = async (table, fields = {}, returning, key = table) => {
    const row = await insert(db, table, { id: `${id}-${table}`, user_id: id, ...fields }, returning);
    expected[key].push(row);
  };

  // Different fallback dates exercise both sides of descending date/created_at ordering.
  const dated = { date: '2026-05-10', created_at: '2026-05-01T12:00:00Z' };
  await add('runs', { ...dated, type: 'easy' });
  if (letter === 'A') {
    await add('runs', { id: 'j08-null-run', type: 'easy', date: null, created_at: '2026-05-08T12:00:00Z' });
    await add('lifts', { id: 'j08-null-lift', date: null, created_at: '2026-05-12T12:00:00Z' });
  }
  await add('lifts', { ...dated, exercise_name: 'Squat' });
  await add('user_consents', { version: 'v1', accepted_at: '2025-11-05T07:08:09Z', ip: '192.0.2.1' },
    'id, user_id, consent_type, version, ip, accepted_at AS created_at');
  for (const day of letter === 'A' ? ['12', '11'] : ['10']) {
    await add('user_routes', {
      id: `${id}-route-${day}`, name: `${name} loop ${day}`, waypoints_json: '[]', geometry_json: '[]',
      legs_json: '[]', distance_meters: 1000, elevation_json: '{}', display_json: '{}',
      created_at: '2026-05-01', updated_at: `2026-05-${day}`,
    });
  }

  await add('training_plans', { week_start: '2026-05-04', plan_json: '{}' });
  await add('daily_checkins', { checkin_date: dated.date });
  await add('step_logs', { log_date: dated.date, steps: 1234 });
  await add('journal_entries', { source: 'manual', content: `${id} log` });
  await add('gear_shoes', { brand: 'Test', model: 'Synthetic' });
  await add('events', { event_name: 'test' });
  await add('watch_sync', { activity_name: `${id} workout` });
  await add('activity_measured_receipts', {
    activity_kind: 'run', activity_id: `${id}-runs`, plan_id: `${id}-training_plans`,
    session_id: `${id}-session`, revision: 1, payload_json: '{}', content_hash: `${id}-hash`,
  });
  await add('provider_import_receipts', { provider: 'garmin', revision: 1, payload_json: '{}', content_hash: `${id}-hash` });
  await add('user_settings', { key: 'theme', value: id }, 'key, value, updated_at, created_at', 'settings');
  await insert(db, 'user_settings', { id: `${id}-private`, user_id: id, key: 'garmin_credentials', value: 'j08-secret-garmin' });
  await add('push_subscriptions', { endpoint: `https://example.invalid/${id}`,
    keys_p256dh: 'j08-secret-key', keys_auth: 'j08-secret-auth' }, 'id, user_id, endpoint, created_at');
  return { id, name, email, expected, jwt: require('jsonwebtoken').sign({ id }, process.env.JWT_SECRET, { expiresIn: '5m' }) };
}

async function seedProviders(db, { id, name, expected }) {
  const first = name === 'Owner A';
  expected.strava_connection.push(await insert(db, 'strava_tokens', {
    user_id: id, athlete_id: first ? 101 : 202, athlete_name: name, expires_at: 1900000000,
    access_token: `j08-secret-access-${id}`, refresh_token: `j08-secret-refresh-${id}`,
  }, 'user_id, expires_at, athlete_id, athlete_name, connected_at'));
  for (const provider of ['whoop', 'oura']) {
    const whoop = provider === 'whoop';
    expected[`${provider}_connection`].push(await insert(db, `${provider}_tokens`, {
      id: `${id}-${provider}-token`, user_id: id, display_name: name, encrypted_tokens: `j08-secret-${provider}-${id}`,
      ...(whoop ? { whoop_user_id: `whoop-${id}` } : {}),
    }, whoop ? 'user_id, whoop_user_id, display_name, connected_at, updated_at'
      : 'user_id, display_name, connected_at, updated_at'));
    expected[`${provider}_data`].push(await insert(db, `${provider}_data`, {
      id: `${id}-${provider}-data`, user_id: id, date: '2026-05-10',
      ...(whoop ? { data_type: 'recovery', recovery_score: first ? 82 : 65 }
        : { data_type: 'sleep', sleep_score: first ? 91 : 70 }),
    }));
  }
}

function checkComplete({ status, headers, body }, owner, other) {
  assert.equal(status, 200, `expected HTTP 200, got HTTP ${status} ${body.code || ''}`);
  assert.match(headers['content-disposition'] || '', /^attachment\b/i);
  assert.equal(body.account.id, owner.id);
  assert.equal(body.account.email, owner.email);
  assert.deepEqual(body.metadata.categories_included, categories);
  for (const key of categories) {
    assert.ok(Array.isArray(body[key]), `${key} must be an array`);
    assert.equal(body[key].length, owner.expected[key].length, `${key}: unexpected row count`);
    assert.deepEqual(body[key], owner.expected[key], `${key}: wrong order, owner or fields`);
  }
  const json = JSON.stringify(body);
  assert.ok(!json.includes(other.id) && !json.includes(other.name), 'another owner leaked');
  assert.doesNotMatch(json, /j08-secret-|"(?:password_hash|access_token|refresh_token|encrypted_tokens)"\s*:/i);
}

async function exercise(db, app, socket, log) {
  assert.equal(categories.length, 73);
  assert.equal(new Set(categories).size, 73);
  // The fresh schema requires dates. Allow legacy NULL fixtures only in this temporary cluster.
  await db.dbRun('ALTER TABLE runs ALTER COLUMN date DROP NOT NULL');
  await db.dbRun('ALTER TABLE lifts ALTER COLUMN date DROP NOT NULL');
  const a = await seedOwner(db, 'A');
  const b = await seedOwner(db, 'B');
  const failures = [];
  async function check(label, test) {
    try {
      await test();
      console.log(`PASS ${label}`);
    } catch (err) {
      failures.push(label);
      console.error(`FAIL ${label}: ${err.message}`);
    }
  }

  async function checkBoth(phase) {
    const previousFailures = failures.length;
    for (const [owner, other] of [[a, b], [b, a]]) {
      await check(`${phase}, ${owner.name} (73 categories)`, async () => {
        checkComplete(await get(socket, exportPath, owner), owner, other);
      });
    }
    // The handler stops at the first error. Diagnose later reads without substituting their results.
    if (failures.length > previousFailures) {
      const errors = [];
      for (const dataset of ACCOUNT_EXPORT_TABLES) {
        try { await db.dbAll(buildExportSql(dataset), [a.id]); }
        catch (err) { errors.push(`${dataset.key} ${err.code}`); }
      }
      console.error(`${phase} PostgreSQL read errors (${errors.length}/73): ${errors.join(', ')}`);
    }
  }

  for (const table of providers) {
    assert.equal((await db.dbGet('SELECT to_regclass(?) AS relation', [table])).relation, null, table);
  }
  await check('unauthenticated export HTTP 401', async () => {
    assert.equal((await get(socket, exportPath)).status, 401);
  });
  await checkBoth('before provider setup');

  // Strava starts asynchronous DDL on import. Wait for visibility instead of assuming it finished.
  app.use('/api/strava', require('../src/routes/strava'));
  for (const provider of ['whoop', 'oura']) {
    app.use(`/api/${provider}`, require(`../src/routes/${provider}`));
    const response = await get(socket, `/api/${provider}/status`, a);
    assert.equal(response.status, 200, `${provider} schema setup`);
    assert.equal(response.body.connected, false);
  }
  for (let i = 0; !(await db.dbGet("SELECT to_regclass('strava_tokens') AS ready")).ready; i++) {
    assert.ok(i < 100, 'Strava initializer did not create strava_tokens');
    await delay(25);
  }
  for (const owner of [a, b]) await seedProviders(db, owner);
  await checkBoth('after provider setup');

  // Break the first required read. Prove the endpoint hit this error even on an already-red build.
  await db.dbRun('ALTER TABLE user_routes RENAME TO j08_unavailable_routes');
  try {
    const offset = fs.statSync(log).size;
    await check('required user_routes read failure, sanitized HTTP 503', async () => {
      const { status, headers, body } = await get(socket, exportPath, a);
      assert.match(fs.readFileSync(log).subarray(offset).toString(), /relation "user_routes" does not exist/);
      assert.equal(status, 503);
      assert.equal(headers['content-disposition'], undefined);
      assert.deepEqual(body, { code: 'EXPORT_INCOMPLETE', error: "We couldn't finish your export. Try again." });
      assert.doesNotMatch(JSON.stringify(headers), /user_routes|42P01|j08-owner|example\.invalid|j08-secret/i);
    });
  } finally {
    await db.dbRun('ALTER TABLE j08_unavailable_routes RENAME TO user_routes');
  }
  await check('restored retry, Owner A (73 categories)', async () => {
    checkComplete(await get(socket, exportPath, a), a, b);
  });
  if (failures.length) throw new Error(`${failures.length} export checks failed: ${failures.join(', ')}`);
  console.log('Account export PostgreSQL smoke OK');
}

async function main() {
  const initdb = findPostgres17('initdb');
  const pgCtl = findPostgres17('pg_ctl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-j08-pg-'));
  const data = path.join(dir, 'data');
  const log = path.join(dir, 'postgres.log');
  const socket = path.join(dir, 'http.sock');
  const options = { env: pgEnv, encoding: 'utf8', stdio: 'pipe' };
  const ctl = (...args) => execFileSync(pgCtl, ['-D', data, '-w', ...args], options);
  try {
    try {
      execFileSync(initdb, ['-D', data, '-U', role, '-A', 'trust', '--no-locale', '-E', 'UTF8'], options);
      // pg_ctl passes -o through a shell. Quote even a TMPDIR containing spaces or apostrophes.
      const quotedDir = "'" + dir.replaceAll("'", "'\\''") + "'";
      ctl('-l', log, '-o', `-k ${quotedDir} -c listen_addresses='' -p 5432`, 'start');
    } catch (err) {
      const details = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : err.stderr || err.message;
      throw new Error(`PostgreSQL setup failed before any export request:\n${details.trim()}`);
    }
    process.env = {
      ...pgEnv, NODE_ENV: 'test', JWT_SECRET: randomBytes(48).toString('hex'),
      DATABASE_URL: `postgresql://${role}@localhost:5432/postgres?host=${encodeURIComponent(dir)}`,
    };
    const db = require('../src/db');
    const postgres = require('../src/db/postgres');
    let server;
    try {
      const version = await verifyPool(db.pool, dir, data);
      await verifyPool(postgres.initPool(), dir, data);
      console.log(`PostgreSQL ${version}: verified both pools, disposable Unix socket only`);
      await db.initDb();
      // app.js uses the always-run migration entry point, not the separate schema.pg.sql installer.
      await require('../src/db/migrate').runAlwaysMigrations();
      const app = require('express')();
      app.use('/api/auth', require('../src/routes/auth'));
      server = app.listen(socket);
      await once(server, 'listening');
      await exercise(db, app, socket, log);
    } finally {
      if (server) await new Promise(resolve => server.close(resolve));
      await Promise.all([db.pool.end(), postgres.close()]);
    }
  } finally {
    const pidFile = path.join(data, 'postmaster.pid');
    if (fs.existsSync(pidFile)) ctl('-m', 'fast', 'stop');
    assert.ok(!fs.existsSync(pidFile), 'PostgreSQL did not stop');
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('Disposable PostgreSQL directory removed');
  }
}

main().catch(err => { console.error('FAIL J08:', err.message); process.exitCode = 1; });
