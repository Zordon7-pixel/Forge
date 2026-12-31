import api from './api.js'
import { getAuthenticatedUserId } from './auth.js'
import { getAuthSession, isAuthSessionCurrent, subscribeAuthSession } from './tokenStore.js'

const failure = { exporting: false, ok: false, text: "We couldn't finish your export. Try again." }

function isCompleteExport({ status, data }, owner) {
  const categories = data?.metadata?.categories_included
  return status === 200 && data && !Array.isArray(data)
    && !Object.hasOwn(data, 'error') && !Object.hasOwn(data, 'code')
    && typeof data.exported_at === 'string' && Number.isFinite(Date.parse(data.exported_at))
    && data.account?.id === owner && !Array.isArray(data.account)
    && Array.isArray(categories) && categories.includes('user_routes')
    && new Set(categories).size === categories.length
    && categories.every(key => typeof key === 'string' && key && Array.isArray(data[key]))
    && data.user_routes.every(route => route?.user_id === owner)
}

function downloadExport(data) {
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
  const link = document.createElement('a')
  const url = URL.createObjectURL(blob)
  try {
    link.href = url
    link.download = `forge-export-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(link)
    link.click()
  } finally {
    link.remove()
    URL.revokeObjectURL(url)
  }
}

export function createAccountExport({ onChange, download = downloadExport, client = api }) {
  let active = null
  function cancel() {
    active?.abort()
    active = null
  }
  const unsubscribe = subscribeAuthSession(() => {
    cancel()
    onChange(null)
  })

  async function start() {
    if (active) return
    const session = getAuthSession()
    const owner = getAuthenticatedUserId()
    if (!owner || !isAuthSessionCurrent(session)) return onChange(failure)

    const controller = new AbortController()
    active = controller
    onChange({ exporting: true })
    let result = failure
    try {
      const response = await client.get('/auth/me/export', {
        forgeAuthSession: session, signal: controller.signal,
      })
      if (active !== controller || !isAuthSessionCurrent(session) || getAuthenticatedUserId() !== owner) return
      if (!isCompleteExport(response, owner)) return
      download(response.data)
      result = { exporting: false, ok: true, text: 'Data export downloaded.' }
    } catch {
      // Never expose the response body or transport diagnostics.
    } finally {
      // An old request may settle after a new account has started its own export.
      if (active === controller) {
        active = null
        onChange(isAuthSessionCurrent(session) ? result : null)
      }
    }
  }

  return { start, dispose() { unsubscribe(); cancel() } }
}
