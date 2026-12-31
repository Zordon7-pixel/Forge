#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { isDeepStrictEqual } = require('node:util');
const { ACCOUNT_EXPORT_TABLES, buildExportSql } = require('../src/lib/accountDataCoverage');

const categories = ACCOUNT_EXPORT_TABLES.map(({ key }) => key);
const queries = ACCOUNT_EXPORT_TABLES.map(buildExportSql);
const providers = ['oura_data', 'oura_tokens', 'strava_tokens', 'whoop_data', 'whoop_tokens'];
const fixtureTables = new Set(['user_routes', 'runs', 'lifts', 'user_consents', ...providers]);
const fixtureQueries = new Set(ACCOUNT_EXPORT_TABLES.filter(d => fixtureTables.has(d.table)).map(buildExportSql));
const owner = 'owner-a';
const routes = [
  { id: 'a-new', user_id: owner, name: 'Hill', updated_at: '2026-01-03' },
  { id: 'a-old', user_id: owner, name: 'Lake', updated_at: '2026-01-01' },
];

async function runAccountExportReliabilitySmoke() {
  const sqlite = new DatabaseSync(':memory:');
  const dbPath = require.resolve('../src/db');
  const authPath = require.resolve('../src/routes/auth');
  const middlewarePath = require.resolve('../src/middleware/auth');
  const cached = [dbPath, authPath, middlewarePath].map(id => [id, require.cache[id]]);
  try {
    assert.equal(categories.length, 73);
    assert.deepEqual(ACCOUNT_EXPORT_TABLES.filter(d => d.optionalTable === true).map(d => d.table).sort(), providers);
    sqlite.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
      INSERT INTO users VALUES ('owner-a', 'owner-a@example.com'), ('owner-b', 'owner-b@example.com');
      CREATE TABLE user_routes (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, updated_at TEXT);
      INSERT INTO user_routes VALUES ('b-only', 'owner-b', 'Park', '2026-01-02');
      CREATE TABLE runs (user_id TEXT, date TEXT, created_at TEXT);
      CREATE TABLE lifts (user_id TEXT, date TEXT, created_at TEXT);
    `);
    const schema = fs.readFileSync(require.resolve('../src/db/schema.pg.sql'), 'utf8');
    sqlite.exec(schema.match(/CREATE TABLE IF NOT EXISTS user_consents \([\s\S]*?\n\);/)[0]);
    const reads = [];
    const overrides = new Map();
    const db = {
      dbGet: async (sql, params) => {
        assert.match(sql, /FROM users WHERE id = \?/);
        return sqlite.prepare('SELECT id, email FROM users WHERE id = ?').get(...params);
      },
      dbAll: async (sql, params) => {
        reads.push(sql);
        if (overrides.has(sql)) return overrides.get(sql)();
        // Leave provider tables absent to exercise real SQLite missing-table errors.
        return fixtureQueries.has(sql) ? sqlite.prepare(sql).all(...params) : [];
      },
    };
    require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: db };
    delete require.cache[authPath];
    delete require.cache[middlewarePath];
    const router = require('../src/routes/auth');
    const layer = router.stack.find(({ route }) => route?.path === '/me/export' && route.methods.get);
    const handler = layer.route.stack.at(-1).handle;

    // Invoke the authenticated Express handler in-process, without opening a socket.
    async function requestExport() {
      reads.length = 0;
      const res = {
        statusCode: 200,
        status(code) { this.statusCode = code; return this; },
        headers: {},
        setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
        removeHeader(name) { delete this.headers[name.toLowerCase()]; },
        json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; },
      };
      await handler({ user: { id: owner } }, res);
      return res;
    }

    const expected = {};
    async function checkComplete(label) {
      const { statusCode, body, headers } = await requestExport();
      assert.equal(statusCode, 200);
      assert.match(headers['content-disposition'], /^attachment\b/);
      assert.equal(body.account.id, owner);
      assert.ok(body.exported_at);
      assert.deepEqual(body.metadata.categories_included, categories);
      assert.deepEqual(reads, queries);
      for (const key of categories) {
        assert.deepEqual(body[key], expected[key] ?? [], key);
      }
      console.log(`${label}: HTTP 200, user_routes=${JSON.stringify(body.user_routes.map(row => row.id))}, all ${categories.length} categories verified`);
    }

    await checkComplete('empty');
    const insert = sqlite.prepare('INSERT INTO user_routes VALUES (?, ?, ?, ?)');
    for (const row of routes.slice().reverse()) insert.run(row.id, row.user_id, row.name, row.updated_at);
    expected.user_routes = routes;
    const dated = { user_id: owner, date: '2026-01-03', created_at: '2026-01-01' };
    const fallback = { user_id: owner, date: null, created_at: '2026-01-02' };
    const latest = { user_id: owner, date: null, created_at: '2026-01-04' };
    for (const table of ['runs', 'lifts']) {
      const add = sqlite.prepare(`INSERT INTO ${table} VALUES (?, ?, ?)`);
      for (const row of [fallback, dated, latest]) add.run(owner, row.date, row.created_at);
      expected[table] = [latest, dated, fallback];
    }
    const consent = sqlite.prepare('INSERT INTO user_consents (id, user_id, version, accepted_at) VALUES (?, ?, ?, ?)');
    expected.user_consents = [];
    for (const version of ['1', '2']) {
      const created_at = `2026-01-0${version}`;
      consent.run(version, owner, version, created_at);
      expected.user_consents.unshift({ id: version, user_id: owner, version, consent_type: 'medical_waiver', ip: null, created_at });
    }
    await checkComplete('populated');

    for (const dataset of ACCOUNT_EXPORT_TABLES.filter(d => d.optionalTable)) {
      overrides.set(buildExportSql(dataset), () => {
        throw Object.assign(new Error(`relation "${dataset.table}" does not exist`), { code: '42P01' });
      });
    }
    await checkComplete('missing PostgreSQL providers (simulated)');
    overrides.clear();

    sqlite.exec(`
      CREATE TABLE oura_tokens (user_id TEXT, display_name TEXT, connected_at TEXT, updated_at TEXT, encrypted_tokens TEXT);
      INSERT INTO oura_tokens VALUES ('owner-a', 'Test', '2026-01-01', '2026-01-02', 'secret');
    `);
    expected.oura_connection = [{ user_id: owner, display_name: 'Test', connected_at: '2026-01-01', updated_at: '2026-01-02' }];
    await checkComplete('Oura connected');

    // Collect violations so every injected failure and restored retry runs on the broken base.
    const failures = [];
    const targets = new Set([categories[0], categories[Math.floor(categories.length / 2)], categories.at(-1), 'user_routes']);
    const cases = [
      ...Array.from(targets, key => [key, new Error('SQLITE_ERROR: secret_internal_table failed for owner-a@example.com')]),
      ['oura_connection', new Error('db_down')],
      ['oura_connection', Object.assign(new Error('relation "other_table" does not exist'), { code: '42P01' })],
      ['oura_connection', Object.assign(new Error('relation "oura_tokens" does not exist'), { code: '42501' })],
      ['oura_connection', new Error('no such table: oura_tokens_backup')],
      ['oura_connection', new Error('no such column: display_name')],
      ['oura_connection', null],
      ['user_routes', Object.assign(new Error('relation "user_routes" does not exist'), { code: '42P01' })],
      ['user_routes', new Error('no such table: user_routes')],
      ['user_routes', null],
    ];
    for (const [key, error] of cases) {
      const reason = error?.message === 'db_down' ? 'db_down' : error?.code ?? (error ? 'read error' : 'non-array');
      const label = `${key} (${reason})`;
      const sql = queries[categories.indexOf(key)];
      overrides.set(sql, () => {
        if (error) throw error;
        return null;
      });
      let response;
      try {
        response = await requestExport();
      } finally {
        overrides.clear();
      }
      assert.ok(reads.includes(sql), `Did not inject the ${key} read failure`);
      const { statusCode, body } = response;
      const included = body.metadata?.categories_included;
      const claimed = isDeepStrictEqual(included, categories) ? `all ${categories.length}` : JSON.stringify(included) ?? 'absent';
      const ids = body.user_routes?.map(row => row.id);
      console.log(`failed read ${label}: HTTP ${statusCode}, code=${body.code ?? 'absent'}, user_routes=${JSON.stringify(ids) ?? 'absent'}, metadata.categories_included=${claimed}`);

      const violations = [];
      if (statusCode !== 503) violations.push('expected HTTP 503');
      if (response.headers['content-disposition'] !== undefined) violations.push('attachment header');
      if (!isDeepStrictEqual(body, { code: 'EXPORT_INCOMPLETE', error: "We couldn't finish your export. Try again." })) {
        violations.push('expected fixed EXPORT_INCOMPLETE response');
      }
      if (['exported_at', 'account', ...categories].some(field => Object.hasOwn(body, field)) ||
          Object.hasOwn(body.metadata ?? {}, 'categories_included')) violations.push('partial export');
      const json = JSON.stringify(body);
      if (/SQLITE_ERROR|secret_internal_table/i.test(json)) violations.push('DB error exposed');
      if (/owner-[ab]@example\.com/i.test(json)) violations.push('owner email exposed');
      if (violations.length) failures.push(`${label}: ${violations.join(', ')}`);
      await checkComplete(`retry ${key}`);
    }
    assert.equal(failures.length, 0, failures.join('\n'));
  } finally {
    for (const [id, original] of cached) {
      if (original) require.cache[id] = original;
      else delete require.cache[id];
    }
    sqlite.close();
  }
}

if (require.main === module) {
  runAccountExportReliabilitySmoke()
    .then(() => console.log('Account export reliability smoke OK'))
    .catch(err => { console.error(err); process.exitCode = 1; });
}

module.exports = { runAccountExportReliabilitySmoke };
