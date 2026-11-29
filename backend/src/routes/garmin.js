const router = require('express').Router();
const auth = require('../middleware/auth');

// Compatibility boundary only. Retirement never reads or changes imported data
// or settings, and never initializes a schema or contacts a provider.
const retirement = Object.freeze({
  code: 'GARMIN_PASSWORD_INTEGRATION_RETIRED',
  error: 'Garmin username/password integration has been retired. Previously imported data is retained.',
});
const retired = (_req, res) => res.status(410).json(retirement);
router.post('/connect', auth, retired);
router.post('/sync', auth, retired);
router.delete('/disconnect', auth, retired);
router.get('/sleep', auth, retired);
router.get('/status', auth, (_req, res) => res.json({ connected: false, retired: true }));

// Pure legacy-data mapper for synthetic ingestion/receipt coverage. This is not
// a client or a runtime import path; absent dates remain absent, never today's date.
function mapGarminType(activity = {}) {
  const typeKey = String(activity?.activityType?.typeKey || '').toLowerCase();
  if (typeKey.includes('running') || typeKey.includes('treadmill')) return 'run';
  if (typeKey.includes('walking')) return 'walk';
  if (typeKey.includes('strength') || typeKey.includes('training')) return 'strength training';
  return typeKey || 'other';
}

function toIngestPayload(activity) {
  const distanceMiles = Number(activity.distance || 0) / 1609.34;
  const durationSeconds = Number(activity.duration || 0);
  return {
    garmin_activity_id: String(activity.activityId),
    activity_type: mapGarminType(activity),
    activity_name: activity.activityName || mapGarminType(activity),
    date: String(activity.startTimeLocal || '').slice(0, 10),
    distance_miles: Number(distanceMiles.toFixed(3)),
    duration_seconds: Math.round(durationSeconds),
    avg_pace: distanceMiles > 0 ? durationSeconds / distanceMiles : null,
    avg_heart_rate: Number(activity.averageHR || 0) || null,
    max_heart_rate: Number(activity.maxHR || 0) || null,
    calories: Number(activity.calories || 0) || null,
    cadence_spm: Number(activity.averageRunningCadenceInStepsPerMinute || 0) || null,
    elevation_gain: Number(activity.elevationGain || 0) || null,
    elevation_loss: Number(activity.elevationLoss || 0) || null,
    watch_mode: 'garmin-connect',
    raw_garmin_activity: activity
  };
}

module.exports = router;
module.exports.toIngestPayload = toIngestPayload;
