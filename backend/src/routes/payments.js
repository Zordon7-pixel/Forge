const router = require('express').Router();
const Stripe = require('stripe');
const { dbGet, dbRun } = require('../db');
const auth = require('../middleware/auth');
const { billingWebhook } = require('../lib/billingEventProcessor');
const { betaAccessEnabled } = require('../lib/betaAccess');

function getStripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function normalizePeriodEnd(unixTs) {
  return unixTs ? new Date(unixTs * 1000).toISOString() : null;
}

function isProStatus(status) {
  return status === 'active' || status === 'trialing';
}

// POST /api/payments/create-subscription-session
router.post('/create-subscription-session', auth, async (req, res) => {
  try {
    if (!process.env.STRIPE_PRICE_ID) {
      return res.status(500).json({ error: 'STRIPE_PRICE_ID is not configured' });
    }

    const stripe = getStripeClient();
    const user = await dbGet(
      `SELECT id, email, name, stripe_customer_id, stripe_subscription_id, subscription_status
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    if (isProStatus(user.subscription_status)) {
      return res.status(400).json({ error: 'An active subscription already exists' });
    }

    let customerId = user.stripe_customer_id;
    if (!customerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: { user_id: user.id }
      });
      customerId = customer.id;
      await dbRun('UPDATE users SET stripe_customer_id = ? WHERE id = ?', [customerId, user.id]);
    }

    const appUrl = process.env.APP_URL || process.env.CORS_ORIGIN?.split(',')[0] || 'http://localhost:5173';
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: process.env.STRIPE_PRICE_ID, quantity: 1 }],
      success_url: `${appUrl}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/?checkout=cancel`,
      client_reference_id: user.id,
      subscription_data: {
        metadata: { user_id: user.id }
      }
    });

    res.json({ id: session.id, url: session.url });
  } catch (err) {
    console.error('[payments/create-subscription-session]', err.message);
    res.status(500).json({ error: 'Failed to create subscription session' });
  }
});

// POST /api/payments/webhook
router.post('/webhook', billingWebhook);

// GET /api/payments/status
router.get('/status', auth, async (req, res) => {
  try {
    const user = await dbGet(
      `SELECT subscription_status, subscription_ends_at, stripe_customer_id, stripe_subscription_id
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json({
      subscription_status: user.subscription_status || 'free',
      beta_access: betaAccessEnabled(),
      subscription_ends_at: user.subscription_ends_at || null,
      stripe_customer_id: user.stripe_customer_id || null,
      stripe_subscription_id: user.stripe_subscription_id || null
    });
  } catch (err) {
    console.error('[payments/status]', err.message);
    res.status(500).json({ error: 'Failed to get subscription status' });
  }
});

// POST /api/payments/cancel
router.post('/cancel', auth, async (req, res) => {
  try {
    const user = await dbGet(
      `SELECT stripe_subscription_id, subscription_status FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (!user.stripe_subscription_id || ['canceled', 'cancelled', 'incomplete_expired'].includes(user.subscription_status)) {
      return res.status(400).json({ error: 'No active subscription found' });
    }

    const stripe = getStripeClient();
    const canceled = await stripe.subscriptions.cancel(user.stripe_subscription_id);
    await dbRun(
      `UPDATE users
       SET subscription_status = 'cancelled',
           subscription_ends_at = ?,
           is_pro = 0
       WHERE id = ? AND stripe_subscription_id = ?
         AND subscription_status IS DISTINCT FROM 'comp'`,
      [normalizePeriodEnd(canceled?.ended_at || canceled?.current_period_end), req.user.id, user.stripe_subscription_id]
    );

    res.json({
      ok: true,
      subscription_status: 'cancelled',
      subscription_ends_at: normalizePeriodEnd(canceled?.ended_at || canceled?.current_period_end)
    });
  } catch (err) {
    console.error('[payments/cancel]', err.message);
    res.status(500).json({ error: 'Failed to cancel subscription' });
  }
});

module.exports = router;
