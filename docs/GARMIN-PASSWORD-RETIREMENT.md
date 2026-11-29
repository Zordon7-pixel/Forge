# Garmin password integration retirement — G0 / t_bf5174c9

Status: patched; host QA and release remain with Hermes. Deployment retires
password consumers without deleting credential rows. This document grants no
production access or cleanup authority.

The November 16, 2026 production COUNT result of **0** is historical evidence
only. There is no fresh current proof and **no production cleanup is authorized**.
Never infer today's state from that count or from a source/deployment change.

## Retired consumers and retained safeguards

- Authenticated legacy `/api/garmin/connect`, `/sync`, `/disconnect`, and `/sleep`
  return the stable HTTP 410 retirement response. `/api/garmin/status` reports
  `connected: false, retired: true`. They do not access credentials or providers.
- Settings already has one disabled/unavailable beta Garmin surface, no password
  form, and no direct connection action. Injury now reads historical sleep from
  `/api/recovery/sleep-history`. Recovery retains historical imports without a
  connected-credential lookup. Existing imported activity/sleep/health/watch
  history and `garmin_last_sync` are unaffected.
- The existing export privacy exclusion of `garmin_credentials` and account
  deletion handling of that key are necessary retained safeguards. They are not
  live credential consumers and must not be removed in retirement work.
- An official Garmin adapter is planned and approval-gated. No working direct
  OAuth/API integration is proven. `@garmin/fitsdk` remains for local FIT file
  encoding, with manual Garmin-compatible transfer and supported file import.
  A format SDK is not evidence of authorized automatic Garmin API delivery.

The prior installed-scheduler audit outside this repository searched 42 Hermes
jobs, 38 user LaunchAgents, and a 12-line user crontab. It identified no direct
password consumer in those searched files. Its one Garmin reference,
`competitor-intel-sweep`, was news research and remains unchanged. This is a
bounded prior inventory, not a claim about every installed/system service or a
fresh current scheduler audit. Repository scripts matched only the synthetic
dedupe smoke; the GitHub schedule runs QA. No password scheduled consumer was
identified in those searched files. No cron, provider, or routing configuration
is changed by this work.

## Future operator procedure (manual; not authorized now)

1. Through separately approved production access, establish and record the exact
   deployed full SHA and quiescence of **all** password consumers: every running
   instance, older release, worker, scheduler, retry/queued task, and in-flight
   request. Keep quiescence through transaction commit. An assertion flag alone
   is not proof. Do not modify cron/provider/routing configuration under G0.
2. Use COUNT-only inspection with approved access. No credential values, rows,
   decryption, exports, dumps, screenshots, or value backups. A separately
   approved inventory may count all matching keys, but the helper below always
   requires one exact owner ID and never supports global scope or owner discovery.
   Owner IDs must come from separately approved account scope, not a credential
   row listing. Record counts only in the cleanup audit.
3. If any rows exist, **STOP for Bryan's destructive-data decision**. Report
   counts without values. Do not apply, automatically create a deletion job,
   expand owner scope, or treat deployment approval as deletion approval.
4. Only after a separate explicit decision authorizes deletion for one exact
   owner and exact expected count may an operator invoke the callable helper
   inside an approved serialized transaction. Document the operator/decision
   reference separately; bind authorization to the owner and expected count.
   Re-establish deployment/quiescence evidence and recount immediately before
   requesting apply. Never adjust an expected count automatically after failure.
5. Verify committed counts. Audit numerical before/deleted/after counts and
   success/failure without SQL/parameters, raw owner IDs, credential contents,
   driver error text, or exports. Retain the controlled decision and deployment
   receipt separately. Imported history and unrelated settings must be unchanged.

## Callable primitive and transaction contract

`backend/src/lib/garminCredentialRetirement.js` exports
`retireGarminCredentials({ withTransaction }, options)`. It has no DB bootstrap,
environment access, side effects on import, runtime caller, CLI, or migration.
Do not wire it into startup, predeploy, schema initialization, or runtime routes.

`ownerId` is a required exact single identifier for either mode. Missing, blank,
list, wildcard, SQL-shaped, and reserved global scopes are rejected. It accepts
1–128 ASCII letters/digits/underscores/hyphens, starting with a letter/digit;
unsupported identifier formats require separate review, never scope broadening.
`mode` defaults to `dry-run`, which issues only an owner-scoped `SELECT COUNT(*)`.
It never selects or returns settings rows/values. Its result is
`{ mode, before, deleted, after }`; `deleted` is zero in dry-run.

Apply requires `mode: 'apply'`, a nonnegative safe integer `expectedCount`,
`operatorAuthorization` with literal `authorized: true`, matching `ownerId` and
`expectedCount`, nonblank `operatorId` and `decisionRef`, and `quiescence` with
literal `asserted: true`, `allConsumersStopped: true`, and a full 40-hex deployed
SHA. These are explicit caller attestations, not an authentication mechanism.
Never expose this library as an API or derive authorization from request input.

The injected `withTransaction(callback)` must supply awaited `tx.get(sql, params)`
and `tx.run(sql, params)` on the same connection, await the callback, commit before
resolving, and roll back on callback or commit failure. `get` returns `{count}`;
`run` returns `{changes}` as an exact integer. PostgreSQL adapters must bind `?`
placeholders through the approved parameter binder and map `rowCount` to
`changes`; never interpolate. SQLite host tests use `BEGIN IMMEDIATE` on owned
`:memory:` databases. Production adapter/isolation and concurrency guarantees
need independent review; no production adapter is supplied here.

Validation of apply authorization/quiescence occurs inside the transaction before
any query. A stale count rejects and rolls back. The only write is parameterized:

```sql
DELETE FROM user_settings WHERE key='garmin_credentials' AND user_id=?
```

No `RETURNING`, history deletion, other-key deletion, global delete, or wildcard
owner mode exists. Affected-row mismatch or a nonzero post-delete COUNT rejects
and rolls back. Repeat apply with renewed explicit authorization and expected
count 0 returns a no-op without issuing DELETE. A failed commit is not success.
The library emits no logs and redacts unexpected adapter errors.

Manual operator pseudocode only — deliberately no runnable production command:

```text
Obtain independently approved access, exact owner scope, deployed SHA,
and all-consumer quiescence evidence; keep the system quiescent.
Inject a reviewed transactional adapter (no application bootstrap).
Call helper with ownerId only -> count-only dry-run result.
If count > 0: STOP; obtain Bryan's separate destructive-data decision.
After approval, bind operatorAuthorization to ownerId and expectedCount.
Call helper with mode=apply, exact expectedCount, that authorization,
and verified quiescence/deployedSha assertions.
Await successful COMMIT before recording counts-only success.
On any rejection: verify rollback, report failure, and reassess independently.
Never auto-retry with a newly observed count or switch to another owner.
```

## Rollback and verification

Prefer a safe forward fix or tombstone-preserving runtime rollback. A runtime
release rollback **must not resurrect password ingestion**, credential storage,
sync, or password-provider calls. Do not restore/back up credential values as a
rollback technique. Existing imported history remains available independently.

Host QA runs the new credential-retirement and frontend retirement smokes plus
`planningProviderRoutes.smoke.js`, existing `garminRetirement.smoke.js`,
`garminImportCoverage.smoke.js`, `deviceSourceTruth.smoke.mjs`,
`fitExport.smoke.mjs`, and `watchWorkoutAvailability.smoke.mjs`. The credential
test uses only owned in-memory SQLite with synthetic opaque sentinels, independent
other-key/user/history snapshots, zero/one/multiple owners, denied apply/stale
counts, repeated execution, failed postconditions, and transaction rollback.
The frontend test checks current source contracts and local CSV parsing; it does
not claim rendered-browser, FIT binary, official API, or live account acceptance.
Hermes retains host/browser QA, commits, task board, independent review, and
release. No production cleanup follows from passing these tests.
