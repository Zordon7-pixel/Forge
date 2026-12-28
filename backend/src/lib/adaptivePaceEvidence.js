// Pace is independent of progression and dose. Only project measurements and
// server-owned link facts into the adaptive snapshot, never GPS or stream points.
const { targetTypeForWorkoutFamily } = require('./goalBackwardTargets');
const { classifyCompletionOutcome } = require('./adaptationEngine');
const continuous = new Set(['easy_run', 'recovery_run', 'long_aerobic', 'steady_run']);
const structured = new Set(['threshold_run', 'interval_run', 'race_rhythm_run']);
const legacy = new Map([['easy', 'easy_run'], ['recovery', 'recovery_run'], ['long', 'long_aerobic'], ['steady', 'steady_run']]);
const positive = n => Number.isFinite(n) && n > 0;
const identifier = v => typeof v === 'string' && v.trim().length > 0 && v.length <= 200;
const object = v => v && typeof v === 'object' && !Array.isArray(v);
function parse(value) {
  if (typeof value !== 'string') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function surfaceClass(row) {
  const tag = value => typeof value === 'string' ? value.trim().toLowerCase() : '';
  const watch = tag(row.watch_normalized_type), detected = tag(row.detected_surface_type);
  const indoor = ['run_indoor', 'treadmill'].includes(watch) || ['indoor', 'treadmill', 'run_indoor'].includes(detected)
    || row.treadmill_speed > 0 || [row.run_surface, row.surface].some(v => tag(v) === 'treadmill');
  const route = parse(row.pace_route ?? row.route_coords);
  let first, gps = false;
  if (Array.isArray(route)) for (const p of route) {
    const [lat, lon] = Array.isArray(p) ? p : [p?.lat, p?.lon ?? p?.lng];
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lon) || Math.abs(lon) > 180) continue;
    if (!first) first = [lat, lon];
    else if (first[0] !== lat || first[1] !== lon) { gps = true; break; }
  }
  const outdoor = watch === 'run_outdoor' || gps
    || ['outdoor', 'road', 'track', 'trail', 'grass', 'gravel', 'asphalt', 'concrete'].includes(detected);
  return indoor === outdoor ? null : indoor ? 'indoor' : 'outdoor';
}

// Keep the ordered work occurrences, including repeats. No prescribed
// distances, times, pace targets or display labels enter a measured split.
function paceStructure(session) {
  const work = [];
  let simple = true, count = 0;
  function walk(steps, depth) {
    if (!Array.isArray(steps) || !steps.length || depth > 6) return false;
    for (const s of steps) {
      if (!s || ++count > 256) return false;
      if (s.type === 'repeat') {
        simple = false;
        if (!Number.isSafeInteger(s.repeat_count) || s.repeat_count < 1 || s.repeat_count > 64) return false;
        for (let i = 0; i < s.repeat_count; i++) if (!walk(s.children, depth + 1)) return false;
        continue;
      }
      if (!['warmup', 'run', 'interval', 'recovery', 'cooldown'].includes(s.type) || s.children) return false;
      if (['interval', 'recovery'].includes(s.type) || s.target?.rest_s > 0) simple = false;
      if (s.step_role === 'WORK') {
        if (!['run', 'interval'].includes(s.type) || !identifier(s.step_id) || work.length >= 64
          || s.workout_family && s.workout_family !== session.workout_family) return false;
        work.push(s.step_id);
      } else if (s.type === 'run' || s.type === 'interval') return false;
    }
    return true;
  }
  if (!walk(session.steps, 0) || !work.length || session.recovery?.length || session.intervals?.length) return null;
  return { continuous: simple && work.length === 1, work_step_ids: work };
}

function measuredValue(row, keys) {
  const values = keys.filter(k => row[k] != null).map(k => row[k]);
  return values.length && values.every(v => positive(v) && v === values[0]) ? values[0] : null;
}
function lap(row, provider) {
  if (!object(row) || row.failed || row.paused || row.conflict || row.unresolved_conflict || row.corrected
    || row.downsampled || row.target || row.completed === false || row.correction_id || row.correction_evidence_ids?.length
    || row.source != null && (typeof row.source !== 'string' || /planned|prescribed|target|estimated|downsampled/i.test(row.source))
    || [row.quality_state, row.status, row.completion_state].some(v => v != null && v !== 'COMPLETE')) return null;
  const meterKeys = ['observed_distance_m', 'distance_m', 'distanceMeters', 'distance_meters',
    ...(provider === 'strava' || provider === 'garmin' ? ['distance'] : [])];
  const mileKeys = ['distance_miles', 'distanceMiles'];
  const miles = mileKeys.some(k => row[k] != null);
  if (miles && meterKeys.some(k => row[k] != null)) return null;
  const distance = miles ? measuredValue(row, mileKeys) * 1609.344 : measuredValue(row, meterKeys);
  const duration = measuredValue(row, ['observed_duration_s', 'duration_s', 'duration_seconds', 'durationSeconds',
    'elapsed_seconds', 'elapsedSeconds', 'time_seconds',
    ...(provider === 'strava' ? ['moving_time'] : provider === 'garmin' ? ['duration'] : [])]);
  if (!distance || !duration || duration > 86400 || distance > duration * 15
    || !Number.isSafeInteger(Math.ceil(duration * 1000 / distance))) return null;
  const result = { distance_m: distance, duration_s: duration };
  const type = typeof row.type === 'string' ? row.type.toUpperCase() : '';
  const nonWork = ['WARMUP', 'RECOVERY', 'COOLDOWN'].includes(type) ? type : null;
  const id = row.step_id ?? row.stepId, role = row.step_role ?? row.stepRole ?? row.role ?? nonWork;
  if (['FAILED', 'PAUSED', 'PLANNED', 'PRESCRIBED', 'TARGET'].includes(type)) return null;
  if (id != null) {
    if (!identifier(id) || row.stepId != null && id !== row.stepId) return null;
    result.step_id = id;
  }
  if (role != null) {
    if (!['WORK', 'WARMUP', 'COOLDOWN', 'RECOVERY'].includes(role)
      || [row.stepRole, row.role, nonWork].some(v => v != null && v !== role)) return null;
    result.step_role = role;
  }
  if (row.start_offset_s != null || row.end_offset_s != null) {
    const start = row.start_offset_s, end = row.end_offset_s;
    if (!Number.isFinite(start) || start < 0 || !positive(end) || end - start !== duration) return null;
    Object.assign(result, { start_offset_s: start, end_offset_s: end });
  }
  return result;
}

// Only named raw lap collections. The normalized speed/HR arrays have no
// distance basis and cannot be integrated, even when they contain <600 points.
function measuredSplits(raw, provider = null) {
  if (!object(raw) || raw.downsampled) return [];
  const streams = [raw.workoutMetricStreams, raw.workout_metric_streams, raw.metricStreams, raw.workout_metric_streams_json]
    .map(parse).filter(v => object(v) && !v.downsampled);
  const candidates = [raw.pace_splits, raw.paceSplits, raw.laps, raw.splits,
    ...streams.flatMap(v => [v.laps, v.splits, v.pace_splits, v.paceSplits]),
    ...(provider === 'strava' ? [raw.splits_metric, raw.splits_standard] : [])];
  let selected = [];
  for (const value of candidates) {
    const rows = parse(value);
    if (!Array.isArray(rows) || !rows.length || rows.length > 256) continue;
    const laps = rows.map(r => lap(r, provider));
    if (!laps.every(Boolean) || Buffer.byteLength(JSON.stringify(laps)) > 32768) continue;
    // Prefer mapped laps over provider auto-splits. Two different mappings
    // cannot both establish the work measurements for the same recording.
    if (laps.some(s => s.step_id || s.start_offset_s != null)) {
      if (selected.some(s => s.step_id || s.start_offset_s != null)
        && JSON.stringify(laps) !== JSON.stringify(selected)) return [];
      selected = laps;
    } else if (!selected.length) selected = laps;
  }
  return selected;
}

function unlinkedEasy(row) {
  // Require continuous recording and full zone-time coverage in Z1/Z2.
  // The watch's default type and perceived effort are not positive evidence.
  const zones = parse(row.heart_rate_zones);
  const elapsed = (Date.parse(row.health_end_at) - Date.parse(row.health_start_at)) / 1000;
  if (!object(zones) || !Number.isFinite(row.avg_heart_rate) || row.avg_heart_rate < 30 || row.avg_heart_rate > 250
    || Object.keys(zones).some(k => !/^z[1-5]$/i.test(k) || zones[k.toUpperCase()] !== undefined && zones[k.toLowerCase()] !== undefined)
    || !Number.isFinite(elapsed) || Math.abs(elapsed - row.duration_seconds) > 1
    || !['easy', 'run', 'running', 'treadmill'].includes(row.type)) return false;
  const seconds = [1, 2, 3, 4, 5].map(i => zones['z' + i] ?? zones['Z' + i] ?? 0);
  return seconds.every(n => Number.isFinite(n) && n >= 0) && seconds.slice(2).every(n => n === 0)
    && Math.abs(seconds[0] + seconds[1] - row.duration_seconds) <= 1;
}

function linkFacts(row) {
  const link = parse(row.planned_session_json ?? {});
  if (!object(link) || link.planMatchMode || link.plan_match_mode || link.conflict || link.unresolved_conflict
    || link.completed === false || link.quality_state && link.quality_state !== 'COMPLETE') return null;
  if (!Object.keys(link).length) return row.plan_session_id ? { session_id: row.plan_session_id } : {};
  if (!['scheduled_date', 'explicit_owned_session'].includes(link.matchSource)
    || !identifier(link.planId) || !identifier(link.sessionId) || link.sessionId !== row.plan_session_id
    || link.date !== row.date || link.kind && link.kind !== 'run') return null;
  const oldFamily = legacy.get(link.type);
  const family = link.workout_family ?? oldFamily;
  if (oldFamily && family !== oldFamily) return null;
  let structure = link.pace_structure;
  // Old snapshots stored display labels only. Never interpret free text or
  // generic "quality" as a step map or backfill a workout from runs.type.
  if (!Object.hasOwn(link, 'workout_family') && oldFamily && Array.isArray(link.steps) && !link.steps.length
    && !link.structure && !link.recovery && !link.intervals) structure = { continuous: true };
  const ids = structure?.work_step_ids;
  return { session_id: link.sessionId, plan_id: link.planId,
    family: continuous.has(family) || structured.has(family) ? family : null,
    continuous: structure?.continuous === true && (!ids || ids.length === 1) && !link.recovery && !link.intervals,
    work_step_ids: Array.isArray(ids) && ids.length <= 64 && ids.every(identifier) ? ids : [],
    duration_s: positive(link.durationMinutes) ? link.durationMinutes * 60 : null,
    distance_m: positive(link.distanceMiles) ? link.distanceMiles * 1609.344 : null };
}

function preparePaceSources(runs, corrections = [], receipts = null) {
  const recorded = new Set((receipts?.rows || []).filter(r => r.activity_kind === 'run').map(r => r.activity_id));
  const corrected = new Set(corrections.map(c => String(c.raw_evidence_ref)));
  const facts = [];
  for (const row of runs) {
    const surface = surfaceClass(row), link = linkFacts(row);
    if (!surface || !link || corrected.has(row.id) || row.pace_splits_oversized) continue;
    const stored = parse(row.pace_splits ?? []);
    if (!Array.isArray(stored)) continue;
    const splits = measuredSplits(row);
    const flagged = splits.some(s => s.step_id || s.step_role) || (stored.length > 0 && !splits.length);
    if (continuous.has(link.family) && ['interval', 'intervals', 'threshold', 'race', 'time_trial', 'benchmark'].includes(row.type)) continue;
    const easy = !flagged && !link.session_id && unlinkedEasy(row);
    if (!link.plan_id && !recorded.has(row.id) && !easy) continue;
    const needsLaps = structured.has(link.family) || recorded.has(row.id);
    facts.push({ id: row.id, surface, link, easy, structured: flagged,
      ...(needsLaps && splits.length ? { splits } : {}) });
  }
  // Optional pace inputs must not exhaust the bounded pipeline artifact.
  // Reject an oversized set in full rather than choosing a biased prefix.
  if (Buffer.byteLength(JSON.stringify(facts)) > 32768) return [];
  return facts.sort((a, b) => a.id.localeCompare(b.id));
}

function workPaces(splits, ids, activity, intervals) {
  if (!splits?.length || !ids?.length || intervals && intervals.length !== ids.length) return null;
  const paces = [];
  let seconds = 0, meters = 0, end = 0;
  for (const split of splits) {
    seconds += split.duration_s;
    meters += split.distance_m;
    if (split.start_offset_s != null) {
      if (split.start_offset_s < end || split.end_offset_s > activity.duration_s) return null;
      end = split.end_offset_s;
    }
    const interval = intervals?.[paces.length];
    const matches = interval && interval.start_offset_s === split.start_offset_s && interval.end_offset_s === split.end_offset_s;
    const outsideWork = intervals && split.start_offset_s != null && intervals.every(i =>
      split.end_offset_s <= i.start_offset_s || split.start_offset_s >= i.end_offset_s);
    if (outsideWork || split.step_role && split.step_role !== 'WORK') {
      if (ids.includes(split.step_id) || split.step_role === 'WORK'
        || intervals && split.start_offset_s != null && !outsideWork) return null;
      continue;
    }
    if (paces.length >= ids.length || (split.step_id ? split.step_id !== ids[paces.length] : !matches)
      || interval && (split.duration_s !== interval.end_offset_s - interval.start_offset_s
        || split.start_offset_s != null && !matches)) return null;
    if (split.duration_s >= activity.duration_s || split.distance_m >= activity.distance_m) return null;
    paces.push(split.duration_s * 1000 / split.distance_m);
  }
  return seconds <= activity.duration_s && meters <= activity.distance_m + 1 && paces.length === ids.length ? paces : null;
}

const sessionKey = (plan, session) => session ? JSON.stringify([plan, session]) : null;
function buildPaceEvidence(snapshot, pairs = []) {
  const sources = snapshot.physical_sources;
  const rows = sources?.pace_sources || [];
  const facts = new Map(rows.map(r => [r.id, r]));
  const completions = new Map(pairs.map(p => [p.observation.evidence_id, p]));
  const receipts = sources?.measured_receipts;
  const bound = (receipts?.rows || []).filter(r => r.activity_kind === 'run');
  const boundActivities = new Set(bound.map(r => r.activity_id));
  const boundSessions = new Set(bound.map(r => sessionKey(r.plan_id, r.session_id)));
  const measured = new Map((receipts?.usable || []).map(r => [r.row.id, r.payload]));
  const sessions = new Map();
  const result = [];
  for (const activity of snapshot.canonical_activities) {
    // Never stitch a split, surface or plan link from a different recording.
    if (activity.activity_kind !== 'run' || activity.evidence_ids.length !== 1
      || activity.quality_state !== 'COMPLETE' || activity.correction_id || activity.correction_evidence_ids?.length
      || activity.conflict || activity.unresolved_conflict || activity.heart_rate_resolution?.quality_state === 'CONFLICT'
      || !positive(activity.distance_m) || !positive(activity.duration_s) || activity.distance_m > activity.duration_s * 15
      || !(Date.parse(activity.observed_at) <= Date.parse(snapshot.created_at))) continue;
    const id = activity.evidence_ids[0], source = facts.get(id), pair = completions.get(id);
    if (!source) continue;
    const { link, splits } = source;
    const observation = pair?.observation, session = pair?.prescribed_session;
    const receipt = measured.get(observation?.measured_receipt_id);
    if (observation?.measured_receipt_id && !receipt) continue;
    // Only the authenticated pair may speak for a receipt-bound session.
    // Neither a second link nor a stale aggregate can resurrect a failed run.
    if ((boundActivities.has(id) || boundSessions.has(sessionKey(link.plan_id, link.session_id))) && !receipt) continue;
    if (receipt && (receipt.completeness !== 'COMPLETE' || receipt.supersedes_receipt_id
      || observation.measured_receipt_revision > 1)) continue;
    if (observation && (!observation.completed || observation.quality_state !== 'COMPLETE'
      || session.scheduled_local_date && session.scheduled_local_date !== activity.local_activity_date
      || observation.conflict || observation.unresolved_conflict)) continue;
    if (session && link.session_id && (session.session_id !== link.session_id || link.plan_id && session.plan_id !== link.plan_id
      || link.family && session.workout_family !== link.family)) continue;
    const sessionId = session?.session_id || link.session_id;
    const family = session?.workout_family || link.family || (!sessionId && source.easy ? 'easy_run' : null);
    if (!family) continue;
    const key = sessionKey(session?.plan_id || link.plan_id, sessionId);
    if (key) {
      sessions.set(key, (sessions.get(key) || 0) + 1);
      if (!receipt) {
        const dose = classifyCompletionOutcome({ prescribedSession: session || link,
          observation: { observed_distance_m: activity.distance_m, observed_duration_s: activity.duration_s } });
        if (!['ON_TARGET', 'ABOVE_TARGET'].includes(dose.dose_outcome)) continue;
      }
    }
    const structure = session ? paceStructure(session) : link;
    let paces;
    if (structured.has(family)) {
      paces = workPaces(splits, structure?.work_step_ids, activity, receipt?.binding.work_intervals);
    } else if (continuous.has(family) && !source.structured && (sessionId ? structure?.continuous : source.easy)
      && !(receipt?.binding.work_intervals.length > 1)) {
      paces = [activity.duration_s * 1000 / activity.distance_m];
    }
    if (paces) result.push({ key,
      comparable: { evidence_id: id, observed_at: activity.observed_at, observed_local_date: activity.local_activity_date,
        quality_state: 'COMPLETE', completed: true, surface_class: source.surface,
        workout_family: family, target_type: targetTypeForWorkoutFamily(family), work_segment_paces_s_per_km: paces } });
  }
  return result.filter(r => !r.key || sessions.get(r.key) === 1).map(r => r.comparable);
}

module.exports = { surfaceClass, paceStructure, measuredSplits, preparePaceSources, buildPaceEvidence };
