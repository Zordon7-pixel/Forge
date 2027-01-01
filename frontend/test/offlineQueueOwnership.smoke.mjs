import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import test from 'node:test'
import { clearDeletedAccountData } from '../src/lib/auth.js'
import { getAuthSession, getToken, setToken } from '../src/lib/tokenStore.js'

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
  let nextId = 1
  function insert(row) {
    const id = nextId++
    rows.set(id, structuredClone({ ...row, id }))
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
  return { legacy, queued, sent }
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
