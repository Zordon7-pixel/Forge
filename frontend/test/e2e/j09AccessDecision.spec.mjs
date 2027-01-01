import { expect, test } from '@playwright/test'
import { installAuthenticatedApi, qaResponse } from './support/mockApi.mjs'
import { j09Api } from './support/j09Api.mjs'

const unavailable = 'Purchases are currently unavailable.'
const cases = [
  // State, stored status and flag, effective source, visible Upgrade copy.
  ['free', 'free', 0, 'free', 'Free tier access is active.'],
  ['manual_grant', 'free', 1, 'comp', 'You have complimentary Pro access'],
  ['beta', 'free', 0, 'beta', 'Beta access active'],
  ['trial', 'trialing', 1, 'trial', 'Your Pro trial is active'],
  ['paid', 'active', 1, 'subscription', 'You are on Forged Hybrid Pro'],
  ['past_due', 'past_due', 0, 'free', 'Payment past due. You have free access.'],
  ['comp', 'comp', 1, 'comp', 'You have complimentary Pro access'],
  ['expired_comp', 'comp', 1, 'free', 'Your complimentary access has expired. You have free access.'],
  ['cancelled', 'cancelled', 0, 'free', 'Your subscription was cancelled. You have free access.'],
]

for (const [state, status, flag, source, copy] of cases) {
  test(`J09 ${state} access agrees with saved billing state across reload`, async ({ page }) => {
    const fixture = await j09Api(state)
    try {
      const api = await installAuthenticatedApi(page, { responses: fixture.responses })
      const premium = source !== 'free'
      const paid = state === 'paid'
      const saved = fixture.saved()
      expect(saved).toMatchObject({
        subscription_status: status, is_pro: flag,
        stripe_subscription_id: ['free', 'comp'].includes(status) ? null : 'sub_j09',
      })

      for (const reload of [false, true]) {
        if (reload) await fixture.replay()
        const [profile, pricing] = await Promise.all([
          page.waitForResponse('**/api/auth/me'),
          page.waitForResponse('**/api/stripe/pricing'),
          reload ? page.reload() : page.goto('/upgrade'),
        ])
        expect(profile.status()).toBe(200)
        expect((await profile.json()).user).toMatchObject({
          subscription_status: status, subscription_ends_at: saved.subscription_ends_at,
          is_pro: premium && state !== 'beta',
          entitlement: {
            accessSource: source, effectivePremiumAccess: premium, isPaid: paid,
            paidTier: paid ? 'pro' : null, betaEnabled: state === 'beta',
            ...(state === 'manual_grant' ? {
              reason: 'manual_grant', compStatus: 'active', compExpiresAt: null, paidStatus: 'free',
            } : {}),
          },
        })
        expect(await page.evaluate(async () => (await fetch('/api/j09/premium')).status)).toBe(premium ? 200 : 402)
        expect(await pricing.json()).toEqual({ purchasesAvailable: false, offers: [] })
        await expect(page.getByText(copy, { exact: true })).toBeVisible()
        await expect(page.getByText(unavailable, { exact: true })).toBeVisible()
        await expect(page.getByRole('button', { name: /^Continue with/ })).toHaveCount(0)
        await expect(page.locator('body')).not.toContainText(/\p{Sc}\s*\d|\bUSD\b|\bunlimited\b|\d+[ -]day (free )?trial/iu)
        await expect(page.getByText(/days? left in trial/)).toHaveCount(state === 'trial' ? 1 : 0)
        expect(fixture.saved()).toEqual(saved)
      }

      await page.goto('/recap')
      const options = page.getByRole('button', { name: 'View access options' })
      const content = page.getByText('No completed-week recap is available yet.')
      await expect(premium ? content : options).toBeVisible()
      await expect(premium ? options : content).toHaveCount(0)
      expect(api.requests.filter(r => r.pathname.includes('create-subscription'))).toEqual([])
      expect(fixture.saved()).toEqual(saved)
    } finally {
      fixture.close()
    }
  })
}

test('J09 shows only the verified offer and clears a withdrawn offer', async ({ page }) => {
  const fixture = await j09Api('free')
  try {
    const offer = { id: 'annual', priceId: 'price_local_fixture', price: 'EUR 12.34', label: 'Annual' }
    const api = await installAuthenticatedApi(page, { responses: [
      ...fixture.responses,
      ['GET /api/stripe/pricing', { purchasesAvailable: true, offers: [offer] }],
      ['POST /api/stripe/create-subscription', qaResponse({ code: 'PURCHASES_UNAVAILABLE', message: unavailable }, 503)],
    ] })
    await page.goto('/upgrade')
    await expect(page.getByText(offer.price, { exact: true })).toBeVisible()
    await expect(page.locator('body')).not.toContainText(/monthly|\$\d|trial|unlimited/i)
    await page.getByRole('button', { name: 'Continue with Annual' }).click()
    await expect(page.getByText(unavailable, { exact: true })).toBeVisible()
    await expect(page.getByText(offer.price)).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Continue with/ })).toHaveCount(0)
    expect(api.requestsFor('POST', '/api/stripe/create-subscription').map(r => r.body))
      .toEqual([{ plan: offer.id, priceId: offer.priceId, usePaymentSheet: false }])
  } finally {
    fixture.close()
  }
})
