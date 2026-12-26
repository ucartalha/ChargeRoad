import {NestFactory} from '@nestjs/core';
import {Logger} from '@nestjs/common';
import {AppModule} from './app.module';
import {PlanningJobsWorker} from './planning/http/planning-jobs.worker';

/** CR-PERF-013: planning job worker without the HTTP server. Plans are CPU-bound; running them here keeps the API's event
 *  loop free (health, status long-polls, job create/cancel). The PG queue (SKIP LOCKED, lease, generation fence) already
 *  allows any number of these processes. Start one directly or N through planning-workers.ts. */
async function bootstrap(){
  const app=await NestFactory.createApplicationContext(AppModule,{logger:['error','warn','log']});
  // The job timer is unref'd (inside the API the HTTP server keeps the process alive); here a ref'd timer does.
  const alive=setInterval(()=>undefined,60000);let closing=false;
  const stop=(signal:string)=>{if(closing)return;closing=true;new Logger('PlanningWorker').log(JSON.stringify({event:'planning_worker_stopping',pid:process.pid,signal}));
    // onModuleDestroy aborts running jobs; their leases expire and another worker re-claims them.
    void app.close().catch(()=>undefined).finally(()=>{clearInterval(alive);process.exit(0);});};
  process.once('SIGTERM',()=>stop('SIGTERM'));process.once('SIGINT',()=>stop('SIGINT'));
  app.get(PlanningJobsWorker).start();
  new Logger('PlanningWorker').log(JSON.stringify({event:'planning_worker_started',pid:process.pid}));
}
void bootstrap();
