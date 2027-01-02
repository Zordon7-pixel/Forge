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
