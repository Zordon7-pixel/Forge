'use strict';

// Manual future operation only. No runtime registration, DB bootstrap, env reads,
// logging, provider access, decryption, or credential-value selection belongs here.
const COUNT = "SELECT COUNT(*) AS count FROM user_settings WHERE key='garmin_credentials' AND user_id=?";
const REMOVE = "DELETE FROM user_settings WHERE key='garmin_credentials' AND user_id=?";

class RetirementError extends Error {
  constructor(code) { super(code); this.code = code; }
}
const fail = code => { throw new RetirementError(code); };
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

function countNumber(value) {
  // PostgreSQL COUNT may be a decimal string; never round or coerce null to zero.
  if (typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)) value = Number(value);
  if (!Number.isSafeInteger(value) || value < 0) fail('INVALID_COUNT');
  return value;
}

/**
 * withTransaction(callback) must await callback and commit before resolving;
 * any callback/commit failure must roll back. It supplies tx.get(sql, params)
 * and tx.run(sql, params), the latter returning { changes: integer }.
 * The caller owns a serialized transaction/connection and verified quiescence
 * through commit. A PostgreSQL adapter must bind ? parameters (never interpolate)
 * and normalize rowCount to changes. There is deliberately no built-in adapter.
 * Returns counts only. This assertion API cannot itself verify operator authority
 * or deployment state; the manual runbook and independently approved access do.
 */
async function retireGarminCredentials({ withTransaction }, options = {}) {
  const { mode = 'dry-run', ownerId, expectedCount, operatorAuthorization, quiescence } = options;
  if (typeof withTransaction !== 'function') fail('TRANSACTION_REQUIRED');
  if (!['dry-run', 'apply'].includes(mode)) fail('INVALID_MODE');
  // Exact single identifier, never a list, wildcard, omitted owner, or global scope.
  if (typeof ownerId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(ownerId)
      || /^(all|global)$/i.test(ownerId)) fail('OWNER_REQUIRED');

  try {
    return await withTransaction(async tx => {
      if (mode === 'apply') {
        if (!Number.isSafeInteger(expectedCount) || expectedCount < 0) fail('EXPECTED_COUNT_REQUIRED');
        if (operatorAuthorization?.authorized !== true
            || operatorAuthorization.ownerId !== ownerId
            || operatorAuthorization.expectedCount !== expectedCount
            || !nonempty(operatorAuthorization.operatorId)
            || !nonempty(operatorAuthorization.decisionRef)) fail('AUTHORIZATION_REQUIRED');
        if (quiescence?.asserted !== true || quiescence.allConsumersStopped !== true
            || !/^[a-f0-9]{40}$/i.test(quiescence.deployedSha || '')) fail('QUIESCENCE_REQUIRED');
      }
      const before = countNumber((await tx.get(COUNT, [ownerId]))?.count);
      if (mode === 'dry-run') return { mode, before, deleted: 0, after: before };
      if (before !== expectedCount) fail('STALE_COUNT');
      if (before === 0) return { mode, before, deleted: 0, after: 0 };
      const result = await tx.run(REMOVE, [ownerId]);
      if (result?.changes !== before) fail('DELETE_COUNT_MISMATCH');
      const after = countNumber((await tx.get(COUNT, [ownerId]))?.count);
      if (after !== 0) fail('REMAINING_COUNT_MISMATCH');
      return { mode, before, deleted: before, after };
    });
  } catch (error) {
    if (error instanceof RetirementError) throw error;
    // Driver errors may include SQL/parameters. Do not expose their text/cause.
    fail('TRANSACTION_FAILED');
  }
}

module.exports = { retireGarminCredentials };
