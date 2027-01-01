const router = require('express').Router();
const Stripe = require('stripe');
const { dbGet, dbRun } = require('../db');
const auth = require('../middleware/auth');
const { billingWebhook } = require('../lib/billingEventProcessor');
const { betaAccessEnabled } = require('../lib/betaAccess');

// ── Pricing tiers ────────────────────────────────────────────────────────────
const PRICING = {
  monthly: { amount: 999, display: '$9.99', interval: 'month', label: 'Monthly' },
  annual:  { amount: 5999, display: '$59.99', interval: 'year', label: 'Annual', savings: '50%' },
};

function getStripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) {
    throw new Error('STRIPE_SECRET_KEY is not configured');
  }
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function resolvePriceId(plan) {
  if (plan === 'annual') return process.env.STRIPE_ANNUAL_PRICE_ID || process.env.STRIPE_PRICE_ID;
  return process.env.STRIPE_MONTHLY_PRICE_ID || process.env.STRIPE_PRICE_ID;
}

async function upsertCustomerId(user, stripe) {
  if (user.stripe_customer_id) return user.stripe_customer_id;

  const customer = await stripe.customers.create({
    email: user.email,
    name: user.name,
    metadata: { user_id: user.id },
  }, { idempotencyKey: `customer:${user.id}` });

  await dbRun('UPDATE users SET stripe_customer_id = ? WHERE id = ?', [customer.id, user.id]);
  return customer.id;
}

async function initializePaymentSheet({ stripe, user, customerId, priceId, plan }, res) {
  const status = String(user.subscription_status || 'free').toLowerCase();
  const previous = user.stripe_subscription_id;
  const expand = ['latest_invoice.payment_intent'];
  let subscription;
  if (previous && ['free', 'incomplete'].includes(status)) {
    subscription = await stripe.subscriptions.retrieve(previous, { expand });
    const customer = subscription.customer?.id || subscription.customer;
    const price = subscription.items?.data?.[0]?.price ?? subscription.items?.[0]?.price;
    if (subscription.id !== previous || customer !== customerId || subscription.status !== 'incomplete' ||
        subscription.metadata?.user_id !== user.id || (price?.id || price) !== priceId) {
      return res.status(409).json({ error: 'Pending subscription could not be reconciled' });
    }
  } else {
    subscription = await stripe.subscriptions.create({
      customer: customerId,
      items: [{ price: priceId }],
      trial_period_days: 14,
      payment_behavior: 'default_incomplete',
      payment_settings: { save_default_payment_method: 'on_subscription' },
      expand,
      metadata: {
        user_id: user.id,
        plan: String(plan || 'monthly'),
      },
    }, { idempotencyKey: `native:${customerId}:${previous || 'initial'}` });

    // Commit the identity before inspecting the intent or requesting a key.
    // Never downgrade a subscription already advanced by a racing webhook.
    const saved = await dbRun(
      `UPDATE users
       SET stripe_subscription_id = ?, subscription_status = 'incomplete',
           subscription_ends_at = NULL, is_pro = 0
       WHERE id = ? AND stripe_customer_id = ?
         AND stripe_subscription_id IS NOT DISTINCT FROM ?
         AND subscription_status IS NOT DISTINCT FROM ?`,
      [subscription.id, user.id, customerId, previous, user.subscription_status]
    );
    if (!saved.changes) return res.status(409).json({ error: 'Subscription changed. Please retry.' });
  }

  const clientSecret = subscription?.latest_invoice?.payment_intent?.client_secret;
  if (!clientSecret) {
    return res.status(500).json({ error: 'Failed to initialize subscription payment' });
  }

  const ephemeralKey = await stripe.ephemeralKeys.create(
    { customer: customerId },
    { apiVersion: '2024-06-20' }
  );

  return res.json({
    paymentSheet: {
      subscriptionId: subscription.id,
      customerId,
      customerEphemeralKeySecret: ephemeralKey.secret,
      paymentIntentClientSecret: clientSecret,
    },
  });
}

// POST /api/stripe/create-subscription
router.post('/create-subscription', auth, async (req, res) => {
  try {
    const { plan = 'monthly', usePaymentSheet = false } = req.body || {};
    const priceId = resolvePriceId(plan);
    if (!priceId) {
      return res.status(500).json({ error: 'Stripe price id is not configured' });
    }

    const stripe = getStripeClient();
    const user = await dbGet(
      `SELECT id, email, name, stripe_customer_id, stripe_subscription_id, subscription_status
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    const status = String(user.subscription_status || 'free').toLowerCase();
    if (['pro', 'active', 'trialing', 'agency'].includes(status)) {
      return res.status(400).json({ error: 'User already has a Pro subscription' });
    }
    if (usePaymentSheet && !['free', 'incomplete', 'cancelled', 'canceled', 'incomplete_expired'].includes(status)) {
      return res.status(409).json({ error: 'Subscription cannot be initialized in its current state' });
    }

    const customerId = await upsertCustomerId(user, stripe);

    if (usePaymentSheet) {
      return await initializePaymentSheet({ stripe, user, customerId, priceId, plan }, res);
    }

    const appUrl = process.env.APP_URL || process.env.CORS_ORIGIN?.split(',')[0] || 'http://localhost:5173';
    const session = await stripe.checkout.sessions.create({
      mode: 'subscription',
      customer: customerId,
      line_items: [{ price: priceId, quantity: 1 }],
      success_url: `${appUrl}/upgrade?checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${appUrl}/upgrade?checkout=cancel`,
      client_reference_id: user.id,
      subscription_data: {
        trial_period_days: 14,
        metadata: {
          user_id: user.id,
          plan: String(plan || 'monthly'),
        },
      },
    });

    return res.json({ checkoutUrl: session.url });
  } catch (err) {
    console.error('[stripe/create-subscription]', err.message);
    return res.status(500).json({ error: 'Unable to create subscription' });
  }
});

// POST /api/stripe/webhook
router.post('/webhook', billingWebhook);

router.get('/status', auth, async (req, res) => {
  try {
    const user = await dbGet(
      `SELECT subscription_status, stripe_customer_id, stripe_subscription_id, is_pro
       FROM users WHERE id = ?`,
      [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });

    const normalized = String(user.subscription_status || '').toLowerCase();
    const status = (normalized === 'active' || normalized === 'trialing') ? 'pro' : (normalized || 'free');

    return res.json({
      subscription_status: status,
      is_pro: Number(user.is_pro || 0),
      beta_access: betaAccessEnabled(),
      stripe_customer_id: user.stripe_customer_id || null,
      stripe_subscription_id: user.stripe_subscription_id || null,
    });
  } catch (err) {
    console.error('[stripe/status]', err.message);
    return res.status(500).json({ error: 'Failed to load subscription status' });
  }
});

// GET /api/stripe/pricing — public pricing info (no auth required)
router.get('/pricing', (req, res) => {
  res.json({
    plans: [
      {
        id: 'monthly',
        name: PRICING.monthly.label,
        price: PRICING.monthly.display,
        amount_cents: PRICING.monthly.amount,
        interval: PRICING.monthly.interval,
      },
      {
        id: 'annual',
        name: PRICING.annual.label,
        price: PRICING.annual.display,
        amount_cents: PRICING.annual.amount,
        interval: PRICING.annual.interval,
        savings: PRICING.annual.savings,
      },
    ],
    features: [
      'Unlimited AI coaching',
      'Exercise substitutions',
      'Full recovery dashboard',
      'Goal cascades',
      'WHOOP & Oura sync',
      'Unlimited seasonal challenges',
      'Full AI weekly recap analysis',
    ],
  });
});

router._test = { initializePaymentSheet };
module.exports = router;
