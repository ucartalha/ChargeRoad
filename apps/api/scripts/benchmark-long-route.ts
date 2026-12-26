/** Offline long-route plan benchmark (perf/branch evidence). No network, no PG, no provider: synthetic world only.
 *  Usage: TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register scripts/benchmark-long-route.ts --samples=5 --concurrency=1,2,4 [--km=620] [--out=file.json]
 *  --mode=inprocess (default): all plans share this process's event loop, as the embedded worker / sync API do today.
 *  --mode=processes --workers=3 [--semi=32 --heap=1536]: plans run in separate worker processes (CR-PERF-013); this process
 *  only dispatches, so its event-loop lag stands for API responsiveness. Latency counts queue wait from submission.
 *  Output fingerprint = sha256 of the planning result without elapsedMilliseconds; it must be identical before/after a change. */
import {createHash} from 'node:crypto';
import {writeFileSync} from 'node:fs';
import {PerformanceObserver,performance} from 'node:perf_hooks';
import {cpus,totalmem} from 'node:os';
import {fork,type ChildProcess} from 'node:child_process';
import {longRouteWorld,LONG_ROUTE_DEFAULTS} from '../src/planning/validation/long-route-world';
import {percentile} from '../src/planning/validation/metrics';
const arg=(name:string,fallback:string)=>process.argv.find(v=>v.startsWith('--'+name+'='))?.slice(name.length+3)??fallback;
const samples=Number(arg('samples','5')),levels=arg('concurrency','1').split(',').map(Number),km=Number(arg('km',String(LONG_ROUTE_DEFAULTS.kilometers)));
const nativeDate=Date,epoch=Date.parse('2026-11-13T09:00:00.000Z');
class FixtureDate extends nativeDate {constructor(...args:unknown[]){super(...(args.length?args:[epoch]) as [number]);}static now(){return epoch;}}
globalThis.Date=FixtureDate as DateConstructor;
const hash=(v:unknown)=>createHash('sha256').update(JSON.stringify(v,(k,x)=>k==='elapsedMilliseconds'?undefined:x)).digest('hex');
let gcMs=0;new PerformanceObserver(list=>{for(const e of list.getEntries())gcMs+=e.duration;}).observe({entryTypes:['gc']});
async function plan(){
  const w=longRouteWorld({...LONG_ROUTE_DEFAULTS,kilometers:km,now:epoch});
  const began=performance.now(),outcome=await w.service.plan(w.request,w.preparation,w.options),ms=performance.now()-began;
  const r=outcome.result as {status:string;plan?:{chargingStops:{stationId:string;targetChargePercent:number;chargingDurationSeconds:number}[];estimatedArrivalChargePercent:number;duration:{totalSeconds:number}}};
  return {ms,status:r.status,fingerprint:hash(outcome.result),search:outcome.search?JSON.parse(JSON.stringify(outcome.search,(k,x)=>k==='elapsedMilliseconds'?undefined:x)):null,
    stops:r.plan?.chargingStops.map(s=>[s.stationId,s.targetChargePercent,Math.round(s.chargingDurationSeconds*1000)/1000])??null,
    arrivalSoc:r.plan?.estimatedArrivalChargePercent??null,totalSeconds:r.plan?.duration.totalSeconds??null,providers:w.counters()};
}
const mode=arg('mode','inprocess'),workers=Number(arg('workers','3'));
type PlanResult=Awaited<ReturnType<typeof plan>>;
interface Pool {run():Promise<PlanResult&{peakRssMb:number}>;close():void;}
function processPool():Pool{
  const idle:ChildProcess[]=[],waiting:((c:ChildProcess)=>void)[]=[];
  const execArgv=[...process.execArgv,'--max-semi-space-size='+arg('semi','32'),'--max-old-space-size='+arg('heap','1536')];
  const all=Array.from({length:workers},()=>fork(__filename,['--child','--km='+km],{execArgv}));idle.push(...all);
  const take=()=>new Promise<ChildProcess>(r=>{const c=idle.pop();if(c)r(c);else waiting.push(r);});
  const give=(c:ChildProcess)=>{const w=waiting.shift();if(w)w(c);else idle.push(c);};
  return {async run(){const c=await take();try{return await new Promise(r=>{c.once('message',m=>r(m as PlanResult&{peakRssMb:number}));c.send('plan');});}finally{give(c);}},
    close(){for(const c of all)c.kill();}};
}
async function child(){let peak=0;const t=setInterval(()=>{peak=Math.max(peak,process.memoryUsage().rss);},20);t.unref();
  process.on('message',async()=>{const r=await plan();peak=Math.max(peak,process.memoryUsage().rss);
    process.send!({...r,cpuMs:0,peakRssMb:peak/1048576});peak=process.memoryUsage().rss;});}
async function main(){
  if(process.argv.includes('--child'))return child();
  const pool=mode==='processes'?processPool():null;
  const first=await plan();console.error(JSON.stringify({warmup:first}));
  const report:Record<string,unknown>={schemaVersion:'long-route-bench/1',km,machine:{cpus:cpus().length,model:cpus()[0]?.model,memoryBytes:totalmem(),node:process.version},
    fingerprint:first.fingerprint,status:first.status,stops:first.stops,arrivalSoc:first.arrivalSoc,totalSeconds:first.totalSeconds,search:first.search,providers:first.providers,levels:[]};
  if(pool)await Promise.all(Array.from({length:workers},()=>pool.run()));// warm every worker once
  (report as Record<string,unknown>).mode=mode;if(pool)(report as Record<string,unknown>).workers=workers;
  for(const c of levels){
    const latencies:number[]=[];let workerPeakRss=0;let peakRss=process.memoryUsage().rss;const sampler=setInterval(()=>{peakRss=Math.max(peakRss,process.memoryUsage().rss);},20);
    const cpu0=process.cpuUsage(),gc0=gcMs,began=performance.now();let lag=0;let last=performance.now();
    const lagTimer=setInterval(()=>{const now=performance.now();lag=Math.max(lag,now-last-50);last=now;},50);
    for(let round=0;round<samples;round++){
      const submitted=performance.now();
      const results=await Promise.all(Array.from({length:c},async()=>{const r=pool?await pool.run():{...await plan(),peakRssMb:0};return {...r,latency:performance.now()-submitted};}));
      for(const r of results){if(r.fingerprint!==first.fingerprint)throw new Error('NON_DETERMINISTIC_OR_CHANGED_OUTPUT');latencies.push(r.latency);workerPeakRss=Math.max(workerPeakRss,r.peakRssMb);}
    }
    const wall=performance.now()-began,cpu=process.cpuUsage(cpu0);clearInterval(sampler);clearInterval(lagTimer);
    const level={concurrency:c,plans:latencies.length,throughputPlansPerMin:latencies.length/(wall/60000),p50Ms:percentile(latencies,.5),p95Ms:percentile(latencies,.95),
      ...(pool?{dispatcherPeakRssMb:peakRss/1048576,workerPeakRssMb:workerPeakRss,totalPeakRssMbUpperBound:peakRss/1048576+workerPeakRss*Math.min(c,workers),dispatcherMaxEventLoopLagMs:lag}:
        {cpuMsPerPlan:(cpu.user+cpu.system)/1000/latencies.length,gcMsPerPlan:(gcMs-gc0)/latencies.length,peakRssMb:peakRss/1048576,maxEventLoopLagMs:lag})};
    (report.levels as unknown[]).push(level);console.error(JSON.stringify(level));
  }
  pool?.close();const out=arg('out','');if(out)writeFileSync(out,JSON.stringify(report,null,1));
  console.log(JSON.stringify(report));
}
main().catch(e=>{console.error(e);process.exit(1);});
