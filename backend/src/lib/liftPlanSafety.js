const { EQUIPMENT_SET, MOVEMENT_SUBSTITUTIONS } = require('./strengthAdjunct');
const { buildStrengthExercises } = require('./strengthPrescription');
const { canonicalStrengthExercise, REFERENCE } = require('./strengthDoseAccounting');
const { isISODate } = require('./requestPlanningDate');
const { addDays } = require('./recentRunLoad');
const { resolveActivePlanForDate, isAssignmentEffective } = require('./planAssignmentLifecycle');
const dailyExecution = require('./dailyExecution');
const planSchema = require('./planSchema');

// Match strengthAdjunct's inventory vocabulary, but reject the whole inventory
// on an unknown token. Its substitution path assumes bodyweight even on [].
const aliases = new Map(Object.entries({
  bands: 'resistance_bands', band: 'resistance_bands', resistance_band: 'resistance_bands',
  dumbbells: 'dumbbell', kettlebells: 'kettlebell', machines: 'machine',
  cables: 'cable', pullup_bar: 'pull_up_bar',
}));

function inventory(values) {
  if (!Array.isArray(values) || !values.length) return null;
  const owned = new Set(['bodyweight']);
  for (const value of values) {
    if (typeof value !== 'string' || !/^[a-z]+(?:[ _-][a-z]+)*$/i.test(value.trim())) return null;
    const token = value.trim().toLowerCase().replace(/[ -]/g, '_');
    const key = aliases.get(token) || token;
    if (key === 'full_gym' || key === 'gym') {
      if (values.length !== 1) return null;
      return [...EQUIPMENT_SET].sort();
    }
    if (!EQUIPMENT_SET.has(key)) return null;
    owned.add(key);
  }
  return [...owned].sort();
}

function scheduledEquipment(row, userId, date) {
  if (!row || row.user_id !== userId || !isAssignmentEffective(row, date)) return null;
  if (row.user_plan_id && !isISODate(row.effective_from ?? row.started_at?.slice(0, 10))) return null;
  const raw = row.plan_data ?? row.plan_json;
  const stored = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!stored || (stored.strengthPolicy !== undefined && stored.strength_policy !== undefined)
    || (stored.planMode !== undefined && stored.plan_mode !== undefined)
    || !planSchema.isHybridMode(stored.planMode ?? stored.plan_mode)) return null;
  const policy = stored.strengthPolicy ?? stored.strength_policy;
  if (policy?.enabled !== true) return null;
  const plan = planSchema.visiblePlanForAssignment(stored, row);
  const day = dailyExecution.resolvePlanDayForDate({ plan, dateISO: date });
  const training = dailyExecution.trainingContextFromResolvedDay(day, date);
  if (!training || day.selectedEntry.injury_adjustment
    || day.selectedEntry.sessions?.some(session => session.injury_adjustment)) return null;
  return inventory(training.availableEquipment);
}

function resolveLiftAssignment(userId, planningDateLocal) {
  const { dbGet } = require('../db');
  return resolveActivePlanForDate(userId, async (sql, params) => {
    const row = await dbGet(sql, params);
    // Only a confirmed absent assignment may fall through to a legacy plan.
    if (row !== null && !row?.id) throw new Error('Invalid plan evidence');
    return row;
  }, { planningDateLocal });
}

async function readLiftSafety(userId, planningDateLocal) {
  // Keep DB access out of pure service imports. Reuse the existing all-age
  // open-injury veto, local flags, cleared pain and post-run protection windows.
  const { dbGet } = require('../db');
  const { readAdjustmentSafety } = require('./adjustTodaySafety');
  const [safety, profile, active] = await Promise.all([
    readAdjustmentSafety(userId, addDays(planningDateLocal, -6), planningDateLocal),
    dbGet(`SELECT id, comeback_mode, injury_description, injury_date, injury_limitations
           FROM users WHERE id=?`, [userId]),
    resolveLiftAssignment(userId, planningDateLocal),
  ]);
  if (safety.hold || !safety.safetyKey || profile?.id !== userId || profile.comeback_mode !== 0
    || [profile.injury_description, profile.injury_date, profile.injury_limitations]
      .some(field => typeof field !== 'string' || field.trim())) return null;
  const equipment = scheduledEquipment(active?.row, userId, planningDateLocal);
  if (!equipment) return null;
  return { userId, planningDateLocal, safetyKey: safety.safetyKey, equipment };
}

const titles = {
  legs: 'Legs', chest: 'Chest', shoulders: 'Shoulders', back: 'Back',
  arms: 'Arms', core: 'Core', full: 'Full Body',
};

const upperTargets = {
  horizontal_press: ['chest', 'arms'], vertical_press: ['shoulders', 'arms'],
  horizontal_pull: ['back', 'arms'], vertical_pull: ['back', 'arms'],
};

function liftRequest(bodyPart, timeAvailable) {
  if (typeof bodyPart !== 'string' || !Object.hasOwn(titles, bodyPart)
    || !['string', 'number'].includes(typeof timeAvailable)
    || !['15', '30', '45', '60', '90+', '90'].includes(String(timeAvailable))) return null;
  return { bodyPart, minutes: timeAvailable === '90+' ? 90 : Number(timeAvailable) };
}

// Use only the intersection of the deterministic strength templates and
// known equipment requirements. Enumerate explicit loadouts to include lighter
// options even in a well-equipped gym. Never apply fuzzy history matching.
function prescriptionCatalog() {
  const movements = new Map();
  for (const [group, variants] of Object.entries(MOVEMENT_SUBSTITUTIONS)) {
    for (const item of variants) movements.set(item.name, { ...item, group });
  }
  const catalog = new Map();
  for (const equipment of [['bodyweight'], ['dumbbell', 'bench'], ['barbell', 'rack', 'bench'],
    ['resistance_bands'], ['machine'], ['cable']]) {
    for (const focus of ['Upper body', 'Lower body']) {
      for (const exercise of buildStrengthExercises({ equipment, focus, mode: 'hybrid_build' })) {
        const { name, reps, rest, cue } = exercise;
        const movement = movements.get(name);
        // An inverted row needs a secure fixture absent from the inventory vocabulary.
        if (!movement || name === 'Inverted row') continue;
        const required = [...movement.equipment];
        if (name === 'Barbell bench press') required.push('rack');
        const { target } = canonicalStrengthExercise(exercise);
        const targets = focus === 'Lower body' ? ['legs'] : upperTargets[movement.group];
        if (targets) catalog.set(name, { name, reps, rest, cue, focus, targets, required, restSeconds: target.rest_s });
      }
    }
  }
  // Additional floor exercises from travelTraining and
  // workoutRecommendationHistory, with their existing prescriptions.
  catalog.set('Prone lat pulldown', {
    name: 'Prone lat pulldown', focus: 'Upper body', targets: ['back'], required: ['bodyweight'],
    reps: '10-12', rest: '45 sec', restSeconds: 45,
    cue: 'Lie face down, draw elbows toward the ribs, and avoid shrugging.',
  });
  for (const [name, cue] of [
    ['Dead Bug', 'Keep the low back gently anchored as opposite limbs extend.'],
    ['Bird Dog', 'Reach long without shifting the pelvis.'],
  ]) {
    catalog.set(name, { name, cue, focus: 'Core', targets: ['core'], reps: '6/side', rest: '45s', restSeconds: 45, required: ['bodyweight'] });
  }
  return catalog;
}

const catalog = prescriptionCatalog();

function liftMenu(userId, safety) {
  if (!userId || safety?.userId !== userId || safety.hold || !isISODate(safety.planningDateLocal)
    || typeof safety.safetyKey !== 'string' || !/^[a-f0-9]{64}$/.test(safety.safetyKey)) return null;
  const owned = inventory(safety.equipment);
  if (!owned) return null;
  return [...catalog.values()].filter(item => item.required.every(key => owned.includes(key)))
    .map(({ name, reps, rest, restSeconds, targets }) => ({ name, reps, rest, targets, secondsPerSet: 60 + restSeconds }));
}

function parseLiftSelection(text) {
  if (typeof text !== 'string') return null;
  const selection = JSON.parse(text);
  // This closed vocabulary uses plain strings and small integers. Require a
  // lossless round trip so duplicate keys cannot hide a different prescription.
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, part => part.startsWith('"') ? part : '');
  return JSON.stringify(selection) === compact ? selection : null;
}

function exactKeys(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

// Only the selection can come from AI. All text, including the cue, and the
// duration estimate are server-owned. Budget one minute for work/transition
// plus the catalog's upper rest bound per set, including unilateral work.
function validateLiftSelection(selection, request, menu) {
  if (!request || !menu || !exactKeys(selection, ['exercises']) || !Array.isArray(selection.exercises)
    || selection.exercises.length < 2 || selection.exercises.length > 4) return null;
  const exercises = [];
  const used = new Set();
  let seconds = 0;
  let totalSets = 0;
  for (const item of selection.exercises) {
    if (!exactKeys(item, ['name', 'sets', 'reps', 'rest'])) return null;
    const { name, sets, reps, rest } = item;
    const option = menu.find(entry => entry.name === name);
    if (!option || used.has(name) || ![2, 3].includes(sets)
      || reps !== option.reps || rest !== option.rest) return null;
    used.add(name);
    totalSets += sets;
    seconds += sets * option.secondsPerSet;
    const { cue, focus } = catalog.get(name);
    exercises.push({ name, sets, reps, rest, focus, cue });
  }
  if (totalSets > REFERENCE.sets || seconds > request.minutes * 60) return null;
  if (request.bodyPart === 'full') {
    if (!['Upper body', 'Lower body'].every(focus => exercises.some(item => item.focus === focus))) return null;
  } else if (!exercises.some(item => catalog.get(item.name).targets.includes(request.bodyPart))) return null;
  return { workoutName: `${titles[request.bodyPart]} Strength`, exercises, estimatedTime: `${Math.ceil(seconds / 60)} min` };
}

module.exports = { inventory, resolveLiftAssignment, readLiftSafety, liftRequest, liftMenu, parseLiftSelection, validateLiftSelection };
