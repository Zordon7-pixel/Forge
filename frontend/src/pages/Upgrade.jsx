import { useEffect, useState } from 'react'
import { useNavigate } from 'react-router'
import { useProContext } from '../context/ProContext'
import api from '../lib/api'
import { availableOffers, entitlementPresentation, freeAccessNotice } from '../lib/entitlementPresentation'
import { startStripeSubscription } from '../services/StripeService'

function trialDaysLeft(date) {
  if (!date) return null
  const time = new Date(date).getTime()
  if (Number.isNaN(time)) return null
  return Math.max(0, Math.ceil((time - Date.now()) / 86400000))
}

export default function Upgrade() {
  const navigate = useNavigate()
  const { isPro, loading, error: accessError, subscriptionStatus, trialEndsAt,
    accessSource, accessReason, paidTier, refreshPro } = useProContext()
  const [offers, setOffers] = useState(null)
  const [selection, setSelection] = useState(null)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState('')
  const [compCode, setCompCode] = useState('')
  const [redeeming, setRedeeming] = useState(false)
  const [redeemMessage, setRedeemMessage] = useState('')
  const [redeemSuccess, setRedeemSuccess] = useState(false)

  useEffect(() => {
    setOffers(null)
    if (loading || accessError) return
    const controller = new AbortController()
    api.get('/stripe/pricing', { signal: controller.signal })
      .then(({ data }) => {
        if (!controller.signal.aborted) setOffers(availableOffers(data))
      })
      .catch(() => { if (!controller.signal.aborted) setOffers([]) })
    return () => controller.abort()
  }, [loading, accessError])

  const selectedPlan = offers?.find(offer => offer.priceId === selection) || offers?.[0]
  const availability = offers?.length === 0
    ? <p role="status" className="t-body mt-3">Purchases are currently unavailable.</p>
    : null
  const accessCopy = entitlementPresentation({ accessSource, paidTier })
  const daysLeft = accessSource === 'trial' && subscriptionStatus === 'trialing'
    ? trialDaysLeft(trialEndsAt)
    : null

  const startCheckout = async () => {
    if (!selectedPlan || submitting || loading || accessError || isPro) return
    setSubmitting(true)
    setError('')
    try {
      await startStripeSubscription(selectedPlan)
      await refreshPro()
    } catch (err) {
      if (err?.response?.data?.code === 'PURCHASES_UNAVAILABLE') setOffers([])
      else setError(err?.message || 'Unable to start subscription flow right now.')
    } finally {
      setSubmitting(false)
    }
  }

  const redeemCompCode = async (e) => {
    e.preventDefault()
    setRedeeming(true)
    setRedeemMessage('')
    setRedeemSuccess(false)

    try {
      await api.post('/comp/redeem', { code: compCode.trim() })
      const unlocked = await refreshPro()
      if (!unlocked) {
        setRedeemMessage('Code submitted. Pro access has not been confirmed.')
        return
      }
      setRedeemSuccess(true)
      setRedeemMessage('Code redeemed. Pro is unlocked.')
      window.setTimeout(() => navigate(-1), 900)
    } catch (err) {
      setRedeemMessage(err?.response?.data?.error || err?.response?.data?.message || 'Unable to redeem this code.')
    } finally {
      setRedeeming(false)
    }
  }

  if (loading) {
    return (
      <div className="flex items-center justify-center" style={{ minHeight: 'calc(100vh - 120px)', background: 'var(--bg-base)' }}>
        <p className="t-micro">Loading subscription status...</p>
      </div>
    )
  }

  if (accessError) {
    return (
      <div className="card m-4 p-5">
        <p role="alert">{accessError}</p>
        <button className="pressable min-h-12" onClick={refreshPro}>Retry access check</button>
      </div>
    )
  }

  if (isPro) {
    return (
      <div className="flex items-center justify-center px-4" style={{ minHeight: 'calc(100vh - 120px)', background: 'var(--bg-base)' }}>
        <div
          className="card-hero w-full p-8 text-center"
          style={{ maxWidth: 420 }}
        >
          <p className="t-micro" style={{ color: 'var(--accent)' }}>Forged Hybrid Access</p>
          <h1 className="t-title mt-3" style={{ color: 'var(--text-primary)' }}>{accessCopy.title}</h1>
          {redeemSuccess && redeemMessage && <p className="mt-2 text-sm" style={{ color: 'var(--success)' }}>{redeemMessage}</p>}
          {daysLeft !== null && (
            <p className="mt-3 inline-flex rounded-full px-3 py-1 text-xs font-bold" style={{ background: 'var(--accent-dim)', color: 'var(--accent)', border: '1px solid var(--border-subtle)' }}>
              {daysLeft} {daysLeft === 1 ? 'day' : 'days'} left in trial
            </p>
          )}
          <p className="mt-2" style={{ color: 'var(--text-muted)' }}>{accessCopy.detail}</p>
          {availability}
          <button
            onClick={() => navigate(-1)}
            className="pressable mt-6 min-h-12 rounded-lg px-5 py-3 text-sm font-bold"
            style={{ background: 'var(--accent)', color: 'var(--on-accent)', border: 'none', cursor: 'pointer' }}
          >
            Back
          </button>
          <p className="t-micro mt-8">Forged, not finished.</p>
        </div>
      </div>
    )
  }

  return (
    <div style={{ minHeight: 'calc(100vh - 120px)', background: 'var(--bg-base)' }}>
      <div className="mx-auto w-full max-w-4xl px-4 py-8 sm:py-12">
        <header className="max-w-2xl">
          <p className="t-micro" style={{ color: 'var(--accent)' }}>Forged Hybrid Membership</p>
          <h1 className="t-title mt-3" style={{ color: 'var(--text-primary)' }}>Train with the full signal.</h1>
          <p className="t-body mt-3" style={{ color: 'var(--text-muted)' }}>{freeAccessNotice(accessReason) || accessCopy.detail}</p>
        </header>

        <section className="card-hero mt-6 p-5 sm:p-6">
          <p className="t-micro" style={{ color: 'var(--accent)' }}>Pro</p>
          {offers === null && <p role="status">Checking purchase availability...</p>}
          {availability}
          {selectedPlan && (
            <>
              <p className="num-ember mt-3 text-4xl leading-none">{selectedPlan.price}</p>
              <p className="t-micro mt-2">{selectedPlan.label}</p>
              {offers.length > 1 && (
                <div className="mt-5 flex flex-wrap gap-2">
                  {offers.map(offer => (
                    <button
                      key={offer.priceId}
                      onClick={() => setSelection(offer.priceId)}
                      aria-pressed={offer === selectedPlan}
                      disabled={submitting}
                      className="pressable min-h-12 rounded-lg px-4 py-2 text-sm font-semibold"
                      style={offer === selectedPlan
                        ? { background: 'var(--accent)', color: 'var(--on-accent)' }
                        : { background: 'var(--bg-input)', color: 'var(--text-muted)' }}
                    >
                      {offer.label} ({offer.price})
                    </button>
                  ))}
                </div>
              )}
              <button
                onClick={startCheckout}
                disabled={submitting}
                className="pressable mt-5 min-h-12 w-full rounded-lg px-6 py-3 text-sm font-black disabled:opacity-60"
                style={{ background: 'var(--ember-grad)', color: 'var(--on-accent)', border: 'none', cursor: 'pointer' }}
              >
                {submitting ? 'Starting...' : `Continue with ${selectedPlan.label}`}
              </button>
            </>
          )}
        </section>

        <div className="mt-7 flex flex-col items-stretch gap-3">
          {error && <p className="text-sm" style={{ color: 'var(--danger)' }}>{error}</p>}
          <form onSubmit={redeemCompCode} className="card mt-3 flex w-full flex-col gap-2 p-4 sm:flex-row">
            <input
              className="min-h-12 rounded-lg px-3 py-3 text-sm"
              style={{ background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', flex: 1 }}
              placeholder="Comp code"
              value={compCode}
              onChange={(e) => setCompCode(e.target.value)}
            />
            <button
              type="submit"
              disabled={redeeming || !compCode.trim()}
              className="pressable min-h-12 rounded-lg px-5 py-3 text-sm font-bold disabled:opacity-60"
              style={{ background: 'var(--bg-input)', color: 'var(--text-primary)', border: '1px solid var(--border-subtle)', cursor: 'pointer' }}
            >
              {redeeming ? 'Redeeming...' : 'Redeem'}
            </button>
          </form>
          {redeemMessage && <p className="text-sm" style={{ color: redeemSuccess ? 'var(--success)' : 'var(--danger)' }}>{redeemMessage}</p>}
          <button
            onClick={() => navigate(-1)}
            className="pressable min-h-12 self-center px-4 text-sm underline"
            style={{ color: 'var(--text-muted)', background: 'transparent', border: 'none', cursor: 'pointer' }}
          >
            Maybe later
          </button>
        </div>
        <p className="t-micro mt-10 text-center">Forged, not finished.</p>
      </div>
    </div>
  )
}
