// Explicit opt-in only. Provide initdb and pg_ctl on PATH and a NEW absolute
// FORGE_READBACK_EVIDENCE_DIR outside this checkout (parent must already exist).
// Never accept an existing server. Retain the stopped cluster even on failure.
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { once } = require('node:events');
const { execFileSync } = require('node:child_process');

const host = '127.0.0.1';
const timezone = 'America/New_York';
const report = { fixture: 'established24-run4' };

function evidenceDirectory() {
  const requested = process.env.FORGE_READBACK_EVIDENCE_DIR;
  assert.ok(requested && path.isAbsolute(requested), 'Set FORGE_READBACK_EVIDENCE_DIR to a new absolute path');
  const root = fs.realpathSync(path.resolve(__dirname, '../..'));
  const dir = path.join(fs.realpathSync(path.dirname(requested)), path.basename(requested));
  assert.ok(path.relative(root, dir).startsWith('..' + path.sep), 'Evidence must be outside the checkout');
  fs.mkdirSync(dir, { mode: 0o700 });
  return dir;
}

async function availablePort() {
  const probe = net.createServer().listen(0, host);
  await once(probe, 'listening');
  const { port } = probe.address();
  await new Promise(resolve => probe.close(resolve));
  return port;
}

async function exercise(db, base) {
  const { addDays } = require('../src/lib/racePlanPolicy');
  const now = new Date();
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
  const clock = { planning_date_local: date, planning_timezone: timezone, timezone_offset_minutes: now.getTimezoneOffset() };
  report.clock = clock;
  let token;
  async function request(method, route, body, expected) {
    const response = await fetch(base + route, { method, redirect: 'error', body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) } });
    const data = await response.json();
    const outcome = { status: response.status, code: data.code, reason: data.details?.reason_code };
    if (route === '/plans/generate') {
      report.generate = outcome;
      if (response.status !== 201) {
        report.afterRejection = await db.dbGet(`SELECT
          (SELECT COUNT(*) FROM plan_generation_candidates WHERE user_id=?) AS candidates,
          (SELECT COUNT(*) FROM planning_pipeline_artifacts WHERE user_id=?) AS artifacts,
          (SELECT COUNT(*) FROM user_plans WHERE user_id=?) AS plans`, [owner, owner, owner]);
        assert.ok(report.caught?.code, 'Missing original generation failure code');
        assert.equal(outcome.code, 'GOAL_BACKWARD_GENERATION_FAILED');
        assert.equal(outcome.reason, 'CANDIDATE_NOT_SELECTED');
        assert.deepEqual(report.afterRejection, { candidates: 0, artifacts: 0, plans: 0 });
      }
    }
    if (route.endsWith('/apply')) report.apply = outcome;
    if (route === '/plans/my') {
      report.my.push({ ...outcome, plan_id: data.plan?.id, user_plan_id: data.user_plan?.id });
    }
    assert.equal(response.status, expected, `${method} ${route}: ${JSON.stringify(outcome)} ${report.caught?.code || ''}`);
    return data;
  }

  const registered = await request('POST', '/auth/register', { name: 'Synthetic established24-run4',
    email: `${crypto.randomUUID()}@example.invalid`, password: crypto.randomBytes(24).toString('hex'),
    accepted_waiver_version: require('../src/lib/waiverText').WAIVER_VERSION }, 201);
  token = registered.token;
  const owner = registered.user.id;
  report.userId = owner;
  // As in the onboarding journey, seed only Pro entitlement directly.
  await db.dbRun("UPDATE users SET is_pro=1, subscription_status='active' WHERE id=?", [owner]);
  const days = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  await request('PUT', '/auth/me/profile', { run_days_per_week: 4, lift_days_per_week: 0,
    preferred_workout_days: days, run_eligible_weekdays: days, lift_eligible_weekdays: [], weekly_miles_current: 14 }, 200);
  for (let i = 0; i < 24; i++) {
    await request('POST', '/runs', { date: addDays(date, -2 - i), type: 'easy', distance_miles: 2, duration_seconds: 1680 }, 201);
  }
  report.runCount = (await db.dbGet('SELECT COUNT(*) AS n FROM runs WHERE user_id=?', [owner])).n;
  assert.equal(report.runCount, 24);
  await request('POST', '/races', { race_name: 'Disposable Army 10-Miler', race_date: addDays(date, 31),
    distance_miles: 10, goal_time_seconds: 5400, event_kind: 'run_race', event_timezone: timezone }, 201);
  await request('PUT', '/auth/me/profile', { age: 37, weight_lbs: 180, height_ft: 5, height_in: 8,
    weekly_miles: 14, fitness_level: 'intermediate', primary_goal: 'general_fitness', injury_status: 'none',
    injury_detail: '', coach_personality: 'mentor', schedule_type: 'adaptive', lifestyle: 'works_fulltime',
    preferred_workout_time: 'evening', missed_workout_pref: 'adjust_week' }, 200);

  // Observe the original exception at the public mapping boundary. Delegate
  // unchanged, including on base where the HTTP assertion must still fail.
  const adapter = require('../src/lib/adaptiveCoachingPreview');
  const mapFailure = adapter.publicGenerationFailure;
  adapter.publicGenerationFailure = function (error) {
    const { code, message, stack, status, details, generationFailure } = error;
    report.caught = { code, message, stack, status, details, generationFailure };
    return mapFailure(error);
  };
  let generated;
  try {
    generated = await request('POST', '/plans/generate', clock, 201);
  } finally {
    adapter.publicGenerationFailure = mapFailure;
  }
  const engine = 'adaptive-joint-solver-v1';
  assert.equal(generated.generation_source, engine);
  assert.equal(generated.requires_apply, true);
  const rows = await db.dbAll(`SELECT id, status, feature_mode, engine_version, candidate_hash, expires_at,
    candidate_plan_json->>'planMode' AS plan_mode FROM plan_generation_candidates WHERE user_id=?`, [owner]);
  assert.equal(rows.length, 1);
  const [row] = rows;
  report.candidate = row;
  assert.equal(row.id, generated.candidate_id);
  assert.equal(row.candidate_hash, generated.candidate_hash);
  assert.equal(row.status, 'preview');
  assert.equal(row.feature_mode, 'on');
  assert.equal(row.engine_version, engine);
  assert.equal(row.plan_mode, 'run_only');
  assert.equal(typeof row.expires_at, 'string');
  assert.equal(new Date(row.expires_at).toISOString(), generated.candidate.expires_at);
  const artifacts = await db.dbAll(`SELECT artifact_kind FROM planning_pipeline_artifacts
    WHERE user_id=? AND plan_generation_candidate_id=? ORDER BY artifact_kind`, [owner, row.id]);
  report.artifacts = artifacts.map(item => item.artifact_kind);
  assert.equal(artifacts.length, 7);
  assert.equal((await db.dbAll('SELECT id FROM user_plans WHERE user_id=?', [owner])).length, 0);

  await request('POST', `/plans/candidates/${encodeURIComponent(row.id)}/apply`, {
    ...generated.apply_bindings, candidate_hash: generated.candidate_hash, choice: generated.choice, ...clock,
  }, 200);
  report.active = await db.dbAll("SELECT id, plan_id FROM user_plans WHERE user_id=? AND status='active'", [owner]);
  assert.equal(report.active.length, 1);
  const applied = await db.dbGet(`SELECT status, applied_user_plan_id, applied_training_plan_id
    FROM plan_generation_candidates WHERE id=? AND user_id=?`, [row.id, owner]);
  assert.equal(applied.status, 'applied');
  assert.equal(applied.applied_user_plan_id, report.active[0].id);
  assert.equal(applied.applied_training_plan_id, report.active[0].plan_id);
  report.my = [];
  for (const phase of ['initial', 'reload']) {
    const current = await request('GET', '/plans/my', undefined, 200);
    assert.equal(current.plan?.id, report.active[0].plan_id, `${phase} plan ID`);
    assert.equal(current.user_plan?.id, report.active[0].id, `${phase} user plan ID`);
    assert.equal(current.user_plan?.status, 'active', `${phase} user plan status`);
  }
}

async function runHttp(dataDir) {
  const db = require('../src/db');
  const postgres = require('../src/db/postgres');
  let server;
  try {
    const instance = await db.dbGet(`SELECT current_setting('data_directory') AS dir,
      inet_server_addr() AS host, version() AS version`);
    assert.equal(instance.host, host);
    assert.equal(fs.realpathSync(instance.dir), dataDir);
    report.postgres = instance.version;
    await db.initDb();
    await require('../src/db/migrate').runAlwaysMigrations();
    const express = require('express');
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    for (const route of ['auth', 'runs', 'races', 'plans']) app.use(`/api/${route}`, require(`../src/routes/${route}`));
    server = app.listen(0, host);
    await once(server, 'listening');
    await exercise(db, `http://${host}:${server.address().port}/api`);
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await Promise.all([db.pool.end(), postgres.close()]);
  }
}

async function main() {
  assert.equal(process.env.FORGE_READBACK_PG, '1', 'Set FORGE_READBACK_PG=1 for this disposable PostgreSQL test');
  assert.ok(!process.env.DATABASE_URL && process.env.NODE_ENV !== 'production', 'Refusing external database or production environment');
  const dir = evidenceDirectory();
  const dataDir = path.join(dir, 'cluster');
  const pgEnv = { PATH: process.env.PATH, LC_ALL: 'C', TZ: timezone };
  const role = 'forge_readback_' + crypto.randomBytes(16).toString('hex');
  const port = await availablePort();
  const ctl = (...args) => execFileSync('pg_ctl', ['-D', dataDir, '-w', ...args], { env: pgEnv, stdio: 'inherit' });
  function stop() {
    if (fs.existsSync(path.join(dataDir, 'postmaster.pid'))) ctl('-m', 'fast', 'stop');
    assert.ok(!fs.existsSync(path.join(dataDir, 'postmaster.pid')), 'Cluster did not stop');
  }
  console.log('Retaining disposable PostgreSQL evidence in', dir);
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));
  process.once('exit', stop);
  try {
    execFileSync('initdb', ['-D', dataDir, '-U', role, '--no-clean', '--no-locale', '-E', 'UTF8', '-A', 'trust'],
      { env: pgEnv, stdio: 'inherit' });
    ctl('-l', path.join(dir, 'postgres.log'), '-o',
      `-h ${host} -p ${port} -c unix_socket_directories= -c timezone=${timezone}`, 'start');
    // Isolate app imports from any inherited database, service or rollout settings.
    process.env.TZ = timezone;
    process.env = { ...pgEnv, NODE_ENV: 'test', JWT_SECRET: crypto.randomBytes(48).toString('hex'),
      DATABASE_URL: `postgresql://${role}@${host}:${port}/postgres`,
      FORGE_GOAL_BACKWARD_V24_MODE: 'on', FORGE_GOAL_BACKWARD_V24_AUDIENCE: 'all' };
    await runHttp(dataDir);
  } catch (error) {
    report.failure = error.stack;
    throw error;
  } finally {
    try {
      stop();
      process.removeListener('exit', stop);
      report.stopped = true;
      report.passed = !report.failure;
    } finally {
      const result = JSON.stringify(report, null, 2);
      fs.writeFileSync(path.join(dir, 'result.json'), result, { flag: 'wx' });
      console.log(result);
    }
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
