import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { AxiosError } from 'axios'
import api from '../src/lib/api.js'
import { previewAndApplyPlan } from '../src/lib/planCandidates.js'
import { isPlanCandidateReviewCancelled, registerPlanCandidateReviewer } from '../src/lib/planCandidateReview.js'
import { consumeOnboardingNotice, onboardingPlanFailure, rememberOnboardingNotice } from '../src/lib/onboardingHandoff.js'
import { getAuthSession, setToken } from '../src/lib/tokenStore.js'

function storage() {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: key => values.delete(key),
  }
}
globalThis.localStorage = storage()
globalThis.sessionStorage = storage()
const login = id => setToken(`fixture.${Buffer.from(JSON.stringify({ id, exp: 9999999999 })).toString('base64url')}.synthetic`)
login('athlete-a')

const generate = '/plans/generate'
const apply = '/plans/candidates/test-candidate/apply'
const premium = { status: 402, data: { feature: 'Race Programs', upgrade: true } }
const setup = { status: 409, data: { code: 'GOAL_BACKWARD_GENERATION_FAILED', details: { reason_code: 'CANONICAL_STRENGTH_LINK_ABSENT' } } }
const config = { method: 'post', url: generate }
for (const response of [
  undefined, { status: 402, data: { upgrade: true, feature: 'Weekly AI calls' } },
  { status: 402, data: { feature: 'Race Programs', upgrade: 'true' } },
  { status: 409, data: {} }, { status: 409, data: { details: setup.data.details } },
  { status: 409, data: { code: setup.data.code } },
  ...['INJURY_SCOPE', 'SOURCE_UNAVAILABLE', 'CANDIDATE_WINDOW_STALE', 'CANDIDATE_NOT_SELECTED', 'UNKNOWN']
    .map(reason_code => ({ status: 409, data: { code: setup.data.code, details: { reason_code } } })),
  ...[400, 401, 403, 500, 503].map(status => ({ status, data: setup.data })),
]) {
  assert.equal(onboardingPlanFailure({ config, response }), null)
}
for (const wrong of [undefined, { method: 'get', url: generate }, { method: 'post', url: '/plans/generate-for-races' }]) {
  assert.equal(onboardingPlanFailure({ config: wrong, response: setup }), null)
}
assert.equal(onboardingPlanFailure({ config, response: { ...premium, config: { ...config, url: apply } } }), null)
for (const code of ['ECONNABORTED', 'ETIMEDOUT', 'ERR_NETWORK', 'ERR_CANCELED']) {
  assert.equal(onboardingPlanFailure({ config, code }), null)
  assert.equal(onboardingPlanFailure({ config, code, response: setup }), null)
}

// Keep Axios, the shared preview/review/apply path and the actual request configs.
// Only the transport is synthetic.
const preview = {
  requires_apply: true, candidate_id: 'test-candidate', candidate_hash: 'bound-hash',
  plan: { plan_data: { overall_feasibility: 'stretch' } },
}
const calls = []
let decision = 'apply'
const unregister = registerPlanCandidateReviewer(async () => { calls.push('review'); return decision })
const originalAdapter = api.defaults.adapter
try {
  for (const [response, kind, expected] of [
    [premium, 'entitlement', 'Profile saved. This program requires Pro. You can start by logging a workout.'],
    [setup, 'setup', "Profile saved. We couldn't build your first plan yet."],
  ]) {
    let failAt
    api.defaults.adapter = async request => {
      calls.push(request.url)
      if (request.url === failAt) {
        throw new AxiosError('rejected', 'ERR_BAD_REQUEST', request, null, { ...response, config: request })
      }
      if (request.url === apply) assert.equal(JSON.parse(request.data).candidate_hash, 'bound-hash')
      return { config: request, status: 200, data: request.url === generate ? preview : { applied: true } }
    }

    failAt = '/auth/me/profile'
    await assert.rejects(api.put(failAt, {}), err => onboardingPlanFailure(err) === null)
    assert.deepEqual(calls.splice(0), [failAt])
    failAt = apply
    await assert.rejects(previewAndApplyPlan(generate), err => onboardingPlanFailure(err) === 'apply')
    assert.deepEqual(calls.splice(0), [generate, 'review', apply])
    rememberOnboardingNotice('athlete-a', 'apply')
    assert.equal(consumeOnboardingNotice(), '')

    failAt = generate
    await assert.rejects(previewAndApplyPlan(generate), err => onboardingPlanFailure(err) === kind)
    assert.deepEqual(calls.splice(0), [generate])
    rememberOnboardingNotice('athlete-a', kind)
    assert.equal(consumeOnboardingNotice(), expected)
    assert.equal(consumeOnboardingNotice(), '', 'one read even across refresh')
    rememberOnboardingNotice('athlete-a', kind)
    login('athlete-b')
    assert.equal(consumeOnboardingNotice(), '')
    rememberOnboardingNotice('athlete-a', kind)
    login('athlete-a')
    assert.equal(consumeOnboardingNotice(), '', 'a late write from a different account cannot persist')

    failAt = null
    decision = 'cancel'
    await assert.rejects(previewAndApplyPlan(generate), err => isPlanCandidateReviewCancelled(err) && onboardingPlanFailure(err) === null)
    assert.deepEqual(calls.splice(0), [generate, 'review'])
    decision = 'apply'
    assert.equal((await previewAndApplyPlan(generate)).data.applied, true)
    assert.deepEqual(calls.splice(0), [generate, 'review', apply])
  }
} finally {
  unregister()
  api.defaults.adapter = originalAdapter
}

// A normal first plan has no stretch target or replacement to trigger review.
for (const outcome of ['cancel', 'apply', 'switch-before-review', 'switch-during-review']) {
  const first = {
    ...preview, replaces_active_plan: false, choice: 'train_for_target',
    plan: { preview: true, plan_data: { overall_feasibility: 'not_applicable' } },
  }
  const review = Promise.withResolvers()
  const stop = registerPlanCandidateReviewer(candidate => {
    assert.deepEqual(candidate, first)
    calls.push('review')
    return review.promise
  })
  api.defaults.adapter = async request => {
    calls.push(request.url)
    if (request.url === generate && outcome === 'switch-before-review') login('athlete-b')
    return { config: request, status: 200, data: request.url === generate ? first : { applied: true } }
  }
  try {
    const pending = previewAndApplyPlan(generate, {}, { forgeAuthSession: getAuthSession() })
    if (outcome === 'switch-before-review') {
      await assert.rejects(pending, /sign-in changed/i)
      assert.deepEqual(calls, [generate])
      continue
    }
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(calls, [generate, 'review'])
    if (outcome === 'switch-during-review') login('athlete-b')
    review.resolve(outcome === 'cancel' ? 'cancel' : 'apply')
    if (outcome === 'cancel') await assert.rejects(pending, isPlanCandidateReviewCancelled)
    else if (outcome === 'switch-during-review') await assert.rejects(pending, { code: 'ERR_CANCELED' })
    else assert.equal((await pending).data.applied, true)
    assert.deepEqual(calls, outcome === 'apply' ? [generate, 'review', apply] : [generate, 'review'])
  } finally {
    stop()
    calls.length = 0
    api.defaults.adapter = originalAdapter
    login('athlete-a')
  }
}

const page = name => readFileSync(new URL(`../src/pages/${name}.jsx`, import.meta.url), 'utf8')
const onboarding = page('Onboarding')
assert.match(onboarding, /if \(submitting\.current[\s\S]*submitting\.current = true/)
assert.match(onboarding, /if \(!profileSaved\)[\s\S]*api\.put\('\/auth\/me\/profile'[\s\S]*setToken\(data.token\)/)
assert.match(onboarding, /await previewAndApplyPlan\('\/plans\/generate'[\s\S]*onboardingPlanFailure\(err\)/)
assert.equal(onboarding.match(/previewAndApplyPlan\(/g)?.length, 1)
assert.match(onboarding, /applyFailed && profileSaved[\s\S]*Check dashboard/)
const dashboard = page('Dashboard')
assert.match(dashboard, /execution\?\.hasPlan === false[\s\S]*No active plan/)
assert.match(dashboard, /navigate\('\/log-run\?tab=manual'\)/)
assert.match(page('LogRun'), /query\.get\('tab'\) === 'manual'\) return 'log'/)
console.log('ONBOARDING PLAN HANDOFF OK: generation only, review and apply, scoped notice, empty state and manual logging')
