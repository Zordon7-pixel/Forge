import { getToken, clearToken, isAuthSessionCurrent } from './tokenStore.js'

export function getUser() {
  try {
    const token = getToken()
    if (!token) return null

    const payload = token.split('.')[1]
    if (!payload) return null

    const decoded = payload.replace(/-/g, '+').replace(/_/g, '/')
    return JSON.parse(atob(decoded))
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

export async function clearDeletedAccountData(session) {
  if (!isAuthSessionCurrent(session)) return false
  let incomplete = false
  try {
    if ('caches' in globalThis) {
      const names = await caches.keys()
      if (!isAuthSessionCurrent(session)) return false
      // Include old service-worker versions as well as the current API and shell caches.
      const results = await Promise.allSettled(names.map(async name => caches.delete(name)))
      incomplete = results.some(result => result.status === 'rejected')
    }
  } catch {
    incomplete = true
  }

  // A different account may have signed in while the request or cache purge was pending.
  if (!isAuthSessionCurrent(session)) return false
  try { sessionStorage.clear() } catch { incomplete = true }
  try { localStorage.clear() } catch { incomplete = true }
  try { logout() } catch { incomplete = true }
  if (incomplete) window.alert('Account deleted. Some data may remain on this device. Clear site data in your browser settings.')
  return true
}
