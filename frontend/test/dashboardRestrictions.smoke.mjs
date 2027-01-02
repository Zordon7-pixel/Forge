import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { Link, MemoryRouter } from 'react-router'
import * as icons from 'lucide-react'
import ts from 'typescript'
import { buildWeeklyRecapView } from '../src/lib/dashboardBrief.js'
import { normalizeExecution, recommendationFromExecution } from '../src/lib/dailyExecutionCore.js'
import { currentTrainingRestriction, deriveTravelTrainingChoices } from '../src/lib/travelTraining.js'

// Exercise Dashboard's actual selection with both sources populated. The mobile
// journey covers the full page, including the wiring into CoachsLogCard.
const read = path => readFileSync(new URL('../src/' + path, import.meta.url), 'utf8')
const dashboard = ts.createSourceFile('Dashboard.jsx', read('pages/Dashboard.jsx'), ts.ScriptTarget.Latest, true, ts.ScriptKind.JSX)
const page = dashboard.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'Dashboard')
const selection = page.body.statements.filter(node => ts.isVariableStatement(node) &&
  ['calendarRec', 'calendarOwnsToday', 'restriction', 'effectiveRecommendation'].includes(node.declarationList.declarations[0].name.text))
const select = new Function('execution', 'checkinData', 'activeInjury', 'injurySafetyAvailable', 'nextRecommendation',
  'useMemo', 'recommendationFromExecution', 'currentTrainingRestriction',
  selection.map(node => node.getText(dashboard)).join('\n') + '\nreturn { restriction, effectiveRecommendation }')

const { outputText } = ts.transpileModule(read('components/TrainingRestrictionNotice.jsx'), {
  fileName: 'TrainingRestrictionNotice.jsx',
  compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
})
const Notice = new Function('React', 'exports', 'require', outputText + '\nreturn exports.default')(React, {}, () => ({ Link }))
const run = { id: 'run-one', kind: 'run', type: 'easy', distance_miles: 3, completed: false }
const lift = { id: 'lift-one', kind: 'lift', completed: false }
const scheduled = { hasPlan: true, hasDay: true, week: 1, sessions: [run, lift], run, lift }
const legacy = { recommendationType: 'tempo' }
const hold = { code: 'INJURY_HOLD', blocked: true, message: 'Safety hold from check-in.' }
const warning = { code: 'ACTIVE_INJURY', blocked: false, message: 'Review your open injury report before training.' }

test('WeeklyRecap shows an injury warning alongside the normal next-week insight', () => {
  const { outputText } = ts.transpileModule(read('pages/WeeklyRecap.jsx'), {
    fileName: 'WeeklyRecap.jsx',
    compilerOptions: { jsx: ts.JsxEmit.React, module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  })
  const imports = {
    'lucide-react': icons,
    '../lib/dashboardBrief': { buildWeeklyRecapView },
    '../components/TrainingRestrictionNotice': { default: Notice },
  }
  const Presenter = new Function('React', 'exports', 'require', outputText + '\nreturn exports.WeeklyRecapPresenter')(
    React, {}, name => imports[name] || {})
  const data = { restriction: warning, insight: 'Keep next week consistent.' }
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null, React.createElement(Presenter, { data })))
  assert.match(html, /role="alert".*Active injury/)
  assert.ok(html.includes(warning.message))
  assert.ok(html.includes(data.insight))
})

for (const { label, injury, checkinData, restriction, unavailable, warn } of [
  { label: 'healthy' },
  ...Array.from({ length: 10 }, (_, index) => ({
    label: 'pain ' + (index + 1), injury: { id: 'report', pain_level: index + 1 }, warn: index < 7,
  })),
  { label: 'Today warning', restriction: warning, warn: true },
  { label: 'check-in warning', checkinData: { restriction: warning }, warn: true },
  { label: 'missing pain', injury: { id: 'report', pain_level: null } },
  { label: 'unknown injury data', unavailable: true, restriction: warning },
  { label: 'INJURY_HOLD', checkinData: { restriction: hold }, restriction: warning },
]) {
  const healthy = label === 'healthy'
  const blocked = !healthy && !warn
  const execution = normalizeExecution({ execution: { ...scheduled, restriction } })
  const choose = day => select(day, checkinData, injury, !unavailable, legacy,
    factory => factory(), recommendationFromExecution, currentTrainingRestriction)
  test('Dashboard notice and calendar workout / ' + label, () => {
    const result = choose(execution)
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(Notice, { restriction: result.restriction })))
    if (healthy) assert.equal(html, '')
    else {
      assert.equal(result.restriction.blocked, blocked)
      assert.match(html, /role="alert"/)
      assert.match(html, blocked ? /Workout on hold.*Safety hold/ : /Active injury.*Review your .*injury/i)
    }
    if (blocked) assert.equal(result.effectiveRecommendation, null)
    else assert.equal(result.effectiveRecommendation?.planSessionId, run.id)
  })
  test('Dashboard legacy fallback / ' + label, () => {
    assert.equal(choose({ hasPlan: false, restriction }).effectiveRecommendation, blocked ? null : legacy)
  })
  const travel = day => deriveTravelTrainingChoices({
    execution: day, checkinData, activeInjury: unavailable ? { unknown: true } : injury,
    readiness: { available: true, score: 95 }, travelContext: { status: 'away' },
    adaptationProposal: { evidence: [{ signal: 'run_gap' }] },
  })
  test('Travel scheduled run and lift / ' + label, () => {
    const result = travel(execution)
    if (blocked) {
      assert.deepEqual(result.choices, [])
      assert.equal(result.needsLocation, false)
    } else {
      assert.deepEqual([
        result.choices.find(choice => choice.kind === 'scheduled_run')?.routeState.planSessionId,
        result.choices.find(choice => choice.kind === 'bodyweight_strength')?.sessionId,
      ], [run.id, lift.id])
      assert.equal(result.shouldPrompt, true)
    }
  })
  test('Travel gap recovery / ' + label, () => {
    const result = travel({ hasPlan: true, hasDay: true, isRest: true, restriction })
    assert.equal(result.choices.some(choice => choice.kind === 'recovery_run'), !blocked)
  })
}
