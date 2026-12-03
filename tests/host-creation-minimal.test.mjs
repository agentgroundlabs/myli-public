import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
test('new host creation uses required title, optional estimate and retained actual capacity',async()=>{
 const f=await harness();try{
  const h=await f.host(),base={requestId:crypto.randomUUID(),managementPin:'0427',name:'저녁 모임',meetingMode:'table',conversationCapacity:6,landmarks:[]};
  const one=f.expect(await f.request('/api/host/events','POST',base,h),201).event;
  assert.equal(one.spaceSafety,'unverified');assert.equal((await f.rows('SELECT safety_confirmed_at FROM manna_events WHERE id=$1',[one.id]))[0].safety_confirmed_at,null);await f.start(h,one);assert.equal(one.name,'저녁 모임');assert.equal(one.conversationCapacity,6);assert.equal(one.accessMode,'pin');assert.deepEqual(one.landmarks,[]);
  for(const name of ['', '   '])assert.equal((await f.request('/api/host/events','POST',{...base,name,requestId:crypto.randomUUID()},h)).status,400);
  assert.equal((await f.request('/api/host/events','POST',{...base,conversationCapacity:7,requestId:crypto.randomUUID()},h)).status,400);
  const multi={...base,requestId:crypto.randomUUID(),meetingMode:'roaming',conversationCapacity:12,landmarks:['구름','복숭아'].map(name=>({name,description:'호스트가 안내하는 테이블',kind:'conversation',capacity:6,accessible:false}))};
  const two=f.expect(await f.request('/api/host/events','POST',multi,h),201).event;
  const settingsGrant=f.expect(await f.request('/api/host/events/'+two.id+'/settings-access','POST',{managementPin:base.managementPin},h));const settingsHeader={'X-Host-Settings':settingsGrant.settingsAccessToken};
  assert.equal(two.spaceSafety,'unverified');assert.ok(two.landmarks.every(p=>p.capacity===6&&p.accessible===false&&p.kind==='conversation'));assert.equal((await f.request('/api/host/events/'+two.id+'/settings','POST',{landmarks:[multi.landmarks[0],multi.landmarks[0]],conversationCapacity:12},h,settingsHeader)).status,400);await f.rows('UPDATE manna_events SET safety_confirmed_at=now() WHERE id=$1',[two.id]);const edited=f.expect(await f.request('/api/host/events/'+two.id+'/settings','POST',{landmarks:multi.landmarks,conversationCapacity:12},h,settingsHeader));assert.equal(edited.event.spaceSafety,'unverified');await f.start(h,two);const legacyClaim=f.expect(await f.request('/api/host/events','POST',{...base,safetyConfirmed:true,requestId:crypto.randomUUID()},h),201).event;assert.equal(legacyClaim.spaceSafety,'unverified');assert.equal((await f.request('/api/host/events','POST',{...base,testMode:true,requestId:crypto.randomUUID()},await f.host())).status,400);assert.equal(two.name,base.name);assert.equal(two.conversationCapacity,12);assert.deepEqual(two.landmarks.map(x=>x.name),['구름','복숭아']);
 }finally{await f.close();}
});
test('host chooser session lists only current valid event grants and never leaks on missing authentication',async()=>{
 const f=await harness();try{
  const a=await f.host(),b=await f.host();
  const event=f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0427',name:'Private host chooser entry',meetingMode:'table',conversationCapacity:6,landmarks:[]},a),201).event;
  const own=f.expect(await f.request('/api/host/session','GET',undefined,a));assert.deepEqual(own.events.map(e=>e.id),[event.id]);
  const other=f.expect(await f.request('/api/host/session','GET',undefined,b));assert.deepEqual(other.events,[]);
  const none=await f.request('/api/host/session');assert.equal(none.status,401);assert.ok(!JSON.stringify(none.body).includes(event.name));assert.ok(!JSON.stringify(none.body).includes(event.code));
  await f.rows('UPDATE manna_host_access SET generation=generation+1 WHERE event_id=$1',[event.id]);
  assert.deepEqual(f.expect(await f.request('/api/host/session','GET',undefined,a)).events,[]);
 }finally{await f.close();}
});
