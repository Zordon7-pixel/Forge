'use strict';

const Stripe = require('stripe');

function getStripeClient() {
  if (!process.env.STRIPE_SECRET_KEY) throw new Error('Stripe is not configured');
  return new Stripe(process.env.STRIPE_SECRET_KEY);
}

function verifiedOffer(price, priceId) {
  const recurring = price?.recurring;
  if (price?.id !== priceId || price.active !== true || price.deleted ||
      !['month', 'year'].includes(recurring?.interval) ||
      (recurring.interval_count ?? 1) !== 1 || (recurring.usage_type ?? 'licensed') !== 'licensed' ||
      (price.type ?? 'recurring') !== 'recurring' || (price.billing_scheme ?? 'per_unit') !== 'per_unit' ||
      price.transform_quantity || price.custom_unit_amount ||
      !Number.isSafeInteger(price.unit_amount) || price.unit_amount <= 0 ||
      (price.unit_amount_decimal != null && Number(price.unit_amount_decimal) !== price.unit_amount) ||
      !/^[a-z]{3}$/.test(price.currency)) return null;

  const currency = price.currency.toUpperCase();
  if (!Intl.supportedValuesOf('currency').includes(currency)) return null;
  const formatter = new Intl.NumberFormat('en-US', { style: 'currency', currency, currencyDisplay: 'code' });
  // These zero-decimal currencies use two-place amounts on the Stripe wire.
  const scaled = ['ISK', 'UGX'].includes(currency);
  if (scaled && price.unit_amount % 100 !== 0) return null;
  const digits = scaled ? 2 : formatter.resolvedOptions().maximumFractionDigits;
  const annual = recurring.interval === 'year';
  return {
    id: annual ? 'annual' : 'monthly',
    label: annual ? 'Annual' : 'Monthly',
    priceId,
    price: formatter.format(price.unit_amount / 10 ** digits),
    currency, interval: recurring.interval, amount: price.unit_amount,
  };
}

// A legacy single price belongs only to its actual billing interval. Never
// substitute it for a missing or invalid explicitly configured plan.
async function getOfferCatalog(config = process.env, createClient = getStripeClient) {
  const ids = { monthly: config.STRIPE_MONTHLY_PRICE_ID, annual: config.STRIPE_ANNUAL_PRICE_ID };
  const candidates = [...new Set([...Object.values(ids), config.STRIPE_PRICE_ID])]
    .filter(id => typeof id === 'string' && /^price_[A-Za-z0-9_]+$/.test(id));
  let stripe;
  const results = await Promise.all(candidates.map(async priceId => {
    try {
      stripe ??= createClient();
      const offer = verifiedOffer(await stripe.prices.retrieve(priceId), priceId);
      return offer && (ids[offer.id] || config.STRIPE_PRICE_ID) === priceId ? offer : null;
    } catch {
      // A missing key, invalid ID or unavailable provider cannot verify an offer.
      return null;
    }
  }));
  const offers = results.filter(Boolean);
  return { purchasesAvailable: offers.length > 0, offers };
}

// Re-verify before either endpoint touches a customer or subscription. New
// clients also echo the displayed ID so a changed price requires a fresh view.
function selectOffer({ purchasesAvailable, offers }, { plan, priceId } = {}) {
  if (!purchasesAvailable) return null;
  const offer = plan === undefined && offers.length === 1 ? offers[0] : offers.find(o => o.id === plan);
  return offer && (priceId === undefined || priceId === offer.priceId) ? offer : null;
}

async function requireOffer(req, res, next) {
  const offer = selectOffer(await getOfferCatalog(), req.body || {});
  if (!offer) {
    return res.status(503).json({
      code: 'PURCHASES_UNAVAILABLE',
      error: 'Purchases unavailable',
      message: 'Purchases are currently unavailable.',
    });
  }
  req.offer = offer;
  return next();
}

module.exports = { getOfferCatalog, getStripeClient, requireOffer, selectOffer };
