/** CR-PERF-013 evidence: N worker processes share the real PostgreSQL planning_jobs queue (SKIP LOCKED, lease, generation).
 *  Applies only migration 013 in a throw-away schema of TEST_DATABASE_URL (no PostGIS needed), enqueues jobs, and lets
 *  real PlanningJobsWorker instances in separate processes run a CPU-real synthetic long-route plan for each job.
 *  Checks: every job completed exactly once, no job ran twice, identical plan fingerprint; reports wall time.
 *  Usage: TEST_DATABASE_URL=postgres://... node -r ts-node/register scripts/validate-worker-pool-pg.ts --workers=3 --jobs=12 */
import {fork} from 'node:child_process';
import {randomBytes,randomUUID,createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {Pool} from 'pg';
import {planningApiRequestSchema} from '@chargeroad/shared';
import {PlanningJobsStore} from '../src/planning/http/planning-jobs.store';
import {PlanningJobsWorker} from '../src/planning/http/planning-jobs.worker';
import {longRouteWorld,LONG_ROUTE_DEFAULTS} from '../src/planning/validation/long-route-world';
const arg=(name:string,fallback:string)=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3)??fallback;
const url=process.env.TEST_DATABASE_URL;if(!url)throw new Error('TEST_DATABASE_URL required');
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(k,x)=>k==='elapsedMilliseconds'?undefined:x)).digest('hex');
const owner='f'.repeat(64);
async function child(schema:string){
  const pool=new Pool({connectionString:url,options:'-c search_path='+schema,max:4});
  const planner={plan:async()=>{const w=longRouteWorld({...LONG_ROUTE_DEFAULTS,now:Date.now()});
    const outcome=await w.service.plan(w.request,w.preparation,w.options);
    const r=outcome.result as {status:string;plan?:{chargingStops:{stationId:string;targetChargePercent:number;chargingDurationSeconds:number}[]}};
    if(r.status!=='planned')throw new Error('PLAN_NOT_PLANNED');
    const fingerprint=hash({status:r.status,stops:r.plan!.chargingStops.map(s=>[s.stationId,s.targetChargePercent,s.chargingDurationSeconds])});
    process.send!({ran:true,pid:process.pid,fingerprint});return {metadata:{},pid:process.pid,fingerprint};}};
  const worker=new PlanningJobsWorker(new PlanningJobsStore({pool} as never),planner as never);worker.start();
  process.on('message',async()=>{worker.onModuleDestroy();await pool.end();process.exit(0);});
}
async function main(){
  if(process.argv.includes('--child'))return child(arg('schema',''));
  const workers=Number(arg('workers','3')),jobs=Number(arg('jobs','12')),schema='worker_pool_'+randomBytes(6).toString('hex');
  const admin=new Pool({connectionString:url});await admin.query('CREATE SCHEMA '+schema);
  const pool=new Pool({connectionString:url,options:'-c search_path='+schema,max:4});
  try{
    await pool.query(readFileSync(resolve(__dirname,'../migrations/013_planning_jobs.sql'),'utf8'));
    const store=new PlanningJobsStore({pool} as never),w=longRouteWorld();
    const base={schemaVersion:'1.0.0',origin:w.request.origin,destination:w.request.destination,vehicleVariantId:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',departureAt:w.request.departureAt,
      startingChargePercent:w.request.startingChargePercent,startingChargeObservedAt:w.request.startingChargeObservedAt,constraints:w.request.constraints,objective:w.request.policy.objective,
      vehicleDataQuality:'allow_engineering_estimates',initialBatteryTemperatureC:w.request.initialBatteryTemperatureC,stateOfHealthPercent:w.request.stateOfHealthPercent,
      operatingConditions:w.request.operatingConditions};
    const ids:string[]=[];
    const ran:{pid:number;fingerprint:string}[]=[];
    const children=Array.from({length:workers},()=>fork(__filename,['--child','--schema='+schema],{execArgv:[...process.execArgv,'--max-semi-space-size=32']}));
    for(const c of children)c.on('message',m=>ran.push(m as {pid:number;fingerprint:string}));
    await new Promise(r=>setTimeout(r,4000));// let every worker finish loading
    const began=performance.now();
    for(let i=0;i<jobs;i++){const requestId=randomUUID();ids.push(requestId);await store.create(planningApiRequestSchema.parse({...base,requestId}),owner);}
    for(;;){const rows=(await pool.query("SELECT status,count(*)::int n FROM planning_jobs GROUP BY status")).rows as {status:string;n:number}[];
      const done=rows.filter(r=>r.status==='completed'||r.status==='failed').reduce((s,r)=>s+r.n,0);if(done>=jobs)break;
      if(performance.now()-began>600000)throw new Error('TIMEOUT');await new Promise(r=>setTimeout(r,100));}
    const wallMs=performance.now()-began;
    const rows=(await pool.query('SELECT id,status,generation,result_payload FROM planning_jobs')).rows as {id:string;status:string;generation:number;result_payload:{pid:number;fingerprint:string}}[];
    for(const c of children)c.send('stop');await new Promise(r=>setTimeout(r,500));
    const report={workers,jobs,wallMs:Math.round(wallMs),plansPerMinute:jobs/(wallMs/60000),completed:rows.filter(r=>r.status==='completed').length,
      maxGeneration:Math.max(...rows.map(r=>r.generation)),planCalls:ran.length,distinctWorkerPids:new Set(rows.map(r=>r.result_payload?.pid)).size,
      fingerprints:[...new Set(ran.map(r=>r.fingerprint))].length};
    console.log(JSON.stringify(report));
    if(report.completed!==jobs||report.planCalls!==jobs||report.maxGeneration!==1||report.fingerprints!==1)throw new Error('WORKER_POOL_VALIDATION_FAILED');
  }finally{await pool.end();await admin.query('DROP SCHEMA '+schema+' CASCADE');await admin.end();}
}
main().catch(e=>{console.error(e);process.exit(1);});
