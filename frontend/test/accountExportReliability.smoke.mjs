import assert from 'node:assert/strict'
import { createAccountExport } from '../src/lib/accountExport.js'
import { clearToken, getAuthSession, setToken } from '../src/lib/tokenStore.js'
import { createQaToken } from './e2e/support/mockApi.mjs'

const storage = new Map()
globalThis.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}
const a = 'owner-a'
const b = 'owner-b'
const tokenA = createQaToken({ id: a })
const tokenB = createQaToken({ id: b })
const routes = [{ id: 'a-new', user_id: a }, { id: 'a-old', user_id: a }, { id: 'b-only', user_id: b }]
const retryMessage = "We couldn't finish your export. Try again."
const success = (owner, rows = routes.filter(row => row.user_id === owner)) => ({
  status: 200,
  data: {
    exported_at: '2026-01-01T00:00:00.000Z',
    metadata: { categories_included: ['user_routes', 'runs'] },
    account: { id: owner },
    user_routes: rows,
    runs: [],
  },
})

const downloads = []
const states = []
const requests = []
let respond
const controller = createAccountExport({
  onChange: state => states.push(state),
  download: data => downloads.push(data),
  client: {
    get(path, config) {
      assert.equal(path, '/auth/me/export')
      assert.deepEqual(config.forgeAuthSession, getAuthSession())
      requests.push(config)
      return respond()
    },
  },
})

async function expectDownload(response) {
  respond = () => response
  const before = downloads.length
  await controller.start()
  assert.deepEqual(downloads.slice(before), [response.data])
  assert.deepEqual(states.at(-1), { exporting: false, ok: true, text: 'Data export downloaded.' })
}

setToken(tokenA)
await expectDownload(success(a, []))
await expectDownload(success(a))
assert.deepEqual(downloads[0].user_routes, [])
assert.deepEqual(downloads[1].user_routes, routes.slice(0, 2))

const valid = success(a)
const incomplete = { code: 'EXPORT_INCOMPLETE', error: retryMessage }
const diagnostic = 'SQLITE_ERROR: synthetic owner-a@example.test'
for (const failure of [
  () => ({ status: 503, data: incomplete }),
  () => ({ status: 206, data: valid.data }),
  () => { throw Object.assign(new Error(diagnostic), { response: { status: 503, data: { error: diagnostic } } }) },
  () => Promise.reject(new Error(diagnostic)),
  () => success(b, []),
  () => success(a, routes),
  ...[null, 'invalid', incomplete, { ...valid.data, code: incomplete.code }, { ...valid.data, error: diagnostic },
    { ...valid.data, exported_at: 'unknown' }, { ...valid.data, metadata: {} }, { ...valid.data, account: null },
    { ...valid.data, user_routes: null }, { ...valid.data, runs: undefined },
  ].map(data => () => ({ status: 200, data })),
]) {
  respond = failure
  const before = downloads.length
  await controller.start()
  assert.equal(downloads.length, before)
  assert.deepEqual(states.at(-1), { exporting: false, ok: false, text: retryMessage })
  await expectDownload(valid)
}

// Resolve even after abort to exercise the late-result guard independently of Axios.
function hold() {
  const pending = Promise.withResolvers()
  respond = () => pending.promise
  const done = controller.start()
  return { ...pending, done, signal: requests.at(-1).signal }
}

const beforeSwitch = downloads.length
const old = hold()
const requestCount = requests.length
await controller.start()
assert.equal(requests.length, requestCount)
setToken(tokenB)
assert.equal(old.signal.aborted, true)
assert.equal(states.at(-1), null)
const current = hold()
old.resolve(valid)
await old.done
assert.equal(downloads.length, beforeSwitch)
assert.deepEqual(states.at(-1), { exporting: true })
current.resolve(success(b))
await current.done
assert.deepEqual(downloads.slice(beforeSwitch), [success(b).data])

// A direct storage change may precede delivery of the other tab's storage event.
setToken(tokenA)
const delayedEvent = hold()
localStorage.setItem('forge_token', tokenB)
delayedEvent.resolve(valid)
await delayedEvent.done
assert.equal(downloads.length, beforeSwitch + 1)
assert.equal(states.at(-1), null)

setToken(tokenA)
const lateError = hold()
setToken(tokenB)
await expectDownload(success(b))
const settled = states.length
lateError.reject(new Error(diagnostic))
await lateError.done
assert.equal(states.length, settled)
const afterSwitch = downloads.length

for (const change of [
  () => setToken(createQaToken({ id: a, renewed: true })),
  () => { clearToken(); setToken(tokenA) },
  () => clearToken(),
  () => controller.dispose(),
]) {
  setToken(tokenA)
  const stale = hold()
  change()
  assert.equal(stale.signal.aborted, true)
  const count = states.length
  stale.resolve(valid)
  await stale.done
  assert.equal(states.length, count)
  assert.equal(downloads.length, afterSwitch)
}
console.log('Account export reliability smoke OK: owner routes, failure/retry, session changes and unmount')
