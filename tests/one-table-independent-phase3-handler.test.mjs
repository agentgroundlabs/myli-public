import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {harness,sha256} from './one-table-independent-phase2-harness.mjs';
const consent={groupConsent:true,hostConsent:true,aiConsent:true,eventAudienceConsent:true};

test('independent twelve-person two-table moderator handler journey',async()=>{
 const sent=[];const f=await harness({runtimeEnv:{MANNA_WEB_PUSH_ENABLED:'true'},providerMock:async(url,o)=>{assert.equal(url,'https://api.openai.com/v1/responses');const body=JSON.parse(o.body);sent.push(body);const topics=JSON.parse(body.input).approvedIntroductions;return {ok:true,json:async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({candidates:topics.slice(0,2).map((_,i)=>({question:i?'최근 흥미를 느낀 기술은 무엇인가요?':'새로 시도해 보고 싶은 취미는 무엇인가요?',sourceIndexes:[i]}))})}]}]})};}});
 const out=new URL('../evaluation/one-table-independent/phase3/',import.meta.url);await fs.mkdir(out,{recursive:true});const result={startedAt:new Date().toISOString(),artifact:f.artifact,scenarios:[],scope:'Twelve synthetic browser-cookie participants through exact handler and original-schema PGlite; no native concurrency or physical attendance proof.'};
 const check=async(name,fn)=>{await fn();result.scenarios.push({name,pass:true});console.log('PASS '+name);};
 try{
  result.sourceHashes={};for(const name of ['server.ts','ui.ts','networking.ts','moderator-agenda.ts','moderator-rounds.ts','round-reminders.ts','chat.ts'])result.sourceHashes[name]=sha256(await fs.readFile(new URL('../src/'+name,import.meta.url)));
  const host=await f.host(),foreign=await f.host(),e=await f.create(host,{name:'Independent two-table mixer',size:12,capacity:12,landmarks:[{name:'Accessible table A',description:'synthetic A',kind:'conversation',capacity:6,accessible:true},{name:'Table B',description:'synthetic B',kind:'conversation',capacity:6,accessible:false}]}),p=[],path='/api/host/events/'+e.id;
  for(let i=0;i<12;i++){p.push(await f.join(e,i,{intro:i===0?'새로운 취미':i===6?'새로운 기술':'UNAPPROVED PUBLIC '+i,...(i===0?{accessNeeds:'step_free'}:{})}));await f.boundary(p[i],6);}
  const state=i=>f.act(p[i],'state').then(f.expect),mod=i=>f.act(p[i],'moderator').then(f.expect),make=async(offset,id)=>f.expect(await f.act(p[offset],'introductions',{targetIds:p.slice(offset+1,offset+6).map(x=>x.id),requestId:id}),201).introduction;
  const ready=async(from,to,item)=>{for(let i=from;i<to;i++)f.expect(await f.act(p[i],'ready',{ready:true,selectionMode:'browse',preference:'group',topicItemId:item}));};
  let topics,A,B;
  await check('twelve registrations and approved topic grants do not create readiness, accepted groups, arrival or rounds',async()=>{
   assert.equal((await f.rows('SELECT count(*)::int n FROM manna_participants'))[0].n,12);
   assert.equal((await f.act(p[0],'moderator/topic-proposal',{...consent,eventAudienceConsent:false,topic:'취미'})).status,400);
   f.expect(await f.act(p[0],'moderator/introduction-consent',{consent:true,topics:['취미','경험','관심사'],includeIntroduction:true,expectedIntroduction:'새로운 취미'}));f.expect(await f.act(p[6],'moderator/introduction-consent',{consent:true,topics:['취미','경험','관심사'],includeIntroduction:true,expectedIntroduction:'새로운 기술'}));
   assert.equal((await state(0)).readiness.ready,false);for(const table of ['manna_introductions','manna_introduction_members','manna_moderator_rounds'])assert.equal((await f.rows('SELECT count(*)::int n FROM '+table))[0].n,0);
   assert.equal((await mod(11)).ownTopic,null);assert.deepEqual((await mod(11)).topics,[]);
  });
  await check('host publishes reviewed questions for every participant; private coach content and contributors are absent',async()=>{
   assert.equal(f.expect(await f.act(p[2],'host-chat')).available,false);
   Object.assign(process.env,{MANNA_AI_ENABLED:'true',OPENAI_API_KEY:'synthetic-not-a-credential',MANNA_AI_EVENT_ALLOWLIST:e.id});
   assert.equal((await f.request(path+'/agenda','GET',undefined,foreign)).status,403);
   const draft=f.expect(await f.request(path+'/agenda','POST',{consent:true,requestId:'independent-three-agenda-1'},host));assert.equal(draft.available,true);assert.deepEqual((await mod(11)).topics,[]);
   f.expect(await f.request(path+'/agenda/approve','POST',{agendaId:draft.agendaId,approved:true},host));topics=(await mod(11)).topics;assert.equal(topics.length,2);assert(topics.every(t=>Object.keys(t).sort().join(',')==='agendaId,id,question'));
   for(const body of sent){assert(!JSON.stringify(body).includes('UNAPPROVED PUBLIC'));assert(!JSON.stringify(body).includes('Synthetic'));assert.equal(body.store,false);}
   await f.start(host,e);await ready(0,6,topics[0].id);await ready(6,12,topics[1].id);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_introductions'))[0].n,0);
   assert.equal((await f.act(p[0],'push/round-reminders',{enabled:true})).status,409);
  });
  await check('matching keeps topics, boundary depth, durable block, capacity and accessibility hard constraints',async()=>{
   const propose=ids=>f.act(p[0],'introductions',{targetIds:ids,requestId:crypto.randomUUID()});
   const mixed=f.expect(await propose(p.slice(1,5).concat(p[6]).map(x=>x.id)),200);assert(!mixed.introduction);assert(mixed.noMatch);
   f.expect(await f.act(p[1],'boundaries',{expectedRevision:1,depth:'deep'}));const depth=f.expect(await propose(p.slice(1,6).map(x=>x.id)),200);assert(!depth.introduction);f.expect(await f.act(p[1],'boundaries',{expectedRevision:2,depth:'light'}));
   // Isolated SQL fault fixtures never touch a live event or user record.
   await f.rows('INSERT INTO manna_participant_blocks(event_id,author_id,recipient_id) VALUES($1,$2,$3)',[e.id,p[0].id,p[1].id]);assert.equal((await propose(p.slice(1,6).map(x=>x.id))).status,409);await f.rows('DELETE FROM manna_participant_blocks WHERE event_id=$1',[e.id]);
   const [original]=await f.rows('SELECT landmarks,conversation_capacity FROM manna_events WHERE id=$1',[e.id]);
   await f.rows('UPDATE manna_events SET conversation_capacity=5 WHERE id=$1',[e.id]);assert(!(f.expect(await propose(p.slice(1,6).map(x=>x.id)),200)).introduction);
   await f.rows('UPDATE manna_events SET conversation_capacity=$2,landmarks=$3::jsonb WHERE id=$1',[e.id,original.conversation_capacity,JSON.stringify(original.landmarks.map(x=>({...x,accessible:false})))]);assert(!(f.expect(await propose(p.slice(1,6).map(x=>x.id)),200)).introduction);
   await f.rows('UPDATE manna_events SET landmarks=$2::jsonb WHERE id=$1',[e.id,JSON.stringify(original.landmarks)]);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_engagements'))[0].n,0);
  });
  await check('unanimous acceptance reserves separate tables; pending withdrawal cancels offers while confirmed snapshot survives',async()=>{
   A=await make(0,'independent-A');B=await make(6,'independent-B');assert.equal(A.landmark,null);assert.equal(A.sharedCode,null);assert.equal(A.round,null);assert.equal(A.members.filter(x=>x.accepted).length,1);assert(A.members.every(x=>!x.arrived));
   assert.equal((await f.act(p[0],`introductions/${B.id}/accept`,{})).status,404);
   for(let i=1;i<5;i++){A=f.expect(await f.act(p[i],`introductions/${A.id}/accept`,{})).introduction;assert.equal(A.status,'pending');assert.equal(A.landmark,null);}
   const accepted=await Promise.all([f.act(p[5],`introductions/${A.id}/accept`,{}),f.act(p[5],`introductions/${A.id}/accept`,{})]);assert(accepted.every(x=>x.status===200));A=accepted[0].body.introduction;assert.equal(A.status,'confirmed');assert.equal(A.landmark.name,'Accessible table A');assert.equal(A.round,null);
   const firstQuestion=A.moderatorTopic.question;f.expect(await f.act(p[6],'moderator/introduction-consent',{consent:false}));assert.equal((await f.rows('SELECT status FROM manna_introductions WHERE id=$1',[B.id]))[0].status,'cancelled');assert.equal((await f.act(p[7],`introductions/${B.id}/accept`,{})).status,409);assert.equal((await state(0)).introduction.moderatorTopic.question,firstQuestion);
   f.expect(await f.act(p[6],'moderator/introduction-consent',{consent:true,topics:['취미','경험','관심사'],includeIntroduction:true,expectedIntroduction:'새로운 기술'}));const draft=f.expect(await f.request(path+'/agenda','POST',{consent:true,requestId:'independent-three-agenda-2'},host));f.expect(await f.request(path+'/agenda/approve','POST',{agendaId:draft.agendaId,approved:true},host));topics=(await mod(11)).topics;assert.equal(topics.length,2);await ready(6,12,topics[1].id);B=await make(6,'independent-B-reconsented');for(let i=7;i<12;i++)B=f.expect(await f.act(p[i],`introductions/${B.id}/accept`,{})).introduction;
   assert.equal(B.status,'confirmed');assert.equal(B.landmark.name,'Table B');assert.notEqual(A.sharedCode,B.sharedCode);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_engagements'))[0].n,12);
   assert.equal((await f.act(p[0],'introductions',{targetIds:p.slice(1,6).map(x=>x.id),requestId:'busy-new-offer'})).status,409);
  });
  await check('all six explicit arrivals create one clipped round per group; concurrent retries cannot start another',async()=>{
   await f.rows("UPDATE manna_introductions SET soft_ends_at=now()+interval '12 minutes' WHERE id=$1",[A.id]);
   for(const [offset,q] of [[0,A],[6,B]]){for(let i=offset;i<offset+5;i++){const x=f.expect(await f.act(p[i],`introductions/${q.id}/arrive`,{arrived:true})).introduction;assert.equal(x.round,null);}const arrivals=await Promise.all([f.act(p[offset+5],`introductions/${q.id}/arrive`,{arrived:true}),f.act(p[offset+5],`introductions/${q.id}/arrive`,{arrived:true})]);assert(arrivals.every(x=>x.status===200));q.round=arrivals[0].body.introduction.round;assert.equal(q.round.durationMinutes,15);assert.equal(q.round.question.text,q.moderatorTopic.question);}
   assert.notEqual(A.round.id,B.round.id);assert(+new Date(A.round.endsAt)-+new Date(A.round.startedAt)<13*60000);const [row]=await f.rows('SELECT soft_ends_at FROM manna_introductions WHERE id=$1',[A.id]);assert.equal(+new Date(A.round.endsAt),+new Date(row.soft_ends_at));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_moderator_rounds'))[0].n,2);
   assert.equal((await mod(0)).round.id,A.round.id);assert.equal((await mod(6)).round.id,B.round.id);for(const [from,to] of [[0,6],[6,12]])for(let i=from;i<to;i++)assert.deepEqual(new Set((await state(i)).introduction.members.map(x=>x.id)),new Set(p.slice(from,to).map(x=>x.id)));
  });
  await check('private check-ins cannot access another group or signal consensus; leave affects only its own current group',async()=>{
   assert.equal((await f.act(p[0],'moderator/round-checkin',{roundId:B.round.id,choice:'pause',aggregateConsent:false})).status,409);assert.equal((await f.act(p[0],'moderator/round-checkin',{roundId:A.round.id,choice:'pause',aggregateConsent:true})).status,400);
   f.expect(await f.act(p[0],'moderator/round-checkin',{roundId:A.round.id,choice:'change_topic',aggregateConsent:false}));assert.equal((await mod(0)).checkin.choice,'change_topic');assert.equal((await mod(1)).checkin,null);assert.equal((await mod(6)).checkin,null);assert.equal((await mod(0)).round.id,A.round.id);
   f.expect(await f.act(p[0],'push/round-reminders',{enabled:true}));f.expect(await f.act(p[6],'push/round-reminders',{enabled:true}));f.expect(await f.act(p[0],'moderator/round-checkin',{roundId:A.round.id,choice:'leave',aggregateConsent:false}));
   assert.equal((await mod(0)).round,null);assert.equal(f.expect(await f.act(p[0],'push/round-reminders')).roundRemindersEnabled,false);assert.equal(f.expect(await f.act(p[6],'push/round-reminders')).roundRemindersEnabled,true);assert.equal((await mod(6)).round.id,B.round.id);assert.equal((await mod(6)).round.status,'running');
   assert((await state(1)).introduction.continuationRequired);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_engagements WHERE participant_id=$1',[p[0].id]))[0].n,0);
   f.expect(await f.act(p[0],`introductions/${A.id}/accept`,{}));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_engagements WHERE participant_id=$1',[p[0].id]))[0].n,0);assert.equal((await f.act(p[0],'moderator/round-checkin',{roundId:A.round.id,choice:'continue',aggregateConsent:false})).status,409);
  });
  await check('arrival undo, event pause and end cannot restart, extend or cross over group sessions',async()=>{
   const before=+new Date(B.round.endsAt);f.expect(await f.request(path+'/pause','POST',{},host));assert.equal((await mod(6)).round.status,'paused');f.expect(await f.request(path+'/resume','POST',{},host));assert.equal((await mod(6)).round.status,'running');const q=(await state(6)).introduction;assert(+new Date((await mod(6)).round.endsAt)<=+new Date(q.softEndsAt));
   f.expect(await f.act(p[6],`introductions/${B.id}/arrive`,{arrived:false}));assert.equal((await mod(6)).round,null);assert.equal((await mod(7)).round.status,'ended');f.expect(await f.act(p[6],`introductions/${B.id}/arrive`,{arrived:true}));assert.equal((await mod(6)).round.status,'ended');assert.equal((await f.rows('SELECT count(*)::int n FROM manna_moderator_rounds'))[0].n,2);
   f.expect(await f.request(path+'/end','POST',{},host));assert.equal((await mod(6)).round,null);assert.deepEqual((await mod(11)).topics,[]);assert.ok([409,423].includes((await f.act(p[6],'ready',{ready:true,selectionMode:'browse',preference:'group',topicItemId:topics[1].id})).status));assert.equal((await state(6)).readiness.ready,false);
   assert.equal(sent.length,2);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_participants'))[0].n,12);result.groupOutcomes=[{size:6,table:A.landmark.name,roundId:A.round.id,endedBy:'explicit member leave'},{size:6,table:B.landmark.name,roundId:B.round.id,endedBy:'explicit arrival undo'}];
  });
  result.pass=true;
 }catch(e){result.pass=false;result.failure={message:e.message,stack:e.stack};throw e;}
 finally{if(process.env.MANNA_EVAL_COMPILED){const page=await f.request('/host/new');await fs.writeFile(new URL('compiled-page.html',out),page.body);result.emittedHTMLSHA256=sha256(page.body);}result.completedAt=new Date().toISOString();result.metrics=f.metrics;result.realProviderCalls=0;await fs.writeFile(new URL(process.env.MANNA_EVAL_COMPILED?'handler-compiled-results.json':'handler-source-results.json',out),JSON.stringify(result,null,2)+'\n');await f.close();}
});
