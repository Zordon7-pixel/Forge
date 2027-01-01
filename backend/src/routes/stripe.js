const router = require('express').Router();
const { dbGet, dbRun } = require('../db');
const auth = require('../middleware/auth');
const { billingWebhook } = require('../lib/billingEventProcessor');
const { getStripeClient, requireOffer, getOfferCatalog } = require('../lib/offerCatalog');
const { subscriptionStatus } = require('../lib/subscriptionStatus');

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
      payment_behavior: 'default_incomplete',
      payment_settings: { save_default_payment_method: 'on_subscription' },
      expand,
      metadata: {
        user_id: user.id,
        plan,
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
router.post('/create-subscription', auth, requireOffer, async (req, res) => {
  try {
    const { priceId, id: plan } = req.offer;
    const { usePaymentSheet = false } = req.body || {};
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
        metadata: {
          user_id: user.id,
          plan,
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

router.get('/status', auth, subscriptionStatus);

router.get('/pricing', async (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(await getOfferCatalog());
});

router._test = { initializePaymentSheet };
module.exports = router;
