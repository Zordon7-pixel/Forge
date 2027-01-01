import assert from 'node:assert/strict'
import test from 'node:test'
import { AxiosError } from 'axios'
import api from '../src/lib/api.js'
import { previewAndApplyPlan } from '../src/lib/planCandidates.js'
import { registerPlanCandidateReviewer } from '../src/lib/planCandidateReview.js'
import { getAuthSession, getToken, setToken, subscribeAuthSession } from '../src/lib/tokenStore.js'

const token = id => `fixture.${Buffer.from(JSON.stringify({ id, exp: 9999999999 })).toString('base64url')}.synthetic`
const a = token('a')
const b = token('b')
const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}
globalThis.window = new EventTarget()

// Pause only the transport. Both interceptors and the caller run as in the app.
function holdRequest(t) {
  const original = api.defaults.adapter
  t.after(() => { api.defaults.adapter = original })
  const dispatched = Promise.withResolvers()
  const response = Promise.withResolvers()
  const subsequent = []
  api.defaults.adapter = async config => {
    api.defaults.adapter = async next => {
      subsequent.push([next.url, next.headers.Authorization])
      return { config: next, status: 200, data: { applied: true } }
    }
    dispatched.resolve(config)
    return response.promise
  }
  return { dispatched: dispatched.promise, response, subsequent }
}

test('F3 a late unfenced plan preview cannot open review or apply as B', async t => {
  setToken(a)
  const reviews = []
  t.after(registerPlanCandidateReviewer(async candidate => {
    reviews.push([candidate.candidate_id, getToken()])
    return 'apply'
  }))
  const transport = holdRequest(t)
  const path = '/plans/generate-for-races'
  const pending = previewAndApplyPlan(path, { race_ids: ['one', 'two'] })
  const config = await transport.dispatched
  assert.equal(config.url, path)
  assert.equal(config.headers.Authorization, 'Bearer ' + a)
  setToken(b)
  transport.response.resolve({ config, status: 200, data: {
    requires_apply: true, replaces_active_plan: false, candidate_id: 'a-plan', candidate_hash: 'a-hash',
    plan: { plan_data: { overall_feasibility: 'not_applicable' } },
  } })
  const [outcome] = await Promise.allSettled([pending])
  assert.deepEqual({ status: outcome.status, reviews, subsequent: transport.subsequent },
    { status: 'rejected', reviews: [], subsequent: [] })
  assert.ok(outcome.reason.code === 'ERR_CANCELED' || /sign-in changed|account changed/i.test(outcome.reason.message))
})

test('F4 a late unfenced /auth/me 401 cannot log out or redirect B', async t => {
  setToken(a)
  const redirects = []
  window.location = { pathname: '/plan', assign: path => redirects.push(path) }
  const transport = holdRequest(t)
  const pending = api.get('/auth/me')
  const config = await transport.dispatched
  assert.equal(config.headers.Authorization, 'Bearer ' + a)
  setToken(b)
  const replacement = getAuthSession()
  let changes = 0
  t.after(subscribeAuthSession(() => { changes++ }))
  transport.response.reject(new AxiosError('Unauthorized', 'ERR_BAD_REQUEST', config, null,
    { config, status: 401, data: {} }))
  await assert.rejects(pending, error => error.response?.status === 401 || error.code === 'ERR_CANCELED')
  assert.deepEqual({ session: getAuthSession(), changes, redirects },
    { session: replacement, changes: 0, redirects: [] })
})
