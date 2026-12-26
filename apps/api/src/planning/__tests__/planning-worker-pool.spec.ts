import {workerPoolOptions,workerExecArgv} from '../../planning-workers';
import {PlanningJobsWorker,planningWorkerJobConcurrency} from '../http/planning-jobs.worker';

describe('CR-PERF-013 planning worker processes',()=>{
  it('defaults to CPU count - 1 worker processes and bounded heap settings',()=>{
    expect(workerPoolOptions({},4)).toEqual({processes:3,heapMb:1536,semiSpaceMb:32});
    expect(workerPoolOptions({},1).processes).toBe(1);
    expect(workerPoolOptions({PLANNING_WORKER_PROCESSES:'',PLANNING_WORKER_HEAP_MB:' '},4)).toEqual({processes:3,heapMb:1536,semiSpaceMb:32});
    expect(workerPoolOptions({PLANNING_WORKER_PROCESSES:'2',PLANNING_WORKER_HEAP_MB:'1024',PLANNING_WORKER_SEMI_SPACE_MB:'64'},4)).toEqual({processes:2,heapMb:1024,semiSpaceMb:64});
    for(const bad of [{PLANNING_WORKER_PROCESSES:'0'},{PLANNING_WORKER_PROCESSES:'x'},{PLANNING_WORKER_HEAP_MB:'100'},{PLANNING_WORKER_SEMI_SPACE_MB:'1.5'}])
      expect(()=>workerPoolOptions(bad,4)).toThrow();
  });
  it('replaces inherited heap flags instead of duplicating them',()=>{
    expect(workerExecArgv({processes:1,heapMb:900,semiSpaceMb:16},['-r','ts-node/register','--max-old-space-size=448','--max-semi-space-size=8']))
      .toEqual(['-r','ts-node/register','--max-old-space-size=900','--max-semi-space-size=16']);
  });
  it('job concurrency defaults to 1 and rejects invalid values',()=>{
    expect(planningWorkerJobConcurrency(undefined)).toBe(1);expect(planningWorkerJobConcurrency('')).toBe(1);expect(planningWorkerJobConcurrency('3')).toBe(3);
    expect(()=>planningWorkerJobConcurrency('0')).toThrow();expect(()=>planningWorkerJobConcurrency('9')).toThrow();
  });
  it('with the default limit a second tick does not claim while a job runs (former busy flag)',async()=>{
    let release!:()=>void;const gate=new Promise<void>(r=>{release=r;});const finished:string[]=[];
    const job=(id:string)=>({id,request_payload:null,lease_token:'t',generation:1,created_at:new Date(),claimed_at:new Date()});
    const queue=[job('a'),job('b')];
    const store={claim:jest.fn(async()=>queue.shift()??null),renew:jest.fn(async()=>true),cleanup:jest.fn(async()=>undefined),
      finish:jest.fn(async(j:{id:string})=>{if(j.id==='a')await gate;finished.push(j.id);})};
    const worker=new PlanningJobsWorker(store as never,{plan:async()=>{throw new Error('synthetic');}} as never);
    const first=worker.tick();await new Promise(r=>setImmediate(r));
    await worker.tick();expect(store.claim).toHaveBeenCalledTimes(1);
    release();await first;expect(finished).toEqual(['a']);
    await worker.tick();expect(finished).toEqual(['a','b']);
  });
});
