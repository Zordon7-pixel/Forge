import { Link } from 'react-router'

export default function TrainingRestrictionNotice({ restriction }) {
  if (!restriction) return null
  return (
    <div role="alert" className="rounded-xl p-4" style={{ background: 'var(--danger-dim)', color: 'var(--text-primary)' }}>
      <p className="text-sm font-bold">{restriction.blocked ? 'Workout on hold' : 'Active injury'}</p>
      <p className="mt-1 text-sm">{restriction.message}</p>
      <Link className="inline-flex min-h-11 items-center underline" to="/injury">Review injury reports</Link>
    </div>
  )
}
