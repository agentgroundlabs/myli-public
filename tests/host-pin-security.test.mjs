import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
import {hash,token} from '../src/security.ts';
import {hostPinPayloadHash,hostPayloadHash,hostSchema} from '../src/host-access.ts';
import {managementPin,makeManagementPin,verifyManagementPin,reservePinAttempt,HOST_PIN_LIMITS} from '../src/host-pin.ts';

const createBody=(managementPin='0042',patch={})=>({requestId:crypto.randomUUID(),managementPin,name:'Synthetic PIN event',meetingMode:'table',conversationCapacity:6,testMode:true,testAcknowledged:true,...patch});
const create=async(f,h,pin='0042')=>f.expect(await f.request('/api/host/events','POST',createBody(pin),h),201).event;
const recover=(f,h,e,pin,headers={})=>f.request('/api/host/pin-access','POST',{eventCode:e.code,managementPin:pin},h,headers);
const unlock=async(f,h,e,pin)=>({'X-Host-Settings':f.expect(await f.request('/api/host/events/'+e.id+'/settings-access','POST',{managementPin:pin},h)).settingsAccessToken});
const adapt=db=>{const sql=async(parts,...values)=>(await db.query(parts.reduce((s,p,i)=>s+(i?'$'+i:'')+p,''),values)).rows;sql.begin=cb=>db.transaction(tx=>cb(adapt(tx)));return sql;};
const keys=(event='event',ip='unknown',session='browser')=>[hash('manna-pin-event\0'+event),hash('manna-pin-ip\0'+ip),hash('manna-pin-browser\0'+session)];

test('PIN validation, salted scrypt, and keyed idempotency preserve leading zeros',async()=>{
 for(const value of [undefined,null,42,1234,'42','00420',' 0042','0042 ','\n0042','００４２','٠٠٤٢','00a2',{},['0042']])assert.throws(()=>managementPin(value),e=>e.status===400);
 assert.equal(managementPin('0042'),'0042');assert.equal(managementPin('0000'),'0000');
 const a=await makeManagementPin('0042'),b=await makeManagementPin('0042');assert.notEqual(a.salt,b.salt);assert.notEqual(a.hash,b.hash);assert.match(a.salt,/^[0-9a-f]{32}$/);assert.match(a.hash,/^scrypt-v1\$[0-9a-f]{64}$/);
 assert.equal(await verifyManagementPin('0042',{pin_salt:a.salt,pin_hash:a.hash}),true);assert.equal(await verifyManagementPin('0043',{pin_salt:a.salt,pin_hash:a.hash}),false);assert.equal(await verifyManagementPin('0042',null),false);
 const body=createBody(),raw=token();assert.notEqual(hostPinPayloadHash(body,raw),hostPayloadHash(body));assert.notEqual(hostPinPayloadHash(body,raw),hostPinPayloadHash(body,token()));assert.notEqual(hostPinPayloadHash(body,raw),hostPinPayloadHash({...body,managementPin:'0043'},raw));assert.equal(hostPinPayloadHash(body,raw),hostPinPayloadHash({...body,requestId:crypto.randomUUID()},raw));
});

test('create requires a PIN, persists only scrypt and keyed digests, and has exact idempotency',async()=>{
 const f=await harness();try{
  const host=await f.host(),body=createBody();
  for(const pin of [undefined,42,'１２３４'])assert.equal((await f.request('/api/host/events','POST',{...body,managementPin:pin},host)).status,400);
  const created=f.expect(await f.request('/api/host/events','POST',body,host),201);assert.equal(created.accessMode,'pin');assert.equal(created.event.accessMode,'pin');assert.equal(created.reused,false);
  for(const field of ['managementPin','pin_hash','pin_salt','manageUrl','recoveryCode','token'])assert.equal(field in created,false);
  const again=f.expect(await f.request('/api/host/events','POST',body,host));assert.equal(again.reused,true);assert.equal(again.event.id,created.event.id);
  assert.equal((await f.request('/api/host/events','POST',{...body,managementPin:'0043'},host)).status,409);
  const [access]=await f.rows('SELECT * FROM manna_host_access WHERE event_id=$1',[created.event.id]),[request]=await f.rows('SELECT * FROM manna_host_requests WHERE event_id=$1',[created.event.id]),[event]=await f.rows('SELECT * FROM manna_events WHERE id=$1',[created.event.id]);
  assert.equal(event.host_pin_enabled,true);assert.equal(await verifyManagementPin('0042',access),true);assert.equal(request.payload_hash,hostPinPayloadHash(body,host.cookie.split('=')[1]));assert.notEqual(request.payload_hash,hostPayloadHash(body));assert.equal(request.credential_hash,access.token_hash);
  for(const row of [access,request,event])assert(!Object.values(row).includes('0042'));
  const expires=+new Date(access.expires_at)-Date.now();assert(expires>29.99*86400000&&expires<=30*86400000);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_events'))[0].n,1);
 }finally{await f.close();}
});

test('PIN recovery is event-scoped, requires same-origin CSRF, rotates authority, and retains other grants',async()=>{
 const f=await harness();try{
  const owner=await f.host(),other=await f.host(),a=await create(f,owner,'0042'),b=await create(f,owner,'7316'),c=await create(f,other,'9620');
  const [before]=await f.rows('SELECT * FROM manna_host_sessions WHERE token_hash=$1',[hash(other.cookie.split('=')[1])]);
  assert.equal((await recover(f,undefined,a,'0042')).status,401);assert.equal((await recover(f,{...other,csrf:'wrong'},a,'0042')).status,403);assert.equal((await recover(f,other,a,'0042',{Origin:'https://foreign.test'})).status,403);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,0);
  const wrong=await recover(f,other,a,'7316'),unknown=await recover(f,other,{code:'unknown-event'},'0042');assert.equal(wrong.status,401);assert.equal(unknown.status,401);assert.deepEqual(wrong.body,unknown.body);
  const [accessBefore]=await f.rows('SELECT expires_at FROM manna_host_access WHERE event_id=$1',[a.id]);
  const recovered=await recover(f,other,a,'0042');f.expect(recovered);assert.notEqual(recovered.cookie,other.cookie);assert.notEqual(recovered.csrf,other.csrf);assert.equal(recovered.body.accessMode,'pin');
  assert.equal((await f.request('/api/host/session','GET',undefined,other)).status,401);
  const session=f.expect(await f.request('/api/host/session','GET',undefined,recovered));assert.deepEqual(new Set(session.events.map(e=>e.id)),new Set([a.id,c.id]));assert(session.events.every(e=>e.accessMode==='pin'));
  assert.equal((await f.request('/api/host/events/'+b.id,'GET',undefined,recovered)).status,403);
  const [next]=await f.rows('SELECT * FROM manna_host_sessions WHERE token_hash=$1',[hash(recovered.cookie.split('=')[1])]);assert.equal(next.pin_rate_key,before.pin_rate_key);assert.equal(next.host_bootstrap,false);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_requests WHERE session_hash=$1',[next.token_hash]))[0].n,1);
  assert.equal(+new Date((await f.rows('SELECT expires_at FROM manna_host_access WHERE event_id=$1',[a.id]))[0].expires_at),+new Date(accessBefore.expires_at));
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,3);
  assert.equal((await f.request('/api/host/events/'+a.id+'/access/rotate','POST',{requestId:crypto.randomUUID(),confirm:true},recovered)).status,409);
 }finally{await f.close();}
});

test('failed attempts survive rollback; success never resets quotas; other events remain usable',async()=>{
 const f=await harness();try{
  const owner=await f.host(),browser=await f.host(),a=await create(f,owner),b=await create(f,owner,'1200');
  for(let i=0;i<4;i++)assert.equal((await recover(f,browser,a,'9999')).status,401);
  const recovered=await recover(f,browser,a,'0042');f.expect(recovered);
  const blocked=await recover(f,recovered,a,'0042');assert.equal(blocked.status,429);assert(Number(blocked.headers.get('retry-after'))>0);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,5);
  const fresh=await f.host();assert.equal((await recover(f,fresh,a,'0042',{'X-Real-IP':'192.0.2.2'})).status,429);
  f.expect(await recover(f,recovered,b,'1200'));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,6);
 }finally{await f.close();}
});

test('durable sliding hourly/daily quotas cover event, session, shared unknown IP, and global scopes',async()=>{
 const f=await harness();try{
  await f.host();const sql=adapt(f.pg);
  const seed=async({count,event='unrelated-event',ip='unrelated-ip',session='unrelated-session',age='2 hours'})=>{const k=keys(event,ip,session);await f.rows("INSERT INTO manna_host_pin_attempts(attempted_at,event_key,ip_key,session_key) SELECT now()-$1::interval,$2,$3,$4 FROM generate_series(1,$5::int)",[age,...k,count]);};
  const reject=()=>assert.rejects(()=>reservePinAttempt(sql,'target',null,'browser'),e=>e.status===429&&e.retryAfter>0);
  for(const scope of ['event','ip','session'])for(const period of ['hour','day']){
   await f.rows('DELETE FROM manna_host_pin_attempts');await seed({count:HOST_PIN_LIMITS[scope][period],...(scope==='event'?{event:'target'}:scope==='ip'?{ip:'unknown'}:scope==='session'?{session:'browser'}:{}),age:period==='hour'?'10 minutes':'2 hours'});await reject();
   assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,HOST_PIN_LIMITS[scope][period]);
  }
  await f.rows('DELETE FROM manna_host_pin_attempts');await seed({count:HOST_PIN_LIMITS.global.minute,age:'10 seconds'});await assert.rejects(()=>reservePinAttempt(sql,'target',null,'browser'),e=>e.status===429&&e.retryAfter>0&&e.retryAfter<=60);
  await f.rows("UPDATE manna_host_pin_attempts SET attempted_at=now()-interval '61 seconds'");await reservePinAttempt(sql,'target',null,'browser');
  await f.rows('DELETE FROM manna_host_pin_attempts');await seed({count:5,event:'target',age:'59 minutes'});await reject();
  await f.rows("UPDATE manna_host_pin_attempts SET attempted_at=now()-interval '61 minutes'");await reservePinAttempt(sql,'target',null,'browser');assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,6);
  await f.rows("UPDATE manna_host_pin_attempts SET attempted_at=now()-interval '25 hours'");await reservePinAttempt(sql,'target',null,'browser');assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,1);
 }finally{await f.close();}
});

test('concurrent quota reservations never over-admit and remain committed after caller errors',async()=>{
 const f=await harness();try{
  await f.host();const sql=adapt(f.pg),outcomes=await Promise.all(Array.from({length:20},(_,i)=>reservePinAttempt(sql,'one-event','192.0.2.'+i,'browser-'+i).then(()=>true,e=>{assert.equal(e.status,429);return false;})));
  assert.equal(outcomes.filter(Boolean).length,5);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,5);
  await f.rows('DELETE FROM manna_host_pin_attempts');await reservePinAttempt(sql,'one-event',null,'browser');await assert.rejects(()=>sql.begin(async tx=>{await tx`DELETE FROM manna_host_pin_attempts`;throw Error('synthetic later grant failure');}));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,1);
 }finally{await f.close();}
});

test('legacy capabilities and rotations survive additive migration; PIN events cannot exchange capabilities',async()=>{
 const f=await harness();try{
  const owner=await f.host(),browser=await f.host(),legacy=await create(f,owner),pin=await create(f,owner,'5512'),raw=token(),pinRaw=token();
  // Synthetic pre-migration legacy fixture: no live credential or user data.
  await f.rows('UPDATE manna_host_access SET pin_hash=NULL,pin_salt=NULL,token_hash=$2 WHERE event_id=$1',[legacy.id,hash(raw)]);await f.rows('UPDATE manna_events SET host_pin_enabled=false WHERE id=$1',[legacy.id]);
  const [before]=await f.rows('SELECT * FROM manna_host_access WHERE event_id=$1',[legacy.id]);await f.pg.exec(hostSchema);assert.deepEqual((await f.rows('SELECT * FROM manna_host_access WHERE event_id=$1',[legacy.id]))[0],before);
  assert.equal((await recover(f,browser,legacy,'0042')).status,401);
  const exchanged=await f.request('/api/host/access','POST',{eventId:legacy.id,token:raw},browser);f.expect(exchanged);assert.equal(exchanged.body.event.accessMode,'capability');assert.notEqual(exchanged.cookie,browser.cookie);
  const rotated=f.expect(await f.request('/api/host/events/'+legacy.id+'/access/rotate','POST',{requestId:crypto.randomUUID(),confirm:true},exchanged,{'X-Host-Settings':exchanged.body.settingsAccessToken}));assert.match(rotated.manageUrl,/#key=[A-Za-z0-9_-]{43}$/);assert.match(rotated.recoveryCode,new RegExp('^'+legacy.id+'\\.[A-Za-z0-9_-]{43}$'));
  await f.rows('UPDATE manna_host_access SET token_hash=$2 WHERE event_id=$1',[pin.id,hash(pinRaw)]);assert.equal((await f.request('/api/host/access','POST',{eventId:pin.id,token:pinRaw},exchanged)).status,401);
  assert.equal((await f.request('/api/host/events/'+legacy.id,'GET',undefined,owner)).status,403);
 }finally{await f.close();}
});

test('expired PIN access fails without extending expiry and repeated valid bootstrap avoids mint quotas',async()=>{
 const f=await harness();try{
  const owner=await f.host(),browser=await f.host(),e=await create(f,owner);await f.rows("UPDATE manna_host_access SET expires_at=now()-interval '1 second' WHERE event_id=$1",[e.id]);assert.equal((await recover(f,browser,e,'0042')).status,401);
  for(let i=0;i<12;i++)f.expect(await f.request('/api/host/session','POST',{},owner));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_sessions'))[0].n,2);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts'))[0].n,1);
 }finally{await f.close();}
});

test('concurrent creation retries make one event and equal PINs have separate stored salts',async()=>{
 const f=await harness();try{
  const owner=await f.host(),body=createBody(),responses=await Promise.all([f.request('/api/host/events','POST',body,owner),f.request('/api/host/events','POST',body,owner)]);
  assert.deepEqual(responses.map(r=>r.status).sort(),[200,201]);assert.equal(responses[0].body.event.id,responses[1].body.event.id);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_events'))[0].n,1);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_requests'))[0].n,1);
  const other=await create(f,owner,'0042'),access=await f.rows('SELECT pin_salt,pin_hash FROM manna_host_access ORDER BY event_id');assert.equal(access.length,2);assert.notEqual(access[0].pin_salt,access[1].pin_salt);assert.notEqual(access[0].pin_hash,access[1].pin_hash);assert.notEqual(other.id,responses[0].body.event.id);
 }finally{await f.close();}
});

test('authenticated PIN rotation revokes only other event grants and legacy organizers, with exact retry safety',async()=>{
 const f=await harness();try{
  const owner=await f.host(),foreign=await f.host(),first=await create(f,owner,'0042'),other=await create(f,foreign,'6721'),sameOwnerOther=await create(f,owner,'1300');
  const guest=await recover(f,foreign,first,'0042');f.expect(guest);
  const [before]=await f.rows('SELECT * FROM manna_host_access WHERE event_id=$1',[first.id]);
  const organizerHash=hash(token()),otherOrganizerHash=hash(token()),inviteHash=hash(token()),otherInviteHash=hash(token());
  await f.rows("INSERT INTO manna_sessions(token_hash,role,event_id,csrf,expires_at) VALUES($1,'organizer',$2,$3,now()+interval '1 hour'),($4,'organizer',$5,$6,now()+interval '1 hour')",[organizerHash,first.id,token(),otherOrganizerHash,other.id,token()]);
  await f.rows("INSERT INTO manna_invites(token_hash,event_id,expires_at) VALUES($1,$2,now()+interval '1 hour'),($3,$4,now()+interval '1 hour')",[inviteHash,first.id,otherInviteHash,other.id]);
  const path='/api/host/events/'+first.id+'/pin/rotate',body={managementPin:'0089',requestId:crypto.randomUUID(),confirm:true};
  assert.equal((await f.request(path,'POST',body)).status,401);assert.equal((await f.request(path,'POST',body,{...owner,csrf:'bad'})).status,403);assert.equal((await f.request(path,'POST',body,owner,{Origin:'https://foreign.test'})).status,403);
  const outsider=await f.host();assert.equal((await f.request(path,'POST',body,outsider)).status,403);
  for(const patch of [{confirm:false},{managementPin:89},{managementPin:'８８８８'}])assert.equal((await f.request(path,'POST',{...body,...patch},owner)).status,400);
  let settingsHeaders=await unlock(f,owner,first,'0042');const attemptsBefore=await f.rows('SELECT * FROM manna_host_pin_attempts ORDER BY id');
  const changedResponse=await f.request(path,'POST',body,owner,settingsHeaders),changed=f.expect(changedResponse);assert.equal(changedResponse.cookie,undefined);assert.equal(changed.accessMode,'pin');assert.equal(changed.event.id,first.id);assert.equal(changed.csrf,owner.csrf);assert.equal(changed.reused,false);for(const key of ['managementPin','recoveryCode','manageUrl','token'])assert.equal(key in changed,false);
  const [after]=await f.rows('SELECT * FROM manna_host_access WHERE event_id=$1',[first.id]);assert.equal(after.generation,before.generation+1);assert.notEqual(after.pin_salt,before.pin_salt);assert.notEqual(after.pin_hash,before.pin_hash);assert.notEqual(after.token_hash,before.token_hash);assert.equal(+new Date(after.expires_at),+new Date(before.expires_at));assert.equal(await verifyManagementPin('0042',after),false);assert.equal(await verifyManagementPin('0089',after),true);assert.deepEqual(await f.rows('SELECT * FROM manna_host_pin_attempts ORDER BY id'),attemptsBefore);
  const ownerList=f.expect(await f.request('/api/host/session','GET',undefined,owner));assert.deepEqual(new Set(ownerList.events.map(e=>e.id)),new Set([first.id,sameOwnerOther.id]));assert.equal((await f.request('/api/host/events/'+first.id,'GET',undefined,guest)).status,403);const guestList=f.expect(await f.request('/api/host/session','GET',undefined,guest));assert.deepEqual(guestList.events.map(e=>e.id),[other.id]);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_sessions WHERE token_hash=$1',[organizerHash]))[0].n,0);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_sessions WHERE token_hash=$1',[otherOrganizerHash]))[0].n,1);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_invites WHERE token_hash=$1',[inviteHash]))[0].n,0);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_invites WHERE token_hash=$1',[otherInviteHash]))[0].n,1);
  assert.equal((await f.request(path,'POST',body,owner,settingsHeaders)).status,403);settingsHeaders=await unlock(f,owner,first,'0089');const replay=f.expect(await f.request(path,'POST',body,owner,settingsHeaders));assert.equal(replay.reused,true);assert.equal((await f.rows('SELECT generation FROM manna_host_access WHERE event_id=$1',[first.id]))[0].generation,after.generation);assert.equal((await f.request(path,'POST',{...body,managementPin:'0090'},owner,settingsHeaders)).status,409);
  const [record]=await f.rows("SELECT * FROM manna_host_requests WHERE action='pin-rotate' AND event_id=$1",[first.id]);assert.equal(record.payload_hash,hostPinPayloadHash(body,owner.cookie.split('=')[1],'rotate:'+first.id));assert.notEqual(record.payload_hash,hostPayloadHash(body));assert(!Object.values(record).includes('0089'));
  assert.equal((await recover(f,outsider,first,'0042')).status,401);const newAccess=await recover(f,outsider,first,'0089');f.expect(newAccess);
  const body2={...body,requestId:crypto.randomUUID(),managementPin:'0910'};f.expect(await f.request(path,'POST',body2,owner,settingsHeaders));assert.equal((await f.request(path,'POST',body,owner,settingsHeaders)).status,403);assert.equal((await f.request('/api/host/events/'+first.id,'GET',undefined,newAccess)).status,403);
 }finally{await f.close();}
});

test('PIN rotation does not reset exhausted recovery budget or convert legacy access',async()=>{
 const f=await harness();try{
  const owner=await f.host(),browser=await f.host(),e=await create(f,owner),legacy=await create(f,owner,'5512');
  const settingsHeaders=await unlock(f,owner,e,'0042');for(let i=0;i<5;i++)assert.equal((await recover(f,browser,e,'9999')).status,401);
  f.expect(await f.request('/api/host/events/'+e.id+'/pin/rotate','POST',{managementPin:'0089',requestId:crypto.randomUUID(),confirm:true},owner,settingsHeaders));assert.equal((await recover(f,browser,e,'0089')).status,429);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_pin_attempts WHERE guess_counted'))[0].n,5);
  await f.rows('UPDATE manna_host_access SET pin_hash=NULL,pin_salt=NULL WHERE event_id=$1',[legacy.id]);await f.rows('UPDATE manna_events SET host_pin_enabled=false WHERE id=$1',[legacy.id]);assert.equal((await f.request('/api/host/events/'+legacy.id+'/pin/rotate','POST',{managementPin:'0089',requestId:crypto.randomUUID(),confirm:true},owner)).status,403);
 }finally{await f.close();}
});
