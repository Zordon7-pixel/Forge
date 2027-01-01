import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import api from '../src/lib/api.js'
import { clearDeletedAccountData } from '../src/lib/auth.js'
import { queueRequest } from '../src/lib/offlineQueue.js'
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

async function installWorker(t, fetch) {
  const listeners = new Map()
  const work = []
  const waitUntil = promise => work.push(promise)
  const worker = readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8')
  const origin = 'https://forge.test'
  const client = { id: 'settings', url: origin + '/settings', postMessage() {} }
  const workouts = { id: 'workouts', url: origin + '/history', postMessage() {} }
  vm.runInNewContext(worker, {
    URL, Request, Response, caches, console, fetch, atob, indexedDB: globalThis.indexedDB,
    self: {
      location: { origin },
      clients: { matchAll: async () => [client, workouts] },
      addEventListener: (type, listener) => listeners.set(type, listener),
    },
  }, { filename: 'sw.js' })
  // Route page messages (including any cleanup acknowledgement port) to the real worker.
  const replies = []
  const controller = {
    postMessage(data, ports = []) {
      const forwarded = ports.map(port => ({
        postMessage(reply) {
          replies.push(reply.type)
          port.postMessage(reply)
        },
      }))
      listeners.get('message')({ data, ports: forwarded, source: client, waitUntil })
    },
  }
  navigator.serviceWorker = { controller, ready: Promise.resolve({ active: controller }) }
  window.navigator = navigator
  t.after(() => { delete navigator.serviceWorker })
  const version = Promise.withResolvers()
  controller.postMessage({ type: 'FORGE_GET_VERSION' }, [{ postMessage: version.resolve }])
  assert.equal((await version.promise).type, 'FORGE_SW_VERSION')
  function dispatch(request) {
    let response
    listeners.get('fetch')({ request, clientId: workouts.id, waitUntil, respondWith: value => { response = value } })
    assert.ok(response)
    return response
  }
  return { origin, dispatch, work, replies }
}

test('F2 delayed private responses cannot recreate the API cache after cleanup', async t => {
  const stores = new Map()
  const started = Promise.withResolvers()
  const network = Promise.withResolvers()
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
  const { origin, dispatch, work } = await installWorker(t, request => {
    started.resolve(request)
    return network.promise
  })

  setToken('owner-a')
  const request = new Request(origin + '/api/workouts/recent', { headers: { Authorization: 'Bearer ' + getToken() } })
  await (await caches.open('forge-api-v2')).put(request, new Response('older A workout'))
  const response = dispatch(request)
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

// The deleting page and the worker share one asynchronous queue store.
function workerQueue(t) {
  const rows = new Map()
  let nextId = 1
  function request(operation) {
    const req = {}
    setImmediate(() => {
      req.result = operation()
      req.onsuccess?.({ target: req })
    })
    return req
  }
  const db = {
    close() {},
    transaction(name) {
      assert.equal(name, 'requests')
      const tx = { objectStore: () => ({
        getAll: () => request(() => structuredClone([...rows.values()])),
        delete: id => request(() => rows.delete(id)),
        add: row => request(() => {
          const id = nextId++
          rows.set(id, structuredClone({ ...row, id }))
          return id
        }),
      }) }
      setImmediate(() => setImmediate(() => tx.oncomplete?.()))
      return tx
    },
  }
  globalThis.indexedDB = { open(name) {
    assert.equal(name, 'forge-offline-queue')
    return request(() => db)
  } }
  t.after(() => { delete globalThis.indexedDB })
  return () => structuredClone([...rows.values()])
}

test('R2 worker cannot persist a post-ack A mutation that fails after cleanup', async t => {
  const rows = workerQueue(t)
  const token = id => `fixture.${Buffer.from(JSON.stringify({ id, exp: 9999999999 })).toString('base64url')}.synthetic`
  const purged = Promise.withResolvers()
  const resume = Promise.withResolvers()
  globalThis.caches = { keys() { purged.resolve('caches.keys'); return resume.promise } }
  const started = Promise.withResolvers()
  const network = Promise.withResolvers()
  const offline = new TypeError('Network unavailable')
  const { origin, dispatch, work, replies } = await installWorker(t, request => {
    if (request.headers.get('Authorization') === 'Bearer ' + token('b')) return Promise.reject(offline)
    started.resolve(request)
    return network.promise
  })
  const mutate = notes => dispatch(new Request(origin + '/api/runs', {
    method: 'POST', headers: { Authorization: 'Bearer ' + getToken() }, body: JSON.stringify({ notes }),
  }))
  // Positive control: this worker really can enqueue a failed mutation.
  setToken(token('b'))
  assert.equal((await mutate('B run')).status, 202)
  const preserved = rows()
  assert.deepEqual(preserved.map(row => [row.ownerId, row.source]), [['b', 'service-worker']])
  setToken(token('a'))
  await queueRequest('/api/runs', 'POST', { notes: 'A before deletion' })
  assert.equal(rows().length, 2)
  const warningCount = warnings.length
  const cleanup = clearDeletedAccountData(getAuthSession())
  assert.equal(await Promise.race([purged.promise, cleanup]), 'caches.keys')
  assert.ok(replies.includes('FORGE_PRIVATE_WRITES_DRAINED'))
  assert.deepEqual(rows(), preserved)

  // The second client starts *after* the worker has drained and the page has
  // purged A. Keep the transport pending until cleanup and B's login finish.
  const response = mutate('A after purge')
  assert.equal((await started.promise).headers.get('Authorization'), 'Bearer ' + token('a'))
  resume.resolve([])
  assert.equal(await cleanup, true)
  assert.equal(warnings.length, warningCount, 'cleanup must finish without an incomplete-storage warning')
  assert.equal(getToken(), null)
  setToken(token('b'))
  const replacement = getAuthSession()
  network.reject(offline)
  try {
    await response
  } catch (error) {
    if (error !== offline) assert.match(error.message, /account|session|delet|sign in/i)
  }
  await Promise.all(work)
  assert.deepEqual(getAuthSession(), replacement)
  assert.deepEqual(rows(), preserved, 'the worker must not recreate A data after cleanup')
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
