import { Lock } from 'lucide-react'
import { useNavigate } from 'react-router'
import { useProContext } from '../context/ProContext'
import { freeAccessNotice } from '../lib/entitlementPresentation'

export default function ProGate({ children, message }) {
  const navigate = useNavigate()
  const { isPro, loading, error, refreshPro, accessReason } = useProContext()
  if (loading) return <p role="status">Checking access...</p>
  if (isPro) return children

  const notice = freeAccessNotice(accessReason)
  return (
    <div className="card mx-auto p-6 text-center" style={{ maxWidth: 320 }}>
      <Lock size={32} color="var(--accent)" style={{ margin: '0 auto 12px' }} />
      <h3 style={{ color: 'var(--text-primary)', fontWeight: 800, fontSize: 20 }}>Forged Hybrid Pro</h3>
      <p className="mt-2 font-bold">{error || message}</p>
      {!error && notice && <p className="mt-2">{notice}</p>}
      <button
        onClick={error ? refreshPro : () => navigate('/upgrade')}
        className="pressable mt-4 min-h-12 rounded-lg px-5 py-3 font-bold"
        style={{ background: 'var(--accent)', color: 'var(--on-accent)' }}
      >
        {error ? 'Retry access check' : 'View access options'}
      </button>
    </div>
  )
}
