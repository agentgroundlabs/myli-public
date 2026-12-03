import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {createHash} from 'node:crypto';
const stripTypeScriptTypes=globalThis.Bun?(s)=>new Bun.Transpiler({loader:'ts'}).transformSync(s):(await import('node:module')).stripTypeScriptTypes;
import {PGlite} from '@electric-sql/pglite';
export const sha256=b=>createHash('sha256').update(b).digest('hex');
export const coreBoundaries=(desiredSize=2,patch={})=>({expectedRevision:0,purpose:'networking',depth:'light',identityMode:'anonymous',identityPreference:'any',desiredSize,selfDescription:{},composition:[],...patch});
export async function harness({compiledPath=process.env.MANNA_EVAL_COMPILED,originalSchema=true,providerMock,runtimeEnv={}}={}){
 const pg=new PGlite();const metrics={sqlCalls:0,sqlMs:0,requests:[],providerCalls:0};
 const adapt=db=>{const sql=async(parts,...values)=>{assert.ok(values.every(v=>!Array.isArray(v)),'Bun SQL array binding would differ from PostgreSQL JSON');const started=performance.now();try{return (await db.query(parts.reduce((s,p,i)=>s+(i?'$'+i:'')+p,''),values)).rows;}finally{metrics.sqlCalls++;metrics.sqlMs+=performance.now()-started;}};sql.begin=cb=>db.transaction(tx=>cb(adapt(tx)));sql.unsafe=s=>db.exec(s);return sql;};
 if(originalSchema){const schemas=JSON.parse(await fs.readFile(new URL('../evaluation/v18-independent/fixtures/v17-1-schema.json',import.meta.url),'utf8'));for(const s of Object.values(schemas))await pg.exec(s);}
 const globalKey='__mannaV18Sql'+crypto.randomUUID().replaceAll('-','');globalThis[globalKey]=adapt(pg);
 const env=['DATABASE_URL','PUBLIC_ORIGIN','ADMIN_SECRET','JOB_SECRET','MANNA_WEB_PUSH_ENABLED','MANNA_AI_ENABLED','OPENAI_API_KEY','MANNA_AI_EVENT_ALLOWLIST','MANNA_AI_TEST_ONLY',...Object.keys(runtimeEnv)];const saved=Object.fromEntries(env.map(k=>[k,process.env[k]]));
 Object.assign(process.env,{DATABASE_URL:'synthetic-pglite-only',PUBLIC_ORIGIN:'https://manna.test',MANNA_WEB_PUSH_ENABLED:'false',MANNA_AI_ENABLED:'false',MANNA_AI_TEST_ONLY:'true'});for(const k of ['ADMIN_SECRET','JOB_SECRET','OPENAI_API_KEY','MANNA_AI_EVENT_ALLOWLIST'])delete process.env[k];Object.assign(process.env,runtimeEnv);
 const oldFetch=globalThis.fetch;globalThis.fetch=async(...args)=>{metrics.providerCalls++;if(providerMock)return providerMock(...args);throw Error('Independent evaluation forbids outbound fetch');};
 const sourceRoot=new URL('../src/',import.meta.url);let source,artifact;
 try{
  if(compiledPath){
   const bytes=await fs.readFile(compiledPath);source=bytes.toString();artifact={layer:'exact compiled artifact with runtime-only SQL/Bun.serve adapter; PostgreSQL WASM, no native DB/browser',path:compiledPath,sha256:sha256(bytes)};
   const sqlImport=/import\s*\{\s*SQL(?:\s+as\s+(\w+))?\s*\}\s*from\s*["']bun["'];?/g;let count=0;
   source=source.replace(sqlImport,(_,alias)=>{count++;return `class ${alias||'SQL'} {constructor(){return globalThis.${globalKey};}}`;});const globalBinding=/var\{SQL:\w+\}=globalThis\.Bun;/.test(source);assert.ok(count===1||count===0&&globalBinding,'Exactly one Bun SQL runtime binding expected; inspect changed bundle');
   // The exact bundled handler is captured by the runtime, never rebuilt or replaced.
   const originalBun=globalThis.Bun,originalBunBindings=originalBun?{SQL:originalBun.SQL,serve:originalBun.serve}:null;let captured;
   const runtimeBindings={SQL:class{constructor(){return globalThis[globalKey];}},serve:options=>{captured=options.fetch;return {stop(){}};}};if(originalBun)Object.assign(originalBun,runtimeBindings);else globalThis.Bun=runtimeBindings;
   // Pre-existing inert scheduler registry entry suppresses only runtime background ticks.
   // Matching and cleanup still execute through the unchanged request handler.
   const registryKey=Symbol.for('manna.push.scheduler.v1'),oldRegistry=globalThis[registryKey];
   globalThis[registryKey]=new Map([['manna-background',{stop:async()=>{},state:()=>({enabled:false,stopped:true})}]]);
   const beforeSignals=Object.fromEntries(['SIGTERM','SIGINT'].map(k=>[k,new Set(process.listeners(k))]));
   try{await import('data:text/javascript;base64,'+Buffer.from(source+'\n// evaluation '+globalKey).toString('base64'));}finally{if(originalBun)Object.assign(originalBun,originalBunBindings);else globalThis.Bun=originalBun;globalThis[registryKey]=oldRegistry;for(const k of ['SIGTERM','SIGINT'])for(const fn of process.listeners(k))if(!beforeSignals[k].has(fn))process.removeListener(k,fn);}
   assert.equal(typeof captured,'function','Bundle did not expose handler through Bun.serve');source=captured;
  }else{
   const bytes=await fs.readFile(new URL('server.ts',sourceRoot));artifact={layer:'unfrozen source handler with SQL runtime adapter; PostgreSQL WASM, no native DB/browser',sha256:sha256(bytes)};
   let s=bytes.toString();assert.ok(s.includes("import {SQL} from 'bun';"));s=s.replace("import {SQL} from 'bun';",`class SQL {constructor(){return globalThis.${globalKey};}}`).replaceAll("from './","from '"+sourceRoot.href);
   source=(await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(s)+'\n// evaluation '+globalKey).toString('base64'))).handler;
  }
 }catch(e){globalThis.fetch=oldFetch;for(const[k,v]of Object.entries(saved))v===undefined?delete process.env[k]:process.env[k]=v;delete globalThis[globalKey];await pg.close();throw e;}
 const rows=async(q,p=[])=>(await pg.query(q,p)).rows;
 const request=async(path,method='GET',body,actor,extra={})=>{const start=performance.now();const response=await source(new Request('https://manna.test'+path,{method,headers:{Origin:'https://manna.test',...(body===undefined?{}:{'Content-Type':'application/json'}),...(actor?{Cookie:actor.cookie,'X-CSRF':actor.csrf}:{}),...extra},body:body===undefined?undefined:JSON.stringify(body)}));const contentType=response.headers.get('content-type')||'',payload=contentType.includes('json')?await response.json():await response.text();metrics.requests.push({method,path:path.replace(/\/api\/events\/[^/]+/,'/api/events/:event'),status:response.status,ms:performance.now()-start});return{status:response.status,body:payload,cookie:response.headers.get('set-cookie')?.split(';')[0],csrf:payload?.csrf,headers:response.headers};};
 const expect=(res,status=200)=>{assert.equal(res.status,status,JSON.stringify(res.body));return res.body;};
 const host=async()=>{const r=await request('/api/host/session','POST',{});expect(r);return r;};
 const create=async(h,{name='Synthetic evaluation',size=6,capacity=size,landmarks}={})=>{const r=await request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0427',name,expectedCount:size,sessionMinutes:60,conversationCapacity:capacity,testMode:true,testAcknowledged:true,landmarks:landmarks||[{name:'Synthetic A',description:'A local simulation only',kind:'conversation',capacity,accessible:true},{name:'Synthetic B',description:'A local simulation only',kind:'conversation',capacity,accessible:true}]},h);return expect(r,201).event;};
 const join=async(e,index,{intro='Synthetic conversation',...patch}={})=>{const r=await request(`/api/events/${e.code}/join`,'POST',{alias:`Synthetic ${index}`,intro,languages:['ko'],preference:'either',consent:true,...patch});const b=expect(r,201);return{...r,id:b.participant.id,event:e};};
 const act=(p,action,input,method=input===undefined?'GET':'POST')=>request(`/api/events/${p.event.code}/${action}`,method,input,p);
 const boundary=async(p,size=2,patch={})=>expect(await act(p,'boundaries',coreBoundaries(size,patch)));
 const ready=async(p,mode='browse')=>expect(await act(p,'ready',{ready:true,selectionMode:mode,preference:'either'}));
 const start=async(h,e)=>expect(await request(`/api/host/events/${e.id}/start`,'POST',{},h));
 const group=async(people)=>{const r=expect(await act(people[0],'introductions',{targetIds:people.slice(1).map(p=>p.id),requestId:crypto.randomUUID()}),201);return r.introduction;};
 const confirm=async(people)=>{let q=await group(people);for(const p of people.slice(1))q=expect(await act(p,`introductions/${q.id}/accept`,{})).introduction;assert.equal(q.status,'confirmed');return q;};
 return{pg,rows,request,expect,host,create,join,act,boundary,ready,start,group,confirm,metrics,artifact,async close(){if(!providerMock)assert.equal(metrics.providerCalls,0);globalThis.fetch=oldFetch;for(const[k,v]of Object.entries(saved))v===undefined?delete process.env[k]:process.env[k]=v;delete globalThis[globalKey];await pg.close();}};
}
