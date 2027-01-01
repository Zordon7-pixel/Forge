export const BETA_ACCESS_COPY = 'Beta access active'

export function entitlementPresentation({ accessSource, paidTier } = {}) {
  if (accessSource === 'beta') {
    return {
      kind: 'beta',
      title: BETA_ACCESS_COPY,
      detail: 'You have Pro access through the beta. Usage limits still apply.',
    }
  }

  if (accessSource === 'trial' || accessSource === 'comp') {
    return {
      kind: accessSource,
      title: accessSource === 'trial' ? 'Your Pro trial is active' : 'You have complimentary Pro access',
      detail: 'Pro features are available. Usage limits still apply.',
    }
  }

  if (accessSource === 'subscription') {
    const tierName = paidTier === 'agency' ? 'Agency' : 'Pro'
    return {
      kind: 'subscription',
      title: `You are on Forged Hybrid ${tierName}`,
      detail: 'Pro features are available. Usage limits still apply.',
    }
  }

  return {
    kind: 'free',
    title: 'Forged Hybrid Subscription',
    detail: 'Free tier access is active.',
  }
}

// These reasons explain a free decision. They never grant or revoke access.
export function freeAccessNotice(reason) {
  switch (reason) {
    case 'past_due': return 'Payment past due. You have free access.'
    case 'comp_expired': return 'Your complimentary access has expired. You have free access.'
    case 'cancelled':
    case 'canceled': return 'Your subscription was cancelled. You have free access.'
    default: return null
  }
}

export function availableOffers(catalog) {
  if (catalog?.purchasesAvailable !== true || !Array.isArray(catalog.offers)) return []
  return catalog.offers.filter(offer => ['id', 'priceId', 'price', 'label'].every(
    field => typeof offer?.[field] === 'string' && offer[field].trim()))
}
