'use strict';

const Stripe = require('stripe');
const { withTransaction } = require('../db');

const CREATED = 'customer.subscription.created';
const UPDATED = 'customer.subscription.updated';
const DELETED = 'customer.subscription.deleted';
const REFUNDS = new Set(['charge.refunded', 'refund.created']);
const INVOICES = new Set(['invoice.paid', 'invoice.payment_succeeded', 'invoice.payment_failed']);
const TERMINAL = new Set(['cancelled', 'canceled', 'incomplete_expired']);
const SUBSCRIPTION_STATUSES = new Set([
  'active', 'trialing', 'past_due', 'unpaid', 'incomplete', 'paused',
]);

const idOf = value => (typeof value === 'string' ? value : value?.id) || null;
const iso = seconds => seconds ? new Date(seconds * 1000).toISOString() : null;

function normalize(event) {
  const { type, data: { object } } = event;
  const lifecycle = [CREATED, UPDATED, DELETED].includes(type);
  if (!lifecycle && !INVOICES.has(type) && !REFUNDS.has(type)) return null;

  const customer = idOf(object.customer);
  const subscription = lifecycle ? object.id :
    idOf(object.subscription ?? object.parent?.subscription_details?.subscription);
  let effective = event.created;
  let status = null;
  let ends = null;
  if (lifecycle) {
    if (type === CREATED) effective = object.created ?? effective;
    if (type === DELETED || TERMINAL.has(object.status)) {
      status = 'cancelled';
      effective = object.ended_at ?? event.created;
      ends = iso(effective);
    } else if (SUBSCRIPTION_STATUSES.has(object.status)) {
      status = object.status;
      ends = iso(object.current_period_end ?? object.items?.data?.[0]?.current_period_end);
    }
  } else if (type === 'invoice.payment_failed') {
    status = 'past_due';
  } else if (INVOICES.has(type)) {
    effective = object.status_transitions?.paid_at ?? effective;
    // A zero-dollar trial invoice isn't evidence of a sale.
    if (object.amount_paid !== 0) {
      status = 'active';
      ends = iso(object.period_end);
    }
  }
  if (!event.id || !Number.isSafeInteger(effective)) throw new Error('Missing Stripe event identity or time');
  return {
    customer, subscription, effective, status, ends, lifecycle,
    userId: lifecycle ? object.metadata?.user_id || null : null,
    outcome: REFUNDS.has(type) ? 'pending_bryan_policy' : 'recorded',
  };
}

// A subscription ID cannot come back to life. For other transitions, compare
// provider times (not delivery/signature times), breaking second-level ties
// in favor of failures and trials. Initial setup can finish in the same
// second it began, so 'incomplete' loses to a confirmed activation.
function latestState(tx, subscription, customer) {
  return tx.get(`SELECT event_id, stripe_subscription_id, status, effective_at, ends_at
    FROM billing_webhook_events
    WHERE stripe_subscription_id = ? AND (stripe_customer_id = ? OR stripe_customer_id IS NULL)
      AND status IS NOT NULL
    ORDER BY (status = 'cancelled') DESC, effective_at DESC,
             CASE status WHEN 'incomplete' THEN 0 WHEN 'active' THEN 1
                         WHEN 'trialing' THEN 2 ELSE 3 END DESC, event_id DESC
    LIMIT 1`, [subscription, customer]);
}

async function lockAccount(tx, { customer, subscription, userId }) {
  // Serialize both endpoints on the same account. Don't assign a subscription
  // across conflicting customer, subscription or metadata identities.
  const matches = await tx.all(`SELECT id, stripe_customer_id, stripe_subscription_id,
      subscription_status, subscription_ends_at FROM users
    WHERE stripe_customer_id = ? OR stripe_subscription_id = ? OR id = ?
    ORDER BY id FOR UPDATE`, [customer, subscription, userId]);
  if (matches.length !== 1) return null;
  const user = matches[0];
  if (user.subscription_status === 'comp' ||
      (customer && user.stripe_customer_id && user.stripe_customer_id !== customer) ||
      (userId && user.id !== userId)) return null;
  return user;
}

async function reconcile(tx, user, event, fact) {
  const { customer, subscription, lifecycle } = fact;
  const current = user.stripe_subscription_id;
  const ended = TERMINAL.has(user.subscription_status);
  const customerId = customer || user.stripe_customer_id;
  // Invoices may arrive before creation. Keep the receipt for reconciliation,
  // but never infer a new subscription from a customer or invoice alone.
  if (current !== subscription) {
    if (!lifecycle || !customerId) return;
    if (current || ended) {
      if (!ended || event.type !== CREATED) return;
      const cutoff = Date.parse(user.subscription_ends_at);
      if (Number.isFinite(cutoff) && fact.effective * 1000 <= cutoff) return;
    }
  } else if (ended && fact.status !== 'cancelled') {
    return;
  }

  let state = await latestState(tx, subscription, customerId);
  if (!state || (current === subscription && state.event_id !== event.id)) return;
  if (state.status === 'cancelled') {
    // A replacement's creation can itself be delivered before the old deletion.
    const replacement = await tx.get(`SELECT stripe_subscription_id FROM billing_webhook_events
      WHERE stripe_customer_id = ? AND event_type = 'customer.subscription.created'
        AND stripe_subscription_id <> ? AND effective_at > ? AND status IS NOT NULL
      ORDER BY effective_at DESC, event_id DESC LIMIT 1`, [customerId, subscription, state.effective_at]);
    if (replacement) state = await latestState(tx, replacement.stripe_subscription_id, customerId);
  }

  const pro = ['active', 'trialing'].includes(state.status) ? 1 : 0;
  const ends = state.ends_at ?? (current === state.stripe_subscription_id ? user.subscription_ends_at : null);
  await tx.run(`UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, ?),
    stripe_subscription_id = ?, subscription_status = ?, subscription_ends_at = ?, is_pro = ?
    WHERE id = ?`, [customerId, state.stripe_subscription_id, state.status, ends, pro, user.id]);
}

async function processBillingEvent(event) {
  const fact = normalize(event);
  if (!fact) return;
  await withTransaction(async tx => {
    const user = fact.status && fact.subscription ? await lockAccount(tx, fact) : null;
    // Only matched facts may participate in later reconciliation. Keep the
    // event ID for deduplication even when the account cannot be established.
    const status = user ? fact.status : null;
    const customer = user ? fact.customer || user.stripe_customer_id : null;
    const subscription = user ? fact.subscription : null;
    // A lifecycle object's ID is itself the subscription ID.
    const objectId = fact.lifecycle ? subscription : event.data.object.id || null;
    // Roll back the claim too if the access write fails, so Stripe can retry.
    const claim = await tx.run(`INSERT INTO billing_webhook_events
      (event_id, event_type, effective_at, stripe_customer_id, stripe_subscription_id,
       object_id, status, ends_at, outcome) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (event_id) DO NOTHING`,
    [event.id, event.type, fact.effective, customer, subscription, objectId, status, fact.ends, fact.outcome]);
    if (claim.changes && user) await reconcile(tx, user, event, fact);
  });
}

async function billingWebhook(req, res) {
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !process.env.STRIPE_SECRET_KEY) {
    return res.status(500).json({ error: 'Stripe webhook is not configured' });
  }
  const signature = req.headers['stripe-signature'];
  if (!signature) return res.status(400).json({ error: 'Missing Stripe signature' });
  let event;
  try {
    event = Stripe.webhooks.constructEvent(req.body, signature, secret);
  } catch {
    return res.status(400).json({ error: 'Webhook signature verification failed' });
  }
  try {
    await processBillingEvent(event);
    return res.json({ received: true });
  } catch (err) {
    console.error('[billing/webhook]', err.message);
    return res.status(500).json({ error: 'Webhook handler failed' });
  }
}

module.exports = { billingWebhook, processBillingEvent };
