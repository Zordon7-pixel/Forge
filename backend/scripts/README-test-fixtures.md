# Backend PostgreSQL test prerequisites

`node scripts/run-smoke-suite.js` now calls `createPostgresTestFixture` before
spawning any test. This is explicit test infrastructure, not an npm install hook
or application initializer. The workflow, package scripts, frontend render inputs,
protected provenance and all existing tests stay unchanged. Keeping these bytes
unchanged is not a substitute for host QA, real CI evidence or independent review.

## Local and already-provisioned runs

The helper looks for `initdb`, `pg_ctl`, `postgres` and `psql` together in one real
directory: the standard PG17 Linux/Homebrew locations, then absolute PATH entries.
Each must be an executable regular file, resolve within that directory and report
its own PostgreSQL **17.x** version with exit zero. A client alone, mixed-directory
binaries, missing tools, errors, or a newer major do not qualify.

Local runs never install/download, run sudo, read application environment files,
connect to databases or start a service. `CI=true` (including Mac host QA) is not
installation authority. Supply installed PG17 and an absolute controller TMPDIR.
A private `p-*` directory is created beneath it (or CI RUNNER_TEMP); the longest
existing PG smoke socket suffix is checked against the 104-byte limit. Child PATH
starts with the verified binary directory; only PATH and TMPDIR are changed.
All other child environment/fixture inputs are inherited unchanged.

The controller's directory and evidence are never removed. `finally` removes
only the newly created directory, verifies its inode/device and refuses a replaced
or symlinked path. Each unchanged PG smoke still creates and stops its own database
cluster and verifies server major, owned data directory and Unix-socket/no-TCP
behavior. The runner never pretends those real tests passed.

## Missing binaries on hosted Ubuntu

Provisioning is visible in the log and isolated in
`provision-postgres-test-fixture.sh` for review. Eligibility requires Linux x64,
GitHub Actions + github-hosted runner signals, job/run/workspace/temp metadata,
and a root-owned non-group/world-writable `/imagegeneration/imagedata.json`
whose image_version matches ImageVersion. Ubuntu codename must be jammy, noble or
resolute. Missing/unrecognized image metadata or architecture fails closed.
These are hosted-image eligibility checks, not cryptographic remote attestation;
a local administrator able to forge the entire root-owned image is outside this
operational guard. CI=true or spoofed CI environment without that image is rejected.
No new workflow or environment settings are required.

The script also rejects direct non-hosted/non-Linux invocation. It requires the
runner's existing postgresql-common layout and refuses an existing policy-rc.d
or any configured PG17 cluster (no repair/reinstall of configured databases).
It uses the official PostgreSQL HTTPS key and signed PGDG apt repository in a
private source/list directory, alongside the runner's Ubuntu dependency sources.
Both server/client candidate versions must be 17.x PGDG packages; those exact
candidates are installed. Unknown source layouts, unavailable packages, apt
failures, or failed four-tool revalidation stop before test spawning.

Before server installation a temporary policy-rc.d rejects service operations,
and create_main_cluster=false suppresses default cluster creation. The shell EXIT
trap restores the saved createcluster configuration, removes only its own policy,
and returns its private apt tree to the runner for cleanup. No service start/stop,
configured-cluster command, database connection, or schema operation is issued.
No persistent repository or apt source configuration is written. Packages remain
only in the disposable CI VM; host/config suppression files are restored. Abrupt
VM/process destruction cannot guarantee shell trap execution, so this is forbidden
on persistent/self-hosted systems. Existing configured databases are never used.

## Contracts and evidence

`node test/postgresTestFixture.smoke.js` uses isolated dependency doubles for
binary discovery and CI package execution. It never downloads/installs or starts
PostgreSQL. Those doubles exist only in this **new** contract test; no real smoke is
mocked. It verifies setup-before-spawn, actual full sorted smoke inventory plus
concurrentPlan.test.js, both racePlanQuality modes, fail-fast nonzero propagation,
cleanup/ownership, version/completeness failures, and CI eligibility failures.
The normal runner discovers the new contract test just like every other smoke.

Run focused syntax checks with `node --check` and `bash -n`. Actual PGDG package
availability, hosted-image metadata and maintainer-script behavior still require
real exact-SHA Ubuntu CI. No local contract result is CI PASS. One full locked host
QA remains controller-owned. The subsequent package-script calendar
`--route-positive` command is unchanged and is outside the helper lifetime; its
existing SQLite fixture does not use PostgreSQL. Other optional integration/PG
modes remain opt-in and retain their original input requirements.
