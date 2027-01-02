import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import ts from 'typescript'

// tokenStore installs its cross-tab storage listener at import time.
const storage = new Map()
globalThis.window = new EventTarget()
window.HTMLIFrameElement = class {}
globalThis.localStorage = window.localStorage = {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, value),
  removeItem: key => storage.delete(key),
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true
const session = await import('../src/lib/tokenStore.js')
const { default: api, acceptWaiver } = await import('../src/lib/api.js')

// Mount the private component from App.jsx with real React hooks, token store
// and Axios interceptors. The three view probes render no DOM elements.
const source = readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8')
const app = ts.createSourceFile('App.jsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX)
const gate = app.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'WaiverGate')
const { outputText } = ts.transpileModule(gate.getText(app), {
  fileName: 'WaiverGate.jsx',
  compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 },
})

for (const stalePath of ['/auth/me', '/consent/accept']) {
  test('WaiverGate keeps B protected when A resolves ' + stalePath + ' after a storage event', async t => {
    session.setToken('account-a')
    const old = session.getAuthSession()
    const pending = Promise.withResolvers()
    const requests = []
    const adapter = api.defaults.adapter
    t.after(() => { api.defaults.adapter = adapter })
    api.defaults.adapter = async config => {
      const auth = config.headers.Authorization
      requests.push([config.url, auth])
      if (auth === 'Bearer account-a' && config.url === stalePath) await pending.promise
      // B always needs consent. A either already has it or accepts it in flight.
      const current = auth === 'Bearer account-a' && stalePath === '/auth/me'
      return { config, status: 200, data: { user: { waiver_current: current } } }
    }

    let agree
    const exposed = []
    function Protected() { exposed.push(session.getToken()); return null }
    const scope = {
      ...React, React, ...session, api, acceptWaiver,
      PageFallback: () => null,
      ConsentWaiver: props => { agree = props.onAgree; return null },
    }
    const WaiverGate = new Function(...Object.keys(scope), outputText + '\nreturn WaiverGate')(...Object.values(scope))
    const root = createRoot({ nodeType: 11, ownerDocument: new EventTarget(), addEventListener() {} })
    t.after(() => act(async () => root.unmount()))
    await act(async () => root.render(React.createElement(WaiverGate, null, React.createElement(Protected))))
    let saving
    if (stalePath === '/consent/accept') {
      assert.equal(typeof agree, 'function')
      await act(async () => { saving = agree('v1') })
    }
    assert.deepEqual(requests.at(-1), [stalePath, 'Bearer account-a'])
    assert.deepEqual(exposed, [])

    await act(async () => {
      localStorage.setItem('forge_token', 'account-b')
      window.dispatchEvent(Object.assign(new Event('storage'), {
        key: 'forge_token', oldValue: old.token, newValue: 'account-b', storageArea: localStorage,
      }))
    })
    assert.equal(session.getAuthSession().generation, old.generation + 1)
    assert.equal(session.getToken(), 'account-b')
    await act(async () => {
      pending.resolve()
      await saving
    })
    assert.deepEqual(exposed, [], 'A’s late ' + stalePath + ' exposed protected content to B')
    assert.ok(requests.some(([url, auth]) => url === '/auth/me' && auth === 'Bearer account-b'),
      'the mounted gate must check B’s own waiver')
  })
}

// Allow a brief cross-tab token replacement, but bound the logged-out spinner.
// Use elapsed virtual time so the test needn't know the exact timer duration.
const graceMs = 100
const logoutBoundMs = 10_000

async function mountSessionGate(t) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] })
  window.setTimeout = globalThis.setTimeout
  window.clearTimeout = globalThis.clearTimeout
  session.setToken('account-a')
  const redirects = []
  const redirect = path => { redirects.push(path) }
  window.location = { pathname: '/plan', assign: redirect, replace: redirect, set href(path) { redirect(path) } }
  const requests = []
  const adapter = api.defaults.adapter
  api.defaults.adapter = async config => {
    const response = Promise.withResolvers()
    requests.push({ path: config.url, auth: config.headers.Authorization, respond: response.resolve })
    return { config, status: 200, data: { user: { waiver_current: await response.promise } } }
  }

  // WaiverGate renders a host div around a cleared page. Observe its actual
  // visibility, not just whether the child function was called while hidden.
  const doc = new EventTarget()
  doc.createElement = tag => ({ nodeName: tag.toUpperCase(), nodeType: 1, ownerDocument: doc, style: {} })
  const container = {
    nodeType: 11, ownerDocument: doc, addEventListener() {},
    appendChild(node) { this.child = node },
    removeChild(node) { if (this.child === node) this.child = null },
  }
  let mounts = 0, unmounts = 0, loading = false, consent = false
  function Page() {
    React.useLayoutEffect(() => { mounts++; return () => { unmounts++ } }, [])
    return null
  }
  function PageFallback() {
    React.useLayoutEffect(() => { loading = true; return () => { loading = false } }, [])
    return null
  }
  function ConsentWaiver() {
    React.useLayoutEffect(() => { consent = true; return () => { consent = false } }, [])
    return null
  }
  const scope = {
    ...React, React, ...session, api, acceptWaiver, PageFallback, ConsentWaiver,
    Navigate: ({ to }) => { redirect(to); return null }, useNavigate: () => redirect,
  }
  const WaiverGate = new Function(...Object.keys(scope), outputText + '\nreturn WaiverGate')(...Object.values(scope))
  const root = createRoot(container)
  t.after(async () => {
    await act(async () => root.unmount())
    api.defaults.adapter = adapter
    delete window.location
    delete window.setTimeout
    delete window.clearTimeout
  })
  await act(async () => root.render(React.createElement(WaiverGate, null, React.createElement(Page))))
  return {
    redirects,
    state: () => ({
      visible: Boolean(container.child && container.child.style.display !== 'none'),
      loading, consent, mounts, unmounts,
    }),
    async change(token) {
      await act(async () => {
        const oldValue = session.getToken()
        if (token === null) localStorage.removeItem('forge_token')
        else localStorage.setItem('forge_token', token)
        window.dispatchEvent(Object.assign(new Event('storage'), {
          key: 'forge_token', oldValue, newValue: token, storageArea: localStorage,
        }))
      })
    },
    async resolve(index, token, current = true) {
      assert.equal(requests[index]?.path, '/auth/me')
      assert.equal(requests[index].auth, 'Bearer ' + token)
      await act(async () => requests[index].respond(current))
    },
    async tick(ms) { await act(async () => t.mock.timers.tick(ms)) },
  }
}

const cleared = { visible: true, loading: false, consent: false, mounts: 1, unmounts: 0 }
const hidden = { ...cleared, visible: false, loading: true }

for (const initiallyCleared of [true, false]) {
  test('WaiverGate redirects persistent cross-tab logout from ' + (initiallyCleared ? 'mounted page' : 'pending waiver'), async t => {
    const gate = await mountSessionGate(t)
    if (initiallyCleared) {
      await gate.resolve(0, 'account-a')
      assert.deepEqual(gate.state(), cleared)
    }
    await gate.change(null)
    if (!initiallyCleared) await gate.resolve(0, 'account-a')
    await gate.tick(graceMs)
    assert.deepEqual(gate.state(), { ...hidden, mounts: Number(initiallyCleared) })
    assert.deepEqual(gate.redirects, [])
    await gate.tick(logoutBoundMs - graceMs)
    assert.deepEqual(gate.redirects, ['/login'], 'absent token must leave the loading screen within 10 seconds')
    assert.equal(gate.state().visible, false)
  })
}

test('WaiverGate preserves a mounted page across transient token loss', async t => {
  const gate = await mountSessionGate(t)
  await gate.resolve(0, 'account-a')
  assert.deepEqual(gate.state(), cleared)
  await gate.change(null)
  await gate.tick(graceMs)
  assert.deepEqual(gate.state(), hidden)
  await gate.change('account-a')
  assert.deepEqual(gate.state(), hidden)
  await gate.resolve(1, 'account-a')
  assert.deepEqual(gate.state(), cleared)
  await gate.tick(logoutBoundMs)
  assert.deepEqual(gate.state(), cleared)
  assert.deepEqual(gate.redirects, [])
})

test('WaiverGate ignores a stale check even when the same token returns twice', async t => {
  const gate = await mountSessionGate(t)
  await gate.resolve(0, 'account-a')
  await gate.change(null)
  await gate.change('account-a')
  await gate.change(null)
  await gate.change('account-a')
  await gate.resolve(1, 'account-a')
  await gate.tick(logoutBoundMs)
  assert.deepEqual(gate.redirects, [])
  assert.deepEqual(gate.state(), hidden, 'the previous generation cannot reveal the page')
  await gate.resolve(2, 'account-a')
  assert.deepEqual(gate.state(), cleared)
  assert.deepEqual(gate.redirects, [])
})

test('WaiverGate keeps a mounted page hidden until the replacement account passes its own check', async t => {
  const gate = await mountSessionGate(t)
  await gate.resolve(0, 'account-a')
  await gate.change(null)
  await gate.tick(graceMs)
  await gate.change('account-b')
  await gate.tick(logoutBoundMs)
  assert.deepEqual(gate.redirects, [])
  assert.deepEqual(gate.state(), hidden)
  await gate.resolve(1, 'account-b', false)
  assert.deepEqual(gate.state(), { visible: false, loading: false, consent: true, mounts: 1, unmounts: 1 })
  await gate.change('account-c')
  assert.equal(gate.state().visible, false)
  await gate.resolve(2, 'account-c')
  assert.deepEqual(gate.state(), { ...cleared, mounts: 2, unmounts: 1 })
  assert.deepEqual(gate.redirects, [])
})
