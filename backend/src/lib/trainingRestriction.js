const { normalizeInjurySeverity } = require('./adaptationEngine');

const unavailable = {
  code: 'RESTRICTIONS_UNAVAILABLE', blocked: true,
  message: 'Safety hold. Injury information is unavailable. Retry before starting or exporting a workout.',
};

// Read live, owner-scoped evidence even for legacy plans and unscheduled starts.
// A report remains open until explicitly cleared, regardless of the plan date.
async function readTrainingRestriction(userId, all) {
  let rows;
  try {
    rows = await all(
      'SELECT pain_level, cleared FROM injury_logs WHERE user_id=? AND (cleared<>1 OR cleared IS NULL)',
      [userId],
    );
  } catch {
    return unavailable;
  }
  if (!Array.isArray(rows) || rows.some(row => row?.cleared !== 0
    || !Number.isInteger(row.pain_level) || row.pain_level < 0 || row.pain_level > 10)) return unavailable;
  if (!rows.length) return null;
  const severe = rows.some(row => normalizeInjurySeverity(row.pain_level) === 'severe');
  return severe ? {
    code: 'INJURY_HOLD', blocked: true, reviewRequired: true,
    message: 'Safety hold. Severe injury pain takes precedence over readiness. Review the injury report before resuming training.',
  } : {
    code: 'ACTIVE_INJURY', blocked: false,
    message: 'Restriction active. Review your open injury report before training.',
  };
}

function restrictionError(restriction) {
  return {
    status: restriction.code === unavailable.code ? 503 : 409,
    code: restriction.code,
    error: restriction.message,
  };
}

module.exports = { readTrainingRestriction, restrictionError, unavailable };
