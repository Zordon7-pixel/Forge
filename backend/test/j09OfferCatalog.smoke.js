'use strict';

const assert = require('node:assert/strict');
// No SDK transport, network listener, account mutation or environment edits.
const stub = (name, exports) => {
  const key = require.resolve(name);
  require.cache[key] = { id: key, filename: key, loaded: true, exports };
};
stub('stripe', function OfflineStripe() { throw new Error('offline'); });
stub('../src/middleware/auth', (req, res, next) => next());
let accountCalls = 0;
let account;
stub('../src/db', {
  dbGet(sql) {
    accountCalls++;
    return sql.includes('FROM users') ? account : { cnt: 0 };
  },
  dbRun() { accountCalls++; },
});
const { getOfferCatalog, selectOffer } = require('../src/lib/offerCatalog');

const empty = { purchasesAvailable: false, offers: [] };
const id = 'price_local_fixture';
const monthly = { STRIPE_MONTHLY_PRICE_ID: id };
const price = { id, active: true, currency: 'usd', unit_amount: 1234, recurring: { interval: 'month' } };
const verify = (config, retrieve) => getOfferCatalog(config, () => ({ prices: { retrieve } }));

function request(router, method, url, body) {
  return new Promise((resolve, reject) => {
    const res = {
      code: 200,
      set() {},
      status(code) { this.code = code; return this; },
      json(data) { resolve({ code: this.code, data }); },
    };
    router.handle({ method, url, body, user: { id: 'local' } }, res, err => reject(err || new Error(url)));
  });
}

async function run() {
  const stripe = require('../src/routes/stripe');
  const payments = require('../src/routes/payments');
  assert.deepEqual(await request(stripe, 'GET', '/pricing'), { code: 200, data: empty });
  for (const [router, path, body] of [
    [stripe, '/create-subscription', { plan: 'monthly', usePaymentSheet: true }],
    [stripe, '/create-subscription', { plan: 'annual' }],
    [payments, '/create-subscription-session', {}],
  ]) {
    const { code, data } = await request(router, 'POST', path, body);
    assert.equal(code, 503);
    assert.equal(data.code, 'PURCHASES_UNAVAILABLE');
    assert.match(data.error, /purchases (?:are )?unavailable/i);
    assert.equal(data.message, 'Purchases are currently unavailable.');
  }
  assert.equal(accountCalls, 0);

  for (const [status, ends, source] of [
    ['trialing', '2099-01-01', 'trial'], ['active', '2099-01-01', 'subscription'],
    ['comp', '2001-01-01', 'free'], ['past_due', null, 'free'], ['cancelled', null, 'free'],
  ]) {
    account = { subscription_status: status, is_pro: 1, subscription_ends_at: ends };
    for (const router of [stripe, payments]) {
      const { code, data } = await request(router, 'GET', '/status');
      assert.equal(code, 200);
      assert.equal(data.subscription_status, status);
      assert.equal(data.is_pro, Number(source !== 'free'));
      assert.equal(data.entitlement.isPaid, source === 'subscription');
      assert.equal(data.entitlement.accessSource, source === 'free' && data.beta_access ? 'beta' : source);
    }
  }

  let reads = 0;
  for (const config of [{}, { STRIPE_PRICE_ID: 'invalid' }]) {
    assert.deepEqual(await verify(config, () => { reads++; }), empty);
  }
  assert.equal(reads, 0);
  assert.deepEqual(await verify(monthly, async () => { throw new Error('offline'); }), empty);
  for (const overrides of [
    { id: 'price_wrong' }, { active: false }, { deleted: true }, { currency: 'xxx' },
    { unit_amount: null }, { unit_amount: 0 }, { unit_amount: 1.5 }, { recurring: null },
    { recurring: { interval: 'year' } }, { recurring: { interval: 'month', interval_count: 2 } },
    { recurring: { interval: 'month', usage_type: 'metered' } },
  ]) {
    assert.deepEqual(await verify(monthly, async () => ({ ...price, ...overrides })), empty);
  }
  const catalog = await verify({ ...monthly, STRIPE_ANNUAL_PRICE_ID: 'price_archived' },
    async requested => requested === id ? price : { ...price, id: requested, active: false });
  assert.deepEqual(catalog, { purchasesAvailable: true, offers: [
    { id: 'monthly', label: 'Monthly', amount: 1234, currency: 'USD', interval: 'month',
      priceId: id, price: 'USD\u00a012.34' },
  ] });
  assert.equal(selectOffer(empty, { plan: 'monthly', priceId: id }), null);
  assert.equal(selectOffer(catalog, { plan: 'annual' }), null);
  assert.equal(selectOffer(catalog, { plan: 'monthly', priceId: 'price_stale' }), null);
  assert.equal(selectOffer(catalog, { plan: 'monthly', priceId: id }), catalog.offers[0]);
  assert.equal(selectOffer(catalog, { plan: 'monthly' }), catalog.offers[0]);
  const yen = await verify(monthly, async () => ({ ...price, currency: 'jpy', unit_amount: 123 }));
  assert.match(yen.offers[0].price, /JPY\s+123$/);
  const legacy = await verify({ STRIPE_PRICE_ID: id }, async () => ({ ...price, recurring: { interval: 'year' } }));
  assert.deepEqual(legacy.offers.map(o => o.id), ['annual']);
  assert.equal(selectOffer(legacy), legacy.offers[0]);
  assert.equal(selectOffer({ purchasesAvailable: true, offers: [...catalog.offers, ...legacy.offers] }), null);
  console.log('J09 OFFER CATALOG OK (absent, malformed, offline, inactive, mismatched, verified, legacy, both creation and status routes)');
}

run().catch(err => { console.error(err); process.exitCode = 1; });
