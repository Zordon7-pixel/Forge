'use strict';

const STOP = 'Stop for pain, dizziness, chest discomfort, or unusual breathlessness.';
const RECOVERY = 'Do not make up omitted work on a recovery day.';
const EASY = new Set(['easy_run', 'recovery_run', 'long_aerobic']);
const GENERIC = new Set([
  'Complete the canonical work as prescribed.',
  'Complete the work within the prescribed effort range.',
  'Use the recorded adjustment and safety criteria when needed.',
  'Reduce effort or omit remaining repetitions if the target cannot be maintained.',
  'Stop when a recorded safety ceiling is reached.',
]);

// Counts describe executable WORK leaves, never bookends, recoveries or
// accessories. Keep distinct targets distinct, including within nested repeats.
function workLeaves(steps = [], multiplier = 1, repeated = false) {
  return steps.flatMap(step => {
    if (step.type === 'repeat') return workLeaves(step.children || [],
      multiplier * step.repeat_count, repeated || step.repeat_count > 1);
    if (step.step_role !== 'WORK'
      || !['run', 'interval', 'station', 'strength_exercise'].includes(step.type)) return [];
    return [{ step, count: multiplier, repeated }];
  });
}

function targetText(target = {}) {
  const parts = [];
  if (Number.isFinite(target.duration_s)) parts.push(target.duration_s % 60 === 0
    ? `${target.duration_s / 60} min` : `${target.duration_s} s`);
  if (Number.isFinite(target.distance_m)) parts.push(`${target.distance_m} m`);
  for (const [key, label] of [['sets', 'sets'], ['repetitions', 'repetitions'],
    ['load_kg', 'kg'], ['rir', 'repetitions in reserve']]) {
    if (Number.isFinite(target[key])) parts.push(`${target[key]} ${label}`);
  }
  for (const [key, label, unit] of [
    ['pace_range_s_per_km', 'pace', ' s/km'],
    ['rpe_range', 'RPE', ''],
    ['heart_rate_range_bpm', 'heart rate', ' bpm'],
    ['cadence_range_spm', 'cadence', ' spm'],
  ]) {
    const range = target[key];
    if (range) parts.push(`${label} ${range.minimum}–${range.maximum}${unit}`);
  }
  // Reference pace is intentionally absent: it cannot prescribe execution.
  const ceilingUnits = { heart_rate_bpm: 'bpm', rpe: 'RPE', duration_s: 's', pace_s_per_km: 's/km' };
  for (const [key, value] of Object.entries(target.stop_ceiling || {})) {
    parts.push(`ceiling ${value} ${ceilingUnits[key.replace(/^maximum_/, '')] || key}`);
  }
  return parts.join(', ') || 'its prescribed target';
}

function meaningful(values) {
  return Array.isArray(values) ? values.filter(value => !GENERIC.has(value)
    && value !== STOP && value !== RECOVERY).map(value => structuredClone(value)) : [];
}

// Fresh materialization only. Historical constructors, readers and export
// adapters must never call this helper to regenerate saved criteria.
function buildExecutionCriteria(session, source = {}) {
  const family = session.workout_family;
  const work = workLeaves(session.steps || []);
  const running = work.filter(({ step }) => ['run', 'interval'].includes(step.type));
  const repetitions = running.some(entry => entry.repeated)
    || running.filter(({ step }) => step.type === 'interval').length > 1;
  const count = running.reduce((sum, entry) => sum + entry.count, 0);
  const strength = family.startsWith('strength_');
  const hyrox = family.startsWith('hyrox_');
  const familyCriteria = strength || hyrox;
  // Keep the short success block focused on per-segment authority. The graph
  // retains every prescribed target; only a single WORK leaf needs its dose here.
  const dose = work.length === 1 ? work.map(({ step, count: n }) =>
    `${n > 1 ? `${n} × ` : ''}${targetText(step.target)}`).join('') : '';
  const detail = dose ? `: ${dose}` : '';
  let success;
  let adjust;
  let stop = [];
  if (strength) {
    success = [`Complete each exercise's prescribed sets and repetitions with controlled technique${detail}.`];
    adjust = 'Reduce load or sets if technique fades.';
    stop = ['Stop if technique cannot be controlled.'];
  } else if (hyrox) {
    success = session.partial_race_order_cluster ? [{ code: 'PAIRS_COMPLETED_IN_ORDER',
      station_ids: [...session.partial_race_order_cluster.station_ids], stop_criteria_breach: false }]
      : [`Complete the prescribed ${running.length ? 'run/station sequence' : 'station work'} with controlled technique, each at its own prescribed target${detail}.`];
    adjust = family === 'hyrox_partial_simulation'
      ? 'Reduce station volume within the contribution gate if control fades.'
      : 'Reduce station load or volume if control fades.';
    stop = ['Stop if station control is lost.'];
  } else if (running.length) {
    success = [repetitions
      ? `Complete ${count} work repetitions, each at its own prescribed target${detail}.`
      : work.length > 1 ? 'Finish each work segment at its own prescribed target.' : `Finish ${dose}.`];
    adjust = EASY.has(family) ? 'Slow or walk if effort rises above target.'
      : repetitions ? family === 'interval_run'
        ? 'Extend recovery or cut remaining repetitions if targets slip.'
        : 'Ease effort or omit the final repetition if targets slip.'
        : 'Ease effort or shorten the work if targets cannot be held.';
  } else {
    success = [family === 'rest' ? 'Complete the planned rest day without adding work.'
      : family === 'mobility' ? 'Complete the prescribed mobility with comfortable, controlled movement.'
        : family === 'manual_recovery' ? 'Complete the prescribed recovery without adding training load.'
          : 'Complete each prescribed work segment at its own target.'];
    adjust = family === 'rest' ? 'Keep the day restful if fatigue persists.'
      : 'Reduce duration or effort if movement becomes uncomfortable.';
  }
  // Supplied family instructions take precedence over generated defaults,
  // including structured success objects on partial race-order clusters.
  const suppliedSuccess = familyCriteria ? meaningful(source.success_criteria) : [];
  const suppliedAdjust = familyCriteria ? meaningful(source.adjustment_criteria) : [];
  const suppliedStop = familyCriteria ? meaningful(source.stop_criteria) : [];
  const criteria = {
    success_criteria: suppliedSuccess.length ? suppliedSuccess : success,
    adjustment_criteria: [...(suppliedAdjust.length ? suppliedAdjust : [adjust]), RECOVERY],
    stop_criteria: [STOP, ...(suppliedStop.length ? suppliedStop : stop)],
  };
  if (Buffer.byteLength([...criteria.adjustment_criteria, ...criteria.stop_criteria].map(String).join(' '), 'utf8') > 254) {
    // This historical cluster default repeats pain/dizziness now covered by
    // STOP. Retain its additional mechanics warning without changing the
    // constructor or any saved array, and never truncate arbitrary guidance.
    criteria.stop_criteria = criteria.stop_criteria.map(value =>
      value === 'Stop for sharp pain, dizziness, or altered running mechanics.'
        ? 'Stop for altered running mechanics.' : value);
  }
  return criteria;
}

module.exports = { buildExecutionCriteria };
