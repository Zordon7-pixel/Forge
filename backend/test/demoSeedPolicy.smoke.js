const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = name => fs.readFileSync(path.join(__dirname, '../src/db', name), 'utf8');

function fixture(source, { password, existing, fail, cli } = {}) {
  const env = {};
  if (password !== undefined) env.FORGE_DEMO_PASSWORD = password;
  const digest = randomUUID();
  const user = { id: randomUUID(), password_hash: randomUUID() };
  const state = { imports: 0, reads: 0, writes: [], hashes: 0, output: [], exits: [] };
  const log = (...args) => state.output.push(args.map(String).join(' '));
  const context = vm.createContext({
    process: { env, exit: code => state.exits.push(code) },
    console: { log, info: log, warn: log, error: log, debug: log },
  });
  const get = async sql => {
    state.reads++;
    if (fail) throw new Error(password);
    if (/FROM users WHERE email/i.test(sql)) return existing ? user : null;
    if (/COUNT\(\*\)/i.test(sql)) return { c: 100 };
    return user;
  };
  const run = async (sql, params) => {
    state.writes.push({ sql: sql.trim(), params });
    return { rowCount: 1, changes: 1 };
  };
  const hashSync = (value, cost) => {
    state.hashes++;
    assert.ok(value === password && cost === 10);
    return digest;
  };
  function load(id) {
    switch (id) {
      case './demoSeedPolicy': return evaluate(read('demoSeedPolicy.js'));
      case './index': state.imports++; return { dbGet: get, dbRun: run };
      case './postgres': state.imports++; return { getOne: get, query: run };
      case 'bcryptjs': return { hashSync };
      case 'uuid': return { v4: randomUUID };
      default: throw new Error('Unexpected dependency');
    }
  }
  function evaluate(code, main = false) {
    const mod = { exports: {} };
    if (main) load.main = mod;
    vm.runInContext('(function(require, module) {' + code + '\n})', context)(load, mod);
    return mod.exports;
  }
  const { runSeed } = evaluate(source, cli);
  return { runSeed, state, digest, user, original: user.password_hash };
}

async function check(file) {
  const source = read(file);
  // Constrain the input expression without storing a historical value or fingerprint.
  assert.deepEqual(source.match(/bcrypt\.hashSync\([^)]*\)/g), ['bcrypt.hashSync(password, 10)']);
  assert.match(source, /const password = requireDemoPassword\(\);/);
  assert.match(read('demoSeedPolicy.js'), /const password = process\.env\.FORGE_DEMO_PASSWORD;/);

  for (const existing of [false, true]) {
    for (const password of [undefined, '', ' \t\n']) {
      const { runSeed, state } = fixture(source, { password, existing });
      await assert.rejects(runSeed(), /requires FORGE_DEMO_PASSWORD/);
      assert.deepEqual([state.imports, state.reads, state.writes.length, state.hashes], [0, 0, 0, 0]);
      assert.deepEqual(state.output, []);
    }

    const password = ' ' + randomUUID() + ' ';
    const { runSeed, state, digest, user, original } = fixture(source, { password, existing });
    await runSeed();
    assert.ok(state.reads > 0);
    assert.equal(state.hashes, existing ? 0 : 1);
    const inserts = state.writes.filter(({ sql }) => /^INSERT INTO users\b/i.test(sql));
    assert.equal(inserts.length, existing ? 0 : 1);
    if (!existing) {
      assert.ok(inserts[0].params[3] === digest);
      assert.ok(state.writes.some(({ sql }) => sql === 'UPDATE users SET is_pro=1 WHERE email=$1'));
    }
    assert.ok(user.password_hash === original);
    for (const { sql, params } of state.writes) {
      assert.ok(!sql.includes(password.trim()) && !params.includes(password));
      if (/\busers\b/i.test(sql) && !inserts.some(row => row.sql === sql)) {
        assert.equal(sql, 'UPDATE users SET is_pro=1 WHERE email=$1');
        assert.equal(params.length, 1);
        assert.ok(params[0] !== inserts[0]?.params[2]);
      }
    }
    assert.deepEqual(state.output, []);
  }

  const password = randomUUID();
  const failure = fixture(source, { password, fail: true });
  await assert.rejects(failure.runSeed(), error => error.message === 'Demo seed failed');
  assert.deepEqual(failure.state.output, []);

  for (const options of [{}, { password }, { password, fail: true }]) {
    const { state, digest } = fixture(source, { ...options, cli: true });
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(state.exits, [options.password && !options.fail ? 0 : 1]);
    if (!options.password) assert.equal(state.imports, 0);
    assert.ok(state.output.every(line => !line.includes(password) && !line.includes(digest)));
  }
}

async function main() {
  for (const file of ['seed.js', 'seed.pg.js']) {
    try {
      await check(file);
      console.log(file + ' manual demo policy OK');
    } catch {
      // A failed assertion may contain source text or simulated credentials.
      console.error(file + ' manual demo policy failed');
      process.exitCode = 1;
    }
  }
}

main();
