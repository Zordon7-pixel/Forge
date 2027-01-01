const pg = require('./postgres');
const fs = require('fs');
const path = require('path');
const { seedRaceCatalog } = require('./race-catalog-seed');
const { seedShoeCatalog } = require('./shoe-catalog-seed');
const { ensureUniqueActiveUserPlanIndex: ensureActivePlanIndex } = require('./activePlanIndex');

const ensureUniqueActiveUserPlanIndex = (query = pg.query) => ensureActivePlanIndex(query);

// Additive migration shared by PostgreSQL startup and SQLite consumers/tests.
// No backfill; no production application outside the existing migration runner.
async function ensureActivityMeasuredReceipts(query, dialect = 'postgres') {
  if (!['postgres', 'sqlite'].includes(dialect)) throw new Error('Unsupported measurement migration dialect');
  let sql = `CREATE TABLE IF NOT EXISTS activity_measured_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  activity_kind TEXT NOT NULL CHECK (activity_kind IN ('run', 'lift')),
  activity_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision >= 1),
  payload_json JSONB NOT NULL CHECK (pg_column_size(payload_json) <= 32768),
  content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, activity_kind, activity_id, revision)
);`;
  if (dialect === 'sqlite') sql = sql.replace('JSONB', 'TEXT')
    .replace('pg_column_size(payload_json)', 'length(payload_json)').replace('TIMESTAMPTZ', 'TEXT');
  await query(sql);
}

async function ensureProviderImportReceipts(query, dialect = 'postgres') {
  if (!['postgres', 'sqlite'].includes(dialect)) throw new Error('Unsupported coverage migration dialect');
  let sql = `CREATE TABLE IF NOT EXISTS provider_import_receipts (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider = 'garmin'),
  revision INTEGER NOT NULL CHECK (revision >= 1),
  payload_json JSONB NOT NULL CHECK (pg_column_size(payload_json) <= 524288),
  content_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (user_id, provider, revision)
);`;
  if (dialect === 'sqlite') sql = sql.replace('JSONB', 'TEXT')
    .replace('pg_column_size(payload_json)', 'length(payload_json)').replace('TIMESTAMPTZ', 'TEXT');
  await query(sql);
}

async function ensureBillingWebhookEvents(query) {
  await query(`CREATE TABLE IF NOT EXISTS billing_webhook_events (
    event_id TEXT PRIMARY KEY,
    event_type TEXT NOT NULL,
    effective_at BIGINT NOT NULL,
    stripe_customer_id TEXT,
    stripe_subscription_id TEXT,
    object_id TEXT,
    status TEXT,
    ends_at TEXT,
    outcome TEXT NOT NULL
  )`);
  await query(`CREATE INDEX IF NOT EXISTS billing_events_by_subscription
    ON billing_webhook_events (stripe_subscription_id, effective_at DESC)`);
  await query(`CREATE INDEX IF NOT EXISTS billing_events_by_creation
    ON billing_webhook_events (stripe_customer_id, effective_at DESC)
    WHERE event_type = 'customer.subscription.created'`);
}

async function runAlwaysMigrations() {
  await require('./index').withTransaction(async tx => {
    await tx.get('SELECT pg_advisory_xact_lock(73621002)');
    await ensureBillingWebhookEvents(tx);
    await require('./plannedLegStore').installPlanningStore(tx);
    await require('./userRoutesStore').installUserRoutes(tx);
  }, { skipContextUserGuard: true });
  await ensureProviderImportReceipts(sql => pg.query(sql));
  await ensureActivityMeasuredReceipts(sql => pg.query(sql));
  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS run_eligible_weekdays TEXT');
  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS lift_eligible_weekdays TEXT');
  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS planning_input_revision BIGINT NOT NULL DEFAULT 0');
  await pg.query('ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS plan_version BIGINT NOT NULL DEFAULT 1');
  await pg.query('ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS lineage_id TEXT');
  await pg.query('ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS supersedes_user_plan_id TEXT');
  await pg.query('ALTER TABLE user_plans ADD COLUMN IF NOT EXISTS effective_from TEXT');
  await pg.query('UPDATE user_plans SET lineage_id=id WHERE lineage_id IS NULL');
  await pg.query('UPDATE user_plans SET effective_from=started_at WHERE effective_from IS NULL');
  await ensureUniqueActiveUserPlanIndex();
  await pg.query(`
    CREATE TABLE IF NOT EXISTS plan_generation_candidates (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'preview' CHECK (status IN ('preview', 'applied', 'expired', 'superseded')),
      training_plan_id TEXT,
      user_plan_id TEXT,
      active_plan_version BIGINT,
      planning_input_revision BIGINT NOT NULL,
      planning_date_local TEXT NOT NULL,
      timezone_offset_minutes INTEGER NOT NULL,
      input_hash TEXT NOT NULL,
      candidate_hash TEXT NOT NULL,
      engine_version TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      invariant_version TEXT NOT NULL,
      planning_snapshot_json JSONB NOT NULL,
      candidate_plan_json JSONB NOT NULL,
      generation_trace_json JSONB NOT NULL,
      applied_choice TEXT,
      applied_training_plan_id TEXT,
      applied_user_plan_id TEXT,
      replay_result_json JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ NOT NULL,
      applied_at TIMESTAMPTZ
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_plan_candidates_user_status_expiry ON plan_generation_candidates(user_id, status, expires_at)');
  // M24-02: nullable/default-safe bindings preserve every legacy candidate row.
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS decision_id TEXT');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS candidate_revision BIGINT CHECK (candidate_revision IS NULL OR candidate_revision >= 1)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS athlete_state_revision BIGINT CHECK (athlete_state_revision IS NULL OR athlete_state_revision >= 1)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS safety_state_hash TEXT');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS goal_revisions_json JSONB CHECK (goal_revisions_json IS NULL OR pg_column_size(goal_revisions_json) <= 16384)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS lock_revision BIGINT CHECK (lock_revision IS NULL OR lock_revision >= 0)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS edit_revision BIGINT CHECK (edit_revision IS NULL OR edit_revision >= 0)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS surface_revision BIGINT CHECK (surface_revision IS NULL OR surface_revision >= 1)');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS export_revision BIGINT CHECK (export_revision IS NULL OR export_revision >= 1)');
  await pg.query("ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS feature_mode TEXT CHECK (feature_mode IS NULL OR feature_mode IN ('off', 'shadow', 'preview', 'on'))");
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS selected_candidate_hash TEXT');
  await pg.query('ALTER TABLE plan_generation_candidates ADD COLUMN IF NOT EXISTS material_change_json JSONB CHECK (material_change_json IS NULL OR pg_column_size(material_change_json) <= 16384)');
  // M24-01: immutable, bounded artifacts for the seven linked pipeline stages.
  await pg.query(`
    CREATE TABLE IF NOT EXISTS planning_pipeline_artifacts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      artifact_kind TEXT NOT NULL CHECK (artifact_kind IN ('evidence_snapshot', 'athlete_state', 'planning_decision', 'candidate_week', 'validator_result', 'canonical_session_set', 'surface_manifest')),
      decision_id TEXT,
      parent_artifact_id TEXT REFERENCES planning_pipeline_artifacts(id) ON DELETE SET NULL,
      plan_generation_candidate_id TEXT REFERENCES plan_generation_candidates(id) ON DELETE SET NULL,
      schema_version TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      revision BIGINT NOT NULL CHECK (revision >= 1),
      content_hash TEXT NOT NULL,
      payload_json JSONB NOT NULL CHECK (pg_column_size(payload_json) <= 262144),
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, artifact_kind, content_hash, revision)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_pipeline_artifacts_user_decision_kind ON planning_pipeline_artifacts(user_id, decision_id, artifact_kind)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_pipeline_artifacts_candidate_kind ON planning_pipeline_artifacts(plan_generation_candidate_id, artifact_kind)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_pipeline_artifacts_user_kind_created ON planning_pipeline_artifacts(user_id, artifact_kind, created_at DESC)');
  // Atomic and idempotent: preserve legacy bounds, add only the explicitly
  // versioned full-program tier. Rollback must preflight oversized new rows.
  await pg.query(`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname='planning_pipeline_artifacts_program_storage_v1'
      AND conrelid='planning_pipeline_artifacts'::regclass) THEN
      ALTER TABLE planning_pipeline_artifacts DROP CONSTRAINT IF EXISTS planning_pipeline_artifacts_payload_json_check;
      ALTER TABLE planning_pipeline_artifacts ADD CONSTRAINT planning_pipeline_artifacts_program_storage_v1 CHECK (
        (CASE WHEN artifact_kind IN ('canonical_session_set', 'surface_manifest')
          AND payload_json->>'program_storage_version'='materialized-program-storage-v1'
        THEN pg_column_size(payload_json) <= 4194304
          AND payload_json->'program_contract'->>'version'='complete-road-program-v1'
          AND length(payload_json->'program_contract'->>'fingerprint')=64
          AND jsonb_typeof(payload_json->'sessions')='array'
          AND jsonb_array_length(payload_json->'sessions') BETWEEN 1 AND 280
        ELSE pg_column_size(payload_json) <= 262144 END) IS TRUE
      );
    END IF;
  END $$`);
  // M24-03: corrections append attributed canonical values without changing raw evidence.
  await pg.query(`
    CREATE TABLE IF NOT EXISTS planning_evidence_corrections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      raw_evidence_kind TEXT NOT NULL,
      raw_evidence_ref TEXT NOT NULL,
      revision BIGINT NOT NULL CHECK (revision >= 1),
      corrected_canonical_value_json JSONB NOT NULL CHECK (pg_column_size(corrected_canonical_value_json) <= 16384),
      canonical_unit TEXT CHECK (canonical_unit IS NULL OR canonical_unit IN ('m', 's', 'bpm', 'kg', 'count', 'ordinal')),
      reason_code TEXT NOT NULL CHECK (char_length(reason_code) BETWEEN 1 AND 128),
      reason TEXT NOT NULL CHECK (char_length(reason) BETWEEN 1 AND 500),
      attributed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      attribution_json JSONB NOT NULL CHECK (pg_column_size(attribution_json) <= 16384),
      supersedes_correction_id TEXT REFERENCES planning_evidence_corrections(id) ON DELETE SET NULL,
      content_hash TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, raw_evidence_kind, raw_evidence_ref, revision)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_evidence_corrections_user_evidence_revision ON planning_evidence_corrections(user_id, raw_evidence_kind, raw_evidence_ref, revision DESC)');
  // M24-04: locks and manual edits advance by successor revision rather than overwrite.
  await pg.query(`
    CREATE TABLE IF NOT EXISTS planning_constraints (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      constraint_kind TEXT NOT NULL CHECK (constraint_kind IN ('day_lock', 'session_lock', 'manual_edit')),
      plan_id TEXT,
      session_id TEXT,
      date_local TEXT,
      revision BIGINT NOT NULL CHECK (revision >= 1),
      active BOOLEAN NOT NULL DEFAULT TRUE,
      supersedes_constraint_id TEXT REFERENCES planning_constraints(id) ON DELETE SET NULL,
      attributed_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      attributed_payload_json JSONB NOT NULL CHECK (pg_column_size(attributed_payload_json) <= 16384),
      effective_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (plan_id IS NOT NULL OR session_id IS NOT NULL OR date_local IS NOT NULL)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_planning_constraints_user_active_kind ON planning_constraints(user_id, active, constraint_kind)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_planning_constraints_user_plan_revision ON planning_constraints(user_id, plan_id, revision DESC)');
  await pg.query("CREATE UNIQUE INDEX IF NOT EXISTS idx_planning_constraints_scope_revision ON planning_constraints(user_id, constraint_kind, COALESCE(plan_id, ''), COALESCE(session_id, ''), COALESCE(date_local, ''), revision)");
  // M24-05: bounded reason codes plus current fingerprints suppress identical proposals.
  await pg.query(`
    CREATE TABLE IF NOT EXISTS plan_candidate_rejections (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      candidate_hash TEXT NOT NULL,
      decision_id TEXT NOT NULL,
      decision_hash TEXT NOT NULL,
      reason_code TEXT CHECK (reason_code IS NULL OR char_length(reason_code) BETWEEN 1 AND 128),
      evidence_fingerprint TEXT NOT NULL,
      constraint_fingerprint TEXT NOT NULL,
      policy_fingerprint TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE (user_id, candidate_hash, evidence_fingerprint, constraint_fingerprint, policy_fingerprint)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_candidate_rejections_user_created ON plan_candidate_rejections(user_id, created_at DESC)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_candidate_rejections_user_decision ON plan_candidate_rejections(user_id, decision_id)');
  await pg.query(`
    CREATE TABLE IF NOT EXISTS diagnostic_access_audit (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      target_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
      training_plan_id TEXT,
      user_plan_id TEXT,
      candidate_id TEXT,
      action TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_diagnostic_access_audit_created ON diagnostic_access_audit(created_at)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_diagnostic_access_audit_target ON diagnostic_access_audit(target_user_id, created_at DESC)');
  await pg.query(`
    CREATE TABLE IF NOT EXISTS activity_import_claims (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      source_key TEXT NOT NULL,
      claim_token TEXT NOT NULL,
      activity_kind TEXT,
      activity_id TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY(user_id, source_key)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_activity_import_claims_activity ON activity_import_claims(user_id, activity_kind, activity_id)');
  await pg.query("ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'new'");
  await pg.query('ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS assigned_to TEXT');
  await pg.query('ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS support_note TEXT');
  await pg.query('ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS linked_ref TEXT');
  await pg.query('ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS reviewed_at TIMESTAMPTZ');
  await pg.query('ALTER TABLE app_feedback ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_app_feedback_status_created ON app_feedback(status, created_at DESC)');
  await pg.query(`
    CREATE TABLE IF NOT EXISTS exercise_image_requests (
      id TEXT PRIMARY KEY,
      canonical_key TEXT NOT NULL UNIQUE,
      display_name TEXT NOT NULL,
      example_text TEXT,
      source TEXT,
      known_exercise INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'new',
      occurrence_count INTEGER NOT NULL DEFAULT 1,
      assigned_to TEXT,
      support_note TEXT,
      linked_ref TEXT,
      first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_exercise_image_requests_status_seen ON exercise_image_requests(status, last_seen_at DESC)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS user_notifications (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      type TEXT NOT NULL,
      title TEXT NOT NULL,
      body TEXT NOT NULL,
      href TEXT,
      source_key TEXT NOT NULL,
      read_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE(user_id, source_key)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_user_notifications_user_unread ON user_notifications(user_id, read_at, created_at DESC)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS shoe_catalog (
      id TEXT PRIMARY KEY,
      brand TEXT NOT NULL,
      model TEXT NOT NULL,
      model_version TEXT,
      release_year INTEGER,
      aliases TEXT NOT NULL DEFAULT '[]',
      category TEXT NOT NULL,
      surface TEXT NOT NULL,
      intent_tags TEXT NOT NULL DEFAULT '[]',
      drop_mm REAL,
      heel_stack_mm REAL,
      forefoot_stack_mm REAL,
      cushioning TEXT,
      stability TEXT,
      plate_type TEXT,
      rocker TEXT,
      terrain TEXT,
      lug_depth_mm REAL,
      weight_g REAL,
      spec_basis TEXT,
      recommended_miles_min INTEGER NOT NULL,
      recommended_miles_max INTEGER NOT NULL,
      wet_ok INTEGER,
      regions TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active',
      source_urls TEXT NOT NULL DEFAULT '[]',
      verified_fields TEXT NOT NULL DEFAULT '[]',
      verification_status TEXT NOT NULL DEFAULT 'pending',
      confidence TEXT NOT NULL DEFAULT 'low',
      verified_at TIMESTAMPTZ,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_shoe_catalog_brand_model ON shoe_catalog(LOWER(brand), LOWER(model))');
  await pg.query("ALTER TABLE gear_shoes ADD COLUMN IF NOT EXISTS surface TEXT DEFAULT 'road'");
  await pg.query("ALTER TABLE gear_shoes ADD COLUMN IF NOT EXISTS intent_tags TEXT DEFAULT '[]'");
  await pg.query('ALTER TABLE gear_shoes ADD COLUMN IF NOT EXISTS wet_ok INTEGER');
  await pg.query('ALTER TABLE gear_shoes ADD COLUMN IF NOT EXISTS cushion TEXT');
  await pg.query('ALTER TABLE gear_shoes ADD COLUMN IF NOT EXISTS catalog_id TEXT');
  await pg.query(`
    DO $$
    BEGIN
      IF NOT EXISTS (
        SELECT 1
        FROM pg_constraint
        WHERE conname = 'gear_shoes_catalog_id_fkey'
          AND conrelid = 'gear_shoes'::regclass
      ) THEN
        ALTER TABLE gear_shoes
          ADD CONSTRAINT gear_shoes_catalog_id_fkey
          FOREIGN KEY (catalog_id) REFERENCES shoe_catalog(id) ON DELETE SET NULL;
      END IF;
    END $$
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_gear_shoes_catalog_id ON gear_shoes(catalog_id)');

  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS friend_handle TEXT');
  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS friend_discoverable INTEGER DEFAULT 0');
  await pg.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS contact_discoverable INTEGER DEFAULT 0');
  await pg.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_friend_handle_lower ON users (LOWER(friend_handle)) WHERE friend_handle IS NOT NULL');

  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS start_date TEXT');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS end_date TEXT');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS is_seasonal INTEGER DEFAULT 0');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS creator_id TEXT REFERENCES users(id) ON DELETE SET NULL');
  await pg.query("ALTER TABLE challenges ADD COLUMN IF NOT EXISTS kind TEXT NOT NULL DEFAULT 'system'");
  await pg.query("ALTER TABLE challenges ADD COLUMN IF NOT EXISTS visibility TEXT NOT NULL DEFAULT 'system'");
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS template_type TEXT');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS run_target REAL');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS run_unit TEXT');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS lift_target REAL');
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS lift_unit TEXT');
  await pg.query("ALTER TABLE challenges ADD COLUMN IF NOT EXISTS timezone TEXT NOT NULL DEFAULT 'UTC'");
  await pg.query("ALTER TABLE challenges ADD COLUMN IF NOT EXISTS verification_policy TEXT NOT NULL DEFAULT 'all_activity'");
  await pg.query('ALTER TABLE challenges ADD COLUMN IF NOT EXISTS participant_limit INTEGER NOT NULL DEFAULT 25');
  await pg.query("ALTER TABLE challenges ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active'");
  await pg.query("UPDATE challenges SET kind = 'personal', visibility = 'personal' WHERE id LIKE 'goal-%' AND kind = 'system'");
  await pg.query("UPDATE challenges SET visibility = 'system' WHERE kind = 'system' AND visibility <> 'system'");
  await pg.query('CREATE INDEX IF NOT EXISTS idx_challenges_social_status ON challenges(kind, visibility, status, start_date, end_date)');

  await pg.query("ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS role TEXT NOT NULL DEFAULT 'member'");
  await pg.query("ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'joined'");
  await pg.query('ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS notifications_muted INTEGER NOT NULL DEFAULT 0');
  await pg.query('ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ DEFAULT NOW()');
  await pg.query('ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS left_at TIMESTAMPTZ');
  await pg.query('ALTER TABLE user_challenges ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW()');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_user_challenges_challenge_status ON user_challenges(challenge_id, status)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_user_challenges_user_status ON user_challenges(user_id, status)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS group_runs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      starts_at TIMESTAMPTZ NOT NULL,
      timezone TEXT NOT NULL,
      duration_minutes INTEGER NOT NULL CHECK (duration_minutes BETWEEN 10 AND 480),
      run_type TEXT NOT NULL,
      goal_mode TEXT NOT NULL CHECK (goal_mode IN ('distance', 'time', 'open')),
      target_distance_miles REAL,
      target_duration_minutes INTEGER,
      pace_note TEXT,
      target_zone TEXT,
      workout_structure TEXT,
      meetup_area TEXT NOT NULL,
      meetup_details TEXT,
      notes TEXT,
      route_json JSONB,
      participant_limit INTEGER NOT NULL DEFAULT 25 CHECK (participant_limit BETWEEN 2 AND 25),
      status TEXT NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'completed', 'cancelled')),
      completed_at TIMESTAMPTZ,
      cancelled_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      CHECK (
        (goal_mode = 'distance' AND target_distance_miles IS NOT NULL
          AND target_distance_miles BETWEEN 0.1 AND 200 AND target_duration_minutes IS NULL)
        OR (goal_mode = 'time' AND target_distance_miles IS NULL
          AND target_duration_minutes IS NOT NULL AND target_duration_minutes BETWEEN 10 AND 480)
        OR (goal_mode = 'open' AND target_distance_miles IS NULL AND target_duration_minutes IS NULL)
      ),
      CHECK (
        route_json IS NULL OR CASE
          WHEN jsonb_typeof(route_json) = 'object'
            AND jsonb_typeof(route_json->'coordinates') = 'array'
          THEN jsonb_array_length(route_json->'coordinates') BETWEEN 2 AND 800
          ELSE FALSE
        END
      )
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_group_runs_owner_status_start ON group_runs(owner_id, status, starts_at)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_group_runs_status_start ON group_runs(status, starts_at)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS group_run_members (
      id TEXT PRIMARY KEY,
      group_run_id TEXT NOT NULL REFERENCES group_runs(id) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      status TEXT NOT NULL CHECK (status IN ('invited', 'going', 'declined', 'left', 'removed')),
      muted INTEGER NOT NULL DEFAULT 0 CHECK (muted IN (0, 1)),
      invited_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      joined_at TIMESTAMPTZ,
      left_at TIMESTAMPTZ,
      removed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, group_run_id)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_group_run_members_run_status ON group_run_members(group_run_id, status)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_group_run_members_user_status ON group_run_members(user_id, status)');

  await pg.query('CREATE INDEX IF NOT EXISTS idx_runs_user_date ON runs(user_id, date DESC)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_lifts_user_date ON lifts(user_id, date DESC)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_workout_sessions_user_started ON workout_sessions(user_id, started_at)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS readiness_scores (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      score_date TEXT NOT NULL,
      score INTEGER NOT NULL,
      band TEXT NOT NULL,
      drivers JSONB NOT NULL DEFAULT '[]'::jsonb,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, score_date)
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_readiness_scores_user_date ON readiness_scores(user_id, score_date DESC)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS checkin_overrides (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      date TEXT NOT NULL,
      action TEXT NOT NULL,
      patch_json TEXT DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(user_id, date)
    )
  `);

  await pg.query(`
    CREATE TABLE IF NOT EXISTS plan_adjustment_proposals (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      trigger_run_id TEXT,
      episode_key TEXT,
      user_plan_id TEXT,
      plan_id TEXT,
      plan_version TEXT,
      window_start TEXT,
      window_end TEXT,
      planning_date TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      safety_exception INTEGER DEFAULT 0,
      original_json TEXT,
      proposed_json TEXT,
      changes_json TEXT,
      evidence_json TEXT,
      reason TEXT,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      decided_at TIMESTAMPTZ
    )
  `);

  await pg.query('ALTER TABLE plan_adjustment_proposals ADD COLUMN IF NOT EXISTS trigger_run_id TEXT');
  await pg.query('ALTER TABLE plan_adjustment_proposals ADD COLUMN IF NOT EXISTS episode_key TEXT');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_plan_adjustment_proposals_user_status ON plan_adjustment_proposals(user_id, status)');
  await pg.query(`
    DO $$
    DECLARE
      index_exists BOOLEAN := FALSE;
      existing_predicate TEXT;
    BEGIN
      SELECT EXISTS (
        SELECT 1
        FROM pg_class index_class
        JOIN pg_namespace index_namespace ON index_namespace.oid = index_class.relnamespace
        WHERE index_class.relname = 'idx_plan_adjustment_proposals_pending'
          AND index_namespace.nspname = current_schema()
      ) INTO index_exists;

      IF index_exists THEN
        SELECT pg_get_expr(index_record.indpred, index_record.indrelid)
        INTO existing_predicate
        FROM pg_index index_record
        JOIN pg_class index_class ON index_class.oid = index_record.indexrelid
        JOIN pg_namespace index_namespace ON index_namespace.oid = index_class.relnamespace
        WHERE index_class.relname = 'idx_plan_adjustment_proposals_pending'
          AND index_namespace.nspname = current_schema();
      END IF;

      IF NOT index_exists THEN
        EXECUTE 'CREATE UNIQUE INDEX idx_plan_adjustment_proposals_pending ON plan_adjustment_proposals(user_id, planning_date, plan_version) WHERE status=''pending'' AND trigger_run_id IS NULL';
      ELSIF existing_predicate IS NULL OR POSITION('trigger_run_id IS NULL' IN existing_predicate) = 0 THEN
        EXECUTE 'CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_adjustment_proposals_pending_replacement ON plan_adjustment_proposals(user_id, planning_date, plan_version) WHERE status=''pending'' AND trigger_run_id IS NULL';
        EXECUTE 'DROP INDEX idx_plan_adjustment_proposals_pending';
        EXECUTE 'ALTER INDEX idx_plan_adjustment_proposals_pending_replacement RENAME TO idx_plan_adjustment_proposals_pending';
      END IF;
    END $$
  `);
  await pg.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_adjustment_proposals_run ON plan_adjustment_proposals(user_id, trigger_run_id) WHERE trigger_run_id IS NOT NULL');
  await pg.query('CREATE UNIQUE INDEX IF NOT EXISTS idx_plan_adjustment_proposals_episode ON plan_adjustment_proposals(user_id, episode_key) WHERE episode_key IS NOT NULL AND trigger_run_id IS NULL');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS events (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      event_name TEXT NOT NULL,
      props JSONB,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pg.query('CREATE INDEX IF NOT EXISTS idx_events_user_created_at ON events(user_id, created_at)');

  await pg.query('ALTER TABLE activity_media ADD COLUMN IF NOT EXISTS visibility TEXT');
  await pg.query(`
    UPDATE activity_media
    SET visibility = CASE
      WHEN activity_type IN ('feed', 'post', 'community_post') THEN 'public'
      ELSE 'private'
    END
    WHERE visibility IS NULL
  `);
  await pg.query("ALTER TABLE activity_media ALTER COLUMN visibility SET DEFAULT 'private'");
  await pg.query('ALTER TABLE activity_media ALTER COLUMN visibility SET NOT NULL');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_activity_media_owner_activity ON activity_media(user_id, activity_type, activity_id)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS community_posts (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      workout_id TEXT,
      run_id TEXT,
      title TEXT NOT NULL,
      body TEXT,
      workout_type TEXT,
      stats_json TEXT DEFAULT '{}',
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);
  await pg.query('CREATE INDEX IF NOT EXISTS idx_community_posts_user_created ON community_posts(user_id, created_at DESC)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_community_posts_user_run ON community_posts(user_id, run_id)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS user_consents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      consent_type TEXT NOT NULL DEFAULT 'medical_waiver',
      version TEXT NOT NULL,
      accepted_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      ip TEXT,
      UNIQUE(user_id, consent_type, version)
    )
  `);

  await pg.query('CREATE INDEX IF NOT EXISTS idx_user_consents_user_type ON user_consents(user_id, consent_type)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS user_hr_profile (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      max_hr INTEGER,
      resting_hr INTEGER,
      lthr INTEGER,
      custom_zones_json TEXT DEFAULT '[]',
      zone_model TEXT NOT NULL DEFAULT 'hrr',
      source TEXT NOT NULL DEFAULT 'manual',
      updated_at TIMESTAMPTZ DEFAULT now()
    )
  `);

  await pg.query("ALTER TABLE user_hr_profile ADD COLUMN IF NOT EXISTS custom_zones_json TEXT DEFAULT '[]'");
  await pg.query("ALTER TABLE runs ADD COLUMN IF NOT EXISTS workout_metrics_json TEXT DEFAULT '{}'");
  await pg.query("ALTER TABLE runs ADD COLUMN IF NOT EXISTS workout_metric_streams_json TEXT DEFAULT '{}'");

  await pg.query(`
    CREATE TABLE IF NOT EXISTS comp_codes (
      code TEXT PRIMARY KEY,
      max_redemptions INTEGER DEFAULT 1,
      redeemed_count INTEGER DEFAULT 0,
      grants_until TEXT,
      active INTEGER DEFAULT 1,
      created_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
    )
  `);

  await pg.query(`
    CREATE TABLE IF NOT EXISTS comp_redemptions (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL REFERENCES comp_codes(code) ON DELETE CASCADE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      redeemed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(code, user_id)
    )
  `);

  await pg.query('CREATE INDEX IF NOT EXISTS idx_comp_redemptions_user ON comp_redemptions(user_id)');

  await pg.query(`
    CREATE TABLE IF NOT EXISTS race_catalog (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      race_date TEXT NOT NULL,
      city TEXT,
      state TEXT,
      country TEXT DEFAULT 'USA',
      distance_miles REAL NOT NULL,
      event_type TEXT,
      scope TEXT DEFAULT 'regional',
      source TEXT,
      url TEXT,
      lat REAL,
      lng REAL,
      created_at TIMESTAMPTZ DEFAULT NOW()
    )
  `);

  await pg.query('CREATE INDEX IF NOT EXISTS idx_race_catalog_race_date ON race_catalog(race_date)');
  await pg.query('CREATE INDEX IF NOT EXISTS idx_race_catalog_lower_name ON race_catalog(lower(name))');

  await pg.query(`
    ALTER TABLE race_catalog
      ADD COLUMN IF NOT EXISTS elevation_gain_ft INTEGER,
      ADD COLUMN IF NOT EXISTS max_altitude_ft INTEGER,
      ADD COLUMN IF NOT EXISTS terrain TEXT,
      ADD COLUMN IF NOT EXISTS course_profile_json TEXT
  `);

  await pg.query(`
    ALTER TABLE race_events
      ADD COLUMN IF NOT EXISTS elevation_gain_ft INTEGER,
      ADD COLUMN IF NOT EXISTS max_altitude_ft INTEGER,
      ADD COLUMN IF NOT EXISTS terrain TEXT,
      ADD COLUMN IF NOT EXISTS course_profile_json TEXT,
      ADD COLUMN IF NOT EXISTS source TEXT,
      ADD COLUMN IF NOT EXISTS url TEXT,
      ADD COLUMN IF NOT EXISTS event_kind TEXT NOT NULL DEFAULT 'run_race',
      ADD COLUMN IF NOT EXISTS event_format TEXT,
      ADD COLUMN IF NOT EXISTS event_category TEXT,
      ADD COLUMN IF NOT EXISTS event_local_date TEXT,
      ADD COLUMN IF NOT EXISTS event_timezone TEXT,
      ADD COLUMN IF NOT EXISTS rules_version TEXT,
      ADD COLUMN IF NOT EXISTS event_config_json JSONB
  `);
  await pg.query("UPDATE race_events SET event_kind='run_race' WHERE event_kind IS NULL");
  await pg.query('UPDATE race_events SET event_local_date=race_date WHERE event_local_date IS NULL');

  await seedRaceCatalog();
  await seedShoeCatalog();
}

/**
 * Run all migrations idempotently
 * Creates migrations table if it doesn't exist, then runs schema SQL
 */
async function runMigrations() {
  try {
    // Ensure migrations tracking table exists
    await pg.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id SERIAL PRIMARY KEY,
        version TEXT UNIQUE NOT NULL,
        executed_at TIMESTAMPTZ DEFAULT CURRENT_TIMESTAMP
      )
    `);

    // Read the schema SQL file
    const schemaPath = path.join(__dirname, 'schema.pg.sql');
    const schemaSql = fs.readFileSync(schemaPath, 'utf-8');

    // Check if schema has already been run
    const migrationVersion = 'schema-001-initial';
    const existing = await pg.getOne(
      'SELECT version FROM schema_migrations WHERE version = $1',
      [migrationVersion]
    );

    if (existing) {
      await runAlwaysMigrations();
      console.log('✅ Migrations already applied. Schema is up-to-date.');
      return;
    }

    // Execute the schema SQL
    // Split by semicolons and execute each statement
    const statements = schemaSql
      .split(';')
      .map(stmt => stmt.trim())
      .filter(stmt => stmt.length > 0);

    for (const statement of statements) {
      await pg.query(statement);
    }

    await runAlwaysMigrations();

    // Record the migration as completed
    await pg.query(
      'INSERT INTO schema_migrations (version) VALUES ($1)',
      [migrationVersion]
    );

    console.log('✅ PostgreSQL migrations completed successfully.');
  } catch (error) {
    console.error('❌ Migration failed:', error.message);
    throw error;
  }
}

// Run migrations if this is the main module
if (require.main === module) {
  runMigrations()
    .then(() => {
      console.log('Migration runner finished.');
      process.exit(0);
    })
    .catch((error) => {
      console.error('Fatal migration error:', error);
      process.exit(1);
    });
}

module.exports = { ensureBillingWebhookEvents, ensureProviderImportReceipts, ensureActivityMeasuredReceipts, ensureUniqueActiveUserPlanIndex, runMigrations, runAlwaysMigrations };
