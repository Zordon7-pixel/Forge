// Deterministic race reconciliation + travel/no-gym helper smoke.
// Run: node frontend/test/travelTraining.smoke.mjs

import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  currentTrainingRestriction,
  deriveRacePlanReconciliation,
  deriveTravelTrainingChoices,
  normalizeTravelWorkoutOverride,
  selectTrainingInjury,
} from '../src/lib/travelTraining.js'

const today = '2026-08-03'
const awayContext = { status: 'away', confidence: 'high', distanceBand: 'over_150_miles', reason: 'confirmed_away_from_home' }
const homeContext = { status: 'home', confidence: 'high', distanceBand: 'within_15_miles', reason: 'within_home_training_area' }
const unknownContext = { status: 'unknown', confidence: 'none', distanceBand: 'unknown', reason: 'insufficient_home_history' }
const armyGoal = { raceId: 'army', name: 'Army Ten-Miler', dateISO: '2026-10-11' }
const army = {
  id: 'army', race_name: 'Army Ten-Miler', race_date: '2026-10-11', status: 'upcoming', goal_time_seconds: 5220,
}
const yonkers = {
  id: 'yonkers', race_name: 'Yonkers Half Marathon', race_date: '2026-09-20', status: 'upcoming', goal_time_seconds: 7200,
}

const direct = deriveRacePlanReconciliation({ calendarGoals: [armyGoal], savedRaces: [army, yonkers], todayISO: today })
assert.equal(direct.kind, 'direct')
assert.deepEqual(direct.orderedRaceIds, ['yonkers', 'army'])
assert.equal(direct.missingRace.race_name, 'Yonkers Half Marathon')

assert.equal(deriveRacePlanReconciliation({
  calendarGoals: [armyGoal, { raceId: 'yonkers', name: yonkers.race_name, dateISO: yonkers.race_date }],
  savedRaces: [army, yonkers], todayISO: today,
}), null, 'already-combined plans do not reconcile again')

const closeRace = { ...yonkers, id: 'close', race_date: '2026-09-25' }
assert.equal(deriveRacePlanReconciliation({ calendarGoals: [armyGoal], savedRaces: [army, closeRace], todayISO: today })?.kind, 'review')
assert.equal(deriveRacePlanReconciliation({ calendarGoals: [armyGoal], savedRaces: [army, { ...yonkers, race_date: '2026-07-20' }], todayISO: today }), null)
assert.equal(deriveRacePlanReconciliation({ calendarGoals: [armyGoal], savedRaces: [army, { ...yonkers, goal_time_seconds: 0 }], todayISO: today }), null)
assert.equal(deriveRacePlanReconciliation({
  calendarGoals: [armyGoal],
  savedRaces: [army, { ...army, id: 'duplicate-army' }],
  todayISO: today,
}), null, 'duplicate race/date identity is not a second goal')

const ambiguous = deriveRacePlanReconciliation({
  calendarGoals: [armyGoal],
  savedRaces: [army, yonkers, { id: 'november', race_name: 'November 10K', race_date: '2026-11-15', status: 'upcoming', goal_time_seconds: 3000 }],
  todayISO: today,
})
assert.equal(ambiguous.kind, 'review')
assert.equal(ambiguous.reason, 'ambiguous')

const liftExecution = {
  hasPlan: true, hasDay: true, isRest: false, date: today, week: 5,
  sessions: [{ id: 'lift-5', kind: 'lift', completed: false }],
  run: null,
  lift: { id: 'lift-5', kind: 'lift', completed: false },
}
const green = { available: true, score: 80, band: 'GREEN' }
const travelingLift = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: '["traveling"]' },
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: false,
  travelContext: awayContext,
})
assert.equal(travelingLift.shouldPrompt, true)
assert.ok(travelingLift.choices.some((choice) => choice.kind === 'bodyweight_strength' && choice.sessionId === 'lift-5'))
assert.ok(travelingLift.choices.some((choice) => choice.kind === 'recovery'))
assert.ok(travelingLift.choices.some((choice) => choice.kind === 'keep'))

const scheduledRun = { id: 'run-5', kind: 'run', type: 'easy', distance_miles: 4, target_zone: 'Zone 2', completed: false }
const runExecution = {
  hasPlan: true, hasDay: true, isRest: false, date: today, week: 5,
  sessions: [scheduledRun], run: scheduledRun, lift: null,
}
const travelingRun = deriveTravelTrainingChoices({
  execution: runExecution,
  checkinData: { lifeFlags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: false,
  travelContext: awayContext,
})
const scheduledChoice = travelingRun.choices.find((choice) => choice.kind === 'scheduled_run')
assert.equal(scheduledChoice.routeState.planSessionId, 'run-5')
assert.equal(scheduledChoice.routeState.currentWeek, 5)
assert.equal(scheduledChoice.routeState.scheduledRun, scheduledRun)

const ordinaryRun = deriveTravelTrainingChoices({
  execution: runExecution,
  checkinData: { life_flags: [] },
  adaptationProposal: null,
  readiness: green,
})
assert.equal(ordinaryRun.shouldPrompt, false, 'ordinary planned run does not add duplicate coaching')
assert.equal(ordinaryRun.needsLocation, true, 'an unfinished scheduled run is relevant before location is known')

// Reports are newest first. A mild report must not mask an older safety hold.
const mild = { id: 'newer', pain_level: 2 }
const severe = { id: 'older', pain_level: 8 }
assert.equal(selectTrainingInjury([mild, severe]), severe)
const invalidPain = [null, '2', -1, 2.5].map(pain_level => ({ pain_level }))
for (const entry of [severe, { unknown: true }, null, {}, ...invalidPain]) {
  const selected = selectTrainingInjury([mild, entry])
  assert.equal(currentTrainingRestriction(runExecution, null, selected)?.blocked, true, JSON.stringify(entry))
}
assert.deepEqual(selectTrainingInjury(undefined), { unknown: true })
const mildOnly = selectTrainingInjury([mild, { id: 'older', pain_level: 3 }])
assert.equal(mildOnly, mild)
assert.equal(currentTrainingRestriction(runExecution, null, mildOnly)?.blocked, false)
assert.equal(selectTrainingInjury([]), null)

// Stale daily details can race a newer injury read on both Dashboard and Plan.
for (const activeInjury of [{ id: 'neck', pain_level: 9 }, { unknown: true }]) {
  const checkinData = { life_flags: '["traveling"]' }
  const restriction = currentTrainingRestriction(runExecution, checkinData, activeInjury)
  assert.equal(restriction.blocked, true)
  assert.match(restriction.message, /safety hold/i)
  const travel = deriveTravelTrainingChoices({ execution: runExecution, checkinData, activeInjury,
    readiness: { available: true, score: 95 }, travelContext: { status: 'away' } })
  assert.deepEqual(travel.choices, [])
  assert.equal(travel.needsLocation, false)
}
const advisory = { blocked: false, code: 'ACTIVE_INJURY' }
const hold = { blocked: true, code: 'INJURY_HOLD' }
for (const [execution, checkinData] of [
  [{ ...runExecution, restriction: hold }, { restriction: advisory }],
  [{ ...runExecution, restriction: advisory }, { restriction: hold }],
]) {
  assert.equal(currentTrainingRestriction(execution, checkinData), hold)
  assert.deepEqual(deriveTravelTrainingChoices({ execution, checkinData, readiness: green }).choices, [])
}

const scheduledRunWithoutReadiness = deriveTravelTrainingChoices({
  execution: runExecution,
  readiness: { available: false, score: null, band: null },
  activeInjury: null,
  hasRunRecordedToday: false,
  travelContext: awayContext,
})
assert.equal(scheduledRunWithoutReadiness.shouldPrompt, true,
  'location gating must not add a readiness paywall to an existing scheduled run')

const restExecution = { hasPlan: true, hasDay: true, isRest: true, date: today, week: 5, sessions: [], run: null, lift: null }
const gapProposal = { status: 'proposal', evidence: [{ signal: 'run_gap', daysSinceRun: 8 }] }
const genericTrainingGapProposal = { status: 'proposal', evidence: [{ signal: 'training_gap', daysSinceRun: 8 }] }
const recoveryChoices = deriveTravelTrainingChoices({
  execution: restExecution,
  adaptationProposal: gapProposal,
  readiness: { available: true, score: 58, band: 'AMBER' },
  activeInjury: null,
  hasRunRecordedToday: false,
  travelContext: awayContext,
})
const recoveryRun = recoveryChoices.choices.find((choice) => choice.kind === 'recovery_run')
assert.ok(recoveryRun)
assert.equal(recoveryRun.workout.duration_min, 20)
assert.ok(recoveryRun.workout.distance_miles <= 2)
assert.equal(recoveryRun.workout.target_zone, 'Zone 1-2')
assert.equal(recoveryRun.workout.walking_allowed, true)
assert.equal(recoveryRun.routeState.planSessionId, null)

for (const unsafe of [
  { activeInjury: { id: 'injury-1' }, readiness: green, hasRunRecordedToday: false },
  { activeInjury: null, readiness: { available: true, score: 30, band: 'RED' }, hasRunRecordedToday: false },
  { activeInjury: null, readiness: { available: false, score: null, band: null }, hasRunRecordedToday: false },
  { activeInjury: null, readiness: green, hasRunRecordedToday: true },
]) {
  const result = deriveTravelTrainingChoices({ execution: restExecution, adaptationProposal: gapProposal, ...unsafe })
  assert.equal(result.choices.some((choice) => choice.kind === 'recovery_run'), false)
}

const genericGapChoices = deriveTravelTrainingChoices({
  execution: restExecution,
  adaptationProposal: genericTrainingGapProposal,
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: false,
})
assert.equal(genericGapChoices.shouldPrompt, false)
assert.equal(genericGapChoices.choices.some((choice) => choice.kind === 'recovery_run'), false)

const combinedExecution = {
  ...runExecution,
  sessions: [scheduledRun, liftExecution.lift],
  lift: liftExecution.lift,
}
const verifiedAwayChoices = deriveTravelTrainingChoices({
  execution: combinedExecution,
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: false,
  travelContext: awayContext,
})
assert.equal(verifiedAwayChoices.shouldPrompt, true)
assert.ok(verifiedAwayChoices.choices.some((choice) => choice.kind === 'scheduled_run'))
assert.ok(verifiedAwayChoices.choices.some((choice) => choice.kind === 'bodyweight_strength'))

for (const travelContext of [
  homeContext,
  unknownContext,
  { status: 'unknown', reason: 'location_denied' },
  { status: 'unknown', reason: 'location_timeout' },
]) {
  const gated = deriveTravelTrainingChoices({
    execution: combinedExecution,
    checkinData: { life_flags: ['traveling'] },
    readiness: green,
    activeInjury: null,
    hasRunRecordedToday: false,
    travelContext,
  })
  assert.equal(gated.shouldPrompt, false, `${travelContext.reason} must suppress the automatic prompt`)
}

const alreadyRan = deriveTravelTrainingChoices({
  execution: runExecution,
  adaptationProposal: gapProposal,
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: true,
  travelContext: awayContext,
})
assert.equal(alreadyRan.shouldPrompt, false, 'a recorded run suppresses scheduled-run and run-gap choices')
assert.equal(alreadyRan.choices.some((choice) => ['scheduled_run', 'recovery_run'].includes(choice.kind)), false)

const allWorkComplete = deriveTravelTrainingChoices({
  execution: {
    ...combinedExecution,
    sessions: [{ ...scheduledRun, completed: true }, { ...liftExecution.lift, completed: true }],
    run: { ...scheduledRun, completed: true },
    lift: { ...liftExecution.lift, completed: true },
  },
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  hasRunRecordedToday: true,
  travelContext: awayContext,
})
assert.equal(allWorkComplete.shouldPrompt, false)
assert.equal(allWorkComplete.needsLocation, false, 'all completed work must not request foreground location')
assert.deepEqual(allWorkComplete.choices, [])

const completedLift = deriveTravelTrainingChoices({
  execution: { ...liftExecution, lift: { ...liftExecution.lift, completed: true } },
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  travelContext: awayContext,
})
assert.equal(completedLift.shouldPrompt, false, 'a completed lift suppresses its no-equipment choice')
assert.equal(completedLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)

const retainedRestLift = {
  ...liftExecution.lift,
  type: 'rest',
  workout_type: 'rest',
  checkin_override: { action: 'rest', label: 'Changed to rest from daily check-in' },
}
const safetyRestLift = deriveTravelTrainingChoices({
  execution: {
    ...liftExecution,
    type: 'rest',
    workout_type: 'rest',
    checkinOverride: { action: 'rest', label: 'Changed to rest from daily check-in' },
    sessions: [retainedRestLift],
    lift: retainedRestLift,
  },
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  travelContext: awayContext,
})
assert.equal(safetyRestLift.shouldPrompt, false, 'day-level safety rest suppresses a retained lift travel prompt')
assert.equal(safetyRestLift.needsLocation, false, 'safety rest never requests location for a strength handoff')
assert.equal(safetyRestLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)

const sessionRestLift = deriveTravelTrainingChoices({
  execution: {
    ...liftExecution,
    sessions: [retainedRestLift],
    lift: retainedRestLift,
  },
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  travelContext: awayContext,
})
assert.equal(sessionRestLift.shouldPrompt, false, 'a rest-labelled retained lift cannot become bodyweight strength')
assert.equal(sessionRestLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)

const staleTravelFlagAtHome = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: null,
  travelContext: homeContext,
})
assert.equal(staleTravelFlagAtHome.shouldPrompt, false, 'a stale traveling flag cannot override verified home context')

const injuredLift = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: ['traveling'] },
  readiness: green,
  activeInjury: { id: 'injury-1' },
})
assert.equal(injuredLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)
const checkinInjuredLift = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: '["traveling","injured"]' },
  readiness: green,
  activeInjury: null,
})
assert.equal(checkinInjuredLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), true, 'the injured life flag alone is advisory')
const poorLift = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: ['traveling'] },
  readiness: { available: true, score: 30, band: 'RED' },
  activeInjury: null,
})
assert.equal(poorLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)
const unknownReadinessLift = deriveTravelTrainingChoices({
  execution: liftExecution,
  checkinData: { life_flags: ['traveling'] },
  readiness: { available: false, score: null, band: null },
  activeInjury: null,
})
assert.equal(unknownReadinessLift.choices.some((choice) => choice.kind === 'bodyweight_strength'), false)

const normalized = normalizeTravelWorkoutOverride({
  travelRecovery: true,
  source: 'travel_recovery',
  date: today,
  duration_min: 180,
  distance_miles: 20,
  target_zone: 'Zone 5',
  pace_target: 'Sprint uphill intervals at race pace',
  planSessionId: 'steal-plan-credit',
  currentWeek: 99,
})
assert.equal(normalized.duration_min, 20)
assert.equal(normalized.distance_miles, 2)
assert.equal(normalized.target_zone, 'Zone 1-2')
assert.match(normalized.pace_target, /conversational/i)
assert.equal(normalized.planSessionId, null)
assert.equal(normalized.currentWeek, null)
assert.doesNotMatch(`${normalized.title} ${normalized.pace_target} ${normalized.steps.join(' ')}`, /sprint|hill|interval|tempo|race effort/i)
assert.equal(normalizeTravelWorkoutOverride({ type: 'tempo', planSessionId: 'bad' }), null)
assert.equal(normalizeTravelWorkoutOverride({ travelRecovery: true, type: 'tempo' }), null)

const planSource = fs.readFileSync(new URL('../src/pages/Plan.jsx', import.meta.url), 'utf8')
assert.match(planSource, /previewAndApplyPlan\('\/plans\/generate-for-races',\s*\{\s*race_ids:\s*racePlanReconciliation\.orderedRaceIds,?\s*\}\)/,
  'adding a protected race must use the reviewed candidate lifecycle')
assert.match(planSource, /setRaceReconciliationNotice[\s\S]*await loadAll\(\)/)
assert.match(planSource, /disabled=\{busy\}/)

const promptSource = fs.readFileSync(new URL('../src/components/TravelTrainingPrompt.jsx', import.meta.url), 'utf8')
assert.match(promptSource, /api\.post\('\/plans\/today\/bodyweight-alternative'/)
assert.match(promptSource, /api\.post\('\/travel-context', payload\)/)
assert.match(promptSource, /if \(!result\.needsLocation \|\| dismissed \|\| !resolvedDate\)/,
  'foreground location must only run for an unfinished meaningful travel choice')
assert.match(promptSource, /requestNativeRunLocation\(BackgroundGeolocation, LOCATION_TIMEOUT_MS\)/)
assert.match(promptSource, /requestWebRunLocation\([^)]*navigator\.geolocation[^)]*LOCATION_TIMEOUT_MS\)/)
assert.match(promptSource, /localStorage\.setItem\(dismissalKey\(resolvedDate\), '1'\)/,
  'dismissal must survive a new app session for the local date')
assert.doesNotMatch(promptSource, /sessionStorage/)
assert.match(promptSource, /planSessionId:\s*choice\.sessionId[\s\S]*currentWeek:\s*choice\.currentWeek/)
assert.match(promptSource, /min-h-11[\s\S]*role="status"|role="status"[\s\S]*min-h-11/)

const logRunSource = fs.readFileSync(new URL('../src/pages/LogRun.jsx', import.meta.url), 'utf8')
assert.match(logRunSource, /normalizeTravelWorkoutOverride\(location\.state\?\.travelWorkoutOverride\)/)

console.log('TRAVEL TRAINING FRONTEND SMOKE OK')
