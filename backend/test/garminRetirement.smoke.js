// Real loopback HTTP, real JWT middleware, and owned in-memory SQLite only.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const tls = require('node:tls');
const crypto = require('node:crypto');
const Module = require('node:module');
const { createDb } = require('./helpers/adaptiveShadowDb');

async function main() {
  const fixture = createDb({ syntheticProfileFields: false });
  const { db, calls, hooks } = fixture;
  const dbPath = require.resolve('../src/db');
  const savedDb = require.cache[dbPath];
  const context = new (require('node:async_hooks').AsyncLocalStorage)();
  fixture.exports.runWithUserContext = (userId, next) => context.run({ userId: String(userId) }, next);
  require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fixture.exports };
  const savedEnv = { JWT_SECRET: process.env.JWT_SECRET, FORGE_BETA_ACCESS: process.env.FORGE_BETA_ACCESS };
  process.env.JWT_SECRET = 'synthetic-retirement-only-no-real-account';
  process.env.FORGE_BETA_ACCESS = 'false';
  const RealDate = Date, now = '2026-11-28T12:00:00.000Z';
  global.Date = class extends RealDate {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return RealDate.parse(now); }
  };
  const original = { load: Module._load, request: http.request, get: http.get,
    httpsRequest: https.request, httpsGet: https.get, fetch: global.fetch,
    socketConnect: net.Socket.prototype.connect, tlsConnect: tls.connect,
    encrypt: crypto.createCipheriv, decrypt: crypto.createDecipheriv };
  let forbidden = 0, port, sleepFailure = false;
  const deny = () => { forbidden++; throw new Error('RETIREMENT_FORBIDDEN_IO'); };
  Module._load = function(name, ...args) {
    if (name === 'garmin-connect' || name.startsWith('garmin-connect/')) return deny();
    return original.load.call(this, name, ...args);
  };
  global.fetch = deny;
  https.request = https.get = tls.connect = deny;
  crypto.createCipheriv = crypto.createDecipheriv = deny;
  // Only this fixture's HTTP port may be reached, including low-level callers.
  net.Socket.prototype.connect = function(...args) {
    const opts = Array.isArray(args[0]) ? args[0][0] : args[0];
    if (!opts || typeof opts !== 'object' || opts.host !== '127.0.0.1' || Number(opts.port) !== port) return deny();
    return original.socketConnect.apply(this, args);
  };
  http.request = function(options, ...args) {
    if (!options || options.hostname !== '127.0.0.1' || Number(options.port) !== port) return deny();
    return original.request.call(this, options, ...args);
  };
  http.get = deny;
  let server;
  try {
    const schema = fs.readFileSync(path.join(__dirname, '../src/db/schema.pg.sql'), 'utf8');
    const extraTables = new Set(['garmin_sleep', 'user_settings', 'whoop_tokens', 'oura_tokens', 'whoop_data', 'oura_data']);
    for (const match of schema.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \([\s\S]*?\n\);/g)) {
      if (extraTables.has(match[1])) db.exec(match[0]);
    }
    // These providers initialize their tables in their own routers, not baseline DDL.
    // Read only their CREATE TABLE text; never load their clients or setup functions.
    for (const provider of ['whoop', 'oura']) {
      const source = fs.readFileSync(path.join(__dirname, `../src/routes/${provider}.js`), 'utf8');
      for (const match of source.matchAll(/CREATE TABLE IF NOT EXISTS (\w+) \([\s\S]*?\n\s*\)/g)) {
        if (extraTables.has(match[1])) db.exec(match[0]);
      }
    }
    const alice = 'retirement-alice', bob = 'retirement-bob', empty = 'retirement-empty';
    for (const owner of [alice, bob, empty]) db.prepare("INSERT INTO users(id,name,email,password_hash,is_pro,subscription_status) VALUES (?,? ,?,'synthetic',0,'inactive')")
      .run(owner, owner, `${owner}@example.invalid`);
    // Opaque poison values: any attempted credential read/decrypt fails the test.
    db.prepare("INSERT INTO user_settings(id,user_id,key,value) VALUES ('legacy-credential',?,'garmin_credentials','opaque-synthetic-not-an-encrypted-envelope')").run(alice);
    db.prepare("INSERT INTO user_settings(id,user_id,key,value) VALUES ('legacy-sync',?,'garmin_last_sync','2026-11-27T00:00:00Z')").run(alice);
    db.prepare("INSERT INTO user_settings(id,user_id,key,value) VALUES ('unrelated-setting',?,'units','miles')").run(bob);
    const addSleep = (id, owner, date, confirmation = null) => db.prepare(`INSERT INTO garmin_sleep
      (id,user_id,calendar_date,sleep_start_gmt,sleep_end_gmt,deep_sleep_seconds,light_sleep_seconds,rem_sleep_seconds,awake_seconds,unmeasurable_seconds,confirmation_type,retro,synced_at)
      VALUES (?,?,?,'2026-11-27T22:00:00Z','2026-11-28T06:00:00Z',7200,14400,3600,1200,60,?,1,'2026-11-28T07:00:00Z')`).run(id,owner,date,confirmation);
    addSleep('current', alice, '2026-11-28', 'ENHANCED_FINAL');
    addSleep('boundary', alice, '2026-10-30');
    addSleep('old', alice, '2026-10-29');
    addSleep('off-wrist', alice, '2026-11-27', 'off_wrist');
    addSleep('foreign', bob, '2026-11-28');
    db.prepare("INSERT INTO runs(id,user_id,date,type,distance_miles,duration_seconds) VALUES ('imported-run',?,'2026-11-26','easy',3,1800)").run(alice);
    db.prepare("INSERT INTO health_sync(id,user_id) VALUES ('imported-health',?)").run(alice);
    db.prepare("INSERT INTO watch_sync(id,user_id,activity_type,normalized_type,duration_seconds,synced_at) VALUES ('imported-watch',?,'sleep','sleep',28800,'2026-11-28T06:00:00Z')").run(alice);
    for (const table of ['whoop_tokens', 'oura_tokens']) {
      db.prepare(`INSERT INTO ${table}(id,user_id,encrypted_tokens,display_name) VALUES (?,?, 'opaque-synthetic', 'Synthetic')`).run(table,alice);
    }
    const snapshot = () => ({
      schema: db.prepare("SELECT type,name,sql FROM sqlite_schema ORDER BY type,name").all(),
      tables: Object.fromEntries(db.prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name").all()
        .map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])),
      changes: db.prepare('SELECT total_changes() n').get().n,
    });
    let before = snapshot();
    hooks.before = (method, sql) => {
      if (method === 'run' || !/^\s*SELECT\b/i.test(sql) || /user_settings|garmin_credentials/i.test(sql)) return deny();
      if (sleepFailure && /FROM garmin_sleep/i.test(sql)) throw new Error('synthetic-private-db-error');
    };
    const express = require('express'), jwt = require('jsonwebtoken');
    const garmin = require('../src/routes/garmin');
    const app = express(); app.use(express.json());
    app.use('/api/garmin', garmin);
    app.use('/api/recovery', require('../src/routes/recovery'));
    server = http.createServer(app);
    await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
    port = server.address().port;
    const token = owner => jwt.sign({ id: owner }, process.env.JWT_SECRET);
    const call = (url, { method = 'GET', bearer = token(alice), body } = {}) => new Promise((resolve, reject) => {
      const data = JSON.stringify(body || {});
      const req = http.request({ hostname: '127.0.0.1', port, path: url, method,
        headers: { ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}), 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, res => {
        let raw = ''; res.setEncoding('utf8'); res.on('data', part => { raw += part; });
        res.on('end', () => { try { resolve({ status: res.statusCode, body: JSON.parse(raw) }); } catch (error) { reject(error); } });
      });
      req.on('error', reject); req.setTimeout(3000, () => req.destroy(new Error('loopback request timeout'))); req.end(data);
    });
    const endpoints = [['POST','connect'],['POST','sync'],['DELETE','disconnect'],['GET','sleep'],['GET','status']];
    const expected = { code: 'GARMIN_PASSWORD_INTEGRATION_RETIRED', error: 'Garmin username/password integration has been retired. Previously imported data is retained.' };
    for (const [method, route] of endpoints) {
      for (const bearer of [null, 'invalid', token('deleted'), jwt.sign({id:alice,exp:1}, process.env.JWT_SECRET)]) {
        assert.equal((await call(`/api/garmin/${route}`, { method, bearer })).status, 401);
      }
      const start = calls.length;
      for (const body of [{}, { username:'synthetic-private-user', password:'synthetic-private-password', user_id:bob }, { username:{ nested: 'ignored' }, password:['ignored'] }]) {
        const result = await call(`/api/garmin/${route}?user_id=${bob}`, { method, body });
        assert.equal(result.status, route === 'status' ? 200 : 410);
        assert.deepEqual(result.body, route === 'status' ? { connected:false, retired:true } : expected);
      }
      assert.ok(calls.slice(start).every(c => c.method === 'get' && /FROM users\b/i.test(c.sql)), 'tombstones allow only existing authentication identity reads');
    }
    assert.deepEqual(snapshot(), before, 'tombstones retain all history/settings and schema without mutations');
    console.log('ok - real authenticated HTTP tombstones/401/static status; no credential, crypto or provider IO');

    for (const bearer of [null, 'invalid', token('deleted')]) {
      assert.equal((await call('/api/recovery/sleep-history', { bearer })).status, 401);
    }
    const history = await call(`/api/recovery/sleep-history?user_id=${bob}&days=365`);
    assert.equal(history.status, 200, 'free account can read its history');
    const columns = 'user_id,calendar_date,sleep_start_gmt,sleep_end_gmt,deep_sleep_seconds,light_sleep_seconds,rem_sleep_seconds,awake_seconds,unmeasurable_seconds,confirmation_type,retro,synced_at';
    const expectedRows = JSON.parse(JSON.stringify(db.prepare(`SELECT ${columns} FROM garmin_sleep WHERE id IN ('current','boundary') ORDER BY calendar_date DESC`).all()));
    assert.deepEqual(history.body, { sleep: expectedRows }, 'exact legacy shape, 30-day cutoff/order, off-wrist excluded');
    const foreign = await call('/api/recovery/sleep-history', { bearer:token(bob) });
    assert.equal(foreign.status, 200); assert.equal(foreign.body.sleep.length, 1); assert.equal(foreign.body.sleep[0].user_id, bob);
    assert.deepEqual((await call('/api/recovery/sleep-history', { bearer:token(empty) })).body, { sleep:[] });
    sleepFailure = true;
    assert.deepEqual(await call('/api/recovery/sleep-history'), {status:500,body:{error:'Failed to fetch sleep history'}});
    sleepFailure = false;
    assert.deepEqual(snapshot(), before, 'history reads and failures never mutate any table or schema');
    assert.equal((await call('/api/recovery/unified')).status, 402, 'existing premium boundary unchanged');
    db.prepare('UPDATE users SET is_pro=1 WHERE id=?').run(alice);
    before = snapshot();
    const unified = await call('/api/recovery/unified');
    assert.equal(unified.status, 200);
    assert.deepEqual(unified.body.connected_sources, ['whoop','oura','apple_health']);
    const historical = unified.body.days.find(d => d.date === '2026-11-28');
    assert.ok(historical.sources.some(s => s.provider === 'garmin' && s.type === 'sleep' && s.details.deep_sleep_seconds === 7200));
    assert.ok(historical.unified_score > 0);
    assert.deepEqual(snapshot(), before, 'recovery keeps historical evidence without a live Garmin connection or writes');
    assert.equal(forbidden, 0, 'even swallowed forbidden IO attempts fail the test');
    console.log('ok - owned synthetic SQLite history, exact sleep shape, free access, error redaction, unchanged other providers, zero mutation');

    const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
    const injury = read('../../frontend/src/pages/Injury.jsx');
    assert.ok(injury.includes("api.get('/recovery/sleep-history')"));
    assert.doesNotMatch(injury, /\/garmin\//);
    assert.match(injury, /setSleepNights\(Array\.isArray\(sleepRes\.data\?\.sleep\)/);
    const routerSource = read('../src/routes/garmin.js');
    assert.doesNotMatch(routerSource, /garmin_credentials|garmin_last_sync|GarminConnect|require\(['"](?:crypto|garmin-connect)|\.login\(|\.body\b|dbGet|dbRun|dbAll|ensureGarminSchema|watchSync/);
    assert.doesNotMatch(read('../src/routes/recovery.js'), /garmin_credentials|connectedSources\.push\('garmin'\)/);
    assert.match(read('../scripts/run-smoke-suite.js'), /file\.endsWith\('\.smoke\.js'\)/);
    assert.ok(fs.readdirSync(__dirname).filter(file => file.endsWith('.smoke.js')).includes(path.basename(__filename)));
    const input = Object.freeze({activityId:7, distance:1609.34, duration:600, activityType:Object.freeze({typeKey:'running'})});
    assert.deepEqual(garmin.toIngestPayload(input), garmin.toIngestPayload(input));
    assert.equal(garmin.toIngestPayload(input).date, '', 'pure mapper never fabricates today');
    console.log('ok - supported UI request, retired runtime removed, pure synthetic mapper, automatic smoke discovery');
  } finally {
    if (server) { server.closeAllConnections(); if (server.listening) await new Promise(resolve => server.close(resolve)); }
    Module._load = original.load; http.request = original.request; http.get = original.get;
    https.request = original.httpsRequest; https.get = original.httpsGet; global.fetch = original.fetch;
    net.Socket.prototype.connect = original.socketConnect; tls.connect = original.tlsConnect;
    crypto.createCipheriv = original.encrypt; crypto.createDecipheriv = original.decrypt;
    global.Date = RealDate;
    for (const [key, value] of Object.entries(savedEnv)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
    if (savedDb) require.cache[dbPath] = savedDb; else delete require.cache[dbPath];
    db.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
