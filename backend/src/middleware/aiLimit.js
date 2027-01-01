const { randomUUID } = require('node:crypto');
const { withUserMutation } = require('../db');
const { ACCESS_QUERY, readAiEntitlement, aiUsageWindows } = require('../lib/betaAccess');

const usageUnavailable = {
  status: 503,
  body: {
    code: 'USAGE_ALLOWANCE_UNAVAILABLE',
    error: 'AI coaching is paused while we verify your usage allowance. Please try again shortly.',
  },
};

// Serialize the count and reservation per athlete. Release the lock before
// inference so a slow provider never blocks logging or other account writes.
async function reserveAiCall(userId, callType) {
  if (!userId) return usageUnavailable;
  try {
    const result = await withUserMutation(userId, async tx => {
      const user = await tx.get(ACCESS_QUERY, [userId]);
      if (!user || !Object.hasOwn(user, 'subscription_status') || !Object.hasOwn(user, 'is_pro')) {
        return usageUnavailable;
      }
      const now = new Date();
      const decision = await readAiEntitlement(tx.get, userId, user, now);
      const allowance = decision.usageAllowance;
      if (typeof allowance.allowed !== 'boolean') return usageUnavailable;
      if (!allowance.allowed) {
        const monthly = allowance.reason === 'monthly_limit';
        const windows = aiUsageWindows(now);
        return {
          status: monthly ? 402 : 429,
          body: {
            error: monthly ? 'Monthly AI limit reached. Try again next month.' : 'Daily AI limit reached. Try again tomorrow.',
            limit: monthly ? 'monthly_calls' : 'daily_calls',
            calls_used: monthly ? allowance.monthlyUsed : allowance.dailyUsed,
            calls_cap: monthly ? decision.monthlyAiLimit : decision.dailyAiLimit,
            limit_reset: monthly ? windows.monthlyResetAt : windows.dailyResetAt,
            upgrade: monthly,
          },
        };
      }
      if (callType === 'adjust_today' && allowance.adjustToday) {
        const { allowed, weeklyUsed, weeklyLimit } = allowance.adjustToday;
        if (typeof allowed !== 'boolean') return usageUnavailable;
        if (!allowed) return {
          status: 402,
          body: {
            error: 'Weekly AI coaching limit reached. Try again next Monday.',
            limit: 'weekly_calls', calls_used: weeklyUsed, calls_cap: weeklyLimit,
            limit_reset: aiUsageWindows(now).weeklyResetAt, upgrade: true,
          },
        };
      }
      const inserted = await tx.run(
        'INSERT INTO ai_usage (id, user_id, call_type, created_at) VALUES (?, ?, ?, ?)',
        [randomUUID(), userId, callType, decision.effectiveAt]
      );
      if (inserted.changes !== 1) throw new Error('AI usage reservation failed');
      return { reserved: true };
    }, { userLock: 'update' });
    if (result?.reserved === true) return null;
    return result?.status ? result : usageUnavailable;
  } catch (err) {
    console.error('AI usage reservation failed', err?.code || 'unverified reservation');
    return usageUnavailable;
  }
}

function checkAiLimit(callType) {
  return async (req, res, next) => {
    const denied = await reserveAiCall(req.user?.id, callType);
    if (denied) return res.status(denied.status).json(denied.body);
    return next();
  };
}

// The generator calls this hook after validation, and only on a cache miss.
// Keep denials distinct from provider failures that may use a fallback.
async function generateMetered(callType, generate, input) {
  let denied = null;
  const value = await generate(input, async () => {
    denied = await reserveAiCall(input.userId, callType);
    return denied === null;
  });
  return { value, denied };
}

module.exports = { checkAiLimit, generateMetered, usageUnavailable };
