// Internal coverage orchestration and actual watchSync SQL ingestion, synthetic pages only.
const assert = require('node:assert/strict');
const { createDb } = require('./helpers/adaptiveShadowDb');
const fixture = createDb(), { db, tx } = fixture;
const dbPath = require.resolve('../src/db');
require.cache[dbPath] = { id:dbPath, filename:dbPath, loaded:true, exports:fixture.exports };
let now='2026-03-09T16:00:00Z', fetchPage=async()=>[];
const RealDate=Date;
global.Date=class extends RealDate { constructor(...args){super(...(args.length?args:[now]));} static now(){return RealDate.parse(now);} };
const { toIngestPayload } = require('../src/routes/garmin');
const { ingestActivity } = require('../src/routes/watchSync');
const coverage = require('../src/lib/providerImportCoverage');
const owner = '33333333-3333-4333-8333-000000000001';
// Only internal orchestration over synthetic pages; no SDK or password route.
const runImport = () => coverage.sync({ userId: owner,
  client: { getActivities: (offset, size) => fetchPage(offset, size) },
  ingest: ingestActivity, toPayload: toIngestPayload,
  mutation: fixture.exports.withPlanningInputMutation, timezone: 'America/New_York', now,
});
const persisted = () => db.prepare('SELECT * FROM provider_import_receipts WHERE user_id=? ORDER BY revision').all(owner);
async function main(){
  db.prepare("INSERT INTO users(id,name,email,password_hash,timezone,planning_input_revision) VALUES (?,'Synthetic','garmin@example.invalid','','America/New_York',1)").run(owner);
  const activity={activityId:100,startTimeGMT:'2026-03-08T06:30:00',startTimeLocal:'2026-03-08T01:30:00',activityType:{typeKey:'running'},distance:5000,duration:2200};
  fetchPage=async offset=>offset===0?[activity]:[];
  let response=await runImport();
  assert.equal(response.status,'COMPLETE');assert.equal(response.synced,1);assert.equal(persisted().at(-1).created_at,now); assert.equal(persisted().length,2);
  let loaded=await coverage.load({tx,userId:owner,observationInstant:now,timezone:'America/New_York'});
  assert.equal(loaded.coverage[0].status,'complete');assert.equal(loaded.coverage[0].coverage_start_local,'2026-01-12');assert.equal(loaded.coverage[0].coverage_end_local,'2026-03-08');
  assert.equal(loaded.bindings.length,1);
  const runLoad = rows => require('../src/lib/goalBackwardEvidence').canonicalizeRunLoadInput({
    athleteId:owner,planningInstant:now,planningDateLocal:'2026-03-09',timezone:'America/New_York',
    runs:db.prepare('SELECT * FROM runs WHERE user_id=?').all(owner),providerCoverage:rows });
  const load=runLoad(loaded.coverage);
  assert.equal(load.load_input_state,'PARTIAL','today remains partial');
  assert.equal(load.recent_normal_weeks.find(w=>w.week_end_local==='2026-03-08').eligible,true,'completed DST week is independently covered');
  for(const status of ['partial','failed','unknown']) assert.ok(runLoad(loaded.coverage.map(c=>({...c,status}))).recent_normal_weeks.every(w=>!w.eligible));

  response=await runImport();assert.equal(response.synced,0);assert.deepEqual(response.imported,[]);assert.equal(response.status,'COMPLETE');
  const prior= persisted();now='2026-03-09T17:00:00Z';
  fetchPage=async()=>{throw Error('private-provider-error-synthetic');};
  response=await runImport();assert.equal(response.status,'FAILED');assert.deepEqual(persisted().slice(0,prior.length),prior,'prior immutable receipts survive');
  assert.ok(!JSON.stringify(response).includes('private-provider'));assert.equal(response.synced,0);
  fetchPage=async offset=>offset===0?[{...activity,activityId:101,activityType:{typeKey:'unrecognized'}}]:[];
  response=await runImport();assert.equal(response.status,'PARTIAL');assert.deepEqual(persisted().slice(0,prior.length),prior,'prior immutable receipts survive');
  // Fall-back DST repeats an hour, but the full Sunday is still provable.
  now='2026-11-02T17:00:00Z';
  fetchPage=async offset=>offset===0?[{...activity,activityId:102,startTimeGMT:'2026-11-01T06:30:00',startTimeLocal:'2026-11-01T01:30:00'}]:[];
  response=await runImport();assert.equal(response.status,'COMPLETE');assert.equal(response.synced,1);
  loaded=await coverage.load({tx,userId:owner,observationInstant:now,timezone:'America/New_York'});
  assert.equal(loaded.coverage[0].status,'complete');assert.equal(loaded.coverage[0].coverage_start_local,'2026-09-07');assert.equal(loaded.coverage[0].coverage_end_local,'2026-11-01');
  // A GMT/local-day mismatch cannot attest coverage. Ingestion remains intact.
  fetchPage=async offset=>offset===0?[{...activity,activityId:103,startTimeGMT:'2026-11-02T01:30:00',startTimeLocal:'2026-11-02T01:30:00'}]:[];
  response=await runImport();assert.equal(response.status,'PARTIAL');
  // Different planning timezone cannot reuse a physical row under the wrong day.
  assert.equal((await coverage.load({tx,userId:owner,observationInstant:now,timezone:'America/New_York'})).coverage[0].status,'partial');
  assert.equal((await coverage.load({tx,userId:owner,observationInstant:now,timezone:'UTC'})).coverage[0].status,'partial');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM runs WHERE user_id=?').get(owner).n,3,'all imported runs survive failed and partial batches');
  assert.equal(persisted().length,12,'every batch persists initial and terminal receipts');
  console.log('ok - synthetic internal import: persisted new/duplicate/failed/partial receipts, retained runs, local whole days and both DST transitions; no password integration');
}
main().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{global.Date=RealDate;db.close();});
