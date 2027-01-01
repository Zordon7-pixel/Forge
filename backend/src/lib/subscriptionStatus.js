'use strict';

const { dbGet } = require('../db');
const { readAiEntitlement, resolveEntitlement } = require('./betaAccess');

async function subscriptionStatus(req, res) {
  try {
    const user = await dbGet(
      `SELECT subscription_status, subscription_ends_at, stripe_customer_id, stripe_subscription_id, is_pro
       FROM users WHERE id = ?`, [req.user.id]
    );
    if (!user) return res.status(404).json({ error: 'User not found' });
    const entitlement = await readAiEntitlement(dbGet, req.user.id, user).catch(() => resolveEntitlement(user));
    return res.json({
      ...user,
      subscription_status: user.subscription_status || 'free',
      is_pro: Number(entitlement.effectivePremiumAccess && entitlement.accessSource !== 'beta'),
      beta_access: entitlement.betaEnabled,
      entitlement,
    });
  } catch (err) {
    console.error('[subscription/status]', err.message);
    return res.status(500).json({ error: 'Failed to load subscription status' });
  }
}

module.exports = { subscriptionStatus };
