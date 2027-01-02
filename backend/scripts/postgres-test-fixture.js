'use strict';
// Test infrastructure only. No app modules, dotenv, database connections or local installs.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const TOOLS = ['initdb', 'pg_ctl', 'postgres', 'psql'];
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
      const marker = '/imagegeneration/imagedata.json', stat = io.statSync(marker);
      const image = JSON.parse(io.readFileSync(marker, 'utf8'));
      if (stat.uid !== 0 || (stat.mode & 0o022) || !stat.isFile()
        || !env.ImageVersion || image.image_version !== env.ImageVersion) throw Error('Unverified GitHub hosted runner image');
      const release = io.readFileSync('/etc/os-release', 'utf8');
      const field = key => release.match(new RegExp(`^${key}=["']?([^"'\\n]+)`, 'm'))?.[1];
      const codename = field('VERSION_CODENAME');
      if (field('ID') !== 'ubuntu' || !['jammy', 'noble', 'resolute'].includes(codename)) throw Error('Unsupported PGDG Ubuntu codename');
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
