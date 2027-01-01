import { getTokenClaims } from './tokenStore.js'

// Persist an account ID, never the bearer token. Deletion may finish after expiry.
export function queueOwnerId(session, { deleting = false } = {}) {
  const claims = getTokenClaims(session?.token)
  if (!deleting && !(Number(claims?.exp) > Date.now() / 1000)) return null
  return String(claims?.id ?? '').trim() || null
}

export function isReplayUnsafeQueuedRequest(item = {}) {
  const method = String(item.method || 'POST').toUpperCase()
  if (!['POST', 'PUT', 'PATCH'].includes(method)) return false
  let pathname = ''
  try {
    pathname = new URL(String(item.url || ''), 'https://forge.invalid').pathname
  } catch {
    return false
  }
  return /^\/api\/races\/[^/]+\/removal-(?:preview|apply|reset)$/.test(pathname)
    || /^\/api\/plans\/candidates\/[^/]+\/apply$/.test(pathname)
    || /^\/api\/plans\/adaptation\/[^/]+\/(?:accept|keep)$/.test(pathname)
}
