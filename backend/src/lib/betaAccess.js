function betaAccessEnabled() {
  return String(process.env.FORGE_BETA_ACCESS || '').trim().toLowerCase() === 'true';
}

const DAILY_AI_LIMIT = 10;
const FREE_MONTHLY_AI_LIMIT = 5;
// The pre-existing weekly cap is specific to the coach adjustment endpoint.
const FREE_ADJUSTMENT_WEEKLY_LIMIT = 3;
const PAID_STATUSES = new Set(['pro', 'active', 'agency']);
const ACCESS_QUERY = 'SELECT is_pro, subscription_status, subscription_ends_at FROM users WHERE id = ?';

function paidTierFor(user, status) {
  const tier = String(user.paid_tier || user.subscription_tier || '').trim().toLowerCase();
  return tier === 'agency' || status === 'agency' ? 'agency' : 'pro';
}

function validCount(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function usageAllowance({ dailyAiLimit, monthlyAiLimit }, usage) {
  const { dailyUsed, monthlyUsed } = usage || {};
  if (!validCount(dailyUsed) || !validCount(monthlyUsed)) {
    return { allowed: null, reason: 'usage_unavailable' };
  }
  const counts = { dailyUsed, monthlyUsed };
  if (monthlyAiLimit !== null && monthlyUsed >= monthlyAiLimit) {
    return { ...counts, allowed: false, reason: 'monthly_limit' };
  }
  if (dailyUsed >= dailyAiLimit) return { ...counts, allowed: false, reason: 'daily_limit' };
  return { ...counts, allowed: true, reason: 'within_limits' };
}

function resolveEntitlement(user, { betaEnabled = betaAccessEnabled(), now = new Date(), usage } = {}) {
  const status = String(user?.subscription_status || 'free').trim().toLowerCase();
  const isPaid = PAID_STATUSES.has(status);
  const compExpiresAt = status === 'comp' ? user.subscription_ends_at : null;
  // Explicit NULL is an open-ended grant. Missing or malformed expiry data
  // must never turn an incomplete lookup into an open-ended grant.
  let compStatus = 'none';
  if (status === 'comp') {
    const expiry = Date.parse(compExpiresAt);
    if (compExpiresAt === null || expiry > now.getTime()) compStatus = 'active';
    else compStatus = Number.isFinite(expiry) ? 'expired' : 'invalid';
  }

  // Older manual grants set only is_pro. They have no evidence of a sale,
  // and the flag cannot override an explicit cancellation, failure or expiry.
  const manualGrant = ['free', 'inactive'].includes(status) && Number(user?.is_pro) === 1;
  let accessSource = 'free';
  if (isPaid) accessSource = 'subscription';
  else if (status === 'trialing') accessSource = 'trial';
  else if (compStatus === 'active') accessSource = 'comp';
  else if (user && betaEnabled) accessSource = 'beta';
  else if (manualGrant) accessSource = 'comp';

  const effectivePremiumAccess = accessSource !== 'free';
  const limits = {
    dailyAiLimit: DAILY_AI_LIMIT,
    monthlyAiLimit: effectivePremiumAccess ? null : FREE_MONTHLY_AI_LIMIT,
  };
  const allowance = usageAllowance(limits, user && usage);
  if (!effectivePremiumAccess) {
    const weeklyUsed = usage?.weeklyUsed;
    allowance.adjustToday = {
      weeklyUsed: validCount(weeklyUsed) ? weeklyUsed : null,
      weeklyLimit: FREE_ADJUSTMENT_WEEKLY_LIMIT,
      allowed: validCount(weeklyUsed) && allowance.allowed !== null
        ? allowance.allowed && weeklyUsed < FREE_ADJUSTMENT_WEEKLY_LIMIT : null,
    };
  }
  const reasons = {
    subscription: 'paid_subscription',
    trial: 'trialing',
    comp: manualGrant ? 'manual_grant' : 'comp_active',
    beta: 'beta_enabled',
    free: status === 'comp' ? `comp_${compStatus}` : status,
  };
  return {
    effectivePremiumAccess,
    accessSource,
    isPaid,
    paidStatus: status === 'comp' ? 'free' : status,
    paidTier: isPaid ? paidTierFor(user, status) : null,
    betaEnabled,
    compExpiresAt: compExpiresAt ?? null,
    compStatus: manualGrant ? 'active' : compStatus,
    ...limits,
    usageAllowance: allowance,
    reason: reasons[accessSource],
    effectiveAt: now.toISOString(),
  };
}

function canUseAiFeedback(entitlement, usage) {
  return usageAllowance(entitlement, usage).allowed === true;
}

function aiUsageWindows(now = new Date()) {
  const current = Number.isNaN(now.getTime()) ? new Date() : now;
  const year = current.getUTCFullYear();
  const month = current.getUTCMonth();
  const day = current.getUTCDate();
  const monday = day - ((current.getUTCDay() + 6) % 7);
  return {
    dailyStart: new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10),
    dailyResetAt: new Date(Date.UTC(year, month, day + 1)).toISOString(),
    weeklyStart: new Date(Date.UTC(year, month, monday)).toISOString().slice(0, 10),
    weeklyResetAt: new Date(Date.UTC(year, month, monday + 7)).toISOString(),
    monthlyStart: new Date(Date.UTC(year, month, 1)).toISOString().slice(0, 10),
    monthlyResetAt: new Date(Date.UTC(year, month + 1, 1)).toISOString(),
  };
}

async function readAiEntitlement(get, userId, user, now = new Date()) {
  const windows = aiUsageWindows(now);
  const count = start => get('SELECT COUNT(*) as cnt FROM ai_usage WHERE user_id = ? AND created_at >= ?',
    [userId, start + 'T00:00:00.000Z']);
  const daily = await count(windows.dailyStart);
  const monthly = await count(windows.monthlyStart);
  const weekly = await count(windows.weeklyStart);
  return resolveEntitlement(user, {
    now, usage: { dailyUsed: daily?.cnt, monthlyUsed: monthly?.cnt, weeklyUsed: weekly?.cnt },
  });
}

module.exports = {
  ACCESS_QUERY,
  DAILY_AI_LIMIT,
  FREE_MONTHLY_AI_LIMIT,
  aiUsageWindows,
  betaAccessEnabled,
  canUseAiFeedback,
  readAiEntitlement,
  resolveEntitlement,
};
