import { clearActiveRunSession } from './activeRunSession.js'
import { discardRunCompletionHandoff } from './runCompletionHandoff.js'

const TOKEN_KEY = 'forge_token'
const POST_AUTH_REDIRECT_KEY = 'forge_post_auth_redirect'
const POST_AUTH_REDIRECT_TTL_MS = 24 * 60 * 60 * 1000
let authGeneration = 0
const authListeners = new Set()

export function getAuthSession() {
  return { token: getToken(), generation: authGeneration }
}

export function isAuthSessionCurrent(session) {
  return Boolean(session?.token) && session.token === getToken() && session.generation === authGeneration
}

export function subscribeAuthSession(listener) {
  authListeners.add(listener)
  return () => authListeners.delete(listener)
}

function authChanged() {
  authGeneration += 1
  for (const listener of authListeners) listener()
}

// Other same-origin tabs do not call this module's setToken/clearToken.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event) => {
    if (event.key === TOKEN_KEY || event.key === null) authChanged()
  })
}

function safeInternalPath(value) {
  const path = String(value || '')
  if (!path.startsWith('/') || path.startsWith('//') || path.includes('\\') || path.length > 600) return ''
  return path
}

export function getToken() {
  return localStorage.getItem(TOKEN_KEY)
}

export function getTokenClaims(token) {
  try {
    const payload = token?.split('.')[1]
    if (!payload) return null
    return JSON.parse(atob(payload.replace(/-/g, '+').replace(/_/g, '/')))
  } catch {
    return null
  }
}

export function setToken(token) {
  const previousToken = localStorage.getItem(TOKEN_KEY)
  localStorage.setItem(TOKEN_KEY, token)
  if (previousToken !== String(token)) authChanged()
  if (previousToken !== null && previousToken !== String(token)) {
    clearActiveRunSession()
    discardRunCompletionHandoff()
  }
}

export function clearToken() {
  try {
    localStorage.removeItem(TOKEN_KEY)
    localStorage.removeItem(POST_AUTH_REDIRECT_KEY)
  } finally {
    authChanged()
    clearActiveRunSession()
    discardRunCompletionHandoff()
  }
}

export function rememberPostAuthRedirect(path) {
  const safePath = safeInternalPath(path)
  if (!safePath) return
  localStorage.setItem(POST_AUTH_REDIRECT_KEY, JSON.stringify({ path: safePath, createdAt: Date.now() }))
}

export function consumePostAuthRedirect() {
  try {
    const value = JSON.parse(localStorage.getItem(POST_AUTH_REDIRECT_KEY) || 'null')
    localStorage.removeItem(POST_AUTH_REDIRECT_KEY)
    if (!value || Date.now() - Number(value.createdAt || 0) > POST_AUTH_REDIRECT_TTL_MS) return ''
    return safeInternalPath(value.path)
  } catch {
    localStorage.removeItem(POST_AUTH_REDIRECT_KEY)
    return ''
  }
}
