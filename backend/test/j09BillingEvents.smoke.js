'use strict';

// Exercise the real receipt SQL and transaction boundaries with in-memory
// SQLite. Signature verification and PostgreSQL locking are host checks.
const assert = require('node:assert/strict');
const { ACCOUNT_DELETE_QUERIES, bindUserId } = require('../src/lib/accountDataCoverage');
const { ensureBillingWebhookEvents } = require('../src/db/migrate');
const fixture = require('./helpers/adaptiveShadowDb').createDb();
const { db, hooks, calls } = fixture;
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: fixture.exports };
const { processBillingEvent: deliver } = require('../src/lib/billingEventProcessor');
const { initializePaymentSheet } = require('../src/routes/stripe')._test;

function seed(id, sub = null, status = 'free', pro = 0) {
  db.prepare(`INSERT INTO users(id, name, email, password_hash, stripe_customer_id,
    stripe_subscription_id, subscription_status, is_pro) VALUES (?, ?, ?, '', ?, ?, ?, ?)`)
    .run(id, id, id + '@example.invalid', 'cus_' + id, sub, status, pro);
}
const saved = id => db.prepare('SELECT * FROM users WHERE id = ?').get(id);
function verify(id, sub, status, pro) {
  const row = saved(id);
  assert.deepEqual([row.stripe_subscription_id, row.subscription_status, row.is_pro], [sub, status, pro]);
}
const writes = () => calls.filter(call => /UPDATE users/.test(call.sql)).length;
let sequence = 0;
function event(user, type, created, sub, extra = {}) {
  const object = type.startsWith('customer.') ? { id: sub, status: 'active' } :
    { id: 'obj_' + sequence, subscription: sub };
  return { type, id: 'evt_' + sequence++, created,
    data: { object: { ...object, customer: { id: 'cus_' + user }, ...extra } } };
}

async function replay() {
  seed('a');
  const send = (type, time, sub = 'sub_a', extra) => deliver(event('a', type, time, sub, extra));
  const first = event('a', 'customer.subscription.created', 10, 'sub_a', { status: 'trialing' });
  await deliver(first);
  const before = writes();
  await deliver(first);
  await send('invoice.paid', 11, 'sub_a', { amount_paid: 0 });
  assert.equal(writes(), before);
  verify('a', 'sub_a', 'trialing', 1);
  await send('customer.subscription.updated', 20, 'sub_a', { status: 'past_due', created: 10 });
  await send('invoice.payment_succeeded', 30, 'sub_a', { status_transitions: { paid_at: 15 } });
  verify('a', 'sub_a', 'past_due', 0);
  await send('invoice.payment_succeeded', 40, null, {
    parent: { subscription_details: { subscription: { id: 'sub_a' } } },
  });
  await send('invoice.payment_failed', 35);
  verify('a', 'sub_a', 'active', 1);
  await send('invoice.payment_failed', 40);
  await send('invoice.paid', 40);
  verify('a', 'sub_a', 'past_due', 0);
  await send('customer.subscription.updated', 45);
  verify('a', 'sub_a', 'active', 1);
  await send('invoice.paid', 60);
  await send('customer.subscription.deleted', 50);
  await send('invoice.payment_succeeded', 70);
  await send('customer.subscription.updated', 80);
  await send('customer.subscription.created', 90, 'sub_old', { created: 5 });
  verify('a', 'sub_a', 'cancelled', 0);
  await send('customer.subscription.created', 100, 'sub_new');
  await send('invoice.payment_failed', 110);
  await send('customer.subscription.deleted', 120);
  verify('a', 'sub_new', 'active', 1);

  const after = writes();
  for (const type of ['charge.refunded', 'refund.created']) {
    const refund = event('a', type, 130, null, { customer: null });
    await deliver(refund);
    await deliver(refund);
    const rows = db.prepare('SELECT outcome FROM billing_webhook_events WHERE event_id = ?').all(refund.id);
    assert.deepEqual(rows.map(r => r.outcome), ['pending_bryan_policy']);
  }
  assert.equal(writes(), after);

  seed('b', 'sub_b', 'active', 1);
  await deliver(event('b', 'customer.subscription.created', 25, 'sub_next'));
  await deliver(event('b', 'customer.subscription.deleted', 20, 'sub_b'));
  verify('b', 'sub_next', 'active', 1);
  await deliver(event('b', 'customer.subscription.updated', 30, 'sub_next', { status: 'canceled' }));
  await deliver(event('b', 'invoice.paid', 35, 'sub_next'));
  verify('b', 'sub_next', 'cancelled', 0);

  seed('c');
  await deliver(event('c', 'invoice.paid', 20, 'sub_c'));
  await deliver(event('c', 'invoice.paid', 21, null));
  verify('c', null, 'free', 0);
  await deliver(event('c', 'invoice.payment_failed', 30, 'sub_c'));
  await deliver(event('c', 'customer.subscription.created', 10, 'sub_c'));
  verify('c', 'sub_c', 'past_due', 0);
  seed('comp', null, 'comp', 1);
  await deliver(event('comp', 'customer.subscription.created', 10, 'sub_comp'));
  verify('comp', null, 'comp', 1);

  seed('conflict', 'sub_conflict', 'active', 1);
  await deliver(event('conflict', 'customer.subscription.created', 50, 'sub_wrong',
    { metadata: { user_id: 'a' } }));
  await deliver(event('conflict', 'customer.subscription.deleted', 40, 'sub_conflict'));
  verify('conflict', 'sub_conflict', 'cancelled', 0);
  verify('a', 'sub_new', 'active', 1);
}

async function rollback() {
  seed('retry', 'sub_retry', 'active', 1);
  const failed = event('retry', 'invoice.payment_failed', 1, 'sub_retry');
  hooks.before = (_, sql) => { if (/UPDATE users/.test(sql)) throw new Error('injected write failure'); };
  await assert.rejects(deliver(failed), /injected write failure/);
  delete hooks.before;
  assert.equal(db.prepare('SELECT 1 FROM billing_webhook_events WHERE event_id = ?').get(failed.id), undefined);
  verify('retry', 'sub_retry', 'active', 1);
  await deliver(failed);
  verify('retry', 'sub_retry', 'past_due', 0);
}

async function native() {
  seed('native');
  let pending;
  let creates = 0;
  let keys = 0;
  const stripe = {
    subscriptions: {
      async create(params, options) {
        creates++;
        assert.ok(options.idempotencyKey);
        pending = { ...params, id: 'sub_pending', status: 'incomplete' };
        return pending;
      },
      async retrieve(id) {
        assert.equal(id, pending.id);
        return { ...pending, latest_invoice: { payment_intent: { client_secret: 'local' } } };
      },
    },
    ephemeralKeys: { async create() {
      verify('native', 'sub_pending', 'incomplete', 0);
      if (++keys === 1) throw new Error('injected initialization interruption');
      return { secret: 'local_key' };
    } },
  };
  const attempt = (priceId = 'fixture') => initializePaymentSheet({
    stripe, user: saved('native'), customerId: 'cus_native', priceId, plan: 'monthly',
  }, {
    code: 200,
    status(code) { this.code = code; return this; },
    json(body) { return { code: this.code, body }; },
  });
  assert.equal((await attempt()).code, 500);
  verify('native', 'sub_pending', 'incomplete', 0);
  assert.equal((await attempt('different')).code, 409);
  await assert.rejects(attempt(), /injected initialization interruption/);
  const retry = await attempt();
  assert.equal(retry.code, 200);
  assert.equal(retry.body.paymentSheet.subscriptionId, pending.id);
  assert.equal(retry.body.paymentSheet.paymentIntentClientSecret, 'local');
  assert.equal(creates, 1);
  verify('native', 'sub_pending', 'incomplete', 0);
  await deliver(event('native', 'customer.subscription.created', 10, pending.id, { status: 'incomplete' }));
  await deliver(event('native', 'customer.subscription.updated', 10, pending.id));
  verify('native', 'sub_pending', 'active', 1);
}

async function lateEventsAfterDeletion() {
  const owner = 'deleted_a';
  seed(owner, 'sub_deleted_a', 'active', 1);
  const { stripe_customer_id: customer, stripe_subscription_id: subscription } = saved(owner);
  const linked = () => db.prepare(`SELECT stripe_customer_id, stripe_subscription_id
    FROM billing_webhook_events WHERE stripe_customer_id = ? OR stripe_subscription_id = ?`)
    .all(customer, subscription);
  const original = event(owner, 'invoice.paid', 100, subscription, { amount_paid: 500 });
  await deliver(original);
  assert.equal(linked().length, 1, 'matched invoice retained before deletion');
  const receipts = db.prepare(`SELECT stripe_customer_id, stripe_subscription_id, object_id
    FROM billing_webhook_events WHERE event_id = ?`);
  assert.deepEqual(receipts.all(original.id).map(row => row.object_id), [original.data.object.id]);
  const other = saved('b');
  const otherReceipts = () => db.prepare(`SELECT * FROM billing_webhook_events
    WHERE stripe_customer_id = ? ORDER BY event_id`).all(other.stripe_customer_id);
  const before = otherReceipts();
  assert.ok(before.length);
  // Exercise J08's real ledger purge while the owner still exists, then commit deletion.
  const [purge, params] = ACCOUNT_DELETE_QUERIES.find(([sql]) => sql.startsWith('DELETE FROM billing_webhook_events'));
  await fixture.exports.withTransaction(async tx => {
    await tx.run(purge, bindUserId(params, owner));
    assert.equal((await tx.run('DELETE FROM users WHERE id = ?', [owner])).changes, 1);
  });
  assert.equal(saved(owner), undefined);
  assert.deepEqual(linked(), []);
  assert.deepEqual(receipts.all(original.id), [], 'the original event must be purged before replay');

  const types = [
    'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
    'invoice.paid', 'invoice.payment_succeeded', 'invoice.payment_failed', 'charge.refunded', 'refund.created',
  ];
  const late = types.map((type, i) => event(owner, type, 110 + i, subscription,
    type === 'invoice.paid' ? { amount_paid: 500 } : {}));
  const deliveries = [...late, original];
  for (const message of deliveries) {
    await deliver(message);
    await deliver(message);
  }
  assert.equal(saved(owner), undefined);
  assert.deepEqual(saved('b'), other);
  assert.deepEqual(otherReceipts(), before);
  assert.deepEqual(linked(), [], 'late and replayed events must not restore deleted billing identifiers');

  // Look up by event ID so a partially minimized row cannot escape the check.
  const retained = {};
  for (const message of deliveries) {
    const rows = receipts.all(message.id);
    assert.equal(rows.length, 1, `${message.type} ${message.id} must be recorded exactly once`);
    const label = message === original ? 'invoice.paid (replay)' : message.type;
    for (const field of ['stripe_customer_id', 'stripe_subscription_id', 'object_id']) {
      if (rows[0][field] !== null) retained[`${label} ${field}`] = rows[0][field];
    }
  }
  assert.deepEqual(retained, {}, 'R3 unmatched receipts must have null customer, subscription and object IDs');
}

async function main() {
  const migrate = () => ensureBillingWebhookEvents(sql => db.exec(sql));
  await migrate();
  await replay();
  await migrate();
  await rollback();
  await native();
  await lateEventsAfterDeletion();
  console.log('J09 BILLING OK (replay, ordering, terminal IDs, refunds, rollback, native retry)');
}

main().catch(err => { console.error(err); process.exitCode = 1; }).finally(() => db.close());
