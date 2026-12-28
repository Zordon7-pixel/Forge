import { getAuthenticatedUserId } from './auth.js'

const noticeKey = 'forge_onboarding_plan_notice'
const messages = {
  entitlement: 'Profile saved. This program requires Pro. You can start by logging a workout.',
  setup: "Profile saved. We couldn't build your first plan yet.",
}

// previewAndApplyPlan passes through Axios errors from both POSTs. The same
// premium gate protects apply, so a response body alone is never sufficient.
export function onboardingPlanFailure(error) {
  const { config, response } = error || {}
  if (config?.method !== 'post') return null
  if (/^\/plans\/candidates\/[^/]+\/apply$/.test(config.url)) return 'apply'
  if (config.url !== '/plans/generate' || !response) return null
  if (error.code && error.code !== 'ERR_BAD_REQUEST') return null
  if (response.config && (response.config.url !== config.url || response.config.method !== config.method)) return null

  const { status, data } = response
  if (status === 402 && data?.feature === 'Race Programs' && data.upgrade === true) return 'entitlement'
  if (status === 409 && data?.code === 'GOAL_BACKWARD_GENERATION_FAILED'
    && data.details?.reason_code === 'CANONICAL_STRENGTH_LINK_ABSENT') return 'setup'
  return null
}

export function rememberOnboardingNotice(athleteId, kind) {
  if (!athleteId || athleteId !== getAuthenticatedUserId() || !Object.hasOwn(messages, kind)) return
  try {
    sessionStorage.setItem(noticeKey, JSON.stringify({ athleteId, kind }))
  } catch {
    // The dashboard can still show the server-backed empty state.
  }
}

export function consumeOnboardingNotice() {
  try {
    const raw = sessionStorage.getItem(noticeKey)
    if (!raw) return ''
    sessionStorage.removeItem(noticeKey)
    const { athleteId, kind } = JSON.parse(raw)
    return athleteId && athleteId === getAuthenticatedUserId() && Object.hasOwn(messages, kind)
      ? messages[kind] : ''
  } catch {
    return ''
  }
}
