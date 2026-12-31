#!/usr/bin/env node

const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { isDeepStrictEqual } = require('node:util');
const { ACCOUNT_EXPORT_TABLES, buildExportSql } = require('../src/lib/accountDataCoverage');

const categories = ACCOUNT_EXPORT_TABLES.map(({ key }) => key);
const queries = ACCOUNT_EXPORT_TABLES.map(buildExportSql);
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
    sqlite.exec(`
      CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
      INSERT INTO users VALUES ('owner-a', 'owner-a@example.com'), ('owner-b', 'owner-b@example.com');
      CREATE TABLE user_routes (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, updated_at TEXT);
      INSERT INTO user_routes VALUES ('b-only', 'owner-b', 'Park', '2026-01-02');
    `);
    const reads = [];
    let failingSql;
    let injected = false;
    const db = {
      dbGet: async (sql, params) => {
        assert.match(sql, /FROM users WHERE id = \?/);
        return sqlite.prepare('SELECT id, email FROM users WHERE id = ?').get(...params);
      },
      dbAll: async (sql, params) => {
        reads.push(sql);
        if (sql === failingSql) {
          injected = true;
          throw new Error('SQLITE_ERROR: secret_internal_table failed for owner-a@example.com');
        }
        // Execute the real route query. Unrelated datasets have no fixture rows.
        return /\bFROM user_routes\b/.test(sql) ? sqlite.prepare(sql).all(...params) : [];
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
        setHeader() {},
        json(body) { this.body = JSON.parse(JSON.stringify(body)); return this; },
      };
      await handler({ user: { id: owner } }, res);
      return res;
    }

    async function checkComplete(label, expectedRoutes) {
      const { statusCode, body } = await requestExport();
      assert.equal(statusCode, 200);
      assert.equal(body.account.id, owner);
      assert.ok(body.exported_at);
      assert.deepEqual(body.metadata.categories_included, categories);
      assert.deepEqual(reads, queries);
      for (const key of categories) {
        assert.deepEqual(body[key], key === 'user_routes' ? expectedRoutes : [], key);
      }
      console.log(`${label}: HTTP 200, user_routes=${JSON.stringify(body.user_routes.map(row => row.id))}, all ${categories.length} categories verified`);
    }

    await checkComplete('empty', []);
    const insert = sqlite.prepare('INSERT INTO user_routes VALUES (?, ?, ?, ?)');
    for (const row of routes.slice().reverse()) insert.run(row.id, row.user_id, row.name, row.updated_at);
    await checkComplete('populated', routes);

    // Collect violations so every injected failure and restored retry runs on the broken base.
    const failures = [];
    const targets = new Set([0, Math.floor(categories.length / 2), categories.length - 1, categories.indexOf('user_routes')]);
    for (const index of targets) {
      const key = categories[index];
      injected = false;
      failingSql = queries[index];
      let response;
      try {
        response = await requestExport();
      } finally {
        failingSql = undefined;
      }
      assert.ok(injected, `Did not inject the ${key} read failure`);
      const { statusCode, body } = response;
      const included = body.metadata?.categories_included;
      const claimed = isDeepStrictEqual(included, categories) ? `all ${categories.length}` : JSON.stringify(included) ?? 'absent';
      const ids = body.user_routes?.map(row => row.id);
      console.log(`failed read ${key}: HTTP ${statusCode}, code=${body.code ?? 'absent'}, user_routes=${JSON.stringify(ids) ?? 'absent'}, metadata.categories_included=${claimed}`);

      const violations = [];
      if (statusCode < 500 || statusCode >= 600) violations.push('expected HTTP 5xx');
      if (body.code !== 'EXPORT_INCOMPLETE') violations.push('expected EXPORT_INCOMPLETE');
      if (['exported_at', 'account', ...categories].some(field => Object.hasOwn(body, field)) ||
          Object.hasOwn(body.metadata ?? {}, 'categories_included')) violations.push('partial export');
      const json = JSON.stringify(body);
      if (/SQLITE_ERROR|secret_internal_table/i.test(json)) violations.push('DB error exposed');
      if (/owner-[ab]@example\.com/i.test(json)) violations.push('owner email exposed');
      if (violations.length) failures.push(`${key}: ${violations.join(', ')}`);
      await checkComplete(`retry ${key}`, routes);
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
