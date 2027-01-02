import assert from 'node:assert/strict'
import { Decoder, Stream } from '@garmin/fitsdk'
import { watchRunPlan } from './fixtures/watchRun.mjs'
import { validateSurfaceManifest } from '../src/lib/dailyExecutionCore.js'
import { workoutStartDecision } from '../src/lib/todayPlanAccess.js'
import { treadmillPresentation } from '../src/lib/treadmillPresentation.js'
import delivery from '../src/services/WatchDeliveryService.js'
import {
  buildAcceptedCanonicalWorkout,
  buildFitWorkoutRepresentation,
  decodeFitStepMetadata,
  encodeWorkoutFit,
} from '../src/services/fit/encodeWorkoutFit.js'

function decodeFit(bytes) {
  const stream = Stream.fromByteArray(Array.from(bytes))
  if (typeof Decoder.decodeMessageStream === 'function') {
    const result = Decoder.decodeMessageStream(stream)
    return {
      messages: result.messages || result,
      errors: result.errors || [],
    }
  }
  const decoder = new Decoder(stream)
  assert.equal(decoder.isFIT(), true, 'encoded file should have a FIT header')
  assert.equal(decoder.checkIntegrity(), true, 'encoded file should pass FIT integrity checks')
  return decoder.read()
}

function firstMessage(messages, key) {
  const value = messages[key]
  return Array.isArray(value) ? value[0] : value
}

function messageList(messages, key) {
  const value = messages[key]
  if (Array.isArray(value)) return value
  return value ? [value] : []
}

function distanceMeters(step) {
  if (Number.isFinite(Number(step.durationDistance))) return Number(step.durationDistance)
  if (Number.isFinite(Number(step.durationValue))) return Number(step.durationValue) / 100
  return NaN
}

function durationSeconds(step) {
  if (Number.isFinite(Number(step.durationTime))) return Number(step.durationTime)
  if (Number.isFinite(Number(step.durationValue))) return Number(step.durationValue) / 1000
  return NaN
}

function forgeMetadata(value, prefix) {
  assert.ok(String(value || '').startsWith(prefix), `metadata should begin with ${prefix}`)
  return JSON.parse(String(value).slice(prefix.length))
}

function assertWorkoutRoundTrip(workout, checks = {}) {
  const bytes = encodeWorkoutFit(workout)
  assert.ok(bytes instanceof Uint8Array, 'encoder should return Uint8Array')

  const { messages, errors } = decodeFit(bytes)
  assert.deepEqual(errors, [], 'decoder should report no errors')

  const fileId = firstMessage(messages, 'fileIdMesgs')
  const workoutMessage = firstMessage(messages, 'workoutMesgs')
  const steps = messageList(messages, 'workoutStepMesgs')

  assert.equal(fileId?.type, 'workout', 'file type should be workout')
  assert.equal(workoutMessage?.numValidSteps, workout.steps.length, 'workout step count should match input')
  assert.equal(steps.length, workout.steps.length, 'decoded step count should match input')

  if (checks.intensities) {
    assert.equal(steps[0]?.intensity, 'warmup', 'first step should be warmup')
    assert.equal(steps[steps.length - 1]?.intensity, 'cooldown', 'last step should be cooldown')
  }

  if (checks.distanceStepIndex !== undefined) {
    const meters = distanceMeters(steps[checks.distanceStepIndex])
    assert.ok(Math.abs(meters - checks.expectedMeters) < 2, `distance step should be about ${checks.expectedMeters}m`)
  }
}

const runWorkout = {
  schemaVersion: 1,
  source: 'forge',
  kind: 'run',
  title: 'Forge Zone 2 Run',
  activity: 'running',
  goal: { type: 'distance', value: 3, unit: 'mile' },
  targets: { paceSecondsPerMile: null, heartRateZone: 2, effort: null },
  steps: [
    { type: 'time', label: 'Warm up easy', durationSeconds: 300 },
    { type: 'distance', label: 'Main run', distanceMiles: 3, heartRateZone: 2 },
    { type: 'time', label: 'Cool down easy', durationSeconds: 300 },
  ],
  notes: '',
}

const strengthWorkout = {
  schemaVersion: 1,
  source: 'forge',
  kind: 'strength',
  title: 'Forge Strength',
  activity: 'functionalStrengthTraining',
  goal: { type: 'open' },
  targets: { paceSecondsPerMile: null, heartRateZone: null, effort: null },
  steps: [
    { type: 'instruction', label: 'Warm up mobility', durationSeconds: 300 },
    { type: 'instruction', label: 'Squat 3x5' },
    { type: 'instruction', label: 'Cool down breathing', durationSeconds: 300 },
  ],
  notes: '',
}

const canonicalHash = 'c'.repeat(64)
const canonicalSession = {
  canonical_workout_schema_version: 1,
  session_id: 'session-fit-exact-1',
  session_revision: 4,
  plan_id: 'plan-fit-1',
  plan_revision: 9,
  decision_id: 'decision-fit-1',
  role: 'PRIMARY_KEY',
  workout_family: 'interval_run',
  title: 'Metric repeats',
  scheduled_local_date: '2026-08-18',
  timezone: 'America/New_York',
  steps: [
    { step_id: 'warmup', type: 'warmup', order: 1, target: { duration_s: 301 }, provenance: [] },
    {
      step_id: 'repeat', type: 'repeat', order: 2, repeat_count: 3, target: {}, provenance: [],
      children: [
        { step_id: 'work', type: 'interval', order: 1, target: { distance_m: 1000, pace_range_s_per_km: { minimum: 235, maximum: 245 } }, provenance: [] },
        { step_id: 'recover', type: 'recovery', order: 2, target: { duration_s: 91 }, provenance: [] },
      ],
    },
    { step_id: 'cooldown', type: 'cooldown', order: 3, target: { duration_s: 299 }, provenance: [] },
  ],
  target_provenance: [],
  safety_scope: ['RUN', 'IMPACT'],
  executability: 'EXECUTABLE',
  capability: { classification: 'FULLY_STRUCTURED', manual_step_ids: [], unsupported_step_ids: [] },
  content_hash: canonicalHash,
}

function canonicalManifest(session = canonicalSession, overrides = {}) {
  return {
    schema_version: 'goal_backward_surface_manifest_v1',
    surface_revision: 6,
    feature_mode: 'on',
    v24_surface_enabled: true,
    status: 'accepted',
    identity: {
      decision_id: session.decision_id,
      plan_id: session.plan_id,
      plan_revision: session.plan_revision,
    },
    safety: { action: 'MONITOR', scope: session.safety_scope, reason_codes: ['MONITOR_RECOVERY'] },
    sessions: [session],
    ...overrides,
  }
}

try {
  assertWorkoutRoundTrip(runWorkout, {
    intensities: true,
    distanceStepIndex: 1,
    expectedMeters: 3 * 1609.344,
  })
  assertWorkoutRoundTrip(strengthWorkout, { intensities: true })

  const canonicalRequest = {
    surfaceManifest: canonicalManifest(),
    sessionId: canonicalSession.session_id,
    exportRevision: 2,
  }
  const representation = buildFitWorkoutRepresentation(canonicalRequest)
  assert.deepEqual(representation.identity, {
    session_id: canonicalSession.session_id,
    session_revision: 4,
    plan_id: canonicalSession.plan_id,
    plan_revision: 9,
    surface_revision: 6,
    export_revision: 2,
    content_hash: canonicalHash,
  })
  assert.equal(representation.capability.classification, 'FULLY_STRUCTURED')
  assert.deepEqual(representation.steps.map((step) => step.canonical_type), [
    'warmup', 'interval', 'recovery', 'repeat', 'cooldown',
  ])

  const { messages: canonicalMessages, errors: canonicalErrors } = decodeFit(encodeWorkoutFit(canonicalRequest))
  assert.deepEqual(canonicalErrors, [])
  const canonicalWorkoutMessage = firstMessage(canonicalMessages, 'workoutMesgs')
  const canonicalSteps = messageList(canonicalMessages, 'workoutStepMesgs')
  assert.equal(canonicalWorkoutMessage.numValidSteps, 5)
  assert.equal(canonicalSteps.length, 5)
  assert.deepEqual(
    forgeMetadata(canonicalWorkoutMessage.wktDescription, 'FORGE_META:'),
    {
      sid: representation.identity.session_id,
      sr: representation.identity.session_revision,
      pid: representation.identity.plan_id,
      pr: representation.identity.plan_revision,
      sfr: representation.identity.surface_revision,
      er: representation.identity.export_revision,
      hash: representation.identity.content_hash,
      cap: 'FULL',
    },
  )
  assert.ok(Math.abs(durationSeconds(canonicalSteps[0]) - 301) <= 1, 'duration must round-trip within ±1 s')
  assert.ok(Math.abs(distanceMeters(canonicalSteps[1]) - 1000) <= 2, 'distance must round-trip within ±2 m')
  assert.ok(Math.abs(Number(canonicalSteps[1].customTargetSpeedLow) - (1000 / 245)) <= 0.001, 'slow pace bound must round-trip in canonical metric units')
  assert.ok(Math.abs(Number(canonicalSteps[1].customTargetSpeedHigh) - (1000 / 235)) <= 0.001, 'fast pace bound must round-trip in canonical metric units')
  assert.ok(canonicalSteps[1].customTargetSpeedLow >= 1000 / 245)
  assert.ok(canonicalSteps[1].customTargetSpeedHigh <= 1000 / 235)
  assert.equal(durationSeconds(canonicalSteps[2]), 91)
  assert.equal(durationSeconds(canonicalSteps[4]), 299)
  assert.equal(canonicalSteps[3].durationType, 'repeatUntilStepsCmplt')
  assert.equal(canonicalSteps[3].durationStep, 1)
  assert.equal(canonicalSteps[3].repeatSteps, 3)
  assert.deepEqual(canonicalSteps.map((step) => {
    const metadata = forgeMetadata(step.notes, 'FORGE_STEP:')
    return [metadata.step_id, metadata.type, metadata.order, metadata.repeat_count || null]
  }), [
    ['warmup', 'warmup', 1, null],
    ['work', 'interval', 1, null],
    ['recover', 'recovery', 2, null],
    ['repeat', 'repeat', 2, 3],
    ['cooldown', 'cooldown', 3, null],
  ])

  // The planned-run UI passes the accepted workout, never displayed speed text.
  const effortSession = structuredClone(canonicalSession)
  effortSession.steps[1].children[0].target.pace_range_s_per_km = [300, 330]
  effortSession.steps[1].children[1].target.rpe_range = [2, 3]
  effortSession.capability.classification = 'PARTIALLY_STRUCTURED'
  const accepted = buildAcceptedCanonicalWorkout({ surfaceManifest: canonicalManifest(effortSession) })
  const original = structuredClone(accepted)
  const { messages: effortMessages, errors: effortErrors } = decodeFit(encodeWorkoutFit(accepted))
  assert.deepEqual(effortErrors, [])
  const effortSteps = messageList(effortMessages, 'workoutStepMesgs')
  assert.equal(effortSteps[1].targetType, 'speed')
  assert.equal(effortSteps[1].customTargetSpeedLow, 3.031)
  assert.equal(effortSteps[1].customTargetSpeedHigh, 3.333)
  assert.equal(effortSteps[2].targetType, 'open')
  assert.deepEqual(forgeMetadata(effortSteps[2].notes, 'FORGE_STEP:').target.rpe_range, [2, 3])
  assert.equal(effortSteps[3].repeatSteps, 3)
  assert.deepEqual(accepted, original)
  assert.throws(() => encodeWorkoutFit({
    ...accepted, canonical_manifest: { ...accepted.canonical_manifest, status: 'rejected' },
  }), error => error.code === 'CANONICAL_MANIFEST_NOT_ACCEPTED')

  const station = {
    step_id: 'station-row', type: 'station', order: 2,
    target: { repetitions: 20, load_kg: 16 }, provenance: [],
  }
  const hybridSession = {
    ...canonicalSession,
    session_id: 'session-fit-hybrid-1',
    workout_family: 'hyrox_compromised',
    steps: [
      { step_id: 'hybrid-run', type: 'run', order: 1, target: { distance_m: 1000 }, provenance: [] },
      station,
    ],
    capability: { classification: 'PARTIALLY_STRUCTURED', manual_step_ids: ['station-row'], unsupported_step_ids: [] },
    content_hash: 'd'.repeat(64),
  }
  const hybridRequest = { surfaceManifest: canonicalManifest(hybridSession), sessionId: hybridSession.session_id }
  const hybrid = buildFitWorkoutRepresentation(hybridRequest)
  assert.equal(hybrid.capability.classification, 'PARTIALLY_STRUCTURED')
  assert.equal(hybrid.steps[1].capability.classification, 'MANUAL_COMPONENTS_REQUIRED')
  const { messages: hybridMessages } = decodeFit(encodeWorkoutFit(hybridRequest))
  const hybridSteps = messageList(hybridMessages, 'workoutStepMesgs')
  assert.equal(hybridSteps.length, 2, 'manual station marker must not be silently omitted')
  assert.match(hybridSteps[1].wktStepName, /^Manual:/)
  assert.equal(forgeMetadata(hybridSteps[1].notes, 'FORGE_STEP:').type, 'station')

  const blockedSession = { ...canonicalSession, executability: 'NOT_EXECUTABLE', content_hash: 'e'.repeat(64) }
  const blockedRequest = {
    surfaceManifest: canonicalManifest(blockedSession, {
      safety: { action: 'FULL_REST', scope: ['ALL'], reason_codes: ['FULL_REST'] },
    }),
    sessionId: blockedSession.session_id,
  }
  assert.throws(
    () => encodeWorkoutFit(blockedRequest),
    (error) => error?.code === 'WORKOUT_NOT_EXECUTABLE',
    'a safety-blocked canonical session must not export',
  )
  const paced = {
    pace_range_s_per_km: { minimum: 300, maximum: 330 },
    reference_pace_range_s_per_km: { minimum: 280, maximum: 340 },
    cadence_range_spm: { minimum: 170, maximum: 180 },
    heart_rate_range_bpm: { minimum: 130, maximum: 145 },
    rest_s: 50,
    stop_ceiling: { maximum_pace_s_per_km: 296, maximum_rpe: 8, maximum_heart_rate_bpm: 170, maximum_duration_s: 500 },
  }
  for (const options of [{}, { repeat: true }, { repeat: true, timed: true },
    { repeat: true, projected: true }, { repeat: true, projected: true, workTargets: paced }]) {
    const fixture = watchRunPlan(options)
    const snapshot = structuredClone(fixture)
    const { plan, user_plan: userPlan, surface_manifest: manifest } = fixture
    const session = manifest.sessions[0]
    const sessionId = session.session_id
    const surface = validateSurfaceManifest({ plan, userPlan, manifest })
    assert.equal(surface.status, 'accepted')
    assert.equal(workoutStartDecision({ execution: { surface }, sessionId, activity: { kind: 'run' } }).allowed, true)
    for (const field of ['steps', 'target_provenance']) {
      const drift = structuredClone(plan)
      drift.plan_data.weeks[0].days[0].sessions[0][field] = []
      assert.equal(validateSurfaceManifest({ plan: drift, userPlan, manifest }).status, 'blocked')
    }
    const structured = delivery.buildStructuredWorkout({ surfaceManifest: manifest, sessionId })
    const apple = delivery.buildWatchRepresentation(structured)
    const fit = delivery.buildFitRepresentation(structured)
    const expectedGoal = options.timed ? { type: 'time', value: 26.5, unit: 'minute' }
      : { type: 'distance', value: 5000 / 1609.344, unit: 'mile' }
    assert.deepEqual(apple.goal, expectedGoal)
    const withoutTotals = structuredClone(structured)
    withoutTotals.derived_totals = {}
    assert.deepEqual(delivery.buildWatchRepresentation(withoutTotals).goal, expectedGoal)
    assert.equal(apple.targetPaceSecondsPerMile, null)
    assert.equal(apple.capability.classification, 'PARTIALLY_STRUCTURED')
    for (const payload of [apple, fit]) {
      assert.deepEqual(payload.canonical_steps, session.steps)
      assert.deepEqual(payload.target_provenance, session.target_provenance)
      assert.deepEqual(payload.identity, structured.identity)
    }
    if (options.projected) assert.match(fit.steps[1].step_id, /^projected-road-quality-[a-f0-9]{24}-work-repeat$/)
    else {
      assert.match(fit.steps[0].step_id, /^adaptive-[a-f0-9]{24}-1$/)
      if (options.repeat) assert.match(fit.steps[1].step_id, /^adaptive-[a-f0-9]{24}-2-1$/)
    }

    const { messages, errors } = decodeFit(encodeWorkoutFit(structured))
    assert.deepEqual(errors, [])
    const header = firstMessage(messages, 'workoutMesgs')
    const meta = forgeMetadata(header.wktDescription, 'FORGE_META:')
    assert.equal(meta.sid, sessionId)
    assert.equal(meta.pid, session.plan_id)
    assert.equal(meta.hash, session.content_hash)
    assert.equal(meta.cap, 'PARTIAL')
    assert.ok(Buffer.byteLength(header.wktDescription) <= 254)
    const steps = messageList(messages, 'workoutStepMesgs')
    assert.equal(header.numValidSteps, steps.length)
    assert.deepEqual(steps.map(step => step.wktStepName), options.repeat
      ? ['Warm-up', 'Interval', 'Recovery', 'Repeat', 'Cool-down'] : ['Warm-up', 'Run', 'Cool-down'])
    for (const [index, step] of steps.entries()) {
      assert.ok(Buffer.byteLength(step.notes) <= 254)
      const decoded = decodeFitStepMetadata(step.notes, meta.sid)
      const expected = fit.steps[index]
      assert.deepEqual(decoded, {
        step_id: expected.step_id, type: expected.canonical_type, order: expected.order,
        ...(expected.parent_step_id ? { parent_step_id: expected.parent_step_id } : {}),
        ...(expected.repeat_count ? { repeat_count: expected.repeat_count } : {}),
        classification: 'PARTIALLY_STRUCTURED', target: expected.target,
      })
      if (expected.type === 'repeat') continue
      if (options.timed) assert.equal(durationSeconds(step), expected.target.duration_s)
      else assert.equal(distanceMeters(step), expected.target.distance_m)
      assert.equal(step.targetType, expected.target.pace_range_s_per_km ? 'speed' : 'open')
    }
    if (options.repeat) {
      assert.equal(steps[3].durationType, 'repeatUntilStepsCmplt')
      assert.equal(steps[3].durationStep, 1)
      assert.equal(steps[3].repeatSteps, 3)
      assert.equal(decodeFitStepMetadata(steps[1].notes, meta.sid).parent_step_id, session.steps[1].step_id)
    }
    const copy = delivery.formatFallbackText(structured, treadmillPresentation(session, 'metric'))
    assert.ok(copy.includes(options.timed ? 'Treadmill · 26 min 30 sec' : 'Treadmill · 5000 m'))
    assert.doesNotMatch(copy, /adaptive-|projected-|candidate-plan-|[{}\[\]_"\\]|revision/i)
    assert.match(copy, /Warm-up .*RPE: 2–3/)
    assert.match(copy, /Cool-down .*RPE: 2–3/)
    assert.match(copy, /Stop for sharp pain/)
    if (options.repeat) assert.match(copy, /Repeat × 3\n  1\. Interval .*RPE: 7–8.*\n  2\. Recovery .*RPE: 2–3/)
    if (options.workTargets) {
      assert.equal(steps[1].customTargetSpeedLow, 3.031)
      assert.equal(steps[1].customTargetSpeedHigh, 3.333)
      assert.match(copy, /Cadence .*170–180 .*Reference only .*280–340 .*11\.0–12\.0 km\/h .*Stop ceiling: 12\.1 km\/h, maximum rpe: 8/)
      assert.match(delivery.formatFallbackText(structured, treadmillPresentation(session, 'imperial')), /6\.8–7\.4 mph .*Stop ceiling: 7\.5 mph/)
    } else assert.doesNotMatch(copy, /km\/h|mph|pace/i)
    assert.deepEqual(fixture, snapshot)
  }
  const timePrimary = watchRunPlan({ repeat: true }).surface_manifest
  timePrimary.sessions[0].prescription_basis = 'time'
  assert.deepEqual(delivery.buildWatchRepresentation({ surfaceManifest: timePrimary }).goal,
    { type: 'time', value: 26.5, unit: 'minute' })
  // Gap2: old Watch notes are a JS payload; FIT remains FORGE_META/FORGE_STEP.
  const { default: gap2 } = await import('../../backend/test/canonicalExecutionCriteria.smoke.js')
  const saved = JSON.parse(gap2.LEGACY_SET_JSON).sessions[0]
  const before = JSON.stringify(saved)
  const oldRequest = { surfaceManifest: canonicalManifest(saved), sessionId: saved.session_id }
  const oldWatch = buildAcceptedCanonicalWorkout(oldRequest)
  assert.equal(oldWatch.notes, [...saved.adjustment_criteria, ...saved.stop_criteria].map(String).join(' '),
    'preserve the existing historical Watch notes contract, including Unicode')
  assert.ok(oldWatch.notes.includes('récupération'))
  const oldDecoded = decodeFit(encodeWorkoutFit(oldRequest))
  assert.deepEqual(oldDecoded.errors, [])
  const oldHeader = firstMessage(oldDecoded.messages, 'workoutMesgs')
  assert.equal(forgeMetadata(oldHeader.wktDescription, 'FORGE_META:').hash, saved.content_hash)
  assert.equal(JSON.stringify(saved), before, 'export must never rewrite long historical arrays')

  // Check new notes only AFTER binary identity/steps have been verified, so a RED
  // prose assertion cannot hide a metadata or decoding failure.
  const noteFailures = []
  for (const family of ['easy_run', 'recovery_run', 'long_aerobic', 'threshold_run', 'interval_run']) {
    const fresh = gap2.fresh(family, { adaptive: false })
    const snapshot = JSON.stringify(fresh)
    const request = { surfaceManifest: canonicalManifest(fresh), sessionId: fresh.session_id }
    const accepted = buildAcceptedCanonicalWorkout(request)
    const representation = buildFitWorkoutRepresentation(request)
    const { messages, errors } = decodeFit(encodeWorkoutFit(request))
    assert.deepEqual(errors, [])
    const header = firstMessage(messages, 'workoutMesgs')
    const metadata = forgeMetadata(header.wktDescription, 'FORGE_META:')
    assert.deepEqual(metadata, { sid: fresh.session_id, sr: fresh.session_revision,
      pid: fresh.plan_id, pr: fresh.plan_revision, sfr: 6, er: accepted.identity.export_revision,
      hash: fresh.content_hash, cap: { FULLY_STRUCTURED: 'FULL', PARTIALLY_STRUCTURED: 'PARTIAL',
        MANUAL_COMPONENTS_REQUIRED: 'MANUAL', NOT_EXPORTABLE: 'NONE' }[representation.capability.classification] })
    const decodedSteps = messageList(messages, 'workoutStepMesgs')
    assert.equal(header.numValidSteps, representation.steps.length)
    assert.equal(decodedSteps.length, representation.steps.length)
    decodedSteps.forEach((step, index) => {
      const expected = representation.steps[index]
      const decoded = decodeFitStepMetadata(step.notes, fresh.session_id)
      assert.equal(decoded.step_id, expected.step_id)
      assert.equal(decoded.type, expected.canonical_type)
      assert.deepEqual(decoded.target, expected.target)
    })
    assert.equal(JSON.stringify(fresh), snapshot)
    try {
      assert.equal(accepted.notes, [...fresh.adjustment_criteria, ...fresh.stop_criteria].map(String).join(' '))
      assert.ok(Buffer.byteLength(accepted.notes, 'utf8') <= 254, family + ': new notes exceed 254 UTF8 bytes')
      assert.ok(accepted.notes.includes(gap2.STOP), family + ': Watch notes must retain complete universal safety sentence')
      assert.ok(accepted.notes.includes(gap2.RECOVERY), family + ': Watch notes must retain recovery no-makeup sentence')
    } catch (error) { noteFailures.push(error.message) }
  }
  assert.deepEqual(noteFailures, [], 'Gap2 newly generated Watch notes contract')
  console.log('PASS fitExport.smoke')
} catch (error) {
  console.error('FAIL fitExport.smoke')
  console.error(error?.stack || error)
  process.exit(1)
}
