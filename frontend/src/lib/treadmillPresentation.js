import { canonicalTargetValue, paceUnitsForStep } from './weeklyRunBrief.js'

const KM_PER_MILE = 1.609344

// Convert the original seconds directly. Never round a pace in an intermediate unit.
function speedLabel(first, second, perKm, units, bound = '') {
  if (![first, second].every(value => Number.isFinite(value) && value > 0)) return ''
  const metric = units === 'metric'
  const factor = metric === perKm ? 3600 : metric ? 3600 * KM_PER_MILE : 3600 / KM_PER_MILE
  const low = factor / Math.max(first, second)
  const high = factor / Math.min(first, second)
  if (!Number.isFinite(high)) return ''
  const unit = metric ? 'km/h' : 'mph'
  // Keep both ends inside the prescription, adding precision for narrow ranges.
  for (let digits = 1; digits <= 6; digits++) {
    const scale = 10 ** digits
    const lower = Math.ceil(low * scale) / scale
    const upper = Math.floor(high * scale) / scale
    if (low === high) {
      const speed = bound === 'upper' ? upper : bound === 'lower' ? lower : Math.round(low * scale) / scale
      if (speed > 0 && Number.isFinite(speed)) return `${speed.toFixed(digits)} ${unit}`
    } else if (lower < upper) {
      return `${lower.toFixed(digits)}–${upper.toFixed(digits)} ${unit}`
    }
  }
  return ''
}

const clock = String.raw`(\d{1,2}:[0-9]{2})`
const unit = String.raw`\s*(?:min(?:utes?)?\s*)?(?:\/|per\s+)\s*(mi(?:les?)?|km|kilomet(?:er|re)s?)\b`
const pacePattern = new RegExp(String.raw`(?:([<>]=?|[≤≥])(\s*))?(?<![\w:.-])${clock}(?:${unit})?(?:\s*(?:[-–—]|to)\s*${clock}(?:${unit})?)?`, 'gi')
const reciprocal = { '>': '<', '<': '>', '>=': '<=', '<=': '>=', '≥': '≤', '≤': '≥' }

function seconds(clockText) {
  const [minutes, remainder] = clockText.split(':').map(Number)
  return remainder < 60 ? minutes * 60 + remainder : null
}

// A bare clock is a pace only in a dedicated legacy pace field (stored per mile).
// In instructions it might be a duration, a split, or even a time of day.
export function treadmillText(text, units, paceField = false) {
  if (typeof text !== 'string') return text
  return text.replace(pacePattern, (token, sign, space = '', start, from, end, to, offset) => {
    const before = text.slice(0, offset).trimEnd()
    const after = text.slice(offset + token.length)
    if (/^[\d:]/.test(after) || /\d:\d+\s*[-–—]\s*$/.test(before) || /^\s*[-–—]\s*\d+:/.test(after)) return token
    if (/\b(?:reference|example|previous|last run|race result)(?: pace)?[: ]*$/i.test(before)) return token
    if (!to && !from && !(paceField && !after.trim() && /^(?:no faster than|no slower than|about|~)?$/i.test(before.trim()))) return token
    const perKm = /^k/i.test(to || from || '')
    if (from && to && /^k/i.test(from) !== perKm) return token
    const upper = /^(?:>|≥)/.test(sign) || /(?:no faster than|not faster than|never faster than|at most|up to|maximum|max|cap(?:ped)?(?: at)?)[:\s]*$/i.test(before)
      || /^\s*(?:or slower|maximum|max\b|cap\b)/i.test(after)
    const lower = /^(?:<|≤)/.test(sign) || /(?:no slower than|not slower than|never slower than|at least|minimum|floor(?: of)?)[:\s]*$/i.test(before)
      || /^\s*(?:or faster|minimum|min\b)/i.test(after)
    const speed = speedLabel(seconds(start), seconds(end || start), perKm, units, upper ? 'upper' : lower ? 'lower' : '')
    return speed ? (reciprocal[sign] || '') + space + speed : token
  })
}

function canonicalSpeed(range, units) {
  if (Array.isArray(range) && range.length !== 2) return ''
  const [first, second] = Array.isArray(range) ? range : [range?.minimum, range?.maximum]
  return speedLabel(first, second, true, units)
}

// Explicit criteria display: use original seconds, never a rounded clock pace.
export function treadmillCriteriaPace(minimum, maximum, units, bound = '') {
  return speedLabel(minimum, maximum, true, units, bound)
}

function legacySpeed(item, units) {
  const seconds = item.targetPaceSecondsPerMile ?? item.paceSecondsPerMile ?? item.pace_seconds_per_mile
  return speedLabel(seconds, seconds, false, units)
}

export function treadmillTarget(target, units, showGuide = false, displayUnits = false) {
  if (!target || typeof target !== 'object') return ''
  const { pace_range_s_per_km: pace, stop_ceiling: ceiling,
    reference_pace_range_s_per_km: reference, cadence_range_spm: cadence, ...other } = target
  // reference_pace_range_s_per_km is deliberately non-binding.
  const speed = canonicalSpeed(pace, units)
  const guide = showGuide && canonicalSpeed(reference, units)
  const limits = Object.entries(ceiling || {}).map(([key, value]) => {
    const limit = key.endsWith('pace_s_per_km') && speedLabel(value, value, true, units, 'upper')
    if (limit) return limit // Preserve the established speed-ceiling convention.
    return displayUnits ? canonicalTargetValue({ stop_ceiling: { [key]: value } }, units, { displayUnits }).replace(/^Stop ceiling: /, '')
      : canonicalTargetValue({ [key]: value })
  }).filter(Boolean)
  return [
    canonicalTargetValue(other, displayUnits ? units : undefined, { displayUnits }),
    canonicalTargetValue({ 'Cadence (steps/min)': cadence, 'Reference only (sec/km)': showGuide ? null : reference }),
    speed || canonicalTargetValue({ pace_range_s_per_km: pace }),
    guide && `Reference speed (guide only): ${guide}`,
    limits.length ? `Stop ceiling: ${limits.join(', ')}` : '',
  ].filter(Boolean).join(' · ')
}

export function treadmillStepTarget(step, units, { displayUnits = false } = {}) {
  return treadmillTarget(step.target, units, Boolean(paceUnitsForStep(step, units)), displayUnits)
}

function entries(value) {
  if (Array.isArray(value)) return value.filter(Boolean)
  if (!value) return []
  if (typeof value !== 'string') return [value]
  if (value.trimStart().startsWith('[')) {
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed.filter(Boolean)
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      // Keep unparseable instructions visible as supplied.
    }
  }
  return value.split(/\n|•/).map(part => part.trim()).filter(Boolean)
}

export function treadmillDistance(miles, label, units) {
  if (units !== 'metric' || !Number.isFinite(miles) || miles <= 0) return label
  return label.replace(/\d+(?:\.\d+)?\s*mi(?:les?)?\b/i, `${(miles * KM_PER_MILE).toFixed(1)} km`)
}

const phases = {
  warmup: 'Warm-up', run: 'Run', interval: 'Interval', work: 'Work', repeat: 'Repeat',
  recovery: 'Recovery', cooldown: 'Cool-down', transition: 'Transition', station: 'Station',
  strength_exercise: 'Strength exercise', mobility: 'Mobility', manual_instruction: 'Manual instruction',
}

export function workoutPhaseLabel(type) {
  return phases[type] || 'Workout step'
}

export function canonicalRunGoalLabel(workout) {
  const { distance_m: meters, duration_s: seconds } = workout.derived_totals || {}
  if (meters > 0 && (workout.prescription_basis !== 'time' || !seconds)) return `${meters} m`
  return seconds > 0 ? canonicalTargetValue({ duration_s: seconds }) : ''
}

function inclineHint(step, text, phase, hillWorkout) {
  const type = phase || step.phase || step.type || ''
  if (/warm.?up|cool.?down|recover|rest|^repeat$/i.test(type) || /warm.?up|cool.?down|recover/i.test(step.step_role)
    || /\b(?:warm[ -]?up|cool[ -]?down|downhill|jog down|walk back|recover(?:y)?)\b/i.test(text)) return ''
  const incline = step.incline_percent ?? step.grade_percent ?? step.incline ?? step.grade
  if (/\d\s*%|\bincline\s*[:=]?\s*\d|incline percent:|grade percent:/i.test(text)) return ''
  if (incline != null && incline !== '') return `Incline: ${incline}${Number.isFinite(Number(incline)) ? '%' : ''}`
  const uphill = /\b(?:hills?|uphill|climb|incline)\b/i.test(`${type} ${text} ${step.step_role || ''}`.replaceAll('_', ' '))
  if (!uphill && !(hillWorkout && ['work', 'interval', 'main', 'run'].includes(type))) return ''
  return 'Suggested incline: 2–4% for uphill work only. Match the prescribed effort.'
}

function stepRows(value, units, hillWorkout, phase = '') {
  return entries(value).flatMap(item => {
    const step = typeof item === 'object' ? item : {}
    const target = step.target
    const structured = target && typeof target === 'object'
    const repeat = step.repeat_count ?? step.repetitions ?? step.reps
    const label = phases[step.type || step.phase] || step.type || step.phase || ''
    const details = typeof item === 'string' ? [item] : [
      repeat ? `${label || 'Repeat'} × ${repeat}` : label,
      step.label, step.name, step.description, step.duration, step.distance, step.effort, step.notes, step.instruction,
      step.durationMinutes && `${step.durationMinutes} min`, step.durationSeconds && `${step.durationSeconds} sec`,
      step.distanceMiles && treadmillDistance(step.distanceMiles, `${step.distanceMiles} mi`, units),
      step.target_zone, step.hrZone, step.intensity, step.rpe && `RPE ${step.rpe}`,
      structured ? treadmillStepTarget(step, units) : target,
    ]
    const pace = step.pace_target || step.paceTarget || step.pace || step.target_pace
    const parts = details.filter(part => typeof part === 'string' || typeof part === 'number')
      .map(part => structured ? part : treadmillText(String(part), units))
    if (!structured) parts.push(typeof pace === 'string' && pace ? treadmillText(pace, units, true) : legacySpeed(step, units))
    const text = [...new Set(parts.filter(Boolean))].join(' · ')
    const hint = inclineHint(step, text, phase, hillWorkout)
    return [[text || 'Workout step unavailable', hint].filter(Boolean).join(' · '),
      ...stepRows(step.children, units, hillWorkout)]
  })
}

export function treadmillPresentation(workout, units, fallback = {}) {
  const canonical = Number(workout.canonical_workout_schema_version) === 1
  const nested = workout.prescription || workout.details
  const source = !canonical && nested && typeof nested === 'object' ? { ...workout, ...nested } : workout
  const structure = source.structure
  const sections = structure && typeof structure === 'object' && !Array.isArray(structure) && !structure.type
    ? Object.entries(structure).flatMap(([phase, items]) => entries(items).map(item => (
        typeof item === 'string' ? { phase, description: item } : { phase, ...item }
      ))) : structure
  const rawSteps = [source.steps, source.blocks, sections].map(entries).find(list => list.length) || []
  function hasTargets(steps) {
    return steps.some(step => {
      const target = step?.target
      return target?.pace_range_s_per_km || target?.rpe_range || target?.heart_rate_range_bpm
        || target?.reference_pace_range_s_per_km || target?.stop_ceiling
        || (Array.isArray(step?.children) && hasTargets(step.children))
    })
  }
  const authoritative = canonical || hasTargets(rawSteps)
  const pace = source.pace_target || source.pace || source.target_pace || source.targetPace || source.suggestedPace || ''
  let summary = typeof pace === 'string' && pace ? treadmillText(pace, units, true) : legacySpeed(source, units)
  let hasGuide = false
  if (authoritative) {
    // Never project one interval's speed onto the warm-up or recovery.
    const only = rawSteps.length === 1 && !rawSteps[0].children ? rawSteps[0].target : null
    hasGuide = Boolean(only?.reference_pace_range_s_per_km && paceUnitsForStep(rawSteps[0], units))
    const effort = typeof pace === 'string' && !/\d+:\d+/.test(pace) ? pace : ''
    const target = only && treadmillTarget({
      pace_range_s_per_km: only.pace_range_s_per_km, rpe_range: only.rpe_range,
      heart_rate_range_bpm: only.heart_rate_range_bpm, stop_ceiling: only.stop_ceiling,
      reference_pace_range_s_per_km: hasGuide ? only.reference_pace_range_s_per_km : undefined,
    }, units, hasGuide)
    summary = [target, effort].filter(Boolean).join(' · ') || (rawSteps.length ? 'See individual steps' : '')
  }
  const hillWorkout = /\b(?:hills?|uphill)\b/i.test([source.type, source.workout_type, source.workout_id, source.title].join(' ').replaceAll('_', ' '))
  const warmup = stepRows(source.warmup, units, false, 'warmup')
  const steps = stepRows(rawSteps.length || canonical ? rawSteps : fallback.steps, units, hillWorkout)
  const recoveries = stepRows(source.recoveries || source.recovery, units, false, 'recovery').join(' · ')
  const cooldown = stepRows(source.cooldown, units, false, 'cooldown')
  const allSteps = [
    ...warmup.map(row => `Warm-up · ${row}`), ...steps,
    ...(recoveries ? [`Recoveries · ${recoveries}`] : []),
    ...cooldown.map(row => `Cool-down · ${row}`),
  ]
  // Free-form copy on a canonical session can describe legacy or reference
  // paces. Only the step targets authorize speeds in that case.
  const copy = value => authoritative ? value : treadmillText(value, units)
  return {
    units, pace: summary, hasGuide, warmup, steps, recoveries, cooldown, allSteps, authoritative,
    description: copy(source.description || source.notes || fallback.description),
    progression: copy(source.progression || (!canonical ? fallback.progression : '')),
  }
}
