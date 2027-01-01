const { createHash } = require('node:crypto');
const { dbAll, dbGet } = require('../db');
const { buildReadinessBand } = require('./healthSignals');
const { deriveAction } = require('./checkinOverride');
const { isISODate } = require('./requestPlanningDate');
const { summarizeRecentRunLoad } = require('./recentRunLoad');
const { runActivitySql } = require('./runActivity');

// Match routes/checkin. Only explicit safety flags can veto advice. Never
// derive a readiness score or a model prompt from a subjective check-in.
const LIFE_FLAGS = new Set(['long_shift', 'sore', 'traveling', 'sick', 'injured', 'stressed', 'all_good']);

function safetyFlags(row) {
  if (row === null) return [];
  const flags = typeof row.life_flags === 'string' ? JSON.parse(row.life_flags) : row.life_flags;
  if (!Array.isArray(flags) || flags.some(flag => !LIFE_FLAGS.has(flag))) {
    throw new Error('Invalid safety flags');
  }
  return flags;
}

function validInjury({ cleared, pain_level: pain }) {
  if (cleared === 0 && pain === null) return true;
  return (cleared === 0 || cleared === 1) && Number.isInteger(pain) && pain >= 0 && pain <= 10;
}

function protectedPain({ date, pain_level }, today) {
  if (pain_level === null || pain_level === 'none') return false;
  if (date === today) return true;
  // Check each report independently. An older, longer run must not mask
  // a newer report with a protection window still in effect.
  const { protection } = summarizeRecentRunLoad([{ date, pain_level }], { todayISO: today });
  return protection.postRunCaution && protection.hardRunsThrough >= today;
}

async function readAdjustmentSafety(userId, start, today) {
  const window = [userId, start, today];
  const [history, open, profile, checkin, runs] = await Promise.all([
    dbAll(`SELECT date, pain_level, cleared FROM injury_logs
           WHERE user_id=? AND date>=? AND date<=? ORDER BY date DESC, id`, window),
    // An unresolved injury does not age out of the history window. Only
    // explicit clearance counts, even if pain is zero or was never graded.
    dbGet('SELECT id FROM injury_logs WHERE user_id=? AND (cleared<>1 OR cleared IS NULL) LIMIT 1', [userId]),
    dbGet('SELECT id, goal_type, injury_mode, injury_notes FROM users WHERE id=?', [userId]),
    dbGet('SELECT life_flags FROM daily_checkins WHERE user_id=? AND checkin_date=?', [userId, today]),
    dbAll(`SELECT date, distance_miles, duration_seconds, type, pain_level FROM runs
           WHERE user_id=? AND date>=? AND date<=? AND ${runActivitySql()} ORDER BY date DESC, id`, window),
  ]);

  const inWindow = row => isISODate(row?.date) && row.date >= start && row.date <= today;
  if (!profile || profile.id !== userId || ![0, 1].includes(profile.injury_mode)
    || (profile.injury_notes !== null && typeof profile.injury_notes !== 'string')
    || !Array.isArray(history) || !Array.isArray(runs)
    || history.some(row => !inWindow(row) || !validInjury(row))
    || runs.some(row => !inWindow(row) || ![null, 'none', 'mild', 'moderate', 'severe'].includes(row.pain_level))
    || (open !== null && !open?.id)) {
    throw new Error('Invalid injury evidence');
  }

  const flags = safetyFlags(checkin);
  if (open || history.some(row => row.cleared === 0) || flags.includes('injured')
    || profile.injury_mode === 1 || profile.injury_notes?.trim()) {
    return { hold: 'An active injury was reported.' };
  }
  const action = deriveAction({ life_flags: flags });
  if (action === 'rest') {
    return { hold: 'Illness was reported today.' };
  }

  // A same-day pain report stands on its own, even after clearance or
  // a later pain-free entry. Retain the planner's post-run protection dates.
  if (history.some(row => row.date === today && row.pain_level > 0)
    || runs.some(row => protectedPain(row, today))) {
    return { hold: 'Recent pain was reported.' };
  }
  if (action === 'recovery_swap') return { hold: 'Soreness was reported today.', recoveryOnly: true };

  // Bind cleared advice to the evidence without sending safety fields to AI.
  const safetyKey = createHash('sha256').update(JSON.stringify([
    history, runs.map(row => [row.date, row.pain_level]), flags,
  ])).digest('hex');
  return {
    safetyKey,
    goal: profile.goal_type,
    runs: runs.map(({ date, distance_miles, duration_seconds, type }) => ({ date, distance_miles, duration_seconds, type })),
  };
}

function heldAdjustment({ hold, recoveryOnly }, signals) {
  // Preserve the passive measurement separately. Suppress derived training
  // verdicts and positive driver copy that might contradict the hold.
  return {
    recommendation: (recoveryOnly ? 'Skip intense training and keep it light. ' : 'Skip today’s workout. ') + hold,
    adjusted_intensity: 'light',
    skip_reason: hold,
    ...(!recoveryOnly && signals.available && buildReadinessBand(signals.readinessScore).band === 'GREEN'
      && { policy_conflict: { review_required: true, reason: 'Safety hold takes precedence over high readiness.' } }),
    readiness_score: null,
    health_summary: null,
    health_signals: { available: signals.available, readinessScore: signals.readinessScore, metrics: signals.metrics },
  };
}

module.exports = { readAdjustmentSafety, heldAdjustment };
