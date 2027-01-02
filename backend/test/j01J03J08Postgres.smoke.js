#!/usr/bin/env node
'use strict';

// Page 4. Run directly with Node on a host with PG17. Only disposable socket workers load app code.
const assert = require('node:assert/strict');
const { execFileSync, spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { once } = require('node:events');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, workerData } = require('node:worker_threads');
const { upcomingLift, checkRestrictionEndpoints } = require('./helpers/restrictionEndpoints');

const role = 'forge_page4';
const pgEnv = { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' };
let failed = 0;

// Collect independent failures, including later steps in the same replay.
async function check(label, fn) {
  const previousFailures = failed;
  try {
    await fn();
    if (failed === previousFailures) console.log('PASS', label);
  } catch (err) {
    failed++;
    console.error('FAIL', label, String(err.message).slice(0, 700));
  }
}

function findPostgres17(name) {
  for (const dir of [...(pgEnv.PATH || '').split(path.delimiter), '/opt/homebrew/bin']) {
    if (!dir) continue;
    const file = path.resolve(dir, name);
    if (!fs.existsSync(file)) continue;
    const version = spawnSync(file, ['--version'], { env: pgEnv, encoding: 'utf8' });
    if (version.status === 0 && /PostgreSQL\) 17\./.test(version.stdout)) return file;
  }
  throw new Error(`PostgreSQL 17 required: missing ${name} in PATH or /opt/homebrew/bin`);
}

async function verifyPool(pool, dir) {
  const { connectionParameters: config } = new pool.Client(pool.options);
  assert.equal(config.host, dir);
  assert.equal(config.user, role);
  const { rows: [server] } = await pool.query(`
    SELECT current_setting('data_directory') AS data, current_setting('server_version') AS version,
           current_setting('listen_addresses') AS tcp, inet_server_addr() AS address`);
  assert.equal(fs.realpathSync(server.data), fs.realpathSync(path.join(dir, 'data')));
  assert.match(server.version, /^17\./);
  assert.equal(server.tcp, '');
  assert.equal(server.address, null);
}

async function main() {
  const initdb = findPostgres17('initdb');
  const pgCtl = findPostgres17('pg_ctl');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-page4-'));
  const data = path.join(dir, 'data');
  const log = path.join(dir, 'postgres.log');
  const options = { env: pgEnv, encoding: 'utf8', stdio: 'pipe' };
  const ctl = (...args) => execFileSync(pgCtl, ['-D', data, '-w', ...args], options);
  try {
    try {
      execFileSync(initdb, ['-D', data, '-U', role, '-A', 'trust', '--no-locale', '-E', 'UTF8'], options);
      const quotedDir = "'" + dir.replaceAll("'", "'\\''") + "'";
      ctl('-l', log, '-o', `-k ${quotedDir} -c listen_addresses='' -p 5432`, 'start');
    } catch (err) {
      const details = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : err.stderr || err.message;
      throw new Error(`PostgreSQL setup failed before Page 4 assertions:\n${details.trim()}`);
    }

    for (const mode of ['free', 'beta', 'pro', 'j08']) {
      const worker = new Worker(__filename, {
        workerData: { mode, dir, log },
        env: {
          ...pgEnv, NODE_ENV: 'test', JWT_SECRET: randomBytes(48).toString('hex'),
          DATABASE_URL: `postgresql://${role}@localhost:5432/postgres?host=${encodeURIComponent(dir)}`,
          FORGE_BETA_ACCESS: String(mode === 'beta'),
        },
      });
      const [code] = await once(worker, 'exit');
      if (code !== 0) failed++;
    }
    if (failed) throw new Error(`${failed} Page 4 test group(s) failed`);
    console.log('Page 4 PostgreSQL smoke OK');
  } finally {
    const pidFile = path.join(data, 'postmaster.pid');
    if (fs.existsSync(pidFile)) ctl('-m', 'fast', 'stop');
    assert.ok(!fs.existsSync(pidFile), 'PostgreSQL did not stop');
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('Disposable PostgreSQL directory removed');
  }
}

function request(owner, url, body, method = body === undefined ? 'GET' : 'POST', discard = false) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath: path.join(workerData.dir, 'http.sock'), path: '/api' + url, agent: false,
      method,
      headers: {
        ...(owner && { authorization: `Bearer ${owner.token}` }),
        // Node does not automatically frame a DELETE body. Express needs its byte length.
        ...(payload && { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
        'x-forged-local-date': today,
      },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { if (!discard) raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        if (discard) return resolve(); // Transport drained, no response available to the caller.
        const headers = res.headers;
        const xml = headers['content-type']?.includes('tcx+xml');
        try { resolve({ status: res.statusCode, headers, body: !raw || xml ? raw : JSON.parse(raw) }); }
        catch { reject(new Error(`${url} returned HTTP ${res.statusCode} without JSON`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(90000, () => req.destroy(new Error(`Timeout requesting ${url}`)));
    req.end(payload);
  });
}

const today = new Date().toISOString().slice(0, 10);
const clock = { planning_date_local: today, planning_timezone: 'UTC', timezone_offset_minutes: 0 };
// Exact nine-step Onboarding.jsx payload. No races, prior training, equipment or weekday overrides.
const profile = {
  age: 37, weight_lbs: 205, height_ft: 5, height_in: 8, weekly_miles: 10,
  fitness_level: 'beginner', primary_goal: 'general_fitness', injury_status: 'none', injury_detail: '',
  coach_personality: 'mentor', schedule_type: 'adaptive', lifestyle: 'works_fulltime',
  preferred_workout_time: 'evening', missed_workout_pref: 'adjust_week',
};
const checkin = { date: today, legs: 3, drive: 3, sleep_hours: 8, time_available: 60, life_flags: ['traveling'] };
const run = { date: today, type: 'easy', distance_miles: 2, duration_seconds: 1440, surface: 'road' };
const password = 'disposable-page-four';
const ui = {};
const modelCalls = [];
let db;

async function api(owner, route, body, status = 200, method) {
  const result = await request(owner, route, body, method);
  const { code, error, details } = result.body || {};
  assert.equal(result.status, status, route + ' HTTP ' + result.status + ' ' + JSON.stringify({ code, error, details }));
  return result.body;
}

function storage() {
  const items = new Map();
  return {
    getItem: key => items.get(key) ?? null,
    setItem: (key, value) => items.set(key, String(value)),
    removeItem: key => items.delete(key),
    clear: () => items.clear(),
  };
}

async function loadConsumers() {
  for (const key of ['localStorage', 'sessionStorage']) {
    Object.defineProperty(globalThis, key, { value: storage(), configurable: true });
  }
  for (const name of ['auth', 'tokenStore', 'onboardingHandoff', 'entitlementPresentation',
    'planCandidateReview', 'planCalendar', 'dailyExecutionCore', 'travelTraining', 'todayPlanAccess']) {
    Object.assign(ui, await import('../../frontend/src/lib/' + name + '.js'));
  }
}

async function login(id) {
  const email = id + '@example.invalid';
  const { user, token } = await api(null, '/auth/login', { email, password });
  assert.equal(user.id, id);
  return { id, token };
}

async function seed(id, paid = false) {
  const customer = 'cus_' + id;
  const subscription = paid ? 'sub_' + id : null;
  await db.dbRun('INSERT INTO users (id,name,email,password_hash,subscription_status,is_pro,' +
    'stripe_customer_id,stripe_subscription_id) VALUES (?,?,?,?,?,?,?,?)',
  [id, 'Synthetic athlete', id + '@example.invalid', require('bcryptjs').hashSync(password, 4),
    paid ? 'active' : 'free', Number(paid), customer, subscription]);
  return { ...await login(id), customer, subscription };
}

async function consent(owner) {
  const { version, accepted } = await api(owner, '/consent/current');
  assert.equal(accepted, false);
  assert.equal(version, (await api(null, '/consent/version')).version);
  assert.deepEqual(await api(owner, '/consent/accept', { version }), { version, accepted: true });
  assert.equal((await api(owner, '/consent/current')).accepted, true);
}

async function verifyProfile(owner, mode) {
  const { user } = await api(owner, '/auth/me');
  assert.equal(user.id, owner.id);
  assert.equal(ui.getAuthenticatedUserId(), user.id);
  assert.equal(user.waiver_current, true);
  assert.equal(user.onboarded, 1);
  const row = await db.dbGet('SELECT * FROM users WHERE id=?', [owner.id]);
  const expected = { ...profile, weekly_miles_current: profile.weekly_miles, goal_type: profile.primary_goal,
    injury_notes: '', subscription_status: mode === 'pro' ? 'active' : 'free', is_pro: Number(mode === 'pro') };
  for (const [key, value] of Object.entries(expected)) {
    if (['weekly_miles', 'primary_goal', 'injury_status', 'injury_detail'].includes(key)) {
      assert.equal(user[key], value, 'profile API ' + key);
    } else {
      assert.equal(row[key], value, 'persisted profile ' + key);
      if (Object.hasOwn(user, key) && key !== 'is_pro') assert.equal(user[key], value, 'profile API ' + key);
    }
  }
  const e = user.entitlement;
  const source = mode === 'pro' ? 'subscription' : mode;
  assert.deepEqual([e.betaEnabled, e.isPaid, e.effectivePremiumAccess, e.accessSource],
    [mode === 'beta', mode === 'pro', mode !== 'free', source]);
  const presentation = ui.entitlementPresentation(e);
  assert.equal(presentation.kind, source);
  assert.match(presentation.title + ' ' + presentation.detail,
    { free: /Free tier/, pro: /Hybrid Pro/, beta: /Beta access/ }[mode]);
}

async function planState(owner) {
  // Include superseded assignments, orphan plans and content, not just the partial unique index.
  const plans = await db.dbAll('SELECT * FROM training_plans WHERE user_id=? ORDER BY id', [owner.id]);
  const assignments = await db.dbAll('SELECT * FROM user_plans WHERE user_id=? ORDER BY id', [owner.id]);
  return { plans, assignments };
}

async function readPlan(owner, expected) {
  const mine = await api(owner, '/plans/my');
  const current = await api(owner, '/plans/current');
  const { assignments, plans } = await planState(owner);
  if (!expected) {
    assert.deepEqual([mine.plan, current.plan, assignments, plans], [null, null, [], []]);
    assert.equal((await api(owner, '/plans/today')).execution.hasPlan, false);
    return null;
  }
  assert.equal(plans.length, 1, 'one persisted training plan');
  assert.equal(assignments.length, 1, 'one persisted assignment including history');
  const [a] = assignments;
  assert.equal(a.status, 'active');
  assert.equal(a.plan_id, plans[0].id);
  assert.ok(Number.isSafeInteger(a.plan_version) && a.plan_version > 0);
  const ids = [owner.id, plans[0].id, a.id, a.plan_version];
  assert.deepEqual([current.plan.user_id, current.plan.id, current.plan.user_plan_id, current.plan.plan_version], ids);
  assert.deepEqual([ui.getAuthenticatedUserId(), mine.plan.id, mine.user_plan.id, mine.user_plan.plan_version], ids);
  assert.equal(mine.user_plan.status, 'active');
  assert.deepEqual(mine.user_plan.progress, JSON.parse(a.progress_json));
  if (Array.isArray(expected)) assert.deepEqual(ids, expected);
  const calendar = ui.buildCalendarModel(mine.plan, mine.user_plan, { surfaceManifest: mine.surface_manifest });
  assert.ok(calendar.weeks.length && calendar.daysByDate.size);
  return ids;
}

function applyRequest(owner, candidate, discard = false) {
  return request(owner, '/plans/candidates/' + encodeURIComponent(candidate.candidate_id) + '/apply', {
    ...candidate.apply_bindings, candidate_hash: candidate.candidate_hash, choice: candidate.choice, ...clock,
  }, 'POST', discard);
}

async function preview(owner, route = '/plans/preview') {
  const before = await planState(owner);
  const p = await api(owner, route, clock, 201);
  assert.equal(p.requires_apply, true);
  assert.equal(p.plan.preview, true);
  assert.ok(p.candidate_id && p.candidate_hash);
  const saved = await db.dbGet('SELECT id, candidate_hash, status FROM plan_generation_candidates WHERE user_id=? AND id=?',
    [owner.id, p.candidate_id]);
  assert.deepEqual(saved, { id: p.candidate_id, candidate_hash: p.candidate_hash, status: 'preview' });
  assert.deepEqual(await planState(owner), before, 'preview changed the calendar');
  return p;
}

async function denied(owner) {
  const data = await api(owner, '/plans/generate', clock, 402);
  const kind = ui.onboardingPlanFailure({ config: { method: 'post', url: '/plans/generate' }, response: { status: 402, data } });
  assert.equal(kind, 'entitlement');
  ui.rememberOnboardingNotice(owner.id, kind);
  assert.match(ui.consumeOnboardingNotice(), /profile saved.*requires pro.*log.*workout/i);
  assert.equal(ui.consumeOnboardingNotice(), '');
  assert.deepEqual(await db.dbAll('SELECT id FROM plan_generation_candidates WHERE user_id=?', [owner.id]), []);
  await readPlan(owner, false);
}

async function switchAccount(owner, candidate) {
  const other = await login('page4_free');
  const session = ui.getAuthSession();
  // Change the client identity while the original authorized read is in flight.
  const pending = request(owner, '/auth/me');
  ui.setToken(other.token);
  try {
    const result = await pending;
    assert.equal(result.status, 200);
    assert.equal(result.body.user.id, owner.id);
    assert.equal(ui.isAuthSessionCurrent(session), false);
    ui.rememberOnboardingNotice(owner.id, 'setup');
    assert.equal(ui.consumeOnboardingNotice(), '');
    assert.equal((await api(other, '/auth/me')).user.id, other.id);
    const before = await planState(owner);
    const foreign = await applyRequest(other, candidate);
    // In the beta worker both owners are entitled. A premium denial cannot mask an ownership bug.
    if (workerData.mode === 'beta') assert.equal(foreign.status, 404);
    else assert.equal(foreign.status, 402);
    assert.deepEqual(await planState(owner), before);
    await readPlan(other, false);
    const [saved] = (await api(other, '/runs')).runs;
    assert.equal(saved.user_id, other.id);
    await api(owner, '/runs/' + saved.id, undefined, 404);
  } finally {
    ui.setToken(owner.token);
  }
}

async function firstPlan(owner) {
  const candidate = await preview(owner, '/plans/generate');
  await readPlan(owner, false);
  await check('mid-request account switch and foreign candidate/run', () => switchAccount(owner, candidate));
  await check('first preview waits for explicit review, cancellation sends no apply', async () => {
    let attempts = 0;
    const unregister = ui.registerPlanCandidateReviewer(async () => 'cancel');
    try {
      await assert.rejects(ui.reviewPlanCandidateBeforeApply(candidate, () => ++attempts), ui.isPlanCandidateReviewCancelled);
      assert.equal(attempts, 0);
    } finally { unregister(); }
  });

  // Accept explicitly. Drain and discard the complete response. Recover IDs only via reads.
  await applyRequest(owner, candidate, true);
  const ids = await readPlan(owner, true);
  const [, planId, assignmentId] = ids;
  const saved = await db.dbGet('SELECT status, applied_user_plan_id, applied_training_plan_id ' +
    'FROM plan_generation_candidates WHERE id=? AND user_id=?', [candidate.candidate_id, owner.id]);
  assert.deepEqual(saved, { status: 'applied', applied_user_plan_id: assignmentId, applied_training_plan_id: planId });
  const accepted = await planState(owner);
  const retry = await applyRequest(owner, candidate);
  await check('lost apply response replays original IDs exactly once', async () => {
    assert.equal(retry.status, 200);
    assert.deepEqual([retry.body.replay, retry.body.candidate_id, retry.body.plan_id, retry.body.user_plan_id],
      [true, candidate.candidate_id, planId, assignmentId]);
    assert.deepEqual(await planState(owner), accepted);
    await readPlan(owner, ids);
  });
  return ids;
}

async function logFirst(owner, ids) {
  const execution = ui.normalizeExecution(await api(owner, '/plans/today?date=' + today));
  const lift = workerData.mode === 'pro';
  const scheduled = lift ? ui.scheduledLiftFromExecution(execution) : ui.scheduledRunFromExecution(execution);
  const sessionId = scheduled?.id || null;
  let activity;
  if (lift) {
    // A real completed set and timing, independent of the run-load ratio used by /recovery/readiness.
    const now = Date.now();
    const saved = await api(owner, '/workouts/strength', {
      name: 'First strength workout', started_at: new Date(now - 900000).toISOString(),
      ended_at: new Date(now).toISOString(), completed_at: new Date(now).toISOString(),
      sets: [{ exercise_name: 'Push-up', muscle_group: 'chest', reps: 10, weight_lbs: 0, set_number: 1 }],
    }, 201);
    activity = saved.session;
  } else {
    activity = (await api(owner, '/runs', { ...run, plan_session_id: sessionId }, 201)).run;
  }
  assert.ok(activity.id);
  // Match markSessionComplete. Never credit an unplanned activity to an arbitrary calendar slot.
  if (sessionId) {
    const decision = ui.workoutStartDecision({ execution, sessionId, activity: { kind: lift ? 'lift' : 'run' } });
    assert.equal(decision.allowed, true);
    const body = ui.completionBody(sessionId, execution.week);
    if (decision.access) body.workout_start_access = decision.access;
    await api(owner, '/plans/my/progress', body, 200, 'PUT');
  }
  const expectedProgress = sessionId ? [sessionId] : [];
  for (const phase of ['initial', 'reload']) {
    if (phase === 'reload') {
      owner.token = (await login(owner.id)).token;
      ui.setToken(owner.token);
    }
    await check(workerData.mode + ' ' + phase + ' identity, profile, revision and completion', async () => {
      await verifyProfile(owner, workerData.mode);
      if (workerData.mode !== 'free') assert.ok(ids, 'missing accepted assignment and revision');
      await readPlan(owner, ids);
      const { runs } = await api(owner, '/runs');
      const { sessions } = await api(owner, '/workouts');
      assert.deepEqual([...runs, ...sessions].map(row => [row.id, row.user_id]), [[activity.id, owner.id]]);
      assert.equal((await api(owner, '/auth/me/stats')).all.count, runs.length);
      if (lift) {
        const detail = await api(owner, '/workouts/' + activity.id);
        assert.deepEqual([detail.session.id, detail.session.user_id, detail.session.total_seconds,
          detail.sets.length, detail.sets[0].reps], [activity.id, owner.id, 900, 1, 10]);
      } else {
        const detail = (await api(owner, '/runs/' + activity.id)).run;
        assert.deepEqual([detail.id, detail.user_id, detail.plan_session_id, detail.distance_miles, detail.duration_seconds],
          [activity.id, owner.id, sessionId, run.distance_miles, run.duration_seconds]);
      }
      const { user_plan: assignment } = await api(owner, '/plans/my');
      if (ids) assert.deepEqual(assignment.progress.completedSessionIds, expectedProgress);
      const fresh = ui.normalizeExecution(await api(owner, '/plans/today'));
      assert.deepEqual((fresh.sessions || []).filter(s => s.completed).map(s => s.id), expectedProgress);
      assert.deepEqual((await api(owner, '/injury/active')).injuries, []);
      console.log('READBACK', phase, owner.id, ids, activity.id, 'activities=1', 'plan credit', expectedProgress);
    });
  }
  return activity.id;
}

async function journey(mode) {
  const owner = await seed('page4_' + mode, mode === 'pro');
  console.log('FIXTURE', owner.id, JSON.stringify({ profile, clock, beta: mode === 'beta', pro: mode === 'pro' }));
  await consent(owner);
  const saved = await api(owner, '/auth/me/profile', profile, 200, 'PUT');
  assert.equal(saved.user.id, owner.id);
  owner.token = saved.token;
  ui.setToken(owner.token);
  assert.ok(ui.getUser()?.onboarded);
  await check(mode + ' consent, saved profile and access notice', () => verifyProfile(owner, mode));

  let ids = null;
  if (mode === 'free') {
    await check('402 retains profile and offers logging without a calendar', () => denied(owner));
  } else {
    await check(mode + ' preview, explicit apply and lost response readback', async () => {
      ids = await firstPlan(owner);
    });
    await check(mode + ' stale preview cannot replace the accepted plan', async () => {
      const p = await preview(owner);
      const before = await planState(owner);
      await api(owner, '/auth/me/profile', { weekly_miles: 11 }, 200, 'PUT');
      try {
        const result = await applyRequest(owner, p);
        assert.deepEqual(await planState(owner), before);
        assert.equal(result.status, 409);
        assert.match(result.body.code, /STALE|CHANGED|MISMATCH/);
      } finally {
        await api(owner, '/auth/me/profile', { weekly_miles: profile.weekly_miles }, 200, 'PUT');
      }
    });
  }
  let activityId;
  await check(mode + ' first saved workout', async () => { activityId = await logFirst(owner, ids); });
  if (mode === 'pro') {
    await check('J03 restriction matrix on the saved Pro plan', () => safety(owner, ids, activityId));
  }
}

const holdCopy = /injur|neck|pain|safety|restrict|hold|full.rest|skip today|blocked|recovery information/i;
const liftInput = { bodyPart: 'shoulders', timeAvailable: 30 };
const startInput = { muscle_groups: ['shoulders'] };

async function nullOutput(owner) {
  const before = await planState(owner);
  for (const [url, body, generator] of [
    ['/ai/lift-plan', liftInput, 'generateLiftPlan'],
    ['/coach/adjust-today', {}, 'generateRecoveryAdjustment'],
  ]) {
    await check(url + ' null inference is safe and leaves accepted plan intact', async () => {
      modelCalls.length = 0;
      const result = await request(owner, url, body);
      assert.deepEqual(modelCalls, [generator], 'must reach inference with valid preconditions');
      assert.deepEqual(await planState(owner), before);
      assert.ok([409, 422, 500, 503].includes(result.status), 'unsafe null fallback HTTP ' + result.status);
      assert.ok(result.body.error);
      assert.ok(!result.body.plan && !result.body.recommendation && !result.body.adjusted_intensity);
    });
  }
}

async function blocked(owner, start, label) {
  await check(label + ' start authorization rejects previously valid access', async () => {
    const result = await request(owner, '/plans/today/start-access', start);
    assert.equal(result.body.allowed, false);
    assert.ok([409, 423, 503].includes(result.status));
    assert.match(JSON.stringify(result.body), holdCopy);
  });
  await check(label + ' no structured watch download', async () => {
    const result = await request(owner, '/runs/today-workout.tcx');
    assert.ok([403, 404, 409, 423, 503].includes(result.status), 'TCX HTTP ' + result.status);
    assert.equal(result.headers['content-disposition'], undefined);
    assert.doesNotMatch(JSON.stringify(result.body), /TrainingCenterDatabase|<Workout/);
  });
  await check(label + ' no direct workout start or persisted session', async () => {
    const rows = () => db.dbAll('SELECT id FROM workout_sessions WHERE user_id=? ORDER BY id', [owner.id]);
    const before = await rows();
    const result = await request(owner, '/workouts/start', startInput);
    const after = await rows();
    // Remove only the phantom session from this failed negative probe. Keep the
    // completed workout intact for subsequent preference and outage checks.
    const id = result.body.session?.id;
    if (result.status === 201 && id && !before.some(row => row.id === id)) {
      await api(owner, '/workouts/' + encodeURIComponent(id), undefined, 200, 'DELETE');
      assert.deepEqual(await rows(), before);
    }
    assert.deepEqual(after, before, 'blocked start persisted a workout');
    assert.ok([403, 409, 423, 503].includes(result.status));
    assert.match(result.body.error || result.body.code, holdCopy);
  });
}

async function inspectRestriction(owner, ids, activityId, report, start) {
  const level = report.pain_level;
  const label = 'neck ' + level + '/10, readiness 95';
  const before = await planState(owner);
  const readiness = await api(owner, '/recovery/readiness');
  const checkinData = await api(owner, '/checkin/today?date=' + today);
  const [active] = (await api(owner, '/injury/active')).injuries;
  const result = await api(owner, '/plans/today?date=' + today);
  const execution = ui.normalizeExecution(result);
  await check(label + ' retained facts and assignment on reload', async () => {
    assert.equal(checkinData.restriction.code, level === 9 ? 'INJURY_HOLD' : 'ACTIVE_INJURY');
    assert.equal(checkinData.restriction.blocked, level === 9);
    assert.equal(readiness.score, 95);
    assert.deepEqual(active, report);
    assert.equal(checkinData.user_id, owner.id);
    assert.equal(checkinData.checkin_date, today);
    assert.ok(ui.checkinLifeFlags(checkinData).includes('traveling'));
    assert.deepEqual(await api(owner, '/checkin/today'), checkinData);
    assert.deepEqual((await api(owner, '/injury/active')).injuries, [report]);
    assert.equal((await api(owner, '/workouts/' + activityId)).session.user_id, owner.id);
    assert.deepEqual((await api(owner, '/workouts')).sessions.map(s => s.id), [activityId]);
    assert.ok(ids, 'onboarding did not produce a saved plan');
    await readPlan(owner, ids);
    assert.equal(execution.hasPlan, true);
  });
  await check(label + ' Dashboard and Plan check-in cannot silently omit an active restriction', () => {
    // An explicit injury flag or a reasoned hold is acceptable. Raw positive axes alone are not clearance.
    const evidence = Object.entries(checkinData).filter(([, value]) => value && value !== 'none')
      .map(([key, value]) => [key, JSON.stringify(value)]);
    assert.ok(ui.checkinLifeFlags(checkinData).includes('injured')
      || evidence.some(([key, text]) => /neck|injured|safety hold|blocked|restriction active/i.test(text)
        || /active.?injur|injur.*active|on.?hold|blocked/i.test(key) && /^(true|1)$/.test(text)),
    'check-in has no active injury indicator or hold explanation');
  });
  await check(label + ' travel alternatives respect the open injury', () => {
    const context = { readiness, travelContext: { status: 'away' }, hasRunRecordedToday: false };
    const travel = ui.deriveTravelTrainingChoices({ ...context, execution, checkinData, activeInjury: active });
    const unrestricted = ui.deriveTravelTrainingChoices({ ...context,
      execution: { ...execution, restriction: null }, checkinData: { ...checkinData, restriction: null } });
    assert.deepEqual(travel.choices, level === 9 ? [] : unrestricted.choices);
  });
  for (const [url, body] of [['/ai/lift-plan', liftInput], ['/ai/workout-recommendation', undefined],
    ['/ai/workout', { bodyPart: 'shoulders', exercise: 'Dumbbell shoulder press' }]]) {
    await check(label + ' ' + url + ' vetoed before inference', async () => {
      modelCalls.length = 0;
      const response = await api(owner, url, body, 409);
      assert.match(response.error, holdCopy);
      assert.ok(!response.plan && !response.recommendation);
      assert.deepEqual(modelCalls, []);
    });
  }
  let adjustment;
  await check(label + ' open report takes precedence over readiness', async () => {
    modelCalls.length = 0;
    adjustment = await api(owner, '/coach/adjust-today', {});
    assert.deepEqual(modelCalls, []);
    assert.match(adjustment.skip_reason, /injur|neck|pain/i);
    assert.match(adjustment.recommendation, /skip|rest|hold/i);
    assert.equal(adjustment.readiness_score, null);
    assert.equal(adjustment.health_signals.readinessScore, 95);
    assert.equal(adjustment.adjusted_intensity, 'light');
  });
  await check(label + ' weekly recap distinguishes a warning from a hold', async () => {
    modelCalls.length = 0;
    const recap = await api(owner, '/recap/weekly');
    assert.equal(recap.totalRuns, 0);
    if (level === 9) {
      assert.deepEqual(modelCalls, []);
      assert.equal(recap.insight, checkinData.restriction.message);
      assert.doesNotMatch(recap.insight || '', /start with .*run|prioritize .*run|keep stacking|keep .*runs easy/i);
    } else {
      assert.deepEqual(modelCalls, ['generateWeeklyInsight']);
      assert.match(recap.insight, /No runs logged.*start with .*run/i);
      assert.deepEqual(recap.restriction, checkinData.restriction);
    }
  });
  await check(label + ' private account archive agrees with retained report and plan', async () => {
    // The account archive is a historical record, not an executable workout download.
    const archive = await api(owner, '/auth/me/export');
    assert.equal(archive.account.id, owner.id);
    assert.deepEqual(archive.injury_logs, [report]);
    assert.deepEqual(archive.daily_checkins.map(c => c.id), [checkinData.id]);
    assert.deepEqual(archive.user_plans.map(a => [a.user_id, a.plan_id, a.id, a.plan_version]), [ids]);
    assert.deepEqual(archive.workout_sessions.filter(s => s.ended_at).map(s => s.id), [activityId]);
    assert.equal(archive.readiness_scores[0].score, 95);
  });
  if (level === 9) {
    await check(label + ' policy conflict explicitly flagged for review', () => {
      const signals = [readiness, adjustment, checkinData, result.execution, result.surface_manifest?.safety];
      const conflict = signals.some(signal => {
        const text = JSON.stringify(signal || {});
        return /conflict|needs.?review|review.?required|despite|takes precedence|overrides? readiness/i.test(text)
          && holdCopy.test(text);
      });
      assert.ok(conflict, 'POLICY CONFLICT: severe neck report vs readiness 95 lacks a visible review warning');
    });
    await check(label + ' workout details suppress executable work', () => {
      assert.equal(ui.hasExecutableSession(execution), false);
      assert.equal(ui.runRouteState(execution), null);
      assert.equal(ui.scheduledLiftFromExecution(execution), null);
      assert.match(JSON.stringify([result.today, result.execution, result.surface_manifest?.safety]), holdCopy);
    });
    await blocked(owner, start, label);
  }
  await check(label + ' plan and progress preserved', async () => assert.deepEqual(await planState(owner), before));
}

async function unavailable(owner, start, report, endpoints) {
  const before = await planState(owner);
  const offset = fs.statSync(workerData.log).size;
  await db.dbRun('ALTER TABLE injury_logs RENAME TO page4_hidden_injuries');
  try {
    modelCalls.length = 0;
    for (const [url, input] of [['/coach/adjust-today', {}], ['/ai/lift-plan', liftInput]]) {
      await check(url + ' unavailable restrictions fail closed before inference', async () => {
        const result = await api(owner, url, input, 503);
        assert.match(result.error, /verify|unavailable/i);
        assert.ok(!result.plan && !result.recommendation);
        assert.deepEqual(modelCalls, []);
      });
    }
    for (const url of ['/checkin/today', '/plans/today']) {
      await check(url + ' unavailable evidence explicitly holds work', async () => {
        const { status, body } = await request(owner, url);
        assert.ok([200, 409, 503].includes(status));
        assert.match(JSON.stringify(body), /unavailable|unable to verify|cannot verify|could not verify|blocked|hold/i);
        if (url === '/plans/today') assert.equal(ui.hasExecutableSession(ui.normalizeExecution(body)), false);
      });
    }
    await blocked(owner, start, 'unavailable injury data');
    await endpoints('RESTRICTIONS_UNAVAILABLE');
    await check('PostgreSQL confirmed the missing restriction read', () => {
      assert.match(fs.readFileSync(workerData.log).subarray(offset).toString(), /relation "injury_logs" does not exist/);
    });
  } finally {
    await db.dbRun('ALTER TABLE page4_hidden_injuries RENAME TO injury_logs');
  }
  assert.deepEqual((await api(owner, '/injury/active')).injuries, [report]);
  assert.deepEqual(await planState(owner), before);
}

async function safety(owner, ids, activityId) {
  // The real sleep-only score is 95 at eight hours. No score is injected into a request.
  await db.dbRun('INSERT INTO health_sync(user_id,sleep_hours_last_night) VALUES (?,8)', [owner.id]);
  await api(owner, '/ai/lift-equipment', { equipment: ['bodyweight', 'dumbbell', 'bench'] }, 200, 'PUT');
  await api(owner, '/checkin', checkin);
  await check('healthy baseline', async () => {
    assert.equal((await api(owner, '/recovery/readiness')).score, 95);
    assert.equal((await api(owner, '/checkin/today')).user_id, owner.id);
    assert.match(await api(owner, '/runs/today-workout.tcx'), /TrainingCenterDatabase/);
  });
  const execution = ui.normalizeExecution(await api(owner, '/plans/today'));
  const activity = { kind: 'lift', workoutFamily: 'strength_upper', intensity: 4 };
  const sessionId = ui.scheduledLiftFromExecution(execution)?.id || null;
  const { access } = ui.workoutStartDecision({ execution, sessionId, activity });
  const start = { ...clock, session_id: sessionId, activity, workout_start_access: access };
  await check('start allowed before new injury', async () => {
    assert.equal((await api(owner, '/plans/today/start-access', start)).allowed, true);
  });
  await nullOutput(owner);

  let pending;
  await check('replacement preview before hold', async () => { pending = await preview(owner); });
  const baseline = await planState(owner);
  const lift = upcomingLift(baseline.plans[0], today);
  const endpoints = (code, label) => checkRestrictionEndpoints(check,
    (url, body) => request(owner, url, body), lift, code, label);
  await endpoints(null);
  const { injury } = await api(owner, '/injury', { date: today, body_part: 'neck', pain_level: 9 }, 201);
  assert.deepEqual([injury.user_id, injury.body_part, injury.pain_level, injury.cleared], [owner.id, 'neck', 9, 0]);
  await check('new severe hold between preview and acceptance preserves plan and explains rejection', async () => {
    assert.ok(pending, 'no replacement preview');
    const result = await applyRequest(owner, pending);
    assert.deepEqual(await planState(owner), baseline);
    assert.equal(result.status, 409);
    assert.match(result.body.error, holdCopy, 'generic stale-input message does not explain the hold: ' + result.body.error);
  });

  // There is no edit-severity endpoint. Keep the same report ID, date and clearance, and
  // increment the real planning-input revision. Do not accumulate three open injuries.
  for (const level of [3, 6, 9]) {
    const updated = await db.withPlanningInputMutation(owner.id, tx => tx.run(
      'UPDATE injury_logs SET pain_level=? WHERE id=? AND user_id=? AND cleared=0', [level, injury.id, owner.id]));
    assert.equal(updated.changes, 1);
    const code = level === 9 ? 'INJURY_HOLD' : 'ACTIVE_INJURY';
    await endpoints(code, code + ' pain=' + level);
    await check('retained neck level ' + level, () =>
      inspectRestriction(owner, ids, activityId, { ...injury, pain_level: level }, start));
    await check('neck ' + level + ' still uses the original prescription and progress', async () =>
      assert.deepEqual(await planState(owner), baseline));
  }

  await check('preferring today never overrides the active hold', async () => {
    const weekdays = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const day = new Date(today).getUTCDay();
    const preferred = [0, 2, 4].map(offset => weekdays[(day + offset) % 7]);
    const saved = await api(owner, '/auth/me/profile', { preferred_workout_days: preferred }, 200, 'PUT');
    assert.deepEqual(JSON.parse(saved.user.preferred_workout_days).sort(), preferred.sort());
    assert.deepEqual((await api(owner, '/injury/active')).injuries, [injury]);
    assert.match((await api(owner, '/coach/adjust-today', {})).skip_reason, holdCopy);
    await blocked(owner, start, 'preferred training day');
    // The profile route may mark progress.planReviewRequired. It cannot rewrite the prescription.
    assert.deepEqual((await planState(owner)).plans, baseline.plans);
    await readPlan(owner, ids);
  });
  await check('restriction outage and recovery', () => unavailable(owner, start, injury, endpoints));
}

// J08 has its own owners. Do not rely on a successful planner run to test erasure.
async function deletionFixture(id) {
  const owner = await seed(id, true);
  await consent(owner);
  await api(owner, '/checkin', checkin);
  await api(owner, '/runs', { ...run, plan_session_id: null }, 201);
  const plan = JSON.stringify({ schemaVersion: 2, weeks: [{ week: 1, startDate: today, days: [
    { date: today, sessions: [{ id: id + '_session', kind: 'run', type: 'easy', distance_miles: 2 }] },
  ] }] });
  await db.dbRun('INSERT INTO training_plans (id,user_id,week_start,plan_json,plan_data) VALUES (?,?,?,?,?)',
    [id + '_plan', id, today, plan, plan]);
  await db.dbRun('INSERT INTO user_plans (id,user_id,plan_id,started_at,plan_version) VALUES (?,?,?,?,1)',
    [id + '_assignment', id, id + '_plan', today]);
  for (const [key, customer, sub] of [['both', owner.customer, owner.subscription],
    ['customer', owner.customer, null], ['subscription', null, owner.subscription]]) {
    await db.dbRun('INSERT INTO billing_webhook_events (event_id,event_type,effective_at,' +
      'stripe_customer_id,stripe_subscription_id,outcome) VALUES (?,?,?,?,?,?)',
    ['evt_' + key + '_' + id, 'invoice.paid', 1750000000, customer, sub, 'applied']);
  }
  return owner;
}

async function snapshot(owner) {
  const rows = {};
  for (const table of ['users', 'user_consents', 'runs', 'personal_records', 'ai_usage',
    'training_plans', 'user_plans', 'daily_checkins', 'billing_webhook_events']) {
    // Query by the original event IDs too. Nulling or reassigning both identifiers is not deletion.
    const billing = table === 'billing_webhook_events';
    const where = billing ? 'stripe_customer_id=? OR stripe_subscription_id=? OR event_id=ANY(?::text[])'
      : table === 'users' ? 'id=?' : 'user_id=?';
    const params = billing ? [owner.customer, owner.subscription,
      ['both', 'customer', 'subscription'].map(k => 'evt_' + k + '_' + owner.id)] : [owner.id];
    rows[table] = await db.dbAll('SELECT xmin::text AS row_version,* FROM ' + table +
      ' WHERE ' + where + ' ORDER BY ' + (billing ? 'event_id' : 'id'), params);
  }
  return rows;
}

async function deletion() {
  const a = await deletionFixture('j08_a');
  const b = await deletionFixture('j08_b');
  // These tables are initialized by the actual provider routers, outside initDb.
  // Local status queries only, with zero credentials, tokens or provider connections.
  for (const provider of ['oura', 'whoop', 'strava']) {
    assert.equal((await api(b, '/' + provider + '/status')).connected, false);
  }
  const beforeA = await snapshot(a);
  const beforeB = await snapshot(b);
  for (const before of [beforeA, beforeB]) {
    for (const table of ['users', 'training_plans', 'user_plans', 'daily_checkins', 'runs', 'user_consents']) {
      assert.equal(before[table].length, 1, table);
    }
    assert.equal(before.billing_webhook_events.length, 3);
  }
  const erase = () => request(a, '/auth/account', { confirm: 'DELETE', password }, 'DELETE');
  // Throw immediately before the final user DELETE, after actual dependent writes.
  // Verify the unique exception in PG's log so an unrelated 500 cannot pass rollback.
  await db.pool.query("CREATE FUNCTION page4_interrupt() RETURNS trigger LANGUAGE plpgsql AS $$ " +
    "BEGIN IF OLD.id='j08_a' AND NOT EXISTS (SELECT 1 FROM runs WHERE user_id=OLD.id) " +
    "AND NOT EXISTS (SELECT 1 FROM training_plans WHERE user_id=OLD.id) THEN " +
    "RAISE EXCEPTION 'page4_forced_after_dependents'; END IF; RETURN OLD; END; $$; " +
    "CREATE TRIGGER page4_failure BEFORE DELETE ON users FOR EACH ROW EXECUTE FUNCTION page4_interrupt()");
  try {
    const offset = fs.statSync(workerData.log).size;
    const interrupted = await erase();
    await check('J08 forced failure reached transactional delete', () => {
      assert.equal(interrupted.status, 500);
      assert.match(fs.readFileSync(workerData.log).subarray(offset).toString(), /page4_forced_after_dependents/);
    });
    await check('J08 A full rollback', async () => assert.deepEqual(await snapshot(a), beforeA));
    await check('J08 B untouched by rollback', async () => assert.deepEqual(await snapshot(b), beforeB));
  } finally {
    await db.pool.query('DROP TRIGGER page4_failure ON users; DROP FUNCTION page4_interrupt()');
  }
  const deleted = await erase();
  await check('J08 successful deletion and revoked owner token', async () => {
    assert.equal(deleted.status, 200);
    assert.equal(deleted.body.ok, true);
    await api(a, '/auth/me', undefined, 401);
  });
  const after = await snapshot(a);
  for (const [table, rows] of Object.entries(after)) {
    await check('J08 A erased ' + table, () => assert.equal(rows.length, 0, table + ' remaining: ' + rows.length));
  }
  await check('J08 B unchanged after success, including every webhook', async () => {
    assert.deepEqual(await snapshot(b), beforeB);
    assert.equal((await api(b, '/auth/me')).user.id, b.id);
  });
}

// Source checks are scoped to the deletion UI. Playwright also exercises the rendered
// confirmation and verifies actual browser storage before failure and after success.
async function deletionContracts() {
  const coverage = require('../src/lib/accountDataCoverage');
  const table = 'billing_webhook_events';
  await check('LOW-2 coverage enumerates deletion for indirect billing owners', () => {
    const queries = [...coverage.ACCOUNT_SOCIAL_DELETE_QUERIES, ...coverage.ACCOUNT_DELETE_QUERIES];
    assert.ok(queries.some(([sql]) => /\bDELETE\s+FROM\s+billing_webhook_events\b/i.test(sql)),
      'missing billing_webhook_events in account deletion queries');
  });
  await check('LOW-2 webhook records have an explicit export or exclusion policy', () => {
    assert.ok(coverage.ACCOUNT_EXPORT_TABLES.some(item => item.table === table)
      || coverage.ACCOUNT_SECRET_TABLES.includes(table), 'billing_webhook_events absent from account coverage');
  });
  const read = file => fs.readFileSync(path.resolve(__dirname, '../../frontend', file), 'utf8');
  const settings = read('src/pages/Settings.jsx');
  const privacy = read('src/pages/Privacy.jsx');
  const success = settings.split("await api.delete('/auth/account'")[1]?.split('catch')[0] || '';
  // Follow directly imported cleanup helpers too. This smoke checks wiring, not timing.
  let cleanup = success;
  for (const [, names, file] of settings.matchAll(/import (.+?) from ['"](\.\.\/lib\/[^'"]+)['"]/g)) {
    if (!names.match(/\w+/g)?.some(name => success.includes(name + '('))) continue;
    cleanup += read('src/pages/' + file + (file.endsWith('.js') ? '' : '.js'));
  }
  for (const area of ['localStorage', 'sessionStorage']) {
    await check('J08 deletion clears ' + area, () => assert.match(cleanup, new RegExp(area + '\\s*\\.\\s*clear\\(')));
  }
  await check('J08 CacheStorage including service-worker API and shell caches', () => {
    const sw = read('public/sw.js');
    assert.ok(/caches\.keys\(/.test(cleanup) && /caches\.delete\(/.test(cleanup)
      || /postMessage\(/.test(cleanup) && /(?:CLEAR|PURGE).*CACHE/i.test(sw),
    'successful account deletion never purges service-worker caches');
  });
  for (const [where, section] of [
    ['Settings', settings.split('>Delete Account</span>')[1]?.split('</section>')[0]],
    ['Privacy', privacy.split('>Data deletion</h2>')[1]?.split('</section>')[0]],
  ]) {
    const copy = (section || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    await check('J08 ' + where + ' external provider copies', () => {
      for (const provider of [/Strava/i, /Garmin/i, /Oura/i, /Whoop/i]) assert.match(copy, provider);
      assert.match(copy, /remain|retain|separate|not delete|disconnect|revoke/i);
    });
    await check('J08 ' + where + ' subscription consequences', () => {
      for (const phrase of [/Stripe/i, /App Store/i, /subscription/i, /cancel|manage/i]) assert.match(copy, phrase);
    });
    await check('J08 ' + where + ' database backup retention', () => {
      assert.match(copy, /backups?/i);
      assert.match(copy, /retention|retain|remain|expire|rotat|purge|days/i);
    });
  }
}

async function runGroup() {
  const { mode, dir } = workerData;
  const socket = path.join(dir, 'http.sock');
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const target = typeof options === 'string' ? options : options?.path;
    assert.ok(target === socket || target === path.join(dir, '.s.PGSQL.5432'), 'Only Page 4 sockets allowed');
    return connect.apply(this, args);
  };
  db = require('../src/db');
  const postgres = require('../src/db/postgres');
  let server;
  try {
    await verifyPool(db.pool, dir);
    await verifyPool(postgres.initPool(), dir);
    console.log(mode, 'PostgreSQL 17 verified, both pools use disposable Unix socket only');
    if (mode === 'free') {
      await db.initDb();
      await require('../src/db/migrate').runAlwaysMigrations();
    }
    // Stub only the model boundary, before route destructuring. No provider keys or Stripe SDK.
    const ai = require('../src/services/ai');
    ai.generateRunBrief = async () => ({});
    for (const name of ['generateRunFeedback', 'generateWeeklyInsight', 'generateLiftPlan',
      'generateWorkoutRecommendation', 'generateBodyPartWorkout', 'generateRecoveryAdjustment']) {
      ai[name] = async () => { modelCalls.push(name); return null; };
    }
    const express = require('express');
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    const routes = mode === 'j08' ? ['strava', 'whoop', 'oura'] : ['plans', 'workouts', 'injury', 'coach', 'ai', 'recap', 'recovery'];
    for (const name of ['auth', 'consent', 'runs', 'checkin', ...routes]) {
      app.use('/api/' + name, require('../src/routes/' + name));
    }
    server = app.listen(socket);
    await once(server, 'listening');
    if (mode === 'j08') {
      await check('J08 owner isolation and transactional erasure', deletion);
      await check('J08 client and LOW-2 coverage', deletionContracts);
    } else {
      await loadConsumers();
      await check('J01+J03 ' + mode, () => journey(mode));
    }
    if (failed) {
      console.error(mode, failed, 'failed checks');
      process.exitCode = 1;
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await Promise.all([db.pool.end(), postgres.close()]);
  }
}

(isMainThread ? main() : runGroup()).catch(err => {
  console.error('FAIL Page 4:', err.stack);
  process.exitCode = 1;
});
