import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from '@playwright/test'
import { DEFAULT_USER, installAuthenticatedApi, setQaBrowserClock } from './support/mockApi.mjs'

const backend = createRequire(new URL('../../../backend/package.json', import.meta.url))
const express = backend('express')
const jwt = backend('jsonwebtoken')
const { ACCOUNT_EXPORT_TABLES, buildExportSql } = backend('./src/lib/accountDataCoverage')
const categories = ACCOUNT_EXPORT_TABLES.map(dataset => dataset.key)
const retry = "We couldn't finish your export. Try again."
const endpoint = '/api/auth/me/export'
const a = { ...DEFAULT_USER, id: 'owner-a', email: 'a@example.test' }
const b = { ...DEFAULT_USER, id: 'owner-b', email: 'b@example.test' }
const rowsA = [
  { id: 'a-new', user_id: a.id, name: 'Hill', updated_at: '2026-01-03' },
  { id: 'a-old', user_id: a.id, name: 'Lake', updated_at: '2026-01-01' },
]
const rowsB = [{ id: 'b-only', user_id: b.id, name: 'Park', updated_at: '2026-01-02' }]

// Mount the real auth middleware and export route. As in the backend smoke,
// run the private route query in SQLite and leave unrelated categories empty.
function localExports(db, fixture) {
  db.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT);
    CREATE TABLE user_routes (id TEXT PRIMARY KEY, user_id TEXT, name TEXT, updated_at TEXT);
  `)
  for (const owner of [a, b]) db.prepare('INSERT INTO users VALUES (?, ?)').run(owner.id, owner.email)
  const readers = {
    runWithUserContext: (_, next) => next(),
    dbGet: (_, params) => db.prepare('SELECT id, email FROM users WHERE id = ?').get(...params),
    dbAll(sql, params) {
      if (sql === fixture.failingSql) {
        fixture.injected = true
        throw new Error('SQLITE_ERROR: synthetic private read failure')
      }
      return /\bFROM user_routes\b/.test(sql) ? db.prepare(sql).all(...params) : []
    },
  }
  const modules = ['./src/db', './src/middleware/auth', './src/routes/auth'].map(path => backend.resolve(path))
  const original = modules.map(id => backend.cache[id])
  try {
    for (const id of modules) delete backend.cache[id]
    backend.cache[modules[0]] = { id: modules[0], filename: modules[0], loaded: true, exports: readers }
    const app = express()
    app.use('/api/auth', backend('./src/routes/auth'))
    return app
  } finally {
    modules.forEach((id, index) => {
      if (original[index]) backend.cache[id] = original[index]
      else delete backend.cache[id]
    })
  }
}

test('Settings exports only complete data for the active account', async ({ page }) => {
  const db = new DatabaseSync(':memory:')
  const fixture = {}
  const previousSecret = process.env.JWT_SECRET
  const secret = randomUUID()
  const token = user => jwt.sign(user, secret, { expiresIn: '1d' })
  let server
  let hold
  try {
    process.env.JWT_SECRET = secret
    server = localExports(db, fixture).listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}${endpoint}`
    const insert = db.prepare('INSERT INTO user_routes VALUES (?, ?, ?, ?)')
    const add = row => insert.run(row.id, row.user_id, row.name, row.updated_at)
    rowsB.forEach(add)
    let owner = a
    await setQaBrowserClock(page)
    const state = await installAuthenticatedApi(page, { user: a, token: token(a), responses: [
      ['GET /api/auth/me', () => ({ user: owner })],
      ['GET /api/strava/status', { connected: false }],
      ['GET /api/oura/status', { connected: false }],
    ] })
    await page.route('**' + endpoint, async route => {
      const response = await route.fetch({ url })
      if (hold) {
        const pending = hold
        pending.ready.resolve(await response.json())
        await pending.release.promise
        await route.fulfill({ response })
        pending.done.resolve()
      } else {
        await route.fulfill({ response })
      }
    })
    const downloads = []
    page.on('download', file => downloads.push(file))
    await page.goto('/settings')
    const button = page.getByRole('button', { name: 'Export My Data', exact: true })
    const failure = page.getByText(retry, { exact: true })
    const success = page.getByText('Data export downloaded.', { exact: true })
    async function download(expectedRows) {
      const before = downloads.length
      const [file, response] = await Promise.all([
        page.waitForEvent('download'), page.waitForResponse('**' + endpoint), button.click(),
      ])
      expect(response.status()).toBe(200)
      expect(response.headers()['content-type']).toMatch(/^application\/json/)
      expect(response.headers()['content-disposition']).toMatch(/^attachment; filename="forge-export-\d{4}-\d{2}-\d{2}\.json"$/)
      await expect(success).toBeVisible()
      await expect(failure).toHaveCount(0)
      expect(file.suggestedFilename()).toMatch(/^forge-export-\d{4}-\d{2}-\d{2}\.json$/)
      const payload = JSON.parse(await readFile(await file.path(), 'utf8'))
      expect(payload.account.id).toBe(owner.id)
      expect(payload.metadata.categories_included).toEqual(categories)
      expect(payload.user_routes).toEqual(expectedRows)
      expect(downloads).toHaveLength(before + 1)
    }

    await test.step('A: empty and populated private route library', async () => {
      await download([])
      rowsA.slice().reverse().forEach(add)
      await download(rowsA)
    })

    for (const index of [0, Math.floor(categories.length / 2), categories.length - 1]) {
      await test.step(`B: fail read ${index}, restore it and retry once`, async () => {
        const before = downloads.length
        fixture.injected = false
        fixture.failingSql = buildExportSql(ACCOUNT_EXPORT_TABLES[index])
        const [response] = await Promise.all([page.waitForResponse('**' + endpoint), button.click()])
        expect(fixture.injected).toBe(true)
        expect(response.status()).toBe(503)
        expect(response.headers()['content-disposition']).toBeUndefined()
        expect(await response.json()).toEqual({ code: 'EXPORT_INCOMPLETE', error: retry })
        await expect(failure).toBeVisible()
        await expect(button).toBeEnabled()
        expect(downloads).toHaveLength(before)
        fixture.failingSql = null
        await download(rowsA)
        expect(downloads).toHaveLength(before + 1)
      })
    }

    await test.step('C: switch accounts before delivering a valid response', async () => {
      const before = downloads.length
      hold = { ready: Promise.withResolvers(), release: Promise.withResolvers(), done: Promise.withResolvers() }
      await button.click()
      expect((await hold.ready.promise).account.id).toBe(a.id)
      await expect(page.getByRole('button', { name: 'Exporting...' })).toBeDisabled()
      owner = b
      await page.evaluate(newValue => {
        const oldValue = localStorage.getItem('forge_token')
        localStorage.setItem('forge_token', newValue)
        window.dispatchEvent(new StorageEvent('storage', { key: 'forge_token', oldValue, newValue }))
      }, token(b))
      await expect(button).toBeEnabled()
      hold.release.resolve()
      await hold.done.promise
      hold = null
      await expect(success).toHaveCount(0)
      await expect(failure).toHaveCount(0)
      expect(downloads).toHaveLength(before)
      await download(rowsB)
      expect(downloads).toHaveLength(before + 1)
    })
    expect(state.unexpectedRequests).toEqual([])
  } finally {
    hold?.release.resolve()
    if (server?.listening) await new Promise(resolve => server.close(resolve))
    db.close()
    if (previousSecret === undefined) delete process.env.JWT_SECRET
    else process.env.JWT_SECRET = previousSecret
  }
})
