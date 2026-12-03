import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
test('host topic suggestions are event scoped and optional intros never imply AI consent',async()=>{
 const f=await harness();try{
 const h=await f.host();const body={requestId:crypto.randomUUID(),managementPin:'0427',name:'Topic suggestions',meetingMode:'table',topicSeeds:['새로운 아이디어','일과 관심사','취업'],conversationCapacity:6,landmarks:[]};
 const e=f.expect(await f.request('/api/host/events','POST',body,h),201).event;
 assert.deepEqual(e.topicSeeds,body.topicSeeds);
 const p=await f.join(e,1,{intro:''});
 const own=f.expect(await f.act(p,'moderator/introduction-consent'));
 assert.equal(own.consent,false);assert.deepEqual(own.topics,[]);
 assert.equal((await f.request('/api/host/events','POST',{...body,requestId:crypto.randomUUID(),topicSeeds:Array(7).fill('주제')},h)).status,400);
 assert.equal((await f.request('/api/host/events','POST',{...body,requestId:crypto.randomUUID(),topicSeeds:['x'.repeat(61)]},h)).status,400);
 assert.equal((await f.request('/api/host/events','POST',{...body,requestId:crypto.randomUUID(),topicSeeds:['㍿'.repeat(20),'AI','창업']},h)).status,400);
 const other=await f.create(h,{name:'Another event'});assert.notDeepEqual(other.topicSeeds,e.topicSeeds);
 const roaming=await f.join(other,2,{intro:''});assert.equal(roaming.status,201);
 const grant=f.expect(await f.act(roaming,'moderator/introduction-consent',{consent:true,topics:['직접 고른 주제','창업','취업'],includeIntroduction:false}));
 assert.equal(grant.consent,true);assert.equal(grant.includeIntroduction,false);
 const rows=await f.rows('SELECT approved_intro,selected_topics FROM manna_moderator_intro_consents WHERE event_id=$1 AND participant_id=$2',[other.id,roaming.id]);
 assert.equal(rows[0].approved_intro,'');assert.deepEqual(rows[0].selected_topics,['직접 고른 주제','창업','취업']);
 assert.equal(f.metrics.providerCalls,0);
 }finally{await f.close();}
});
test('topic grants require three to six normalized distinct topics and preserve all selected topics within the source cap',async()=>{
 const f=await harness();try{
 const h=await f.host(),e=await f.create(h),p=await f.join(e,9,{intro:''}),route='moderator/introduction-consent';
 for(const topics of [[],['AI'],['AI','창업'],['AI','ＡＩ','취업'],['AI','ai','창업'],['a','b','c','d','e','f','g'],Array.from({length:6},(_,i)=>String(i)+'x'.repeat(59))])assert.equal((await f.act(p,route,{consent:true,topics,includeIntroduction:false})).status,400);
 const topics=['AI','창업','취업','런닝','독서','여행'];f.expect(await f.act(p,route,{consent:true,topics,includeIntroduction:false}));assert.deepEqual(f.expect(await f.act(p,route)).topics,topics);
 const {moderatorAgendaInputs}=await import('../src/moderator-agenda.ts');const sql=async(parts,...values)=>(await f.pg.query(parts.reduce((s,t,i)=>s+(i?'$'+i:'')+t,''),values)).rows;const [event]=await f.rows('SELECT * FROM manna_events WHERE id=$1',[e.id]);const input=await moderatorAgendaInputs(sql,event);assert.equal(input.topics.length,1);for(const topic of topics)assert.ok(input.topics[0].includes(topic));assert.ok(input.topics[0].length<=300);assert.equal(f.metrics.providerCalls,0);
 }finally{await f.close();}
});
