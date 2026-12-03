import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
import {hash,token} from '../src/security.ts';

const create=async(f,h)=>f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0042',name:'Synthetic legacy receipt',meetingMode:'table',conversationCapacity:6,testMode:true,testAcknowledged:true},h),201).event;
const legacy=async(f,e,raw)=>{await f.rows('UPDATE manna_host_access SET pin_hash=NULL,pin_salt=NULL,token_hash=$2 WHERE event_id=$1',[e.id,hash(raw)]);await f.rows('UPDATE manna_events SET host_pin_enabled=false WHERE id=$1',[e.id]);};
const snapshot=async f=>({access:await f.rows('SELECT * FROM manna_host_access ORDER BY event_id'),grants:await f.rows('SELECT * FROM manna_host_grants ORDER BY session_hash,event_id'),proofs:await f.rows('SELECT * FROM manna_host_settings_access ORDER BY session_hash,event_id'),requests:await f.rows('SELECT * FROM manna_host_requests ORDER BY session_hash,request_id'),sessions:await f.rows('SELECT * FROM manna_host_sessions ORDER BY token_hash'),organizers:await f.rows('SELECT * FROM manna_sessions ORDER BY token_hash'),invites:await f.rows('SELECT * FROM manna_invites ORDER BY token_hash')});

test('lost legacy rotation response can replay only its exact completed current receipt without a fresh proof',async()=>{
 const f=await harness();try{
  const owner=await f.host(),a=await create(f,owner),b=await create(f,owner),rawA=token(),rawB=token();await legacy(f,a,rawA);await legacy(f,b,rawB);
  const h=await f.request('/api/host/access','POST',{eventId:a.id,token:rawA},owner);f.expect(h);
  const route='/api/host/events/'+a.id+'/access/rotate',body={requestId:crypto.randomUUID(),confirm:true};
  const first=f.expect(await f.request(route,'POST',body,h,{'X-Host-Settings':h.body.settingsAccessToken}));assert.equal(first.reused,false);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_host_settings_access'))[0].n,0);
  const before=await snapshot(f),replay=f.expect(await f.request(route,'POST',body,h));assert.equal(replay.reused,true);assert.equal(replay.recoveryCode,first.recoveryCode);assert.equal(replay.manageUrl,first.manageUrl);assert.equal(replay.accessExpiresAt,first.accessExpiresAt);assert.equal(replay.csrf,first.csrf);assert.deepEqual(await snapshot(f),before);
  assert.equal((await f.request(route,'POST',{...body,extra:'changed'},h)).status,409);
  assert.equal((await f.request(route,'POST',{...body,requestId:crypto.randomUUID()},h)).status,403);
  assert.equal((await f.request('/api/host/events/'+b.id+'/access/rotate','POST',body,h)).status,409);
  assert.equal((await f.request(route,'POST',body,{...h,csrf:'wrong'})).status,403);assert.equal((await f.request(route,'POST',body,h,{Origin:'https://foreign.test'})).status,403);
  assert.deepEqual(await snapshot(f),before);
  // A synthetic later credential change with the same browser/grant still makes
  // the old receipt unusable; current credential equality is independently checked.
  await f.rows('UPDATE manna_host_access SET token_hash=$2 WHERE event_id=$1',[a.id,hash(token())]);
  const changed=await snapshot(f);assert.equal((await f.request(route,'POST',body,h)).status,409);assert.deepEqual(await snapshot(f),changed);
 }finally{await f.close();}
});

test('receipt replay still needs its current browser grant and a new operation still needs fresh proof',async()=>{
 const f=await harness();try{
  const owner=await f.host(),e=await create(f,owner),raw=token();await legacy(f,e,raw);
  const h=await f.request('/api/host/access','POST',{eventId:e.id,token:raw},owner);f.expect(h);const route='/api/host/events/'+e.id+'/access/rotate',body={requestId:crypto.randomUUID(),confirm:true};
  const first=f.expect(await f.request(route,'POST',body,h,{'X-Host-Settings':h.body.settingsAccessToken}));
  const outsider=await f.host();assert.equal((await f.request(route,'POST',body,outsider)).status,403);
  const currentRaw=first.recoveryCode.split('.')[1],next=await f.request('/api/host/access','POST',{eventId:e.id,token:currentRaw},h);f.expect(next);
  const second=f.expect(await f.request(route,'POST',{requestId:crypto.randomUUID(),confirm:true},next,{'X-Host-Settings':next.body.settingsAccessToken}));assert.equal(second.reused,false);assert.notEqual(second.recoveryCode,first.recoveryCode);
  assert.equal((await f.request(route,'POST',body,next)).status,409);assert.equal((await f.request(route,'POST',body,h)).status,401);
  f.expect(await f.request('/api/host/events/'+e.id+'/logout','POST',{},next));assert.equal((await f.request(route,'POST',body,next)).status,403);
 }finally{await f.close();}
});
