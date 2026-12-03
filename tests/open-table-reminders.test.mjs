import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
import {pushSchema} from '../src/push-schema.ts';
import {enqueueRoundReminders} from '../src/round-reminders.ts';
test('open table reminders reach ten consenting members beyond legacy six, dedupe and suppress departed members',async()=>{
 const f=await harness();try{
  await f.pg.exec(pushSchema);
  const h=await f.host(),e=f.expect(await f.request('/api/host/events','POST',{requestId:crypto.randomUUID(),managementPin:'0427',name:'Synthetic reminders',meetingMode:'table',landmarks:[]},h),201).event;
  await f.start(h,e);const people=[];
  for(let i=0;i<12;i++){const p=await f.join(e,i);people.push(p);f.expect(await f.act(p,'table/consent',{shareIntro:false,shareTopic:false,depth:'light',topic:''}));f.expect(await f.act(p,'table/join',{present:true,participationConsent:true}));}
  const now=new Date(),past=new Date(+now-120000),due=new Date(+now-1000),rid=crypto.randomUUID();
  await f.rows('UPDATE manna_table_participations SET joined_at=$2,participation_consent_at=$2 WHERE event_id=$1',[e.id,past]);
  await f.rows("INSERT INTO manna_moderator_rounds(id,event_id,number,question,duration_minutes,started_at,ends_at) VALUES($1,$2,1,'Synthetic question',15,$3,$4)",[rid,e.id,past,due]);
  for(const [i,p] of people.entries()){if(i<2)continue;const hash=i.toString(16).padStart(64,'0');await f.rows('INSERT INTO manna_round_reminder_preferences(event_id,participant_id,enabled,updated_at) VALUES($1,$2,true,$3)',[e.id,p.id,past]);await f.rows('INSERT INTO manna_push_endpoints(endpoint_hash,device_hash,endpoint,p256dh,auth,created_at) VALUES($1,$1,$2,$3,$3,$4)',[hash,'https://push.invalid/'+i,'synthetic',past]);await f.rows('INSERT INTO manna_push_subscriptions(id,event_id,participant_id,endpoint_hash,device_hash,created_at,updated_at,expires_at) VALUES($1,$2,$3,$4,$4,$5,$5,$6)',[crypto.randomUUID(),e.id,p.id,hash,past,new Date(+now+3600000)]);}
  const sql=async(parts,...values)=>f.rows(parts.reduce((s,p,i)=>s+(i?'$'+i:'')+p,''),values);
  const event=(await f.rows('SELECT * FROM manna_events WHERE id=$1',[e.id]))[0];
  assert.equal(await enqueueRoundReminders(sql,event,now),10);
  assert.equal(await enqueueRoundReminders(sql,event,now),0);
  assert.equal((await f.rows('SELECT count(*)::int n FROM manna_outbox WHERE event_id=$1 AND reminder_round_id=$2',[e.id,rid]))[0].n,10);
  await f.rows('DELETE FROM manna_outbox WHERE event_id=$1 AND reminder_round_id=$2',[e.id,rid]);
  await f.rows('UPDATE manna_table_participations SET left_at=$3 WHERE event_id=$1 AND participant_id=$2',[e.id,people[11].id,now]);
  assert.equal(await enqueueRoundReminders(sql,event,now),9);
  assert.equal(await enqueueRoundReminders(sql,{...event,status:'paused'},now),0);
 }finally{await f.close();}
});
