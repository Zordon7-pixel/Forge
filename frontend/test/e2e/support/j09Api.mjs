import { createRequire } from 'node:module'
import { DEFAULT_USER, qaResponse } from './mockApi.mjs'

const backend = createRequire(new URL('../../../../backend/package.json', import.meta.url))
const { createDb } = backend('./test/helpers/adaptiveShadowDb')
const { ensureBillingWebhookEvents } = backend('./src/db/migrate')
const access = backend('./src/lib/betaAccess')
const { WAIVER_VERSION } = backend('./src/lib/waiverText')
const { getOfferCatalog } = backend('./src/lib/offerCatalog')
const id = DEFAULT_USER.id
const customer = 'cus_j09'
const sub = 'sub_j09'
const future = '2099-01-01T00:00:00.000Z'
const past = '2001-01-01T00:00:00.000Z'

// Run the actual /me handler, premium middleware and event processor in process.
// The browser helper supplies auth. Inject the cohort and zero usage explicitly
// so these tests don't read or change the host's beta or billing configuration.
function handlers(fixture, betaEnabled) {
  const resolve = user => access.resolveEntitlement(user, {
    betaEnabled, usage: { dailyUsed: 0, monthlyUsed: 0, weeklyUsed: 0 },
  })
  const modules = ['./src/db', './src/lib/betaAccess', './src/routes/auth',
    './src/middleware/premiumGate', './src/lib/billingEventProcessor'].map(name => backend.resolve(name))
  const previous = modules.map(key => backend.cache[key])
  try {
    for (const key of modules) delete backend.cache[key]
    backend.cache[modules[0]] = { loaded: true, exports: fixture.exports }
    backend.cache[modules[1]] = { loaded: true, exports: {
      ...access, resolveEntitlement: resolve, readAiEntitlement: async (_, __, user) => resolve(user),
    } }
    const route = backend('./src/routes/auth').stack.find(layer => layer.route?.path === '/me' && layer.route.methods.get)
    return {
      profile: route.route.stack.at(-1).handle,
      gate: backend('./src/middleware/premiumGate').requirePremium('J09'),
      deliver: backend('./src/lib/billingEventProcessor').processBillingEvent,
    }
  } finally {
    modules.forEach((key, i) => {
      if (previous[i]) backend.cache[key] = previous[i]
      else delete backend.cache[key]
    })
  }
}

async function invoke(handler) {
  let result
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this },
    json(body) { result = qaResponse(body, this.statusCode) },
  }
  await handler({ user: { id } }, res, () => res.json({ ok: true }))
  return result
}

export async function j09Api(state) {
  const fixture = createDb()
  const { db } = fixture
  const { profile, gate, deliver } = handlers(fixture, state === 'beta')
  await ensureBillingWebhookEvents(sql => db.exec(sql))
  for (const column of ['sex', 'age', 'weight_lbs', 'max_heart_rate', 'injury_mode',
    'injury_description', 'injury_date', 'injury_limitations', 'units']) {
    db.exec(`ALTER TABLE users ADD COLUMN ${column} TEXT`)
  }
  db.exec('CREATE TABLE user_consents(id TEXT, user_id TEXT, consent_type TEXT, version TEXT)')
  db.prepare("INSERT INTO user_consents VALUES ('waiver', ?, 'medical_waiver', ?)").run(id, WAIVER_VERSION)
  const comp = state === 'comp' || state === 'expired_comp'
  db.prepare(`INSERT INTO users(id, name, email, password_hash, onboarded, stripe_customer_id,
      subscription_status, is_pro, subscription_ends_at) VALUES (?, ?, ?, '', 1, ?, ?, ?, ?)`)
    .run(id, DEFAULT_USER.name, DEFAULT_USER.email, customer, comp ? 'comp' : 'free',
      Number(comp || state === 'manual_grant'), comp ? (state === 'comp' ? future : past) : null)

  const event = (type, time, fields) => deliver({
    id: 'evt_' + time, type, created: time,
    data: { object: { id: sub, customer, subscription: sub, ...fields } },
  })
  if (['trial', 'paid', 'past_due', 'cancelled'].includes(state)) {
    await event('customer.subscription.created', 10, {
      status: state === 'trial' ? 'trialing' : 'active', current_period_end: Date.parse(future) / 1000,
    })
    if (state === 'paid') {
      await event('invoice.paid', 30)
      await event('invoice.payment_failed', 20)
    }
    if (state === 'past_due') await event('invoice.payment_failed', 30)
    if (state === 'cancelled') await event('customer.subscription.deleted', 30)
  }
  // Re-deliver after the browser's first read, then verify the reload.
  async function replay() {
    const invoice = () => event('invoice.paid', 15, { amount_paid: state === 'trial' ? 0 : 100 })
    await invoice()
    await invoice()
  }
  return {
    saved: () => db.prepare(`SELECT subscription_status, is_pro, stripe_subscription_id,
      subscription_ends_at FROM users WHERE id = ?`).get(id),
    replay,
    responses: [
      ['GET /api/auth/me', () => invoke(profile)],
      ['GET /api/j09/premium', () => invoke(gate)],
      ['GET /api/stripe/pricing', () => getOfferCatalog({})],
    ],
    close: () => db.close(),
  }
}
