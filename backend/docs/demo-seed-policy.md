# Demo data

Railway starts the backend directly. After database initialization and successful
migrations, startup grants lifetime Pro to existing accounts on the founder
allowlist, seeds exercises, then listens. The founder update is idempotent and
nonfatal. Neither startup nor deployment runs a demo tool, even when a demo
password is present.

For an authorized manual run against a disposable database, supply
`FORGE_DEMO_PASSWORD` privately to that process only. Keep it out of command
lines, logs, source control and service configuration. Both `src/db/seed.js`
and `src/db/seed.pg.js` reject missing or whitespace-only input before loading
the database adapter. The existing diagnostics caller uses the same guard.

Only a new demo account receives a hash of the supplied password. Neither tool
resets an existing password. The general tool can still fill missing sample
data for an existing account. The PostgreSQL-specific tool returns early when
the account exists.

Removing a fixed password from current source does not remove it from history
or establish that any live credential has been rotated or disabled.
