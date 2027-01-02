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
and a root-owned regular, non-symlink, non-group/world-writable
`/imagegeneration/imagedata.json`. The official `configure-image-data.sh` emits
an array of `{group, detail}` rows. Exactly one `Runner Image` row must contain
the four newline-delimited `Image`, `Version`, `Included Software`, and
`Image Release` fields. Its full numeric `Version` must exactly match
`ImageVersion`; the Ubuntu image label must match the supported OS codename
(22.04/jammy, 24.04/noble, 26.04/resolute). Documentation/release URLs must match
the official runner-images paths for that label and version. Missing, malformed,
duplicate or ambiguous rows/fields, mismatched labels/versions, unsafe markers
and unsupported architectures fail closed. Diagnostics contain fixed reasons,
not marker contents or arbitrary environment values.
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

The contract owns an exclusive mode-0700 two-character workspace inside its
inherited TMPDIR. This avoids adding six workspace characters on top of the
controller's `g2q` plus eight-character Python suffix and the runner's `p-` plus
six-character suffix. The unchanged helper still allocates its own `p-*`
directory and enforces the unchanged socket limit. For the actual host controller
prefix this contract layout consumes 102 bytes including the longest socket
suffix; the old layout consumed 106 and correctly failed the `<104` guard.
Contract cleanup checks its workspace inode/device and removes only that
workspace, preserving the inherited runner/controller directories. A regression
uses the exact recorded canonical path with filesystem doubles and real six-character
runner/helper allocations, rejecting the old layout. These logical paths are
mapped to contract-owned disk resources, not written outside the permitted TMPDIR.

The initial exact-SHA CI run (53265780938, 8963c812) failed before provisioning:
the former double and parser incorrectly assumed an `image_version` object field.
The corrected schema fixture follows the supplied official Ubuntu26/20261220.41
image generator and the observed version 20261220.41.1. The original CI failure
and host QA nesting failure remain RED evidence; neither is relabeled as a pass.
Focused contracts establish parsing and cleanup behavior only. Real PGDG
provisioning has **not yet been exercised** by this CI run.

Run focused syntax checks with `node --check` and `bash -n`. Actual PGDG package
availability, hosted-image metadata and maintainer-script behavior still require
real exact-SHA Ubuntu CI. No local contract result is CI PASS. One full locked host
QA remains controller-owned. The subsequent package-script calendar
`--route-positive` command is unchanged and is outside the helper lifetime; its
existing SQLite fixture does not use PostgreSQL. Other optional integration/PG
modes remain opt-in and retain their original input requirements.
