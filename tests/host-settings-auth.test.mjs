import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
import {hash,token} from '../src/security.ts';
import {hostPublicRoute} from '../src/host-access.ts';

const create=async(f,h,pin='0042')=>f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:pin,name:'Synthetic settings',meetingMode:'table',conversationCapacity:6,testMode:true,testAcknowledged:true},h),201).event;
const path=e=>'/api/host/events/'+e.id+'/settings-access';
const headers=p=>({'X-Host-Settings':p.settingsAccessToken});
const unlock=async(f,h,e,pin='0042')=>f.expect(await f.request(path(e),'POST',{managementPin:pin},h));
const change=(f,h,e,p,patch={name:'Changed settings'})=>f.request('/api/host/events/'+e.id+'/settings','POST',patch,h,p?headers(p):{});
const recover=async(f,h,e,pin='0042')=>{const r=await f.request('/api/host/pin-access','POST',{eventCode:e.code,managementPin:pin},h);f.expect(r);return r;};
const status=async(f,h,e,p)=>f.expect(await f.request(path(e),'GET',undefined,h,p?headers(p):{}));

test('settings writes require fresh per-visit PIN proof bound to event and browser, never restored by GET',async()=>{
 const f=await harness();try{
  const owner=await f.host(),outsider=await f.host(),a=await create(f,owner),b=await create(f,owner,'1300');
  assert.equal((await change(f,owner,a)).status,403);assert.equal((await status(f,owner,a)).settingsUnlocked,false);
  assert.equal((await f.request(path(a),'POST',{managementPin:'0042'})).status,401);assert.equal((await f.request(path(a),'POST',{managementPin:'0042'},outsider)).status,403);assert.equal((await f.request(path(a),'POST',{managementPin:'0042'},{...owner,csrf:'bad'})).status,403);assert.equal((await f.request(path(a),'POST',{managementPin:'0042'},owner,{Origin:'https://foreign.test'})).status,403);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,0);
  assert.equal((await f.request(path(a),'POST',{managementPin:'9999'},owner)).status,401);assert.equal((await f.request(path(a),'POST',{managementPin:42},owner)).status,401);
  const proof=await unlock(f,owner,a);assert.equal(proof.eventId,a.id);assert.equal(proof.settingsUnlocked,true);assert.match(proof.settingsAccessToken,/^[A-Za-z0-9_-]{43}$/);assert.match(proof.settingsAccessExpiresAt,/Z$/);assert(+new Date(proof.settingsAccessExpiresAt)-Date.now()<=600000);assert(+new Date(proof.settingsAccessExpiresAt)-Date.now()>590000);
  const [stored]=await f.rows('SELECT * FROM manna_host_settings_access');assert.equal(stored.proof_hash,hash(proof.settingsAccessToken));assert.equal(stored.event_id,a.id);assert.equal(stored.session_hash,hash(owner.cookie.split('=')[1]));assert(!Object.values(stored).includes(proof.settingsAccessToken));
  assert.equal((await status(f,owner,a)).settingsUnlocked,false);const active=await status(f,owner,a,proof);assert.equal(active.settingsUnlocked,true);assert.equal('settingsAccessToken' in active,false);assert.equal((await change(f,owner,a,proof)).status,200);assert.equal((await change(f,owner,a,proof,{name:'Second edit'})).status,200);assert.equal((await change(f,owner,b,proof)).status,403);
  const other=await recover(f,outsider,a);assert.equal((await change(f,other,a,proof)).status,403);assert.equal(other.body.settingsAccessToken,undefined);
  for(const endpoint of ['/api/host/session','/api/host/events']){const r=f.expect(await f.request(endpoint,'GET',undefined,owner));assert(!JSON.stringify(r).includes(proof.settingsAccessToken));}
 }finally{await f.close();}
});

test('new verification replaces proof; stale cancellation preserves newer visit; expiry and logout reject replay',async()=>{
 const f=await harness();try{
  const h=await f.host(),e=await create(f,h),old=await unlock(f,h,e),current=await unlock(f,h,e);assert.notEqual(old.settingsAccessToken,current.settingsAccessToken);
  assert.equal((await change(f,h,e,old)).status,403);f.expect(await f.request(path(e),'DELETE',undefined,h,headers(old)));assert.equal((await status(f,h,e,current)).settingsUnlocked,true);assert.equal((await change(f,h,e,current)).status,200);
  assert.equal((await f.request(path(e),'DELETE',undefined,h,{...headers(current),Origin:'https://foreign.test'})).status,403);assert.equal((await status(f,h,e,current)).settingsUnlocked,true);
  f.expect(await f.request(path(e),'DELETE',undefined,h,headers(current)));assert.equal((await change(f,h,e,current)).status,403);assert.equal((await status(f,h,e,current)).settingsUnlocked,false);
  const expired=await unlock(f,h,e);await f.rows("UPDATE manna_host_settings_access SET expires_at=now()-interval '1 second'");assert.equal((await status(f,h,e,expired)).settingsUnlocked,false);assert.equal((await change(f,h,e,expired)).status,403);
  const last=await unlock(f,h,e);f.expect(await f.request('/api/host/events/'+e.id+'/logout','POST',{},h));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_settings_access'))[0].n,0);assert.equal((await change(f,h,e,last)).status,403);
 }finally{await f.close();}
});

test('PIN rotation invalidates same-event proof while preserving other-event proof; cookie recovery transfers none',async()=>{
 const f=await harness();try{
  const h=await f.host(),visitor=await f.host(),a=await create(f,h),b=await create(f,h,'1300'),other=await recover(f,visitor,a),ap=await unlock(f,h,a),op=await unlock(f,other,a),bp=await unlock(f,h,b,'1300'),rotate='/api/host/events/'+a.id+'/pin/rotate',input={requestId:crypto.randomUUID(),managementPin:'0089',confirm:true};
  assert.equal((await f.request(rotate,'POST',input,h)).status,403);f.expect(await f.request(rotate,'POST',input,h,headers(ap)));assert.equal((await change(f,h,a,ap)).status,403);assert.equal((await change(f,other,a,op)).status,403);assert.equal((await change(f,h,b,bp)).status,200);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_settings_access WHERE event_id=$1',[a.id]))[0].n,0);
  const fresh=await unlock(f,h,a,'0089');assert.equal(f.expect(await f.request(rotate,'POST',input,h,headers(fresh))).reused,true);
  const next=await recover(f,h,b,'1300');assert.notEqual(next.cookie,h.cookie);assert.equal(next.body.settingsAccessToken,undefined);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_settings_access'))[0].n,0);assert.equal((await change(f,next,a,fresh)).status,403);assert.equal((await change(f,next,b,bp)).status,403);assert.equal((await status(f,next,a)).settingsUnlocked,false);
 }finally{await f.close();}
});

test('settings PIN attempts share durable recovery limits; failed settings transaction cannot restore budget',async()=>{
 const f=await harness();try{
  const h=await f.host(),other=await f.host(),e=await create(f,h);
  const proof=await unlock(f,h,e);for(let i=0;i<5;i++)assert.equal((await f.request(path(e),'POST',{managementPin:'9999'},h)).status,401);assert.equal((await f.request(path(e),'POST',{managementPin:'0042'},h)).status,429);assert.equal((await f.request('/api/host/pin-access','POST',{eventCode:e.code,managementPin:'0042'},other)).status,429);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,5);
  assert.equal((await change(f,h,e,proof,{name:''})).status,400);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,5);assert.equal((await change(f,h,e,proof)).status,200);
 }finally{await f.close();}
});

test('legacy capability reauthentication gives bounded event proof without inventing a PIN',async()=>{
 const f=await harness();try{
  const h=await f.host(),e=await create(f,h),raw=token();await f.rows('UPDATE manna_host_access SET pin_hash=NULL,pin_salt=NULL,token_hash=$2 WHERE event_id=$1',[e.id,hash(raw)]);await f.rows('UPDATE manna_events SET host_pin_enabled=false WHERE id=$1',[e.id]);
  assert.equal((await change(f,h,e)).status,403);const locked=await status(f,h,e);assert.equal(locked.accessMode,'capability');assert.equal(locked.settingsUnlocked,false);assert.equal((await f.request(path(e),'POST',{managementPin:'0042'},h)).status,409);
  const exchange=await f.request('/api/host/access','POST',{eventId:e.id,token:raw},h);f.expect(exchange);assert.notEqual(exchange.cookie,h.cookie);assert.equal(exchange.body.eventId,e.id);assert.equal(exchange.body.settingsUnlocked,true);assert.match(exchange.body.settingsAccessToken,/^[A-Za-z0-9_-]{43}$/);assert.equal((await status(f,exchange,e)).settingsUnlocked,false);assert.equal((await change(f,exchange,e,exchange.body)).status,200);
  const result=f.expect(await f.request('/api/host/events/'+e.id+'/access/rotate','POST',{requestId:crypto.randomUUID(),confirm:true},exchange,headers(exchange.body)));assert.match(result.recoveryCode,/^[0-9a-f-]+\.[A-Za-z0-9_-]{43}$/);assert.equal((await change(f,exchange,e,exchange.body)).status,403);
 }finally{await f.close();}
});

test('correct settings reopens exceed daily guess ceiling without refunding interleaved failures or global work',async()=>{
 const f=await harness();try{
  const h=await f.host(),e=await create(f,h);
  for(let i=0;i<12;i++){
   const proof=await unlock(f,h,e);f.expect(await f.request(path(e),'DELETE',undefined,h,headers(proof)));
   if(i<4)assert.equal((await f.request(path(e),'POST',{managementPin:'9999'},h)).status,401);
  }
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,16);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,4);
  assert.equal((await f.request(path(e),'POST',{managementPin:'9999'},h)).status,401);assert.equal((await f.request(path(e),'POST',{managementPin:'0042'},h)).status,429);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,5);
  // A successful settings attempt still consumes the global short resource window.
  await f.rows("UPDATE manna_host_pin_attempts SET attempted_at=clock_timestamp()");await f.rows("INSERT INTO manna_host_pin_attempts(event_key,ip_key,session_key,purpose,guess_counted) SELECT 'unrelated','unrelated','unrelated','settings',false FROM generate_series(1,13)");
  const unrelated=await create(f,h,'1300');const global=f.expect(await f.request(path(unrelated),'POST',{managementPin:'1300'},h),429);assert(global.error);
 }finally{await f.close();}
});

test('stale generation, aborted verification, and failed proof transaction retain exact durable reservation',async()=>{
 const f=await harness();try{
  const h=await f.host(),e=await create(f,h);
  const adapt=(db,hook)=>{const sql=async(parts,...values)=>{const query=parts.reduce((s,p,i)=>s+(i?'$'+i:'')+p,'');await hook?.(query,'before');const rows=(await db.query(query,values)).rows;await hook?.(query,'after');return rows;};sql.begin=cb=>db.transaction(tx=>cb(adapt(tx,hook)));return sql;};
  const invoke=(hook,signal)=>{const req=new Request('https://manna.test'+path(e),{method:'POST',headers:{Origin:'https://manna.test',Cookie:h.cookie,'X-CSRF':h.csrf,'Content-Type':'application/json'},body:JSON.stringify({managementPin:'0042'}),signal});return hostPublicRoute({sql:adapt(f.pg,hook),req,path:path(e),method:'POST',input:r=>r.json(),rate:async()=>{},clientIP:()=>null,json:x=>Response.json(x)});};
  let raced=false;await assert.rejects(()=>invoke(async(q,stage)=>{if(!raced&&stage==='after'&&q.startsWith('SELECT a.*,e.code')){raced=true;await f.rows('UPDATE manna_host_access SET generation=generation+1 WHERE event_id=$1',[e.id]);await f.rows('UPDATE manna_host_grants SET generation=generation+1 WHERE event_id=$1',[e.id]);}}),err=>err.status===401);
  const controller=new AbortController();await assert.rejects(()=>invoke(async(q,stage)=>{if(stage==='after'&&q.startsWith('SELECT a.*,e.code'))controller.abort();},controller.signal),err=>err.status===409);
  await assert.rejects(()=>invoke(async(q,stage)=>{if(stage==='after'&&q.startsWith('INSERT INTO manna_host_settings_access'))throw Error('Synthetic proof-transaction failure');}),/Synthetic proof-transaction failure/);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_settings_access'))[0].n,0);const attempts=await f.rows('SELECT purpose,guess_counted FROM manna_host_pin_attempts ORDER BY id');assert.equal(attempts.length,3);assert(attempts.every(a=>a.purpose==='settings'&&a.guess_counted===true));
  await unlock(f,h,e);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,3);assert.equal((await f.rows("SELECT count(*)::int n FROM manna_host_pin_attempts WHERE purpose='settings' AND NOT guess_counted"))[0].n,1);
 }finally{await f.close();}
});
