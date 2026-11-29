import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GARMIN_BETA_PRESENTATION } from '../src/lib/deviceSourcePresentation.js'
import { parseGarminCSV } from '../src/lib/healthImport.js'
// Retain the existing truth checks, including explicit Apple Health provenance.
import './deviceSourceTruth.smoke.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const read = name => fs.readFileSync(path.join(root, name), 'utf8')

function checkTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name)
    if (entry.isDirectory()) checkTree(file)
    else if (/\.(?:[cm]?js|jsx|ts|tsx|json)$/.test(file)) {
      const source = fs.readFileSync(file, 'utf8')
      assert.doesNotMatch(source, /\/garmin\/(?:connect|disconnect|sync|sleep|status)\b/i, 'current UI must not call retired routes')
      assert.doesNotMatch(source, /garmin_credentials|GarminConnect|garminPassword|garminUsername|handleGarminConnect|handleGarminSync/i, 'no Garmin password state/client/handlers')
    }
  }
}
checkTree(path.join(root, 'src'))

const injury = read('src/pages/Injury.jsx')
assert.match(injury, /api\.get\('\/recovery\/sleep-history'\)\.catch\(\(\) => \(\{ data: \{ sleep: \[\] \} \}\)\)/)
assert.match(injury, /setSleepNights\(Array\.isArray\(sleepRes\.data\?\.sleep\) \? sleepRes\.data\.sleep : \[\]\)/)
assert.doesNotMatch(injury, /\/garmin\//)

const settings = read('src/pages/Settings.jsx')
assert.equal((settings.match(/data-device-provider="garmin"/g) || []).length, 1)
const start = settings.indexOf('<div data-device-provider="garmin"')
const end = settings.indexOf('{deviceRows.map', start)
assert.ok(start >= 0 && end > start, 'identify the entire Garmin card')
const card = settings.slice(start, end)
assert.doesNotMatch(card, /<(?:input|form|button)\b|onClick|onSubmit|href=|\bConnected\b/, 'unavailable card has no login or connection control')
for (const field of ['label', 'status', 'detail']) assert.ok(card.includes(`{GARMIN_BETA_PRESENTATION.${field}}`))
assert.equal(GARMIN_BETA_PRESENTATION.canConnect, false)
assert.equal(GARMIN_BETA_PRESENTATION.state, 'direct_unavailable')
assert.match(GARMIN_BETA_PRESENTATION.status, /unavailable in beta/)
assert.match(GARMIN_BETA_PRESENTATION.detail, /Direct Garmin connection is unavailable/)
assert.ok(settings.includes(".filter((provider) => provider.id !== 'garmin')"), 'no duplicate Garmin delivery surface')

const manifest = JSON.parse(read('package.json'))
assert.ok(manifest.dependencies['@garmin/fitsdk'], 'official FIT format SDK remains a dependency')
assert.match(read('src/services/fit/encodeWorkoutFit.js'), /import \{ Encoder, Profile \} from '@garmin\/fitsdk'/)
const delivery = read('src/services/WatchDeliveryService.js')
const garminProvider = delivery.match(/\{\s*id: 'garmin',[\s\S]*?\n\s*\}/)?.[0]
assert.ok(garminProvider, 'Garmin file capability remains registered')
assert.match(garminProvider, /status: 'partner_required'/)
assert.match(garminProvider, /fitExport: true/)
assert.match(garminProvider, /Adapter is planned; official Garmin API approval is required/)
assert.match(delivery, /export async function exportWorkoutFitFile\(/)
assert.match(delivery, /encodeWorkoutFit\(/)
const button = read('src/components/WatchWorkoutSendButton.jsx')
assert.match(button, /WatchDeliveryService\.exportWorkoutFitFile\(structuredWorkout\)/)
assert.match(button, /Garmin-compatible manual transfer/)
assert.match(button, /Garmin\/NewFiles/)
assert.match(button, /Automatic Garmin Connect delivery requires official Garmin Training API access/)
assert.ok(settings.includes('parseGarminCSV(content)'), 'supported Garmin CSV import remains wired')
assert.match(settings, /Garmin or Strava CSV, or structured workout JSON/)
const imported = parseGarminCSV('Date,Activity Type,Duration,Average Heart Rate\n2026-11-01,Running,00:30:00,140')
assert.equal(imported.length, 1)
assert.equal(imported[0].source, 'garmin_csv')
assert.equal(imported[0].durationSeconds, 1800)
assert.equal(imported[0].avgHeartRate, 140)
assert.match(read('scripts/run-smoke-suite.mjs'), /file\.endsWith\('\.smoke\.mjs'\)/)

console.log('GARMIN RETIREMENT UI CONTRACT SMOKE OK: historical reads, unavailable card, planned adapter, preserved manual FIT/file import')
// This is source/contract coverage, not browser, live provider, or FIT binary QA.
// Host QA also runs fitExport.smoke.mjs and watchWorkoutAvailability.smoke.mjs.
