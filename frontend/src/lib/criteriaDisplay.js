import { canonicalTargetValue } from './weeklyRunBrief.js'
import { treadmillStepTarget, treadmillTarget, treadmillText, treadmillCriteriaPace } from './treadmillPresentation.js'

const criteriaTargetValue = (target, units) => canonicalTargetValue(target, units, { displayUnits: true })

// Only explicit unit tokens are interpreted; bare numbers and unknown prose
// remain prose. This is a projection, never a canonical-content repair.
export function criteriaDisplay(value, units, treadmill, prose) {
  const typed = value?.code === 'PRESCRIBED_WORK_TARGET' && value.target && typeof value.target === 'object'
  if (typed) {
    // Reference pace is deliberately excluded even if a future caller supplies it.
    const { reference_pace_range_s_per_km, ...target } = value.target
    const targetText = treadmill ? treadmillStepTarget({ target }, units, { displayUnits: true }) : criteriaTargetValue(target, units)
    return [prose(value.text), targetText].filter(Boolean).join(' ')
  }
  const labels = { duration_s: 'Duration', rest_s: 'Rest', distance_m: 'Distance', load_kg: 'Load',
    pace_range_s_per_km: 'Pace', reference_pace_range_s_per_km: 'Reference (guide only)', stop_ceiling: 'Stop ceiling' }
  const project = item => {
    if (Array.isArray(item)) return item.map(project)
    if (!item || typeof item !== 'object') return item
    return Object.fromEntries(Object.entries(item).map(([key, entry]) => {
      if (labels[key] && ['imperial', 'metric'].includes(units)) {
        const text = treadmill ? treadmillTarget({ [key]: entry }, units, true, true)
          : criteriaTargetValue({ [key]: entry }, units)
        if (text) return [labels[key], text]
      }
      return [key, project(entry)]
    }))
  }
  const text = prose(project(value))
  if (!['imperial', 'metric'].includes(units)) return text
  const clockPace = text.replace(/([<>]=?|[≤≥])?\s*\b(\d+(?:\.\d+)?)(?:\s*[–-]\s*(\d+(?:\.\d+)?))?\s*s\/km\b/g,
    (match, sign, low, high, offset) => {
      const range = { minimum: Number(low), maximum: Number(high || low) }
      if (!treadmill) return ' ' + (sign || '') + (criteriaTargetValue({ pace_range_s_per_km: range }, units).replace(/^Pace: /, '') || match)
      const before = text.slice(0, offset).trimEnd()
      const upper = /^(>|≥)/.test(sign || '') || /(?:no faster than|maximum|max|ceiling)[: ]*$/i.test(before)
      const lower = /^(<|≤)/.test(sign || '') || /(?:no slower than|minimum|min)[: ]*$/i.test(before)
      const speed = treadmillCriteriaPace(range.minimum, range.maximum, units, upper ? 'upper' : lower ? 'lower' : '')
      return speed ? ' ' + ({ '>': '<', '<': '>', '>=': '<=', '<=': '>=', '≥': '≤', '≤': '≥' }[sign] || '') + speed : match
    })
  const display = (treadmill ? treadmillText(clockPace, units) : clockPace)
    .replace(/(?<![\w:.])(\d+(?:\.\d+)?)(?:\s*[–-]\s*(\d+(?:\.\d+)?))?\s*(kg|m|s)\b(?!\/)/g, (match, amount, end, unit) => {
      const field = { kg: 'load_kg', m: 'distance_m', s: 'duration_s' }[unit]
      const start = criteriaTargetValue({ [field]: Number(amount) }, units)
      return start ? [start, end && criteriaTargetValue({ [field]: Number(end) }, units)].filter(Boolean).join('–') : match
    })
  return display
}
