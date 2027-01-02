const { readdirSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const path = require('node:path');
const { createPostgresTestFixture } = require('./postgres-test-fixture');

function runSmokeSuite({ setup = createPostgresTestFixture, spawn = spawnSync, read = readdirSync, log = console.log } = {}) {
  const root = path.resolve(__dirname, '..');
  const testDir = path.join(root, 'test');
  const files = read(testDir).filter(file => file.endsWith('.smoke.js')).sort().concat('concurrentPlan.test.js');
  const fixture = setup(); // No test process may capture PATH before verification.
  try {
    for (const file of files) {
      const argumentSets = file === 'racePlanQuality.smoke.js' ? [[], ['--semantic-acceptance']] : [[]];
      for (const args of argumentSets) {
        log(`\n[backend smoke] ${file}${args.length ? ' --semantic-acceptance' : ''}`);
        const result = spawn(process.execPath, [path.join(testDir, file), ...args], { cwd: root, stdio: 'inherit', env: fixture.env });
        if (result.status !== 0) return result.status || 1;
      }
    }
    log(`\nBACKEND SMOKE SUITE OK (${files.length} files)`);
    return 0;
  } finally { fixture.cleanup(); }
}
module.exports = { runSmokeSuite };
if (require.main === module) {
  try { process.exitCode = runSmokeSuite(); }
  catch (error) { console.error('[backend smoke prerequisite]', error.message); process.exitCode = 1; }
}
