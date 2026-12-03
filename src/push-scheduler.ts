/** Explicit long-running-process scheduler. Importing this module starts no work. */
export const pushSchedulerSchema=`
CREATE TABLE IF NOT EXISTS manna_push_scheduler_leases (
 name text PRIMARY KEY CHECK(name ~ '^[a-z0-9_:-]{1,80}$'),
 owner_token text NOT NULL CHECK(char_length(owner_token) BETWEEN 1 AND 100),
 lease_until timestamptz NOT NULL,updated_at timestamptz NOT NULL
);
`;
export type PushSchedulerErrorCode='lease_claim_failed'|'lease_renew_failed'|'lease_lost'|'lease_release_failed'|'run_failed'|'run_timeout';
export type PushSchedulerState={enabled:boolean;running:boolean;stopped:boolean;consecutiveFailures:number;skippedLeases:number;lastStartedAt:number|null;lastSucceededAt:number|null;lastErrorCode:PushSchedulerErrorCode|null};
export type PushSchedulerHandle={stop:()=>Promise<void>;state:()=>PushSchedulerState};
export type PushSchedulerTimers={setTimeout:(fn:()=>void,ms:number)=>any;clearTimeout:(id:any)=>void;now:()=>number};
export type PushSchedulerOptions={sql:any;enabled:boolean;run:(context:{signal:AbortSignal})=>Promise<unknown>;intervalMs?:number;leaseMs?:number;maxRunMs?:number;maxBackoffMs?:number;leaseName?:string;onError?:(event:{code:PushSchedulerErrorCode;consecutiveFailures:number})=>void;test?:{timers?:PushSchedulerTimers;token?:()=>string;registry?:Map<string,PushSchedulerHandle>}};
const pscRegistrySymbol=Symbol.for('manna.push.scheduler.v1');
function pscRegistry():Map<string,PushSchedulerHandle>{return (globalThis as any)[pscRegistrySymbol]??((globalThis as any)[pscRegistrySymbol]=new Map());}
function pscNumber(value:number|undefined,fallback:number,min:number,max:number){const number=value??fallback;if(!Number.isSafeInteger(number)||number<min||number>max)throw new Error('invalid_push_scheduler_options');return number;}
/** A tick runs after startup and then targets a 30-second start-to-start cadence. Only configured
 * callers should pass enabled=true. The run callback must be bounded and stop starting new work
 * when signal is aborted. An in-flight send is never replayed or labelled definitely-not-sent here.
 * No DB transaction spans run. Lease clocks use PostgreSQL time, never the application clock. */
export function startPushScheduler(options:PushSchedulerOptions):PushSchedulerHandle{
 const state:PushSchedulerState={enabled:options.enabled===true,running:false,stopped:false,consecutiveFailures:0,skippedLeases:0,lastStartedAt:null,lastSucceededAt:null,lastErrorCode:null};
 if(!state.enabled)return {state:()=>({...state}),stop:async()=>{state.stopped=true;}};
 if(!options.sql||typeof options.run!=='function')throw new Error('invalid_push_scheduler_options');
 const interval=pscNumber(options.intervalMs,30000,30000,3600000),lease=pscNumber(options.leaseMs,90000,60000,600000),maxRun=pscNumber(options.maxRunMs,25000,1,lease-10000),maxBackoff=pscNumber(options.maxBackoffMs,300000,interval,3600000),name=options.leaseName||'web-push';
 if(!/^[a-z0-9_:-]{1,80}$/.test(name))throw new Error('invalid_push_scheduler_options');
 const registry=options.test?.registry||pscRegistry(),existing=registry.get(name);if(existing)return existing;
 const timers=options.test?.timers||{setTimeout:(fn:()=>void,ms:number)=>setTimeout(fn,ms),clearTimeout:(id:any)=>clearTimeout(id),now:()=>Date.now()},token=options.test?.token||(()=>crypto.randomUUID());
 let timer:any=null,active:Promise<void>|null=null,controller:AbortController|null=null,stopping=false,lastReport=-Infinity;
 const report=(code:PushSchedulerErrorCode)=>{state.lastErrorCode=code;const now=timers.now();if(now-lastReport<60000)return;lastReport=now;try{if(options.onError)options.onError({code,consecutiveFailures:Math.max(1,state.consecutiveFailures)});else console.error('manna_push_scheduler',code);}catch{/* Logging cannot break lease cleanup. */}};
 const schedule=(delay:number)=>{if(stopping)return;timer=timers.setTimeout(()=>{timer=null;const task=tick();active=task;void task.finally(()=>{if(active===task)active=null;}).catch(()=>{/* tick contains its own errors. */});},delay);};
 const tick=async()=>{
  if(stopping||state.running)return;state.running=true;const tickStarted=timers.now();let owned=false,owner='',failed=false,timeout:any=null,heartbeat:any=null,renewing:Promise<void>|null=null,lost=false;
  const fail=(code:PushSchedulerErrorCode)=>{if(!failed){failed=true;state.consecutiveFailures++;}report(code);};
  const renewLater=(delay=Math.floor(lease/3))=>{heartbeat=timers.setTimeout(()=>{heartbeat=null;renewing=(async()=>{
    try{const rows=await options.sql`UPDATE manna_push_scheduler_leases SET lease_until=clock_timestamp()+${lease}*interval '1 millisecond',updated_at=clock_timestamp() WHERE name=${name} AND owner_token=${owner} AND lease_until>clock_timestamp() RETURNING owner_token`;if(!rows.length){lost=true;fail('lease_lost');controller?.abort();}}
    catch{fail('lease_renew_failed');controller?.abort();}
    finally{renewing=null;if(owned&&!lost)renewLater(failed?Math.min(10000,Math.floor(lease/3)):Math.floor(lease/3));}
   })();},delay);};
  try{
   owner=token();if(typeof owner!=='string'||owner.length<1||owner.length>100)throw new Error('invalid_token');
   let rows:any[];try{rows=await options.sql`INSERT INTO manna_push_scheduler_leases(name,owner_token,lease_until,updated_at) VALUES(${name},${owner},clock_timestamp()+${lease}*interval '1 millisecond',clock_timestamp()) ON CONFLICT(name) DO UPDATE SET owner_token=EXCLUDED.owner_token,lease_until=EXCLUDED.lease_until,updated_at=EXCLUDED.updated_at WHERE manna_push_scheduler_leases.lease_until<=clock_timestamp() RETURNING owner_token`;}catch{fail('lease_claim_failed');return;}
   if(!rows.length){state.skippedLeases++;return;}owned=true;
   if(stopping)return;controller=new AbortController();state.lastStartedAt=timers.now();
   timeout=timers.setTimeout(()=>{fail('run_timeout');controller?.abort();},maxRun);renewLater();
   // Do not race this promise against a timeout and release a lease while work is still running.
   // If a callback ignores abort, renewal keeps the lease until it really finishes or process exit.
   try{await options.run({signal:controller.signal});}catch{if(!stopping)fail('run_failed');}
   if(!failed&&!stopping){state.consecutiveFailures=0;state.lastErrorCode=null;state.lastSucceededAt=timers.now();}
  }catch{fail('run_failed');}
  finally{
   if(timeout!==null)timers.clearTimeout(timeout);const releaseOwned=owned;owned=false;if(heartbeat!==null)timers.clearTimeout(heartbeat);if(renewing)await renewing;
   if(releaseOwned&&owner){try{await options.sql`UPDATE manna_push_scheduler_leases SET lease_until=clock_timestamp(),updated_at=clock_timestamp() WHERE name=${name} AND owner_token=${owner}`;}catch{fail('lease_release_failed');}}
   controller=null;state.running=false;
   if(!stopping)schedule(failed?Math.min(maxBackoff,interval*2**Math.min(10,Math.max(0,state.consecutiveFailures-1))):Math.max(0,interval-(timers.now()-tickStarted)));
  }
 };
 const handle:PushSchedulerHandle={state:()=>({...state}),stop:async()=>{
  if(stopping){if(active)await active;return;}stopping=true;if(timer!==null){timers.clearTimeout(timer);timer=null;}controller?.abort();if(active)await active;
  state.stopped=true;if(registry.get(name)===handle)registry.delete(name);
 }};
 registry.set(name,handle);schedule(0);return handle;
}
