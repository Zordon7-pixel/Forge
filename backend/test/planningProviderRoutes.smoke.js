#!/usr/bin/env node

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const routeDir = path.join(__dirname, '..', 'src', 'routes');
const readRoute = (name) => fs.readFileSync(path.join(routeDir, name), 'utf8');

function runPlanningProviderRoutesSmoke() {
  const strava = readRoute('strava.js');
  const oura = readRoute('oura.js');
  const whoop = readRoute('whoop.js');
  const garmin = readRoute('garmin.js');
  const watchSync = readRoute('watchSync.js');

  assert.match(strava, /syncStravaActivitiesForUser[\s\S]*withPlanningInputMutation\(userId/, 'Strava activity sync must share the planning owner lock');
  assert.match(strava, /runs\.length \? syncResult : planningInputUnchanged\(syncResult\)/, 'empty Strava sync must not advance revision');
  assert.match(oura, /syncPayloads\.length[\s\S]*withPlanningInputMutation\(req\.user\.id[\s\S]*upsertOuraData\(req\.user\.id, payload, tx\)/, 'Oura aggregates must commit in one planning transaction');
  assert.match(whoop, /syncPayloads\.length[\s\S]*withPlanningInputMutation\(req\.user\.id[\s\S]*upsertWhoopData\(req\.user\.id, payload, tx\)/, 'WHOOP aggregates must commit in one planning transaction');
  assert.match(garmin, /const retired = \(_req, res\) => res\.status\(410\)\.json\(retirement\)/, 'retired Garmin operations must return the stable tombstone');
  assert.match(garmin, /code: 'GARMIN_PASSWORD_INTEGRATION_RETIRED'/);
  for (const [method, route] of [['post', 'connect'], ['post', 'sync'], ['delete', 'disconnect'], ['get', 'sleep']]) {
    assert.ok(garmin.includes(`router.${method}('/${route}', auth, retired)`), 'legacy Garmin operations stay authenticated and retired');
  }
  assert.ok(garmin.includes("router.get('/status', auth, (_req, res) => res.json({ connected: false, retired: true }))"));
  assert.doesNotMatch(garmin, /withPlanningInputMutation|upsertGarminSleep|garmin_credentials|require\(['"]garmin-connect|dbGet|dbRun|dbAll|ensureGarminSchema/, 'Garmin tombstones must not read credentials or write planning/history');
  const recovery = readRoute('recovery.js');
  const history = recovery.slice(recovery.indexOf("router.get('/sleep-history'"), recovery.indexOf('// ── Score normalization'));
  assert.match(history, /router\.get\('\/sleep-history', auth, async/);
  assert.match(history, /await dbAll\([\s\S]*FROM garmin_sleep[\s\S]*WHERE user_id=\?[\s\S]*req\.user\.id/);
  assert.match(history, /res\.json\(\{ sleep: rows \|\| \[\] \}\)/);
  assert.doesNotMatch(history, /dbRun|withPlanningInputMutation|INSERT|UPDATE|DELETE|requirePremium/, 'historical sleep is an owner-scoped read without a premium or mutation gate');
  assert.doesNotMatch(recovery, /garmin_credentials|connectedSources\.push\('garmin'\)/, 'recovery must not discover Garmin through credentials');
  assert.match(watchSync, /ingestActivity[\s\S]*withPlanningInputMutation\(userId/, 'watch activity ingestion must share the planning owner lock');
}

if (require.main === module) {
  runPlanningProviderRoutesSmoke();
  console.log('PLANNING PROVIDER ROUTES SMOKE OK');
}

module.exports = { runPlanningProviderRoutesSmoke };
