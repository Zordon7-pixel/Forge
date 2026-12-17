const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = file => fs.readFileSync(path.resolve(__dirname, file), 'utf8');
const app = read('../src/app.js');
const railway = read('../../railway.toml');

function checkCommand() {
  const commands = railway.split(/\r?\n/).filter(line => /^\s*(startCommand|preDeployCommand|restartPolicyType)\s*=/.test(line));
  assert.deepEqual(commands, [
    'preDeployCommand = "cd backend && npm run check:active-plans"',
    'startCommand = "cd backend && FORGE_GOAL_BACKWARD_V24_MODE=on FORGE_GOAL_BACKWARD_V24_AUDIENCE=all FORGE_GOAL_BACKWARD_V24_EXPECTED_REVISION=$RAILWAY_GIT_COMMIT_SHA node src/app.js"',
    'restartPolicyType = "always"',
  ]);
}

async function startup({ credential = false, fail } = {}) {
  const events = [];
  const noop = () => {};
  const env = { JWT_SECRET: randomUUID() };
  if (credential) env.FORGE_DEMO_PASSWORD = randomUUID();
  const context = vm.createContext({
    __dirname: '/synthetic/src',
    process: { env, exit: code => events.push('exit ' + code) },
    console: { log: noop, warn: noop, error: noop },
    require: load,
  });
  const express = () => ({
    get: noop, set: noop, use: noop, listen: () => events.push('listen'),
  });
  express.raw = express.json = express.static = noop;
  const step = name => async () => {
    events.push(name);
    if (name === fail) throw new Error('synthetic failure');
  };
  const db = {
    initDb: step('init'),
    dbRun: async (sql, params) => {
      events.push(/^UPDATE users SET is_pro=1 WHERE email=(?:\?|\$1)$/.test(sql)
        && params.length === 1 && typeof params[0] === 'string' && params[0].length > 0
        ? 'founder' : 'unexpected write');
      if (fail === 'founder') throw new Error('synthetic failure');
    },
  };
  function load(id) {
    if (id.startsWith('./routes/')) return noop;
    switch (id) {
      case 'dotenv': return { config: noop };
      case 'path': return path;
      case 'express': return express;
      case 'cors': case 'helmet': case 'express-rate-limit': return noop;
      case './lib/betaPlanRollout': return { getGoalBackwardV24Mode: noop, getGoalBackwardV24Audience: noop };
      case './db': return db;
      case './db/migrate': return { runAlwaysMigrations: step('migrate') };
      case './db/exercises-seed': return { seedExercises: step('exercises') };
      case './db/demoSeedPolicy': {
        const mod = { exports: {} };
        vm.runInContext('(function(module) {' + read('../src/db/demoSeedPolicy.js') + '\n})', context)(mod);
        return mod.exports;
      }
      default:
        events.push('unexpected module (including demo seed)');
        throw new Error('unexpected module');
    }
  }
  // The last expression is the full initDb promise chain. No server or real imports.
  await vm.runInContext(app, context);
  return events;
}

async function check(label, test) {
  try {
    await test();
  } catch {
    // Never dump source, environment values or VM exceptions on failure.
    console.error('Demo-free startup regression failed at ' + label);
    process.exitCode = 1;
  }
}

async function main() {
  await check('Railway command', checkCommand);
  const ready = ['init', 'migrate', 'founder', 'exercises', 'listen'];
  for (const [label, options, expected] of [
    ['normal startup', {}, ready],
    ['credential present', { credential: true }, ready],
    ['init failure', { fail: 'init' }, ['init', 'exit 1']],
    ['migration failure', { fail: 'migrate' }, ['init', 'migrate', 'exit 1']],
    ['exercise failure', { fail: 'exercises' }, ready],
    ['founder failure', { fail: 'founder' }, ready],
  ]) {
    await check(label, async () => assert.deepEqual(await startup(options), expected));
  }
  if (!process.exitCode) console.log('Demo-free startup and Railway contract OK');
}

main();
