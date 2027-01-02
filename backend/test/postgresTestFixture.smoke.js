'use strict';
// Isolated contract doubles ONLY. Real PG smoke tests never import these doubles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPostgresTestFixture, TOOLS } = require('../scripts/postgres-test-fixture');
const { runSmokeSuite } = require('../scripts/run-smoke-suite');
const parent = fs.mkdtempSync(os.tmpdir() + path.sep);
let checks = 0;
function check(name, fn) { fn(); checks++; console.log('PASS', name); }
function harness(options = {}) {
  let provisioned = false, installs = 0;
  const directory = '/usr/lib/postgresql/17/bin';
  const env = { PATH: directory, TMPDIR: parent, ...(options.ci ? { CI: 'true', GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    GITHUB_RUN_ID: '1', GITHUB_JOB: 'test', GITHUB_WORKSPACE: '/workspace', RUNNER_TEMP: parent, ImageVersion: 'synthetic' } : {}), ...options.env };
  const io = { ...fs,
    realpathSync(p) { if (p.endsWith('/' + options.mixedDirectory)) return '/different/bin/' + options.mixedDirectory;
      if (p === directory || p.startsWith(directory + '/')) return p; throw Error('absent'); },
    statSync(p) {
      if (p === '/imagegeneration/imagedata.json') return { uid: options.badImage ? 1000 : 0, mode: 0o644, isFile: () => true };
      if (p.startsWith(directory)) return { isFile: () => true };
      return fs.statSync(p);
    },
    accessSync(p) { if (p.endsWith('/' + options.notExecutable)) throw Error('not executable'); },
    readFileSync(p, encoding) {
      if (p === '/imagegeneration/imagedata.json') return JSON.stringify({ image_version: 'synthetic' });
      if (p === '/etc/os-release') return `ID=ubuntu\nVERSION_CODENAME=${options.codename || 'noble'}\n`;
      return fs.readFileSync(p, encoding);
    },
  };
  const spawn = (file, args) => {
    if (file === '/bin/bash') { installs++; provisioned = true; return { status: options.installFailure ? 1 : 0 }; }
    const name = path.basename(file);
    if (name === options.missing || (options.absent && !provisioned) || options.revalidationFailure) return { status: 1, stdout: '' };
    return { status: options.versionFailure ? 1 : 0, stdout: `${name} (PostgreSQL) ${options.major || 17}.4\n` };
  };
  return { env, io, installs: () => installs,
    setup: () => createPostgresTestFixture({ env }, { fs: io, spawnSync: spawn,
      platform: options.platform || 'linux', arch: options.arch || 'x64', log: () => {} }) };
}
try {
  check('existing complete PG17, private short TMPDIR, child env and owned cleanup', () => {
    const h = harness(), f = h.setup();
    assert.equal(h.installs(), 0); assert(f.env.PATH.startsWith('/usr/lib/postgresql/17/bin:'));
    assert(path.isAbsolute(f.env.TMPDIR)); assert.notEqual(f.env.TMPDIR, parent);
    assert.equal(fs.statSync(f.env.TMPDIR).mode & 0o777, 0o700);
    assert(Buffer.byteLength(path.join(f.env.TMPDIR, 'forge-j08-pg-XXXXXX/.s.PGSQL.5432')) < 104);
    f.cleanup(); f.cleanup(); assert(!fs.existsSync(f.env.TMPDIR)); assert(fs.existsSync(parent));
  });
  for (const tool of TOOLS) for (const failure of ['missing', 'notExecutable']) check(`${failure} ${tool} rejected, no local install`, () => {
    const h = harness({ [failure]: tool }); assert.throws(h.setup); assert.equal(h.installs(), 0);
  });
  for (const major of [16, 18, 170]) check(`major ${major} rejected`, () => assert.throws(harness({ major }).setup));
  check('mixed-directory tools rejected', () => assert.throws(harness({ mixedDirectory: 'psql' }).setup));
  check('version command failure rejected', () => assert.throws(harness({ versionFailure: true }).setup));
  for (const options of [
    { platform: 'darwin', ci: true }, { env: { CI: 'true' } },
    { ci: true, env: { RUNNER_ENVIRONMENT: 'self-hosted' } }, { ci: true, badImage: true },
    { ci: true, env: { ImageVersion: 'spoofed' } }, { ci: true, arch: 'arm64' },
    { ci: true, codename: 'unknown' },
  ]) check('local/spoofed/unsupported context cannot provision ' + JSON.stringify(options), () => {
    const h = harness({ absent: true, ...options }); assert.throws(h.setup); assert.equal(h.installs(), 0);
  });
  check('hosted provisioning success is revalidated', () => { const h = harness({ ci: true, absent: true }), f = h.setup(); assert.equal(h.installs(), 1); f.cleanup(); });
  for (const failure of ['installFailure', 'revalidationFailure']) check(failure + ' stops setup and cleans owned temp', () => {
    const before = fs.readdirSync(parent), h = harness({ ci: true, absent: true, [failure]: true });
    assert.throws(h.setup); assert.equal(h.installs(), 1); assert.deepEqual(fs.readdirSync(parent), before);
  });
  check('relative/missing and too-long TMPDIR fail closed', () => {
    for (const TMPDIR of ['relative', '']) assert.throws(harness({ env: { TMPDIR } }).setup);
    const long = path.join(parent, 'x'.repeat(60)); fs.mkdirSync(long);
    assert.throws(harness({ env: { TMPDIR: long } }).setup, /too long/); assert.deepEqual(fs.readdirSync(long), []); fs.rmdirSync(long);
  });
  check('ownership change prevents cleanup of replacement directory', () => {
    const h = harness(), f = h.setup(), original = f.env.TMPDIR + '-original';
    fs.renameSync(f.env.TMPDIR, original); fs.mkdirSync(f.env.TMPDIR);
    assert.throws(f.cleanup, /ownership changed/); assert(fs.existsSync(f.env.TMPDIR));
    fs.rmdirSync(f.env.TMPDIR); fs.renameSync(original, f.env.TMPDIR); f.cleanup();
  });
  check('setup before every spawn, real full inventory, both quality modes and final cleanup', () => {
    const expected = fs.readdirSync(__dirname).filter(f => f.endsWith('.smoke.js')).sort().concat('concurrentPlan.test.js');
    const seen = []; let ready = false, cleaned = false; const env = { PATH: 'verified', TMPDIR: 'owned' };
    const code = runSmokeSuite({ setup: () => { ready = true; return { env, cleanup() { cleaned = true; } }; },
      spawn(_node, args, options) { assert(ready); assert(!cleaned); assert.equal(options.env, env); seen.push(args.map(p => path.basename(p))); return { status: 0 }; }, log: () => {} });
    assert.equal(code, 0); assert(cleaned);
    assert.deepEqual(seen, expected.flatMap(f => f === 'racePlanQuality.smoke.js' ? [[f], [f, '--semantic-acceptance']] : [[f]]));
  });
  check('prerequisite failure launches no tests', () => {
    let count = 0; assert.throws(() => runSmokeSuite({ setup() { throw Error('missing PG17'); }, spawn() { count++; } })); assert.equal(count, 0);
  });
  for (const status of [1, 23, null]) check('child failure fail-fast with finally cleanup: ' + status, () => {
    let count = 0, cleaned = false;
    const result = runSmokeSuite({ setup: () => ({ env: {}, cleanup() { cleaned = true; } }),
      spawn() { count++; return { status }; }, log: () => {} });
    assert.equal(result, status || 1); assert.equal(count, 1); assert(cleaned);
  });
  check('spawn exceptions also clean the owned fixture', () => {
    let cleaned = false;
    assert.throws(() => runSmokeSuite({ setup: () => ({ env: {}, cleanup() { cleaned = true; } }),
      spawn() { throw Error('spawn failed'); }, log: () => {} }), /spawn failed/);
    assert(cleaned);
  });
  check('installer suppresses side effects before install and restores config, no service commands', () => {
    const text = fs.readFileSync(path.join(__dirname, '../scripts/provision-postgres-test-fixture.sh'), 'utf8');
    const install = text.indexOf('install --yes --no-install-recommends');
    assert(install > 0); assert(text.includes('for package in postgresql-17 postgresql-client-17'));
    assert(text.includes('pgdg ]]')); 
    for (const prerequisite of ['exit 101', 'create_main_cluster = false', 'trap restore EXIT']) assert(text.indexOf(prerequisite) < install);
    assert(text.includes('signed-by=')); assert(text.includes('https://apt.postgresql.org/'));
    assert.doesNotMatch(text, /systemctl|pg_ctl|pg_dropcluster|pg_createcluster/);
  });
  assert.deepEqual(fs.readdirSync(parent), []);
  console.log(`POSTGRES TEST FIXTURE CONTRACT OK (${checks} checks; isolated doubles, no PG/install/network)`);
} finally { fs.rmSync(parent, { recursive: true, force: true }); }
