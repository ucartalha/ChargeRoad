import {Injectable,Logger,OnModuleDestroy,HttpException} from '@nestjs/common';
import {planningApiRequestSchema} from '@chargeroad/shared';
import {PlanningJobsStore} from './planning-jobs.store';
import {PlanningHttpService} from './planning-http.service';
import {withPlanningMetrics,startStage,observeStage,markMetricOutcome,markAbort,setMetric} from '../../observability/planning-metrics';
/** Jobs one worker process runs at once (CR-PERF-013). Default 1 = the previous single-job behaviour. A value above 1 only
 *  helps while jobs wait on providers (cold plans); CPU-bound warm plans scale with worker processes, not with this. */
export function planningWorkerJobConcurrency(raw=process.env.PLANNING_WORKER_JOB_CONCURRENCY){
 const value=raw===undefined||raw.trim()===''?1:Number(raw);if(!Number.isSafeInteger(value)||value<1||value>8)throw new Error('Invalid PLANNING_WORKER_JOB_CONCURRENCY');return value;
}
@Injectable()
export class PlanningJobsWorker implements OnModuleDestroy {
 private readonly logger=new Logger(PlanningJobsWorker.name);
 private timer:ReturnType<typeof setInterval>|undefined;private claiming=false;private running=0;
 private readonly active=new Set<AbortController>();private shuttingDown=false;private lastErrorAt=0;private ticks=0;
 private limit=1;
 constructor(private readonly store:PlanningJobsStore,private readonly planner:PlanningHttpService){}
 start(){if(this.timer)return;this.limit=planningWorkerJobConcurrency();this.shuttingDown=false;this.timer=setInterval(()=>void this.tick(),500);this.timer.unref();void this.tick();}
 /** Claims at most one job and runs it to the end (tests await this). With limit 1 this is exactly the former busy flag. */
 async tick(){if(this.claiming||this.running>=this.limit||this.shuttingDown)return;this.claiming=true;this.running++;let claimed=false;
  try{if(++this.ticks%120===0)await this.store.cleanup();const job=await this.store.claim();this.claiming=false;if(!job)return;claimed=true;
   // A free slot claims the next queued job at once instead of waiting for the next interval.
   if(this.running<this.limit)void this.tick();
   const controller=new AbortController();this.active.add(controller);
   const heartbeat=setInterval(()=>{void this.store.renew(job).then(ok=>{if(!ok)controller.abort(new Error('Job ownership lost'));},()=>controller.abort(new Error('Job lease unavailable')));},5000);heartbeat.unref();
   await withPlanningMetrics(job.id,async()=>{const end=startStage('job_execute');
   if(job.created_at instanceof Date&&job.claimed_at instanceof Date)observeStage('job_wait',job.claimed_at.getTime()-job.created_at.getTime());
   try{
    const budget=Number(process.env.PLANNING_JOB_BUDGET_MS??120000);if(!Number.isSafeInteger(budget)||budget<1000||budget>300000)throw new Error('Invalid job budget');
    const requested=planningApiRequestSchema.parse(job.request_payload),request={...requested};
    if(request.departureMode==='now')request.departureAt=new Date(Math.max(Date.parse(request.departureAt),Date.now()+budget+15000)).toISOString();
    const result=await this.planner.plan(request,controller.signal,budget);
    if(request.departureAt!==requested.departureAt)result.metadata.requestedDepartureAt=requested.departureAt;
    controller.signal.throwIfAborted();await this.store.finish(job,result,null);
   }catch(error){
    markMetricOutcome(controller.signal.aborted?'cancelled':'error');markAbort(controller.signal);
    if(!controller.signal.aborted){const payload=error instanceof HttpException?error.getResponse():null;
     const code=payload&&typeof payload==='object'&&'code'in payload&&typeof payload.code==='string'?payload.code:'PLANNING_JOB_FAILED';
     if(code==='PLANNING_REQUEST_DEADLINE')setMetric('timeout',1);
     await this.store.finish(job,null,code);}
   }finally{end();clearInterval(heartbeat);this.active.delete(controller);}
   },{scope:'job_execute'});
  }catch{if(Date.now()-this.lastErrorAt>10000){this.lastErrorAt=Date.now();this.logger.error('Planning job infrastructure unavailable');}}
  finally{if(!claimed)this.claiming=false;this.running--;}
 }
 onModuleDestroy(){this.shuttingDown=true;if(this.timer)clearInterval(this.timer);for(const c of this.active)c.abort(new Error('Worker stopping'));}
}
