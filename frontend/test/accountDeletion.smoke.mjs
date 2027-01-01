import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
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

test('F2 delayed private responses cannot recreate the API cache after cleanup', async t => {
  const listeners = new Map()
  const stores = new Map()
  const started = Promise.withResolvers()
  const network = Promise.withResolvers()
  const work = []
  const waitUntil = promise => work.push(promise)
  globalThis.caches = {
    keys: async () => [...stores.keys()],
    delete: async name => stores.delete(name),
    open: async name => {
      if (!stores.has(name)) stores.set(name, new Map())
      const rows = stores.get(name)
      return {
        put: async (request, response) => rows.set(request.url, response),
        match: async request => rows.get(request.url),
      }
    },
  }
  const worker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
  const origin = 'https://forge.test'
  const client = { id: 'settings', url: origin + '/settings' }
  const workouts = { id: 'workouts', url: origin + '/history' }
  vm.runInNewContext(worker, {
    URL, Request, Response, caches, console,
    self: {
      location: { origin },
      clients: { matchAll: async () => [client, workouts] },
      addEventListener: (type, listener) => listeners.set(type, listener),
    },
    fetch: request => {
      started.resolve(request)
      return network.promise
    },
  }, { filename: 'sw.js' })
  // Route page messages (including any cleanup acknowledgement port) to the real worker.
  const controller = {
    postMessage: (data, ports = []) => listeners.get('message')({ data, ports, source: client, waitUntil }),
  }
  navigator.serviceWorker = { controller, ready: Promise.resolve({ active: controller }) }
  window.navigator = navigator
  t.after(() => { delete navigator.serviceWorker })
  const version = Promise.withResolvers()
  controller.postMessage({ type: 'FORGE_GET_VERSION' }, [{ postMessage: version.resolve }])
  assert.equal((await version.promise).type, 'FORGE_SW_VERSION')

  setToken('owner-a')
  const request = new Request(origin + '/api/workouts/recent', { headers: { Authorization: 'Bearer ' + getToken() } })
  await (await caches.open('forge-api-v2')).put(request, new Response('older A workout'))
  let response
  listeners.get('fetch')({ request, clientId: workouts.id, waitUntil, respondWith: value => { response = value } })
  assert.ok(response)
  assert.equal((await started.promise).headers.get('Authorization'), 'Bearer owner-a')
  assert.equal(await clearDeletedAccountData(getAuthSession()), true)
  assert.equal(getToken(), null)
  assert.deepEqual(await caches.keys(), [])
  network.resolve(new Response('private A workout', { headers: { Vary: 'Authorization' } }))
  await response
  await Promise.all(work)
  // Inspect existing stores without calling open(), which would create the cache itself.
  const late = stores.get('forge-api-v2')?.get(request.url)
  assert.deepEqual({ caches: await caches.keys(), body: await late?.text() }, { caches: [], body: undefined })
})

function failTokenReads() {
  const read = localStorage.getItem
  localStorage.getItem = key => {
    if (key === 'forge_token') throw new DOMException('Storage read denied', 'SecurityError')
    return read(key)
  }
  return () => { localStorage.getItem = read }
}

for (const phase of ['initial', 'final']) {
  test(`F5 ${phase} session read failure after DELETE allows local cleanup retry`, async t => {
    globalThis.localStorage = storage()
    globalThis.sessionStorage = storage()
    setToken('owner-a')
    const session = getAuthSession()
    const response = await api.delete('/auth/account', {
      forgeAuthSession: session, data: { confirm: 'DELETE', password: 'synthetic' },
      adapter: async config => ({ config, status: 200, data: { ok: true } }),
    })
    assert.equal(response.data.ok, true)
    let restore
    const remaining = new Set(['forge-api-v2'])
    globalThis.caches = {
      keys: async () => [...remaining],
      delete: async name => {
        if (phase === 'final' && !restore) restore = failTokenReads()
        return remaining.delete(name)
      },
    }
    if (phase === 'initial') restore = failTokenReads()
    t.after(() => restore?.())
    let result
    await assert.doesNotReject(async () => { result = await clearDeletedAccountData(session) })
    assert.ok(restore, 'the storage fault was armed')
    assert.equal(result.incomplete, true)
    assert.equal(typeof result.retryCleanup, 'function')
    restore()
    await result.retryCleanup()
    assert.equal(getToken(), null)
    assert.equal(remaining.size, 0)
  })
}

test('F5 Settings reports a committed deletion even when local token reads fail', async t => {
  globalThis.localStorage = storage()
  globalThis.sessionStorage = storage()
  globalThis.caches = { keys: async () => [] }
  setToken('owner-a')
  const messages = []
  const deletes = []
  const adapter = api.defaults.adapter
  const alert = window.alert
  let restore
  t.after(() => {
    restore?.()
    api.defaults.adapter = adapter
    window.alert = alert
  })
  window.alert = message => messages.push(message)
  api.defaults.adapter = async config => {
    deletes.push([config.method, config.url, config.headers.Authorization])
    return { config, status: 200, data: { ok: true } }
  }
  // Run Settings' handler with synthetic React setters. Block reads only once it
  // enters the real cleanup helper, after the successful DELETE has resolved.
  const source = readFileSync(new URL('../src/pages/Settings.jsx', import.meta.url), 'utf8')
  const handler = source.match(/const handleDeleteAccount = async \(\) => \{[\s\S]*?\n  \}/)?.[0]
  assert.ok(handler)
  const submit = vm.runInNewContext(`${handler}; handleDeleteAccount`, {
    api, window, deleteSession: getAuthSession(), deleteConfirm: 'DELETE', deletePassword: 'synthetic',
    setDeleting() {}, setDeletePassword() {}, setDeleteConfirm() {}, setDeleteSession() {}, navigate() {},
    setPrivacyNotice: notice => { if (notice) messages.push(notice.text) },
    clearDeletedAccountData(session) {
      restore = failTokenReads()
      return clearDeletedAccountData(session)
    },
  })
  await submit()
  assert.ok(restore, 'the confirmed deletion reached cleanup')
  assert.deepEqual(deletes, [['delete', '/auth/account', 'Bearer owner-a']])
  const text = messages.join(' ')
  assert.doesNotMatch(text, /could not delete account|retry (?:account )?deletion|try deleting again/i)
  assert.match(text, /account (?:has been |was )?deleted/i)
  assert.match(text, /clear site data|cleanup|clean up|data may remain/i)
})
