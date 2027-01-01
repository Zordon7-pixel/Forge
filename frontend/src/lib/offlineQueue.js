import { getAuthSession, isAuthSessionCurrent } from './tokenStore.js'
import { isReplayUnsafeQueuedRequest, queueOwnerId } from './offlineReplayPolicy.js'

export { isReplayUnsafeQueuedRequest } from './offlineReplayPolicy.js'

const DB_NAME = 'forge-offline-queue'
const DB_VERSION = 1
const STORE_NAME = 'requests'

function hasWindow() {
  return typeof window !== 'undefined'
}

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION)

    request.onupgradeneeded = () => {
      const db = request.result
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        const store = db.createObjectStore(STORE_NAME, { keyPath: 'id', autoIncrement: true })
        store.createIndex('createdAt', 'createdAt', { unique: false })
      }
    }

    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Failed to open offline queue DB'))
  })
}

function txPromise(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'))
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'))
  })
}

function requestResult(request) {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error || new Error('Offline queue request failed'))
  })
}

async function readQueue(db) {
  const tx = db.transaction(STORE_NAME, 'readonly')
  const [items] = await Promise.all([requestResult(tx.objectStore(STORE_NAME).getAll()), txPromise(tx)])
  return items
}

async function notifyQueueUpdated() {
  if (!hasWindow()) return
  const count = await getQueueCount()
  window.dispatchEvent(new CustomEvent('offline-queue-updated', { detail: { count } }))
}

export async function queueRequest(url, method, body) {
  if (typeof indexedDB === 'undefined') return
  if (isReplayUnsafeQueuedRequest({ url, method })) {
    throw new Error('This action needs a live connection and cannot be queued.')
  }
  const session = getAuthSession()
  const ownerId = queueOwnerId(session)
  if (!ownerId) throw new Error('Sign in before saving offline.')
  const db = await openDb()
  try {
    if (!isAuthSessionCurrent(session)) throw new Error('Account changed before saving offline.')
    const tx = db.transaction(STORE_NAME, 'readwrite')
    tx.objectStore(STORE_NAME).add({
      ownerId,
      url,
      method: String(method || 'POST').toUpperCase(),
      body: body ?? null,
      createdAt: Date.now(),
    })
    await txPromise(tx)
  } finally {
    db.close()
  }
  await notifyQueueUpdated()
}

export async function purgeDeletedAccountQueue(session) {
  if (typeof indexedDB === 'undefined') return
  const ownerId = queueOwnerId(session, { deleting: true })
  const db = await openDb()
  try {
    // One transaction keeps the scan and removal atomic. Leave other owners intact.
    const tx = db.transaction(STORE_NAME, 'readwrite')
    const store = tx.objectStore(STORE_NAME)
    const removed = requestResult(store.getAll()).then(items => Promise.all(items
      .filter(item => !item.ownerId || item.ownerId === ownerId)
      .map(item => requestResult(store.delete(item.id)))))
    await Promise.all([txPromise(tx), removed])
  } finally {
    db.close()
  }
}

export async function flushQueue() {
  if (typeof indexedDB === 'undefined') return 0
  if (hasWindow() && !navigator.onLine) return 0

  const session = getAuthSession()
  const ownerId = queueOwnerId(session)
  if (!ownerId) return 0
  const db = await openDb()
  const list = await readQueue(db)

  list.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
  const discardedIds = list.filter(isReplayUnsafeQueuedRequest).map((item) => item.id)
  const replayable = list.filter((item) => !isReplayUnsafeQueuedRequest(item))
  const succeededIds = []

  for (const item of replayable) {
    if (!item.ownerId) discardedIds.push(item.id)
    if (item.ownerId !== ownerId) continue
    try {
      if (!isAuthSessionCurrent(session)) break
      const headers = new Headers(item.headers)
      headers.set('Content-Type', 'application/json')
      headers.set('Authorization', `Bearer ${session.token}`)
      const response = await fetch(item.url, {
        method: item.method || 'POST',
        headers,
        body: item.rawBody != null
          ? item.rawBody
          : item.body != null
            ? JSON.stringify(item.body)
            : undefined,
      })
      if (response.ok) {
        succeededIds.push(item.id)
      }
    } catch {
      break
    }
  }

  const completedIds = [...discardedIds, ...succeededIds]
  if (completedIds.length > 0) {
    const deleteTx = db.transaction(STORE_NAME, 'readwrite')
    const deleteStore = deleteTx.objectStore(STORE_NAME)
    completedIds.forEach((id) => deleteStore.delete(id))
    await txPromise(deleteTx)
  }
  db.close()
  await notifyQueueUpdated()

  if (hasWindow() && succeededIds.length > 0) {
    window.dispatchEvent(new CustomEvent('offline-queue-flushed', { detail: { flushedCount: succeededIds.length } }))
  }

  return succeededIds.length
}

export async function getQueueCount() {
  if (typeof indexedDB === 'undefined') return 0
  const session = getAuthSession()
  const ownerId = queueOwnerId(session)
  if (!ownerId) return 0
  const db = await openDb()
  try {
    const items = await readQueue(db)
    if (!isAuthSessionCurrent(session)) return 0
    return items.filter(item => item.ownerId === ownerId).length
  } finally {
    db.close()
  }
}
