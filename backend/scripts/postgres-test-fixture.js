'use strict';
// Test infrastructure only. No app modules, dotenv, database connections or local installs.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const TOOLS = ['initdb', 'pg_ctl', 'postgres', 'psql'];
function readHostedImage(io, imageVersion) {
  const reject = reason => { throw Error('Unverified GitHub hosted runner image: ' + reason); };
  const marker = '/imagegeneration/imagedata.json';
  let rows;
  try {
    const stat = io.lstatSync(marker);
    if (stat.uid !== 0 || (stat.mode & 0o022) || !stat.isFile() || stat.isSymbolicLink()) reject('marker ownership/type/mode');
    rows = JSON.parse(io.readFileSync(marker, 'utf8'));
  } catch { reject('marker unreadable, unsafe or invalid JSON'); }
  // configure-image-data.sh emits group/detail rows, not an image_version object.
  const groups = new Set();
  if (!Array.isArray(rows) || rows.some(row => {
    if (!row || typeof row !== 'object' || Array.isArray(row)
      || Object.keys(row).length !== 2 || typeof row.group !== 'string' || typeof row.detail !== 'string'
      || !row.group || row.group !== row.group.trim() || /[\r\n]/.test(row.group)) return true;
    const key = row.group.toLowerCase();
    if (groups.has(key)) return true;
    groups.add(key); return false;
  })) reject('malformed or duplicate metadata rows');
  const runner = rows.filter(row => row.group === 'Runner Image');
  if (runner.length !== 1) reject('missing or ambiguous Runner Image row');
  const fields = new Map();
  for (const line of runner[0].detail.split('\n')) {
    const match = /^(Image|Version|Included Software|Image Release): (\S+)$/.exec(line);
    if (!match || fields.has(match[1])) reject('malformed or duplicate Runner Image fields');
    fields.set(match[1], match[2]);
  }
  if (fields.size !== 4) reject('incomplete Runner Image fields');
  const version = fields.get('Version'), label = fields.get('Image');
  if (!/^\d{8}\.\d+\.\d+$/.test(version) || version !== imageVersion) reject('ImageVersion mismatch or invalid version');
  const ubuntu = /^ubuntu-(22|24|26)\.04$/.exec(label);
  if (!ubuntu) reject('unsupported image label');
  const tag = version.split('.').slice(0, 2).join('.'), major = ubuntu[1];
  const official = 'https://github.com/actions/runner-images';
  if (fields.get('Included Software') !== `${official}/blob/ubuntu${major}/${tag}/images/ubuntu/Ubuntu${major}04-Readme.md`
    || fields.get('Image Release') !== `${official}/releases/tag/ubuntu${major}%2F${tag}`) reject('image documentation mismatch');
  return label;
}
function createPostgresTestFixture(options = {}, doubles = {}) {
  const io = doubles.fs || fs, spawn = doubles.spawnSync || spawnSync;
  const env = options.env || process.env;
  const platform = doubles.platform || process.platform, arch = doubles.arch || process.arch;
  const log = doubles.log || console.log;
  const check = dir => {
    try {
      const resolved = io.realpathSync(dir);
      for (const tool of TOOLS) {
        const file = path.join(resolved, tool);
        if (path.dirname(io.realpathSync(file)) !== resolved || !io.statSync(file).isFile()) return null;
        io.accessSync(file, fs.constants.X_OK);
        const result = spawn(file, ['--version'], { encoding: 'utf8', timeout: 10000,
          env: { PATH: env.PATH || '', LC_ALL: 'C' } });
        if (result.error || result.status !== 0 || !new RegExp(`^${tool} \\(PostgreSQL\\) 17\\.[0-9]+(?:\\s|$)`).test(result.stdout.trim())) return null;
      }
      return resolved;
    } catch { return null; } // A candidate directory is not a verified prerequisite.
  };
  let bin = [...new Set(['/usr/lib/postgresql/17/bin', '/opt/homebrew/opt/postgresql@17/bin',
    ...(env.PATH || '').split(path.delimiter).filter(path.isAbsolute)])].map(check).find(Boolean);
  const parent = env.TMPDIR || env.RUNNER_TEMP;
  if (!parent || !path.isAbsolute(parent)) throw Error('PG17 fixture requires an absolute controller TMPDIR or RUNNER_TEMP');
  const tmp = io.mkdtempSync(path.join(parent, 'p-'));
  const identity = io.lstatSync(tmp);
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    const current = io.lstatSync(tmp);
    if (current.isSymbolicLink() || current.ino !== identity.ino || current.dev !== identity.dev) throw Error('PG17 fixture ownership changed; refusing cleanup');
    io.rmSync(tmp, { recursive: true, force: false }); cleaned = true;
  };
  try {
    if (Buffer.byteLength(path.join(tmp, 'forge-j08-pg-XXXXXX', '.s.PGSQL.5432')) >= 104) throw Error('PG17 fixture TMPDIR is too long for test Unix sockets');
    if (!bin) {
      // Multiple independent hosted-image signals; CI=true alone never authorizes sudo.
      if (platform !== 'linux' || arch !== 'x64' || env.CI !== 'true' || env.GITHUB_ACTIONS !== 'true'
        || env.RUNNER_ENVIRONMENT !== 'github-hosted' || env.RUNNER_OS !== 'Linux' || env.RUNNER_ARCH !== 'X64'
        || !env.GITHUB_RUN_ID || !env.GITHUB_JOB || !env.GITHUB_WORKSPACE || !env.RUNNER_TEMP) throw Error('PostgreSQL 17 required; local/self-hosted provisioning is forbidden');
      const image = readHostedImage(io, env.ImageVersion);
      const release = io.readFileSync('/etc/os-release', 'utf8');
      const field = key => release.match(new RegExp(`^${key}=["']?([^"'\\n]+)`, 'm'))?.[1];
      const codename = field('VERSION_CODENAME');
      if (field('ID') !== 'ubuntu' || !['jammy', 'noble', 'resolute'].includes(codename)) throw Error('Unsupported PGDG Ubuntu codename');
      if (image !== { jammy: 'ubuntu-22.04', noble: 'ubuntu-24.04', resolute: 'ubuntu-26.04' }[codename]) throw Error('Unverified GitHub hosted runner image: Ubuntu label/codename mismatch');
      log(`[postgres test fixture] PG17 absent: provisioning official PGDG17 packages on hosted Ubuntu ${codename}`);
      const result = spawn('/bin/bash', [path.join(__dirname, 'provision-postgres-test-fixture.sh'), tmp, codename],
        { stdio: 'inherit', env: { PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL: 'C', DEBIAN_FRONTEND: 'noninteractive',
          CI: env.CI, GITHUB_ACTIONS: env.GITHUB_ACTIONS, RUNNER_ENVIRONMENT: env.RUNNER_ENVIRONMENT } });
      if (result.error || result.status !== 0) throw Error('PGDG17 fixture provisioning failed');
      bin = check('/usr/lib/postgresql/17/bin');
      if (!bin) throw Error('PGDG17 provisioning did not produce four verified major-17 binaries');
    }
    log(`[postgres test fixture] verified ${bin}; private TMPDIR ${tmp}`);
    return { env: { ...env, PATH: `${bin}${path.delimiter}${env.PATH || ''}`, TMPDIR: tmp }, cleanup };
  } catch (error) { cleanup(); throw error; }
}
module.exports = { createPostgresTestFixture, TOOLS };
