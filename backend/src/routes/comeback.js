const router = require('express').Router();
const auth = require('../middleware/auth');
const { withUserMutation } = require('../db');
const { sanitize, generateComebackDraft } = require('../services/ai');
const { resolveRunSchedule } = require('../lib/runSchedule');
const { buildRacePlanCandidate, legacyGoalBackwardFamily, semanticCandidateErrors } = require('../lib/racePlanCandidateEngine');
const { goalMetadata, phaseForWeek, rebuildCanonicalRunSession, validateConcurrentPlan } = require('../lib/concurrentPlan');
const { validatePlanStructure } = require('../lib/planCandidateLifecycle');
const { deriveScopedRecoveryState } = require('../lib/goalBackwardRecoveryMaterial');
const { buildGoalBackwardWorkloadEvidence } = require('../lib/goalBackwardLoad');
const { validateGoalBackwardCandidate, validatePresentationFloor } = require('../lib/goalBackwardValidators');
const { deriveAction } = require('../lib/checkinOverride');
const { requestPlanningDate } = require('../lib/requestPlanningDate');
// These are the actual /plans/generate functions. The router currently exposes
// them only on _test, as for its other in-process consumers.
const { buildConcurrentContext, goalBackwardTrainingAge } = require('./plans')._test;

const FITNESS_LEVELS = new Set(['easy', 'moderate', 'high']);
// Match the Injury form's body-part labels. Free-form injury descriptions
// can carry additional restrictions that this endpoint cannot interpret.
const INJURY_TYPES = new Set(['knee', 'hip', 'ankle', 'shin', 'calf', 'hamstring', 'lower back', 'shoulder', 'other']);
const FAILURE = { error: 'Failed to generate comeback plan' };

// buildConcurrentContext normally tolerates a failed optional lookup. Record
// failures before its catches run so an unread injury log can never mean clear.
async function readContext(userId, todayISO) {
  return withUserMutation(userId, async tx => {
    const profile = await tx.get(
      `SELECT id, age, weekly_miles_current, run_days_per_week, preferred_workout_days,
              run_eligible_weekdays, injury_notes, comeback_mode
       FROM users WHERE id=?`, [userId]);
    if (!profile || profile.id !== userId || !Number.isInteger(profile.age)
      || profile.age < 10 || profile.age > 110) return null;
    const schedule = resolveRunSchedule(profile);
    if (!schedule.valid) return null;
    const target = {
      todayISO, startDate: todayISO, weeks: 8, distanceMiles: goalMetadata().distanceMiles,
      liftingEnabled: false, liftDaysPerWeek: 0, planMode: 'run_only',
      runDaysPerWeek: schedule.runDaysPerWeek, trainingDays: schedule.trainingDays,
    };
    let failed = false;
    const checked = method => async (sql, params) => {
      try {
        const rows = await tx[method](sql, params);
        const valid = method === 'all' ? Array.isArray(rows)
          : rows === null || (typeof rows === 'object' && !Array.isArray(rows));
        if (!valid) throw new Error('Invalid planning evidence');
        return rows;
      } catch (error) {
        failed = true;
        throw error;
      }
    };
    const reads = { get: checked('get'), all: checked('all') };
    const context = await buildConcurrentContext(userId, profile, target, reads);
    const load = context.history.runLoadInput;
    if (failed || load.correction_input_state !== 'COMPLETE' || load.unresolved_conflicts.length
      || load.measurement_state !== 'COMPLETE' || ['FAILED', 'STALE'].includes(load.load_input_state)
      || !context.history.acuteRunLoad.currentWeek || !(context.history.mileageBaseline.observedLowerBoundWeeklyMiles > 0)) return null;
    const checkin = await reads.get(
      `SELECT feeling, legs, drive, sleep_hours, time_available, life_flags FROM daily_checkins
       WHERE user_id=? AND checkin_date=?`, [userId, todayISO]);
    if (checkin) {
      const flags = typeof checkin.life_flags === 'string' ? JSON.parse(checkin.life_flags) : checkin.life_flags;
      if (!Array.isArray(flags) || deriveAction(checkin) === 'rest') return null;
      context.checkin = { lifeFlags: flags, timeAvailable: checkin.time_available };
    }
    return context;
  });
}

// A comeback is a run-only, undated-goal block. Keep the normal calendar,
// completed-work credit, protected dates and mileage allocation. Only offer
// canonical easy/recovery prescriptions for the existing run slots.
function comebackBlock(context) {
  if (!context) return null;
  const { plan, validation } = buildRacePlanCandidate(context, { planningDateLocal: context.todayISO });
  if (validation.valid !== true) return null;
  const recovery = deriveScopedRecoveryState({
    context, planning_date_local: context.todayISO, observation_date_local: context.todayISO,
    candidate_window_end_local: plan.weeks.at(-1).days.at(-1).date,
  });
  if ((context.safety.activeInjury || context.safety.injuryNotesPresent)
    && !recovery.scopes.some(scope => scope.reason_code === 'INJURY_SCOPE')) return null;
  const options = {
    training_age_class: goalBackwardTrainingAge(context),
    // Use the returning-athlete ceiling even when the saved training age is advanced.
    consistency_state: 'RETURNING',
    recovery_state: recovery.recovery_state,
    safety_action: recovery.safety_action, safety_scope: recovery.scopes,
    maximum_session_count: context.target.runDaysPerWeek,
    time_constraints: { [context.todayISO]: { available_minutes: context.checkin?.timeAvailable } },
  };
  const weeks = plan.weeks.map(week => ({
    week: week.week, weekly_mileage_target: week.totalMiles,
    days: week.days.map(({ day, date, sessions }) => {
      if (!sessions.length) return { day, choices: { rest: 0 } };
      if (sessions.length !== 1 || sessions[0].kind !== 'run') throw new Error('Unsupported comeback slot');
      const choices = {};
      for (const type of ['recovery', 'easy']) {
        const session = comebackRun(context, week, day, type, sessions[0].distance_miles);
        if (validatePresentationFloor([sessionForSafety(session, date)], options).valid) choices[type] = session.duration_min;
      }
      return { day, choices };
    }),
  }));
  if (weeks.some(week => week.days.some(slot => !Object.keys(slot.choices).length))) return null;
  return { context, plan, options, weeks };
}

function comebackRun(context, week, day, type, distance) {
  return rebuildCanonicalRunSession({
    context, weekNumber: week.week, weekCount: context.target.weeks, phase: week.phase, day, type, distance,
  });
}

function sessionForSafety(session, date) {
  return {
    session_id: session.id, scheduled_local_date: date, workout_family: legacyGoalBackwardFamily(session),
    role: 'RECOVERY', duration_min: session.duration_min, distance_miles: session.distance_miles,
  };
}

// A saved profile can exceed observed load. In a comeback, never use it to
// authorize extra distance or time beyond the normal history window.
function withinObservedLoad(week, sessions, history) {
  const baseline = history.mileageBaseline;
  const observed = history.runLoadInput.windows.find(window => window.days === baseline.observedWindowDays);
  if (!(observed?.duration_s > 0)) return false;
  const completed = week.completedMilesAtGeneration ?? week.completedKnownDistanceLowerBoundMilesAtGeneration;
  const knownMiles = completed == null ? week.totalMiles : week.totalMiles + completed;
  const seconds = sessions.reduce((sum, session) => sum + session.duration_min * 60, 0);
  return Math.round(knownMiles * 10) <= Math.round(baseline.observedLowerBoundWeeklyMiles * 10)
    && seconds <= observed.duration_s * 7 / observed.days;
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validatedComeback(draft, block) {
  if (!block || !exactKeys(draft, ['weeks']) || !Array.isArray(draft.weeks)
    || draft.weeks.length < 4 || draft.weeks.length > block.weeks.length) return null;
  const { options } = block;
  // The model may select a prefix. Validate that exact horizon, including
  // the normal final-week phase, without adding any unselected work.
  const count = draft.weeks.length;
  const context = { ...block.context, target: { ...block.context.target, weeks: count } };
  const plan = { ...block.plan, weeks: block.plan.weeks.slice(0, count) };
  const weeks = [];
  for (const [index, proposed] of draft.weeks.entries()) {
    const week = plan.weeks[index];
    week.phase = phaseForWeek(index + 1, count, false);
    const offered = block.weeks[index];
    if (!exactKeys(proposed, ['week', 'weekly_mileage_target', 'runs']) || proposed.week !== week.week
      || !Number.isFinite(proposed.weekly_mileage_target) || proposed.weekly_mileage_target !== offered.weekly_mileage_target
      || !Array.isArray(proposed.runs) || proposed.runs.length < 4 || proposed.runs.length > 7) return null;
    const runs = new Map();
    for (const run of proposed.runs) {
      if (!exactKeys(run, ['day', 'type', 'duration_min']) || runs.has(run.day)
        || typeof run.type !== 'string' || !Number.isSafeInteger(run.duration_min)) return null;
      const slot = offered.days.find(item => item.day === run.day);
      if (!slot || !Object.hasOwn(slot.choices, run.type) || slot.choices[run.type] !== run.duration_min) return null;
      runs.set(run.day, run);
    }
    const sessions = [];
    for (const day of week.days) {
      const run = runs.get(day.day);
      if (!day.sessions.length) continue;
      if (!run || run.type === 'rest') return null;
      const session = comebackRun(context, week, run.day, run.type, day.sessions[0].distance_miles);
      if (session.type !== run.type || session.duration_min !== run.duration_min) return null;
      day.sessions = [session];
      sessions.push(sessionForSafety(session, day.date));
    }
    week.totalMiles = proposed.weekly_mileage_target;
    const workload = buildGoalBackwardWorkloadEvidence({ ...options, sessions });
    const result = validateGoalBackwardCandidate({ sessions }, { ...options, workload_evidence: workload });
    if (result.valid !== true || workload.valid !== true || !withinObservedLoad(week, sessions, context.history)) return null;
    weeks.push({
      week: week.week, theme: `Week of ${week.startDate}`, weekly_mileage_target: week.totalMiles,
      runs: proposed.runs.map(({ day, type, duration_min }) => ({
        day, type, duration_min, notes: type === 'rest' ? 'Rest day.' : 'Keep the effort conversational. Stop if symptoms return.',
      })),
      milestone_check: 'Review symptoms with your clinician before progressing.',
      warning: 'Do not make up missed sessions.',
    });
  }
  if (!weeks.some(week => week.weekly_mileage_target > 0)
    || validatePlanStructure(plan).valid !== true
    || validateConcurrentPlan(plan, context).valid !== true
    || semanticCandidateErrors(plan, context, context.todayISO).length !== 0) return null;
  return {
    plan_title: 'Return to running', summary: 'Run by time at a comfortable effort. Weekly mileage is an estimate.',
    weeks, general_warnings: ['Follow your clinician’s restrictions. Stop if symptoms return.'],
    return_to_full_training_estimate: 'Review with your clinician.',
  };
}

function parseWeeks(value) {
  if (typeof value === 'number') return value;
  return typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
}

router.post('/comeback-plan', auth, async (req, res) => {
  try {
    const {
      injury_type,
      weeks_out,
      pt_milestone,
      target_race,
      target_weeks,
      current_fitness,
    } = req.body || {};

    // Only the exact running milestone from routes/pt.js is supported.
    // This is a request veto only. Never derive server safety or load from it.
    if (!Object.hasOwn(req.body || {}, 'pt_milestone') || pt_milestone !== 'first_run') {
      return res.status(400).json(FAILURE);
    }
    if (typeof injury_type !== 'string' || !INJURY_TYPES.has(injury_type.trim().toLowerCase())) {
      return res.status(400).json(FAILURE);
    }

    const parsedWeeksOut = parseWeeks(weeks_out);
    if (!Number.isInteger(parsedWeeksOut) || parsedWeeksOut < 1 || parsedWeeksOut > 52) {
      return res.status(400).json({ error: 'weeks_out must be an integer between 1 and 52' });
    }

    if (typeof current_fitness !== 'string' || !current_fitness.trim()) {
      return res.status(400).json({ error: 'current_fitness is required' });
    }

    const parsedFitness = current_fitness.trim().toLowerCase();
    if (!FITNESS_LEVELS.has(parsedFitness)) {
      return res.status(400).json({ error: 'current_fitness must be one of: easy, moderate, high' });
    }

    let parsedTargetWeeks = null;
    if (target_race != null && typeof target_race !== 'string') return res.status(400).json(FAILURE);
    if (target_weeks != null && target_weeks !== '') {
      parsedTargetWeeks = parseWeeks(target_weeks);
      if (!Number.isInteger(parsedTargetWeeks) || parsedTargetWeeks < 1 || parsedTargetWeeks > 104) {
        return res.status(400).json({ error: 'target_weeks must be an integer between 1 and 104 when provided' });
      }
    }

    const sanitizedPayload = {
      injuryType: sanitize(injury_type, 100),
      weeksOut: parsedWeeksOut,
      ptMilestone: sanitize(pt_milestone, 200),
      targetRace: sanitize(target_race, 120),
      targetWeeks: parsedTargetWeeks,
      currentFitness: parsedFitness,
    };

    const planningDateLocal = requestPlanningDate(req, { bodyKeys: [], queryKeys: [] });
    const initial = comebackBlock(await readContext(req.user.id, planningDateLocal));
    if (!initial) return res.status(502).json(FAILURE);
    const draft = await generateComebackDraft(sanitizedPayload, initial.weeks);
    if (!Array.isArray(draft?.weeks) || draft.weeks.length < 4 || draft.weeks.length > 8) {
      return res.status(502).json(FAILURE);
    }
    // Never hold a transaction over inference. Reacquire safety and load before
    // validating the actual selections, including injuries recorded meanwhile.
    const current = comebackBlock(await readContext(req.user.id, planningDateLocal));
    if (current?.context.todayISO !== initial.context.todayISO) return res.status(502).json(FAILURE);
    const plan = validatedComeback(draft, current);
    return plan ? res.json(plan) : res.status(502).json(FAILURE);
  } catch {
    console.error('Comeback plan unavailable');
    return res.status(500).json(FAILURE);
  }
});

module.exports = router;
