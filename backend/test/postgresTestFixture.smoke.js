'use strict';
// Isolated contract doubles ONLY. Real PG smoke tests never import these doubles.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { createPostgresTestFixture, TOOLS } = require('../scripts/postgres-test-fixture');
const { runSmokeSuite } = require('../scripts/run-smoke-suite');
// Official configure-image-data.sh schema, Ubuntu26/20261220.41.
const imageVersion = '20261220.41.1';
const imageData = [
  { group: 'Operating System', detail: 'Ubuntu\n26.04' },
  { group: 'Runner Image', detail: [
    'Image: ubuntu-26.04', 'Version: ' + imageVersion,
    'Included Software: https://github.com/actions/runner-images/blob/ubuntu26/20261220.41/images/ubuntu/Ubuntu2604-Readme.md',
    'Image Release: https://github.com/actions/runner-images/releases/tag/ubuntu26%2F20261220.41',
  ].join('\n') },
];
// Six additional workspace characters overflow the canonical g2q(8)/p-(6)
// layout. Allocate an exclusive, private two-character workspace instead; never
// shorten the helper's socket guard or move outside the inherited TMPDIR.
function createWorkspace(root) {
  for (let attempt = 0; attempt < 256; attempt++) {
    const dir = path.join(root, randomBytes(1).toString('hex'));
    try { fs.mkdirSync(dir, { mode: 0o700 }); return dir; }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  throw Error('Cannot allocate private contract workspace');
}
const inheritedTemp = os.tmpdir();
const parent = createWorkspace(inheritedTemp);
const parentIdentity = fs.lstatSync(parent);
let checks = 0;
function check(name, fn) { fn(); checks++; console.log('PASS', name); }
function harness(options = {}) {
  let provisioned = false, installs = 0;
  const directory = '/usr/lib/postgresql/17/bin';
  const env = { PATH: directory, TMPDIR: parent, ...(options.ci ? { CI: 'true', GITHUB_ACTIONS: 'true',
    RUNNER_ENVIRONMENT: 'github-hosted', RUNNER_OS: 'Linux', RUNNER_ARCH: 'X64',
    GITHUB_RUN_ID: '1', GITHUB_JOB: 'test', GITHUB_WORKSPACE: '/workspace', RUNNER_TEMP: parent, ImageVersion: imageVersion } : {}), ...options.env };
  const markerStat = () => ({ uid: options.badImage ? 1000 : 0, mode: options.markerMode ?? 0o644,
    isFile: () => !options.markerDirectory, isSymbolicLink: () => !!options.markerSymlink });
  const io = { ...fs,
    lstatSync(p) {
      if (p === '/imagegeneration/imagedata.json') {
        if (options.markerMissing) throw Error('missing marker');
        return markerStat();
      }
      return fs.lstatSync(p);
    },
    realpathSync(p) { if (p.endsWith('/' + options.mixedDirectory)) return '/different/bin/' + options.mixedDirectory;
      if (p === directory || p.startsWith(directory + '/')) return p; throw Error('absent'); },
    statSync(p) {
      if (p === '/imagegeneration/imagedata.json') return markerStat();
      if (p.startsWith(directory)) return { isFile: () => true };
      return fs.statSync(p);
    },
    accessSync(p) { if (p.endsWith('/' + options.notExecutable)) throw Error('not executable'); },
    readFileSync(p, encoding) {
      if (p === '/imagegeneration/imagedata.json') return options.rawImage ?? JSON.stringify(options.imageData === undefined ? imageData : options.imageData);
      if (p === '/etc/os-release') return `ID=${options.osId || 'ubuntu'}\nVERSION_CODENAME=${options.codename || 'resolute'}\n`;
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
    assert.equal(fs.statSync(parent).mode & 0o777, 0o700);
    assert.equal(path.dirname(parent), inheritedTemp);
    assert.equal(fs.statSync(f.env.TMPDIR).mode & 0o777, 0o700);
    assert(Buffer.byteLength(path.join(f.env.TMPDIR, 'forge-j08-pg-XXXXXX/.s.PGSQL.5432')) < 104);
    f.cleanup(); f.cleanup(); assert(!fs.existsSync(f.env.TMPDIR)); assert(fs.existsSync(parent));
  });
  check('exact canonical g2q-eight / real p-six / private contract workspace socket budget', () => {
    // Exact host controller spelling from qa-fixture/ENVIRONMENT.json. Logical
    // paths use a filesystem double; all real allocations remain in our workspace.
    const controller = '/Users/zordon/.hermes/cache/scratch/g2qns7naz53';
    assert.match(path.basename(controller), /^g2q[a-z0-9_]{8}$/);
    const realRunner = fs.mkdtempSync(path.join(parent, 'p-'));
    const workspace = createWorkspace(realRunner);
    assert.match(path.basename(realRunner), /^p-[A-Za-z0-9]{6}$/);
    const runner = path.join(controller, path.basename(realRunner));
    try {
      for (const name of [path.basename(workspace), 'ABCDEF']) {
        const logicalParent = path.join(runner, name), allocations = new Map();
        const h = harness({ env: { TMPDIR: logicalParent } });
        h.io.mkdtempSync = prefix => {
          assert.equal(prefix, path.join(logicalParent, 'p-'));
          const real = fs.mkdtempSync(path.join(workspace, 'p-'));
          const logical = path.join(logicalParent, path.basename(real));
          allocations.set(logical, real); return logical;
        };
        h.io.lstatSync = p => fs.lstatSync(allocations.get(p) || p);
        h.io.rmSync = (p, options) => {
          assert(allocations.has(p)); fs.rmSync(allocations.get(p), options);
        };
        if (name === 'ABCDEF') assert.throws(h.setup, /too long/);
        else {
          const f = h.setup();
          assert.equal(Buffer.byteLength(path.join(f.env.TMPDIR, 'forge-j08-pg-XXXXXX/.s.PGSQL.5432')), 102);
          f.cleanup(); assert(fs.existsSync(workspace)); assert(fs.existsSync(realRunner));
        }
        assert.deepEqual(fs.readdirSync(workspace), []);
      }
    } finally { fs.rmSync(realRunner, { recursive: true }); }
    assert(fs.existsSync(parent)); assert(fs.existsSync(inheritedTemp));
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
  const withDetail = detail => [imageData[0], { group: 'Runner Image', detail }];
  const detail = imageData[1].detail;
  const badMetadata = [
    ['old invented object schema', { imageData: { image_version: imageVersion } }],
    ['null metadata', { imageData: null }], ['empty rows', { imageData: [] }],
    ['null row', { imageData: [null] }],
    ['missing runner row', { imageData: [imageData[0]] }],
    ['missing detail', { imageData: [{ group: 'Runner Image' }] }],
    ['non-string detail', { imageData: [{ group: 'Runner Image', detail: {} }] }],
    ['duplicate runner row', { imageData: [...imageData, imageData[1]] }],
    ['conflicting runner row', { imageData: [...imageData, { group: 'Runner Image', detail: detail.replace(imageVersion, '20261221.1.1') }] }],
    ['case-ambiguous row', { imageData: [...imageData, { group: 'runner image', detail }] }],
    ['padded row label', { imageData: [...imageData, { group: 'Runner Image ', detail }] }],
    ['missing version', { imageData: withDetail(detail.replace('Version: ' + imageVersion + '\n', '')) }],
    ['duplicate version', { imageData: withDetail(detail + '\nVersion: ' + imageVersion) }],
    ['ambiguous versions', { imageData: withDetail(detail + '\nVersion: 20261221.1.1') }],
    ['unstructured version', { imageData: withDetail(detail.replace(imageVersion, 'synthetic')) }],
    ['missing image label', { imageData: withDetail(detail.replace('Image: ubuntu-26.04\n', '')) }],
    ['duplicate image label', { imageData: withDetail(detail + '\nImage: ubuntu-26.04') }],
    ['unsupported image label', { imageData: withDetail(detail.replace('ubuntu-26.04', 'ubuntu-28.04')) }],
    ['arm image label', { imageData: withDetail(detail.replace('ubuntu-26.04', 'ubuntu-26.04-arm')) }],
    ['codename label mismatch', { codename: 'noble' }], ['non-Ubuntu', { osId: 'debian' }],
    ['missing ImageVersion', { env: { ImageVersion: '' } }],
    ['prefix-only ImageVersion', { env: { ImageVersion: '20261220.41' } }],
    ['malformed detail line', { imageData: withDetail(detail.replace('Version: ', 'Version=')) }],
    ['nonofficial software URL', { imageData: withDetail(detail.replace('https://github.com/actions/runner-images/blob', 'https://example.invalid/blob')) }],
    ['mismatched release', { imageData: withDetail(detail.replace('%2F20261220.41', '%2F20261221.1')) }],
    ['malformed JSON', { rawImage: '{private-marker-sentinel' }],
    ['missing marker', { markerMissing: true }], ['symlink marker', { markerSymlink: true }],
    ['directory marker', { markerDirectory: true }],
    ['group-writable marker', { markerMode: 0o664 }], ['world-writable marker', { markerMode: 0o646 }],
  ];
  for (const [name, options] of badMetadata) check('reject ' + name + ' before provisioning/spawn', () => {
    const before = fs.readdirSync(parent), h = harness({ ci: true, absent: true, ...options });
    let children = 0;
    assert.throws(() => runSmokeSuite({ setup: h.setup, spawn() { children++; }, log: () => {} }), error => {
      assert.match(error.message, /Unverified GitHub hosted runner image|Unsupported PGDG Ubuntu/);
      assert(!error.message.includes('private-marker-sentinel')); return true;
    });
    assert.equal(h.installs(), 0); assert.equal(children, 0); assert.deepEqual(fs.readdirSync(parent), before);
  });
  check('hosted provisioning success is revalidated', () => { const h = harness({ ci: true, absent: true }), f = h.setup(); assert.equal(h.installs(), 1); f.cleanup(); });
  for (const [major, codename] of [['22', 'jammy'], ['24', 'noble']]) check('matching supported Ubuntu ' + major + ' metadata', () => {
    const rows = withDetail(detail);
    // Only replace OS labels/URLs, retaining the exact image version and tag.
    rows[1].detail = detail.replaceAll('ubuntu-26.04', `ubuntu-${major}.04`)
      .replaceAll('ubuntu26', `ubuntu${major}`).replaceAll('Ubuntu2604', `Ubuntu${major}04`);
    const h = harness({ ci: true, absent: true, imageData: rows, codename }), f = h.setup();
    assert.equal(h.installs(), 1); f.cleanup();
  });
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
} finally {
  const current = fs.lstatSync(parent);
  assert(!current.isSymbolicLink()); assert.equal(current.ino, parentIdentity.ino); assert.equal(current.dev, parentIdentity.dev);
  fs.rmSync(parent, { recursive: true, force: false });
  assert(fs.existsSync(inheritedTemp));
}
