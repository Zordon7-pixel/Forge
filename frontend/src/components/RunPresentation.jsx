import { useState } from 'react'
import { useUnits } from '../context/UnitsContext'
import { treadmillPresentation } from '../lib/treadmillPresentation'
import { workoutStartDecision } from '../lib/todayPlanAccess'
import { buildAcceptedCanonicalWorkout } from '../services/fit/encodeWorkoutFit'
import WatchWorkoutSendButton from './WatchWorkoutSendButton'

export function useRunPresentation(source, fallback) {
  const { units: preference } = useUnits()
  const [selection, setSelection] = useState(null)
  const active = source && selection?.source === source
  const treadmill = active && selection.treadmill
  const units = (treadmill && selection.units) || preference
  return {
    units,
    view: treadmill ? treadmillPresentation(source, units, fallback || {}) : null,
    choose: (enabled, override = active ? selection.units : null) => setSelection({ source, treadmill: enabled, units: override }),
  }
}

function Choices({ label, options }) {
  return (
    <div role="group" aria-label={label} style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gap: 4 }}>
      {options.map(([name, selected, choose]) => (
        <button key={name} type="button" aria-pressed={selected} onClick={choose}
          style={{ minHeight: 44, borderRadius: 9, border: '1px solid currentColor', fontSize: 13, fontWeight: 800,
            background: selected ? 'var(--accent)' : 'transparent', color: selected ? 'var(--on-accent)' : 'inherit' }}>
          {name}
        </button>
      ))}
    </div>
  )
}

export function RunPresentationToggle({ view, units, choose }) {
  return (
    <div style={{ display: 'grid', gap: 6, margin: '12px 0', minWidth: 0 }}>
      <Choices label="Run display" options={[
        ['Outdoor', !view, () => choose(false)],
        ['Treadmill', Boolean(view), () => choose(true)],
      ]} />
      {view && <Choices label="Treadmill speed units" options={[
        ['mph', units !== 'metric', () => choose(true, 'imperial')],
        ['km/h', units === 'metric', () => choose(true, 'metric')],
      ]} />}
    </div>
  )
}

export function PlannedRunWatch({ surface, source, legacy, view, className }) {
  // Both screens still build their original Outdoor workout, including the
  // screen-specific goal, pace and defaults. Only Treadmill uses the manifest.
  if (!view) return <WatchWorkoutSendButton workout={legacy} className={className} />

  let workout = legacy
  if (surface?.status === 'accepted') {
    // Send the original server manifest through the delivery service's acceptance
    // path. A canonical session must never fall back to the loose pace parser.
    const sessionId = source?.session_id
    const decision = workoutStartDecision({ execution: { surface }, sessionId, activity: { kind: 'run' } })
    if (!decision.allowed || !sessionId || !decision.session || decision.session.content_hash !== source.content_hash
      || decision.session.session_revision !== source.session_revision) {
      return <p role="status">Watch export requires a verified workout.</p>
    }
    try {
      workout = buildAcceptedCanonicalWorkout({ surfaceManifest: surface.manifest, sessionId })
    } catch (error) {
      if (error.code !== 'CANONICAL_MANIFEST_NOT_ACCEPTED') throw error
      return <p role="status">Watch export requires a verified workout.</p>
    }
  } else if (surface?.status === 'blocked' || Number(source?.canonical_workout_schema_version) === 1) {
    return <p role="status">Watch export requires a verified workout.</p>
  }
  return <WatchWorkoutSendButton key="treadmill" workout={workout} treadmillView={view} className={className} />
}
