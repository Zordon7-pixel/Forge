import { getToken, getTokenClaims, clearToken, isAuthSessionCurrent } from './tokenStore.js'
import { purgeDeletedAccountQueue } from './offlineQueue.js'

export function getUser() {
  try {
    return getTokenClaims(getToken())
  } catch {
    return null
  }
}

export function getAuthenticatedUserId(now = Date.now()) {
  const user = getUser()
  const expiresAt = Number(user?.exp)
  if (!user || !Number.isFinite(expiresAt) || expiresAt <= now / 1000) return null
  if (user.id === null || user.id === undefined) return null
  const userId = String(user.id).trim()
  return userId || null
}

export function isLoggedIn() {
  try {
    return getAuthenticatedUserId() !== null
  } catch {
    return false
  }
}

export function logout() {
  clearToken()
}

async function fencePrivateWrites() {
  const controller = globalThis.navigator?.serviceWorker?.controller
  if (!controller) return
  const channel = new MessageChannel()
  let timer
  try {
    await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Service worker cleanup timed out')), 3000)
      channel.port1.onmessage = ({ data }) => {
        if (data?.type === 'FORGE_PRIVATE_WRITES_DRAINED') resolve()
      }
      controller.postMessage({ type: 'FORGE_PURGE_PRIVATE_DATA' }, [channel.port2])
    })
  } finally {
    clearTimeout(timer)
    channel.port1.close()
  }
}

async function clearDeviceCaches(session) {
  if (!('caches' in globalThis)) return
  const names = await caches.keys()
  if (!isAuthSessionCurrent(session)) return
  const results = await Promise.allSettled(names.map(async name => caches.delete(name)))
  if (results.some(result => result.status === 'rejected')) throw new Error('Cache cleanup incomplete')
}

export async function clearDeletedAccountData(session) {
  try {
    let incomplete = false
    // Retry each store once without preventing cleanup of the others or logout.
    for (const clean of [fencePrivateWrites, purgeDeletedAccountQueue, clearDeviceCaches, () => sessionStorage.clear()]) {
      if (!isAuthSessionCurrent(session)) return false
      try {
        await clean(session)
      } catch {
        if (!isAuthSessionCurrent(session)) return false
        try { await clean(session) } catch { incomplete = true }
      }
    }

    // Keep the last ownership check, token removal and logout synchronous.
    if (!isAuthSessionCurrent(session)) return false
    try {
      localStorage.clear()
    } catch {
      if (!isAuthSessionCurrent(session)) return false
      try { localStorage.clear() } catch { incomplete = true }
    }
    try { logout() } catch { incomplete = true }
    if (incomplete) {
      window.alert('Account deleted. Some data may remain on this device. Clear site data in your browser settings.')
    }
    return true
  } catch {
    // Deletion is committed. If ownership can't be read, pause before touching
    // a possible replacement session and offer only a local retry.
    return { ok: true, incomplete: true, retryCleanup: () => clearDeletedAccountData(session) }
  }
}
