import assert from 'node:assert/strict'
import api from '../src/lib/api.js'
import { clearDeletedAccountData } from '../src/lib/auth.js'
import { getAuthSession, getToken, setToken } from '../src/lib/tokenStore.js'

function storage() {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    clear: () => values.clear(),
  }
}

globalThis.localStorage = storage()
globalThis.sessionStorage = storage()
const warnings = []
globalThis.window = new EventTarget()
window.alert = message => warnings.push(message)
window.location = { pathname: '/settings', assign: () => assert.fail('Unexpected redirect') }
const names = new Set(['forge-v9', 'forge-api-v2', 'forge-api-v1'])
let release
const pending = new Promise(resolve => { release = resolve })
globalThis.caches = {
  keys: async () => [...names],
  delete: async name => {
    if (name === 'forge-api-v1') await pending
    return names.delete(name)
  },
}

setToken('owner-a')
const session = getAuthSession()
localStorage.setItem('watch', 'local')
sessionStorage.setItem('notice', 'private')
const rejected = config => Promise.reject({
  config, response: { status: 401, data: { code: 'PASSWORD_CONFIRMATION_FAILED' } },
})
await assert.rejects(api.delete('/auth/account', { forgeAuthSession: session, adapter: rejected }),
  error => error.response?.status === 401)
assert.equal(getToken(), 'owner-a')
assert.equal(names.size, 3)

const cleanup = clearDeletedAccountData(session)
await new Promise(resolve => setImmediate(resolve))
assert.deepEqual([...names], ['forge-api-v1'])
assert.equal(getToken(), 'owner-a', 'logout waits for all cache deletions')
release()
assert.equal(await cleanup, true)
assert.equal(names.size, 0)
assert.equal(getToken(), null)
assert.equal(localStorage.getItem('watch'), null)
assert.equal(sessionStorage.getItem('notice'), null)
assert.deepEqual(warnings, [])

setToken('owner-b')
names.add('forge-v9')
assert.equal(await clearDeletedAccountData(session), false)
assert.equal(getToken(), 'owner-b')
assert.equal(names.size, 1)

// A storage restriction must not turn a committed deletion into a retry prompt.
caches.keys = async () => { throw new Error('Storage unavailable') }
assert.equal(await clearDeletedAccountData(getAuthSession()), true)
assert.equal(getToken(), null)
assert.equal(warnings.length, 1)
console.log('Account deletion smoke OK: rejected confirmation, cache completion, logout, session switch and storage failure.')
