import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import test from 'node:test'
import vm from 'node:vm'
import api from '../src/lib/api.js'
import { clearDeletedAccountData, getAuthenticatedUserId } from '../src/lib/auth.js'
import { getAuthSession, getToken, isAuthSessionCurrent, setToken } from '../src/lib/tokenStore.js'
import { parseDuration } from '../src/lib/parseDuration.js'
import { buildPlannedSessionSnapshot } from '../src/lib/runProvenance.js'
import { resolveRunCompletion, RUN_PROVENANCE } from '../src/lib/runCompletionPolicy.js'
import { validateRunLog } from '../src/utils/validation.js'

// Resolve the queue's extensionless Vite import to the same token store as auth.js.
const hook = registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === './tokenStore' ? './tokenStore.js' : specifier, context)
  },
})
const { queueRequest, flushQueue } = await import('../src/lib/offlineQueue.js')
hook.deregister()

const token = id => `fixture.${Buffer.from(JSON.stringify({ id, exp: 9999999999 })).toString('base64url')}.synthetic`
const a = token('a')
const b = token('b')
const url = '/api/runs'
const queueRun = notes => queueRequest(url, 'POST', { notes })

function storage() {
  const values = new Map()
  return {
    getItem: key => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: key => values.delete(key),
    clear: () => values.clear(),
  }
}

// Model the existing v1 store, including async request and transaction completion.
// authenticatedJourneys.spec.mjs covers the same boundary in browser IndexedDB.
function fixture() {
  globalThis.window = new EventTarget()
  globalThis.localStorage = storage()
  globalThis.sessionStorage = storage()
  Object.defineProperty(navigator, 'onLine', { configurable: true, value: true })
  const rows = new Map()
  const writes = []
  let nextId = 1
  function insert(row) {
    const id = nextId++
    rows.set(id, structuredClone({ ...row, id }))
    writes.push([row.ownerId, row.body.notes])
    return id
  }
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
      const tx = {}
      const store = {
        add: row => request(() => insert(row)),
        getAll: () => request(() => structuredClone([...rows.values()])),
        count: () => request(() => rows.size),
        delete: id => request(() => rows.delete(id)),
        clear: () => request(() => rows.clear()),
      }
      tx.objectStore = () => store
      setImmediate(() => setImmediate(() => tx.oncomplete?.()))
      return tx
    },
  }
  globalThis.indexedDB = {
    open(name) {
      assert.equal(name, 'forge-offline-queue')
      return request(() => db)
    },
  }
  const sent = []
  globalThis.fetch = async (path, init) => {
    sent.push([path, JSON.parse(init.body).notes, new Headers(init.headers).get('Authorization')])
    return new Response('{}')
  }
  const legacy = () => insert({ url, method: 'POST', body: { notes: 'legacy' }, createdAt: 1 })
  const queued = () => [...rows.values()].map(row => row.body.notes)
  return { legacy, queued, sent, writes, rows }
}

test('F1 deleting A removes private queue entries and preserves B through replay', async () => {
  const { legacy, queued, sent } = fixture()
  setToken(b)
  await queueRun('B run')
  setToken(a)
  await queueRun('A private run')
  legacy()
  assert.deepEqual(queued(), ['B run', 'A private run', 'legacy'])
  assert.equal(await clearDeletedAccountData(getAuthSession()), true)
  const afterDeletion = queued()
  setToken(b)
  localStorage.setItem('preference', 'B setting')
  await flushQueue()
  assert.equal(getToken(), b)
  assert.equal(localStorage.getItem('preference'), 'B setting')
  assert.deepEqual({ afterDeletion, sent, remaining: queued() }, {
    afterDeletion: ['B run'], sent: [[url, 'B run', 'Bearer ' + b]], remaining: [],
  })
})

test('F1 a switch without cleanup cannot replay foreign or legacy ownerless data', async () => {
  const { legacy, sent } = fixture()
  setToken(a)
  await queueRun('A private run')
  legacy()
  setToken(b)
  await queueRun('B run')
  await flushQueue()
  assert.deepEqual(sent, [[url, 'B run', 'Bearer ' + b]])
})

// Execute the page's save and catch blocks together. Only the form, React
// setters and recap UI are synthetic. Axios and the queue use the same session.
function submitRun(page, notes) {
  const source = readFileSync(new URL(`../src/pages/${page}.jsx`, import.meta.url), 'utf8')
  const name = page === 'ActiveRun' ? 'saveRun' : 'onSubmit'
  const handler = source.match(new RegExp(`const ${name} = async [\\s\\S]*?\\n  }`))?.[0]
  assert.ok(handler, `missing ${page}.${name}`)
  const owner = getAuthenticatedUserId()
  const id = 'run-' + owner
  const submit = vm.runInNewContext(`${handler}; ${name}`, {
    api, queueRequest, navigator, getAuthSession, isAuthSessionCurrent, getAuthenticatedUserId,
    activeRunOwnerId: owner, runCompletionOwnerId: owner,
    buildRunPayload: () => ({ id, distance_miles: 3, notes }),
    setSaveError() {}, setSaving() {}, persistCompletionAndOpenRecap: () => false,
    activeTab: 'log', distance: '3', duration: '30:00', units: 'imperial', date: '2027-01-01',
    environment: 'outside', surface: 'road', runType: 'easy', notes, effort: 3,
    treadmillType: null, selectedShoeId: null, createClientRunId: () => id,
    parseDuration, validateRunLog, buildPlannedSessionSnapshot, resolveRunCompletion, RUN_PROVENANCE,
    setError() {}, setFeedback() {}, setFieldErrors() {}, setFieldWarnings() {}, setLoading() {},
    buildRunCompletionSnapshot: () => ({}), saveRunCompletionHandoff: () => null,
  }, { filename: page + '.jsx' })
  return submit({ preventDefault() {} })
}

for (const [page, status] of [['ActiveRun', null], ['ActiveRun', 503], ['LogRun', null]]) {
  test(`R1 ${page} delayed ${status || 'network'} failure cannot save or replay A's run as B`, async t => {
    const { writes, queued, sent } = fixture()
    const adapter = api.defaults.adapter
    t.after(() => { api.defaults.adapter = adapter })
    const dispatched = Promise.withResolvers()
    const transport = Promise.withResolvers()
    api.defaults.adapter = config => {
      dispatched.resolve(config)
      return transport.promise
    }
    setToken(a)
    const session = getAuthSession()
    const saving = submitRun(page, 'A private run')
    const config = await Promise.race([dispatched.promise, saving])
    assert.ok(config, 'save must reach the Axios adapter')
    assert.equal(config.url, '/runs')
    assert.equal(config.headers.Authorization, 'Bearer ' + a)
    assert.deepEqual(config.forgeAuthSession, session)
    assert.equal(JSON.parse(config.data).notes, 'A private run')
    assert.equal(await clearDeletedAccountData(session), true)
    assert.equal(getToken(), null)
    setToken(b)
    const replacement = getAuthSession()
    transport.reject(Object.assign(new Error('delayed save failure'), {
      config, response: status ? { status } : undefined,
    }))
    await saving

    // The same caller must still support a genuine offline fallback for B.
    api.defaults.adapter = async config => { throw Object.assign(new Error('offline'), { config }) }
    await submitRun(page, 'B run')
    const flushed = await flushQueue()
    assert.deepEqual(getAuthSession(), replacement)
    assert.deepEqual({ writes, sent, flushed, remaining: queued() }, {
      writes: [['b', 'B run']], sent: [[url, 'B run', 'Bearer ' + b]], flushed: 1, remaining: [],
    })
  })
}

test('R2 page cannot leave A data after the worker ack and initial queue purge', async t => {
  const { rows, sent } = fixture()
  const listeners = new Map()
  vm.runInNewContext(readFileSync(new URL('../public/sw.js', import.meta.url), 'utf8'), {
    self: { addEventListener: (type, listener) => listeners.set(type, listener) },
    indexedDB, atob,
  }, { filename: 'sw.js' })
  let acknowledged = false
  navigator.serviceWorker = { controller: {
    postMessage(data, [port]) {
      listeners.get('message')({
        data, waitUntil() {},
        ports: [{ postMessage(reply) {
          acknowledged = reply.type === 'FORGE_PRIVATE_WRITES_DRAINED'
          port.postMessage(reply)
        } }],
      })
    },
  } }
  const purged = Promise.withResolvers()
  const resume = Promise.withResolvers()
  globalThis.caches = { keys() { purged.resolve('caches.keys'); return resume.promise } }
  t.after(() => { delete navigator.serviceWorker; delete globalThis.caches })

  setToken(b)
  await queueRun('B run')
  const preserved = structuredClone([...rows.values()])
  setToken(a)
  await queueRun('A before deletion')
  assert.equal(rows.size, 2)
  const cleanup = clearDeletedAccountData(getAuthSession())
  assert.equal(await Promise.race([purged.promise, cleanup]), 'caches.keys')
  assert.equal(acknowledged, true)
  assert.deepEqual([...rows.values()], preserved)
  assert.equal(getToken(), a)
  try {
    await queueRun('A after purge')
  } catch (error) {
    // Refusing a stale write is also valid.
    assert.match(error.message, /account|session|delet|sign in/i)
  } finally {
    resume.resolve([])
  }
  assert.equal(await cleanup, true)
  assert.equal(getToken(), null)
  const remaining = [...rows.values()]
  setToken(b)
  const replacement = getAuthSession()
  await flushQueue()
  assert.deepEqual(getAuthSession(), replacement)
  assert.deepEqual(sent, [[url, 'B run', 'Bearer ' + b]])
  assert.deepEqual(remaining, preserved, 'only the pre-existing B row should survive cleanup')
})
