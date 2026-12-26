import {fork,type ChildProcess} from 'node:child_process';
import {availableParallelism} from 'node:os';
import {resolve} from 'node:path';

/** CR-PERF-013 supervisor: keeps PLANNING_WORKER_PROCESSES planning-worker processes alive, each with its own heap limit.
 *  Default = CPU count - 1 (one core stays for the API, PostgreSQL and Valhalla on a single VPS). A crashed worker is
 *  restarted with backoff; its running job is re-claimed by any worker after the 30 s lease expires. */
export interface WorkerPoolOptions {processes:number;heapMb:number;semiSpaceMb:number;}
export function workerPoolOptions(env:NodeJS.ProcessEnv=process.env,cpus=availableParallelism()):WorkerPoolOptions{
  const int=(name:string,fallback:number,min:number,max:number)=>{const raw=env[name],v=raw===undefined||raw.trim()===''?fallback:Number(raw);
    if(!Number.isSafeInteger(v)||v<min||v>max)throw new Error('Invalid '+name);return v;};
  return {processes:int('PLANNING_WORKER_PROCESSES',Math.max(1,cpus-1),1,64),heapMb:int('PLANNING_WORKER_HEAP_MB',1536,256,16384),
    semiSpaceMb:int('PLANNING_WORKER_SEMI_SPACE_MB',32,1,256)};
}
export function workerExecArgv(o:WorkerPoolOptions,inherited:string[]=process.execArgv){
  return [...inherited.filter(a=>!a.startsWith('--max-old-space-size')&&!a.startsWith('--max-semi-space-size')),
    '--max-old-space-size='+o.heapMb,'--max-semi-space-size='+o.semiSpaceMb];
}
function main(){
  const options=workerPoolOptions(),entry=resolve(__dirname,'planning-worker'+(__filename.endsWith('.ts')?'.ts':'.js'));
  const children=new Map<number,ChildProcess>();let stopping=false;
  const log=(event:string,extra:Record<string,unknown>={})=>console.log(JSON.stringify({event,...extra}));
  const spawn=(slot:number,attempt=0)=>{
    const child=fork(entry,[],{execArgv:workerExecArgv(options),env:{...process.env,PLANNING_WORKER_SLOT:String(slot)}});
    children.set(slot,child);const began=Date.now();log('planning_worker_spawned',{slot,pid:child.pid});
    child.on('exit',(code,signal)=>{children.delete(slot);if(stopping)return;
      const next=Date.now()-began>60000?0:attempt+1,delay=Math.min(30000,1000*2**Math.min(next,5));
      log('planning_worker_exited',{slot,code,signal,restartInMs:delay});setTimeout(()=>{if(!stopping)spawn(slot,next);},delay).unref();});
  };
  for(let slot=0;slot<options.processes;slot++)spawn(slot);
  log('planning_worker_pool_started',{...options});
  const stop=(signal:NodeJS.Signals)=>{if(stopping)return;stopping=true;log('planning_worker_pool_stopping',{signal});
    for(const child of children.values())child.kill('SIGTERM');
    const force=setTimeout(()=>{for(const child of children.values())child.kill('SIGKILL');process.exit(1);},30000);force.unref();
    const wait=setInterval(()=>{if(!children.size){clearInterval(wait);process.exit(0);}},100);};
  process.on('SIGTERM',stop);process.on('SIGINT',stop);
}
if(require.main===module)main();
