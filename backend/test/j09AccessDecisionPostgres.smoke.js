#!/usr/bin/env node
'use strict';

// J09 red suite. Run directly with Node. All configuration belongs to isolated
// workers, never the invoking shell, .env files, or a configured Stripe account.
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

const role = 'forge_j09';
const pgEnv = { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' };
const past = '2001-01-01T00:00:00.000Z';
const future = '2099-01-01T00:00:00.000Z';
const periodEnd = Date.parse(future) / 1000;
const nativePath = '/api/stripe/create-subscription';
const webPath = '/api/payments/create-subscription-session';
const fakePrice = 'price_j09_fixture_only';
let failed = 0;

// Collect independent failures, including later steps in the same replay.
async function check(label, fn) {
  const previousFailures = failed;
  try {
    await fn();
    if (failed === previousFailures) console.log('PASS', label);
  } catch (err) {
    failed++;
    console.error('FAIL', label, err.message);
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'forge-j09-'));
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
      throw new Error(`PostgreSQL setup failed before J09 assertions:\n${details.trim()}`);
    }

    // Start with exactly 23 free users. Reopen the same DB with beta disabled.
    // Only the native interruption fixture has a synthetic catalog entry.
    for (const mode of ['beta', 'standard', 'native']) {
      const worker = new Worker(__filename, {
        workerData: { mode, dir, log },
        env: {
          ...pgEnv, NODE_ENV: 'test', JWT_SECRET: randomBytes(48).toString('hex'),
          DATABASE_URL: `postgresql://${role}@localhost:5432/postgres?host=${encodeURIComponent(dir)}`,
          FORGE_BETA_ACCESS: String(mode === 'beta'),
          STRIPE_WEBHOOK_SECRET: 'whsec_j09_local_only', STRIPE_SECRET_KEY: 'stub-only',
          ...(mode === 'native' ? { STRIPE_MONTHLY_PRICE_ID: fakePrice } : {}),
        },
      });
      const [code] = await once(worker, 'exit');
      if (code !== 0) failed++;
    }
    if (failed) throw new Error(`${failed} J09 test group(s) failed`);
    console.log('J09 PostgreSQL smoke OK');
  } finally {
    const pidFile = path.join(data, 'postmaster.pid');
    if (fs.existsSync(pidFile)) ctl('-m', 'fast', 'stop');
    assert.ok(!fs.existsSync(pidFile), 'PostgreSQL did not stop');
    fs.rmSync(dir, { recursive: true, force: true });
    console.log('Disposable PostgreSQL directory removed');
  }
}

function request(url, owner, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request({
      socketPath: path.join(workerData.dir, 'http.sock'), path: url, agent: false,
      method: payload ? 'POST' : 'GET',
      headers: {
        ...(owner && { authorization: `Bearer ${owner.token}` }),
        ...(payload && { 'content-type': 'application/json' }), ...headers,
      },
    }, res => {
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', chunk => { raw += chunk; });
      res.on('error', reject);
      res.on('end', () => {
        try { resolve({ status: res.statusCode, body: raw ? JSON.parse(raw) : null }); }
        catch { reject(new Error(`${url} returned HTTP ${res.statusCode} without JSON`)); }
      });
    });
    req.on('error', reject);
    req.setTimeout(10000, () => req.destroy(new Error(`Timeout requesting ${url}`)));
    req.end(payload);
  });
}

async function seed(db, id, status = 'free', pro = 0, ends = null) {
  const customer = `cus_${id}`;
  const sub = ['free', 'comp'].includes(status) ? null : `sub_${id}`;
  await db.dbRun(`INSERT INTO users (id, name, email, password_hash, stripe_customer_id,
    stripe_subscription_id, subscription_status, is_pro, subscription_ends_at)
    VALUES (?, ?, ?, 'fixture', ?, ?, ?, ?, ?)`,
  [id, id, `${id}@example.invalid`, customer, sub, status, pro, ends]);
  const token = require('jsonwebtoken').sign({ id }, process.env.JWT_SECRET, { expiresIn: '5m' });
  return { id, customer, sub, token };
}

async function profile(owner) {
  const { status, body } = await request('/api/auth/me', owner);
  assert.equal(status, 200);
  assert.equal(body.user.id, owner.id);
  return body.user;
}

function accessFields({ effectivePremiumAccess, accessSource, isPaid, paidTier }) {
  return { effectivePremiumAccess, accessSource, isPaid, paidTier };
}

async function betaCohort(db) {
  const cohort = [];
  for (let i = 1; i <= 23; i++) cohort.push(await seed(db, `beta_${i}`));
  const users = [];
  for (const owner of cohort) users.push(await profile(owner));
  await check('A beta retains premium for all 23, zero persisted sales', async () => {
    assert.equal(users.filter(u => u.entitlement.effectivePremiumAccess === true).length, 23);
    assert.deepEqual(await db.dbGet(`SELECT count(*) AS total,
      count(*) FILTER (WHERE is_pro <> 0 OR subscription_status <> 'free'
        OR stripe_subscription_id IS NOT NULL) AS sales FROM users`), { total: 23, sales: 0 });
  });
  await check('A beta never counts as paid (23/23 explicit decisions)', () => {
    const expected = { effectivePremiumAccess: true, accessSource: 'beta', isPaid: false, paidTier: null };
    const wrong = users.filter(u => {
      const decision = accessFields(u.entitlement);
      return Object.keys(expected).some(k => decision[k] !== expected[k]);
    });
    assert.equal(wrong.length, 0, `${wrong.length}/23 inconsistent, first: ${JSON.stringify(wrong[0]?.entitlement)}`);
  });
  await check('A beta flag is separate from paid status', () => {
    assert.equal(users.filter(u => u.entitlement.betaEnabled === true).length, 23);
  });
  const { entitlementPresentation } = await import('../../frontend/src/lib/entitlementPresentation.js');
  await check('A beta UI after reload', async () => {
    assert.equal(entitlementPresentation((await profile(cohort[0])).entitlement).kind, 'beta');
  });
  await check('B delayed and duplicate invoices cannot turn beta access into a sale', async () => {
    const owner = cohort[0];
    await deliver('payments', event(owner, deleted, 30, 'sub_beta_ended'));
    const old = event(owner, paid, 10, 'sub_beta_ended');
    await deliver('stripe', old);
    await deliver('payments', old);
    assert.deepEqual(accessFields((await profile(owner)).entitlement), {
      effectivePremiumAccess: true, accessSource: 'beta', isPaid: false, paidTier: null,
    });
    assert.equal((await saved(db, owner)).pro, 0);
  });
}

async function accessMatrix(db) {
  const { entitlementPresentation } = await import('../../frontend/src/lib/entitlementPresentation.js');
  for (const [id, status, flag, ends, premium, source] of [
    ['free', 'free', 0, null, false, 'free'],
    ['trial', 'trialing', 1, future, true, 'trial'],
    ['paid', 'active', 1, future, true, 'subscription'],
    ['past_due', 'past_due', 0, future, false, 'free'],
    ['valid_comp', 'comp', 1, future, true, 'comp'],
    ['expired_comp', 'comp', 1, past, false, 'free'],
    ['cancelled', 'cancelled', 0, past, false, 'free'],
  ]) {
    const owner = await seed(db, id, status, flag, ends);
    const paid = id === 'paid';
    await check(`A ${id} /me premium=${premium}, beta off`, async () => {
      const { entitlement } = await profile(owner);
      assert.equal(entitlement.effectivePremiumAccess, premium);
    });
    await check(`A ${id} paid status and source after reload`, async () => {
      const { entitlement } = await profile(owner);
      assert.deepEqual(accessFields(entitlement), {
        effectivePremiumAccess: premium, accessSource: source, isPaid: paid, paidTier: paid ? 'pro' : null,
      });
    });
    // Proposed additions to the existing user.entitlement wire contract.
    await check(`A ${id} beta, comp expiry, allowance, reason and effective time`, async () => {
      const e = (await profile(owner)).entitlement;
      assert.deepEqual({
        betaEnabled: e.betaEnabled, compExpiresAt: e.compExpiresAt,
        allowed: e.usageAllowance?.allowed, reason: !!e.reason?.trim(),
        validTime: typeof e.effectiveAt === 'string' && Number.isFinite(Date.parse(e.effectiveAt)),
      }, {
        betaEnabled: false, compExpiresAt: status === 'comp' ? ends : null,
        allowed: true, reason: true, validTime: true,
      });
    });
    await check(`A ${id} usage and premium gate agree with /me`, async () => {
      const usage = await request('/api/auth/me/ai-usage', owner);
      const gate = await request('/probe/premium', owner);
      assert.equal(usage.status, 200);
      assert.deepEqual([usage.body.effective_premium_access, gate.status], [premium, premium ? 200 : 402]);
      assert.deepEqual(accessFields(usage.body.entitlement), accessFields((await profile(owner)).entitlement));
    });
    await check(`A ${id} Upgrade presentation on reload`, async () => {
      const ui = entitlementPresentation((await profile(owner)).entitlement);
      assert.equal(ui.kind, source);
    });
  }
}

async function quotaFailure(db, log, calls) {
  const owner = await seed(db, 'quota');
  await db.dbRun('ALTER TABLE ai_usage RENAME TO j09_hidden_usage');
  try {
    const offset = fs.statSync(log).size;
    const result = await request('/probe/metered', owner, {});
    await check('A PostgreSQL rejected the quota SELECT', () => {
      const error = fs.readFileSync(log).subarray(offset).toString();
      assert.match(error, /relation "ai_usage" does not exist/);
      assert.match(error, /STATEMENT:\s*SELECT\b[^;]*\bFROM\s+ai_usage\b/i);
    });
    await check('A unknown quota pauses metered work with HTTP 503 and retry copy', () => {
      assert.deepEqual({ status: result.status, downstreamCalls: calls.length }, { status: 503, downstreamCalls: 0 });
      assert.match(result.body.error || result.body.message, /retry|try again/i);
    });
  } finally {
    await db.dbRun('ALTER TABLE j09_hidden_usage RENAME TO ai_usage');
  }
  await check('A restored quota permits and logs exactly one retry', async () => {
    calls.length = 0;
    assert.equal((await request('/probe/metered', owner, {})).status, 200);
    assert.deepEqual(calls, [owner.id]);
    assert.deepEqual(await db.dbAll('SELECT call_type FROM ai_usage WHERE user_id = ?', [owner.id]),
      [{ call_type: 'j09' }]);
  });
}

// Event time is distinct from the (current) signature timestamp. Identical
// replays reuse the same event object, including event.id, on both endpoints.
const created = 'customer.subscription.created';
const deleted = 'customer.subscription.deleted';
const paid = 'invoice.paid';
const failure = 'invoice.payment_failed';
const refunded = 'charge.refunded';
function event(owner, type, step, sub = owner.sub, status = 'active') {
  const time = 1750000000 + step;
  const common = { customer: owner.customer, metadata: { user_id: owner.id } };
  let object;
  if (type === created || type === deleted) {
    object = { ...common, object: 'subscription', id: sub, created: time, current_period_end: periodEnd,
      status: type === deleted ? 'canceled' : status, ended_at: type === deleted ? time : null };
  } else if (type === refunded) {
    object = { ...common, object: 'charge', id: `ch_${owner.id}`, invoice: `in_${sub}`, refunded: true,
      currency: 'usd', amount: 100, amount_refunded: 100 };
  } else {
    object = { ...common, object: 'invoice', id: `in_${sub}`, subscription: sub,
      status: type === paid ? 'paid' : 'open', paid: type === paid, period_end: periodEnd };
  }
  return { object: 'event', id: `evt_${owner.id}_${step}`, type, created: time, livemode: false, data: { object } };
}

async function deliver(route, payload, invalid = false) {
  const signature = require('stripe').webhooks.generateTestHeaderString({
    payload: JSON.stringify(payload),
    secret: invalid ? 'whsec_wrong' : process.env.STRIPE_WEBHOOK_SECRET,
  });
  const response = await request(`/api/${route}/webhook`, null, payload, { 'stripe-signature': signature });
  assert.equal(response.status, invalid ? 400 : 200, `${route} ${payload.type} HTTP ${response.status}`);
  return response.body;
}

function saved(db, owner) {
  // xmin exposes a second UPDATE even when it writes identical values.
  return db.dbGet(`SELECT xmin::text AS revision, subscription_status AS status, is_pro AS pro,
    stripe_subscription_id AS sub, subscription_ends_at AS ends FROM users WHERE id = ?`, [owner.id]);
}

async function verifyState(db, owner, label, status, premium, sub = owner.sub) {
  await check(`B ${label} saved + /me reload`, async () => {
    const row = await saved(db, owner);
    const user = await profile(owner);
    const again = await profile(owner);
    const expected = {
      status, pro: Number(premium), sub, apiStatus: status,
      premium, reloaded: premium,
    };
    assert.deepEqual({
      status: row.status, pro: row.pro, sub: row.sub, apiStatus: user.subscription_status,
      premium: user.entitlement.effectivePremiumAccess, reloaded: again.entitlement.effectivePremiumAccess,
    }, expected);
  });
  await check(`B ${label} paid decision and Upgrade presentation`, async () => {
    const { entitlementPresentation } = await import('../../frontend/src/lib/entitlementPresentation.js');
    const { entitlement } = await profile(owner);
    const kind = premium ? 'subscription' : 'free';
    assert.deepEqual([entitlement.isPaid, entitlement.paidTier, entitlementPresentation(entitlement).kind],
      [premium, premium ? 'pro' : null, kind]);
  });
}

async function failedInvoices(db) {
  const states = [];
  for (const route of ['stripe', 'payments']) {
    const owner = await seed(db, `failed_${route}`, 'active', 1, future);
    const invoice = event(owner, failure, 10);
    await check(`B ${route} rejects bad signature without mutation`, async () => {
      const before = await saved(db, owner);
      await deliver(route, invoice, true);
      assert.deepEqual(await saved(db, owner), before);
    });
    await deliver(route, invoice);
    await verifyState(db, owner, `${route} invoice.payment_failed`, 'past_due', false);
    const { status, pro, ends, sub } = await saved(db, owner);
    states.push({ status, pro, ends, identityPreserved: sub === owner.sub,
      ...accessFields((await profile(owner)).entitlement) });
  }
  assert.deepEqual(states[0], states[1], 'stripe and payments must converge for invoice.payment_failed');
}

async function duplicates(db, route, other) {
  const owner = await seed(db, `duplicate_${route}`);
  const first = event(owner, created, 1, `sub_${owner.id}`);
  await deliver(route, first);
  const applied = await saved(db, owner);
  await check(`B ${route} first delivery activated subscription`, () => {
    assert.equal(applied.sub, first.data.object.id);
    assert.equal(applied.pro, 1);
  });
  for (const target of [route, other]) {
    await check(`B ${route} -> ${target} duplicate event.id acknowledged without rewriting user`, async () => {
      await deliver(target, first);
      assert.deepEqual(await saved(db, owner), applied);
    });
  }
}

async function terminalReplay(db, route, other) {
  const owner = await seed(db, `ended_${route}`, 'active', 1, future);
  await deliver(route, event(owner, deleted, 30));
  await verifyState(db, owner, `${route} deletion retains terminal identity`, 'cancelled', false);
  // Both stale event time and newer notification time for the same ended ID.
  for (const step of [20, 40]) {
    await deliver(route, event(owner, paid, step));
    await verifyState(db, owner, `${route} delayed invoice.paid t=${step} after delete t=30`, 'cancelled', false);
  }
  const next = `sub_new_${owner.id}`;
  await deliver(other, event(owner, created, 50, next));
  await verifyState(db, owner, `${other} distinct subscription after cancellation`, 'active', true, next);
  await deliver(route, event(owner, failure, 60));
  await verifyState(db, owner, `${route} old ID cannot displace new subscription`, 'active', true, next);
}

async function reversed(db, route, other) {
  const owner = await seed(db, `reversed_${route}`, 'past_due', 0, future);
  await deliver(route, event(owner, paid, 20));
  await verifyState(db, owner, `${route} current paid invoice`, 'active', true);
  await deliver(other, event(owner, failure, 10));
  await verifyState(db, owner, `${other} earlier failure delivered after payment`, 'active', true);
  await deliver(other, event(owner, failure, 40));
  await deliver(route, event(owner, paid, 30));
  await verifyState(db, owner, `${route} earlier payment delivered after failure`, 'past_due', false);
}

// Look for a durable, event-specific outcome without prescribing a migration
// name. PostgreSQL quotes the identifiers. Never infer refund policy from access.
async function assertRefundRecorded(db, refund) {
  const tables = await db.dbAll(`SELECT quote_ident(tablename) AS name FROM pg_tables
    WHERE schemaname = 'public' AND tablename ~ '(refund|stripe|billing|payment|event|receipt|webhook|subscription)'`);
  let records = 0;
  for (const { name } of tables) {
    const { n } = await db.dbGet(`SELECT count(*) AS n FROM public.${name} AS r
      WHERE strpos(to_jsonb(r)::text, ?) > 0 AND strpos(to_jsonb(r)::text, ?) > 0`,
    [JSON.stringify(refund.id), JSON.stringify('pending_bryan_policy')]);
    records += n;
  }
  assert.equal(records, 1, `charge.refunded expected one pending_bryan_policy outcome, got ${records}`);
}

async function refundRecord(db, route, other) {
  const owner = await seed(db, `refund_${route}`, 'active', 1, future);
  await deliver(route, event(owner, paid, 1));
  const refund = event(owner, refunded, 2);
  await deliver(route, refund);
  await check(`B ${route} first refund delivery`, () => assertRefundRecorded(db, refund));
  await deliver(other, refund);
  await check(`B ${route} -> ${other} refund duplicate`, () => assertRefundRecorded(db, refund));
}

async function webhooks(db) {
  await check('B failed invoice convergence', () => failedInvoices(db));
  await check('B expired comp stays non-premium through stale invoice replays', async () => {
    const owner = await seed(db, 'comp_replay', 'comp', 1, past);
    await deliver('stripe', event(owner, deleted, 30, 'sub_comp_ended'));
    const old = event(owner, paid, 10, 'sub_comp_ended');
    await deliver('payments', old);
    await deliver('stripe', old);
    assert.equal((await profile(owner)).entitlement.effectivePremiumAccess, false);
  });
  for (const [route, other] of [['stripe', 'payments'], ['payments', 'stripe']]) {
    await check(`B ${route} duplicate deliveries`, () => duplicates(db, route, other));
    await check(`B ${route} cancellation and replacement`, () => terminalReplay(db, route, other));
    await check(`B ${route} reversed events`, () => reversed(db, route, other));
    await check(`B ${route} refund outcome pending Bryan's policy`, () => refundRecord(db, route, other));
    await check(`B ${route} trial is premium without a paid sale`, async () => {
      const owner = await seed(db, `trial_${route}`);
      await deliver(route, event(owner, created, 10, `sub_${owner.id}`, 'trialing'));
      const user = await profile(owner);
      assert.deepEqual([user.subscription_status, user.entitlement.effectivePremiumAccess, user.entitlement.isPaid],
        ['trialing', true, false]);
    });
  }
}

// Retain the SDK's real local signing/verification helpers only. No Stripe
// transport is constructed. The first creation succeeds without a usable
// payment intent. On retry the existing object is ready for initialization.
function installStripeFixture() {
  const { webhooks } = require('stripe');
  const fixture = { creates: [], reads: [], writes: [], ready: false };
  function pending(sub) {
    return { ...sub, latest_invoice: { payment_intent: fixture.ready ? { client_secret: 'pi_local' } : null } };
  }
  const client = {
    webhooks,
    prices: {
      retrieve: async id => {
        assert.equal(id, fakePrice);
        return { id, active: true, currency: 'usd', unit_amount: 100, recurring: { interval: 'month' } };
      },
    },
    ephemeralKeys: { create: async () => ({ secret: 'ephemeral_local' }) },
    subscriptions: {
      create: async params => {
        fixture.writes.push('subscriptions.create');
        const sub = { ...params, id: `sub_pending_${fixture.creates.length + 1}`, status: 'incomplete' };
        fixture.creates.push(sub);
        return pending(sub);
      },
      retrieve: async id => {
        fixture.reads.push(id);
        const sub = fixture.creates.find(s => s.id === id);
        assert.ok(sub, 'retrieved an unknown subscription');
        return pending(sub);
      },
      list: async ({ customer }) => {
        const data = fixture.creates.filter(s => s.customer === customer).map(pending);
        fixture.reads.push(...data.map(s => s.id));
        return { data, has_more: false };
      },
    },
    checkout: { sessions: { create: async () => { fixture.writes.push('checkout'); throw new Error('checkout blocked'); } } },
    customers: { create: async () => { fixture.writes.push('customer'); throw new Error('customer creation blocked'); } },
  };
  function LocalStripe() { return client; }
  LocalStripe.webhooks = webhooks;
  require.cache[require.resolve('stripe')].exports = LocalStripe;
  return fixture;
}

async function interruptedNative(db, fixture) {
  const owner = await seed(db, 'native');
  const params = { plan: 'monthly', usePaymentSheet: true };
  const first = await request(nativePath, owner, params);
  await check('B interrupted after exactly one successful provider creation', async () => {
    assert.equal(fixture.creates.length, 1);
    assert.equal(fixture.creates[0].customer, owner.customer);
    assert.equal(fixture.creates[0].items[0].price, fakePrice);
    assert.ok(first.status >= 400 && !first.body.paymentSheet);
    assert.equal((await profile(owner)).entitlement.effectivePremiumAccess, false);
  });
  fixture.ready = true;
  fixture.reads.length = 0;
  const retry = await request(nativePath, owner, params);
  await check('B native retry reconciles pending ID without a second creation', async () => {
    const original = 'sub_pending_1';
    assert.deepEqual({
      http: retry.status, creations: fixture.creates.length, reconciled: fixture.reads.includes(original),
      sheet: retry.body.paymentSheet?.subscriptionId, saved: (await saved(db, owner)).sub,
      secret: retry.body.paymentSheet?.paymentIntentClientSecret,
    }, { http: 200, creations: 1, reconciled: true, sheet: original, saved: original, secret: 'pi_local' });
    assert.equal((await profile(owner)).entitlement.effectivePremiumAccess, false);
  });
}

const priceClaim = /\$(?:59|99)\.99\b|\b(?:5999|9999)\b/;
const trialClaim = /trial_period_days\s*:\s*\d+|\b\d+[ -]day (?:free )?trial\b/i;
async function unavailable(db, fixture) {
  const owner = await seed(db, 'unavailable');
  const before = await saved(db, owner);
  const pricing = await request('/api/stripe/pricing');
  await check('C no prices configured, empty verified catalog', () => {
    assert.equal(pricing.status, 200);
    const { purchasesAvailable, offers } = pricing.body;
    assert.deepEqual({ purchasesAvailable, offers }, { purchasesAvailable: false, offers: [] });
    assert.deepEqual(pricing.body.plans ?? [], []);
  });
  await check('C unavailable catalog advertises no price, trial or unlimited access', () => {
    const json = JSON.stringify(pricing.body);
    assert.doesNotMatch(json, priceClaim);
    assert.doesNotMatch(json, /\bunlimited\b|\$\d+\.\d{2}/i);
    assert.doesNotMatch(json, trialClaim);
  });
  for (const [url, params] of [
    [nativePath, { plan: 'monthly', usePaymentSheet: true }],
    [nativePath, { plan: 'annual' }],
    [webPath, {}],
  ]) {
    await check(`C ${url} ${params.plan || 'session'} purchases unavailable`, async () => {
      const { status, body } = await request(url, owner, params);
      assert.deepEqual({ status, code: body.code }, { status: 503, code: 'PURCHASES_UNAVAILABLE' });
      assert.match(body.error || body.message, /purchases (?:are )?unavailable/i);
    });
  }
  await check('C unavailable creation leaves provider and saved state untouched', async () => {
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(await saved(db, owner), before);
  });
  for (const file of ['backend/src/middleware/aiLimit.js', 'backend/src/routes/stripe.js', 'frontend/src/pages/Upgrade.jsx']) {
    const source = fs.readFileSync(path.resolve(__dirname, '../..', file), 'utf8')
      .replace(/^\s*\/\/.*$/gm, '');
    for (const [label, pattern] of [['hardcoded annual price', priceClaim], ['unlimited claim', /\bunlimited\b/i],
      ['hardcoded trial', trialClaim]]) {
      await check(`C ${file} no ${label}`, () => {
        const matches = source.split('\n').filter(line => pattern.test(line)).map(line => line.trim());
        assert.deepEqual(matches, []);
      });
    }
  }
}

async function runGroup() {
  const { mode, dir, log } = workerData;
  const socket = path.join(dir, 'http.sock');
  // A missed stub must fail locally, even if a dependency tries to open TCP.
  const connect = net.Socket.prototype.connect;
  net.Socket.prototype.connect = function (...args) {
    const options = Array.isArray(args[0]) ? args[0][0] : args[0];
    const target = typeof options === 'string' ? options : options?.path;
    assert.ok(target === socket || target === path.join(dir, '.s.PGSQL.5432'), 'Only J09 sockets allowed');
    return connect.apply(this, args);
  };
  const fixture = installStripeFixture();
  const db = require('../src/db');
  const postgres = require('../src/db/postgres');
  let server;
  try {
    await verifyPool(db.pool, dir);
    await verifyPool(postgres.initPool(), dir);
    if (mode === 'beta') {
      console.log('PostgreSQL 17 verified, both pools use disposable Unix socket only');
      await db.initDb();
      await require('../src/db/migrate').runAlwaysMigrations();
    }
    const express = require('express');
    const app = express();
    const auth = require('../src/middleware/auth');
    const { requirePremium } = require('../src/middleware/premiumGate');
    const { checkAiLimit } = require('../src/middleware/aiLimit');
    const calls = [];
    app.use(['/api/stripe/webhook', '/api/payments/webhook'], express.raw({ type: 'application/json' }));
    app.use(express.json());
    app.use('/api/auth', require('../src/routes/auth'));
    app.use('/api/stripe', require('../src/routes/stripe'));
    app.use('/api/payments', require('../src/routes/payments'));
    app.get('/probe/premium', auth, requirePremium('J09'), (req, res) => res.json({ ok: true }));
    app.post('/probe/metered', auth, checkAiLimit('j09'), (req, res) => {
      calls.push(req.user.id);
      res.json({ ok: true });
    });
    server = app.listen(socket);
    await once(server, 'listening');
    if (mode === 'beta') {
      await check('A 23-person beta cohort', () => betaCohort(db));
    } else if (mode === 'native') {
      await check('B interrupted native setup', () => interruptedNative(db, fixture));
    } else {
      await check('A access matrix', () => accessMatrix(db));
      await check('A quota lookup failure', () => quotaFailure(db, log, calls));
      await check('B synthetic signed webhooks', () => webhooks(db));
      await check('C unavailable purchases', () => unavailable(db, fixture));
    }
    if (failed) {
      console.error(`${mode}: ${failed} failed J09 checks`);
      process.exitCode = 1;
    }
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await Promise.all([db.pool.end(), postgres.close()]);
  }
}

(isMainThread ? main() : runGroup()).catch(err => {
  console.error('FAIL J09:', err.stack);
  process.exitCode = 1;
});
