import api from './api.js'
import { getAuthSession, isAuthSessionCurrent } from './tokenStore.js'
import {
  reviewPlanCandidateBeforeApply,
  isAdaptivePreview,
} from './planCandidateReview.js'

export function phonePlanningClock(date = new Date()) {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return {
    planning_date_local: `${year}-${month}-${day}`,
    timezone_offset_minutes: date.getTimezoneOffset(),
    planning_timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
  }
}

export async function previewAndApplyPlan(path, body = {}, config = {}) {
  const forgeAuthSession = config.forgeAuthSession ?? getAuthSession()
  const clock = phonePlanningClock()
  const preview = await api.post(path, { ...body, ...clock }, { timeout: 90000, ...config, forgeAuthSession })
  // The request interceptor guards dispatch. Also discard a late response
  // before it can open a review sheet in another account.
  if (!isAuthSessionCurrent(forgeAuthSession)) {
    throw new Error('Your sign-in changed. Reload before trying again.')
  }
  if (isAdaptivePreview(preview.data)) {
    await reviewPlanCandidateBeforeApply(preview.data, () => { throw new Error('Preview cannot apply.') })
  }
  if (!preview.data?.requires_apply) return preview

  const candidateId = String(preview.data.candidate_id || '').trim()
  const candidateHash = String(preview.data.candidate_hash || '').trim()
  if (!candidateId || !candidateHash) {
    throw new Error('Plan preview did not include an apply token.')
  }
  const applyBindings = preview.data?.apply_bindings && typeof preview.data.apply_bindings === 'object'
    && !Array.isArray(preview.data.apply_bindings) ? preview.data.apply_bindings : {}
  const previewedChoice = ['adjust_goal', 'completion_first'].includes(preview.data?.choice)
    ? preview.data.choice : 'train_for_target'

  const applied = await reviewPlanCandidateBeforeApply(
    preview.data,
    () => api.post(
      `/plans/candidates/${encodeURIComponent(candidateId)}/apply`,
      {
        ...applyBindings,
        candidate_hash: candidateHash,
        choice: previewedChoice,
        ...clock,
      },
      { ...config, timeout: 45000, forgeAuthSession },
    ),
  )
  return {
    ...applied,
    data: {
      ...applied.data,
      preview: preview.data,
    },
  }
}
