import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
test('automatic scheduler starts and advances one durable table round, preserves pause/expiry and never joins people',async()=>{
 const secret='synthetic-job-secret-for-local-tests';
 const f=await harness({runtimeEnv:{JOB_SECRET:secret}});try{
  const h=await f.host();const e=f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0427',name:'Automatic local table',meetingMode:'table',conversationCapacity:6,landmarks:[]},h),201).event;
  const pump=()=>f.request('/api/jobs/pump','POST',{},null,{Authorization:'Bearer '+secret});
  const count=async()=>Number((await f.rows('SELECT count(*)::int n FROM manna_moderator_rounds WHERE event_id=$1',[e.id]))[0].n);
  await f.start(h,e);const deadline=(await f.rows('SELECT ends_at,moderator_ai_revision FROM manna_events WHERE id=$1',[e.id]))[0];await f.start(h,e);assert.deepEqual((await f.rows('SELECT ends_at,moderator_ai_revision FROM manna_events WHERE id=$1',[e.id]))[0],deadline);
  f.expect(await pump());assert.equal(await count(),0);
  const people=[await f.join(e,1),await f.join(e,2)];
  for(const p of people){f.expect(await f.act(p,'table/consent',{shareIntro:false,shareTopic:false,depth:'light',topic:''}));f.expect(await f.act(p,'table/join',{present:true,participationConsent:true}));}
  f.expect(await pump());assert.equal(await count(),1);
  const first=(await f.rows('SELECT * FROM manna_moderator_rounds WHERE event_id=$1',[e.id]))[0];assert.equal(first.question_source,'template');assert.equal(first.duration_minutes,15);
  f.expect(await pump());assert.equal(await count(),1);
  await f.rows('UPDATE manna_events SET moderator_auto_enabled=false WHERE id=$1',[e.id]);f.expect(await pump());assert.equal((await f.rows('SELECT moderator_auto_enabled FROM manna_events WHERE id=$1',[e.id]))[0].moderator_auto_enabled,false);
  f.expect(await f.request('/api/host/events/'+e.id+'/pause','POST',{},h));const paused=(await f.rows('SELECT paused_at,remaining_ms FROM manna_moderator_rounds WHERE id=$1',[first.id]))[0];assert.ok(paused.paused_at);f.expect(await pump());assert.equal(await count(),1);
  f.expect(await f.request('/api/host/events/'+e.id+'/resume','POST',{},h));f.expect(await f.request('/api/host/events/'+e.id+'/resume','POST',{},h));assert.equal(await count(),1);assert.equal((await f.rows('SELECT moderator_auto_enabled FROM manna_events WHERE id=$1',[e.id]))[0].moderator_auto_enabled,true);const resumed=(await f.rows('SELECT * FROM manna_moderator_rounds WHERE id=$1',[first.id]))[0];assert.equal(resumed.id,first.id);assert.ok(+new Date(resumed.ends_at)-Date.now()<=Number(paused.remaining_ms)+1000);
  await f.rows("UPDATE manna_moderator_rounds SET started_at=now()-interval '16 minutes',ends_at=now()-interval '1 second' WHERE id=$1",[first.id]);
  const both=await Promise.all([pump(),pump()]);both.forEach(x=>f.expect(x));assert.equal(await count(),2);
  assert.equal(Number((await f.rows('SELECT count(*)::int n FROM manna_table_participations WHERE event_id=$1 AND left_at IS NULL',[e.id]))[0].n),2);
  f.expect(await f.act(people[0],'table/leave',{}));await f.rows("UPDATE manna_moderator_rounds SET started_at=now()-interval '16 minutes',ends_at=now()-interval '1 second' WHERE event_id=$1 AND closed_at IS NULL",[e.id]);f.expect(await pump());assert.equal(await count(),2);
  f.expect(await f.request('/api/host/events/'+e.id+'/end','POST',{},h));f.expect(await f.request('/api/host/events/'+e.id+'/end','POST',{},h));f.expect(await pump());assert.equal(await count(),2);assert.equal((await f.request('/api/host/events/'+e.id+'/resume','POST',{},h)).status,409);
  assert.equal(f.metrics.providerCalls,0);
 }finally{await f.close();}
});
test('expired running event is terminal before automatic progression even with two active attendees',async()=>{
 const secret='synthetic-expiry-job-secret';const f=await harness({runtimeEnv:{JOB_SECRET:secret}});try{
  const h=await f.host();const e=f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0427',name:'Expiry boundary',meetingMode:'table',conversationCapacity:6,landmarks:[]},h),201).event;
  await f.start(h,e);for(let i=0;i<2;i++){const p=await f.join(e,i+20);f.expect(await f.act(p,'table/consent',{shareIntro:false,shareTopic:false,depth:'light',topic:''}));f.expect(await f.act(p,'table/join',{present:true,participationConsent:true}));}
  await f.rows("UPDATE manna_events SET starts_at=now()-interval '2 hours',ends_at=now()-interval '1 hour' WHERE id=$1",[e.id]);
  f.expect(await f.request('/api/jobs/pump','POST',{},null,{Authorization:'Bearer '+secret}));
  assert.equal((await f.rows('SELECT status FROM manna_events WHERE id=$1',[e.id]))[0].status,'ended');
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_moderator_rounds WHERE event_id=$1',[e.id]))[0].n,0);
  assert.equal((await f.request('/api/host/events/'+e.id+'/start','POST',{},h)).status,409);
  assert.equal(f.metrics.providerCalls,0);
 }finally{await f.close();}
});
