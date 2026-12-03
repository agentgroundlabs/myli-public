import fs from 'node:fs';import assert from 'node:assert/strict';import {pathToFileURL} from 'node:url';import {createHash} from 'node:crypto';import {JSDOM,VirtualConsole} from 'jsdom';
const source=process.env.MANNA_UI_SOURCE||new URL('../src/ui.ts',import.meta.url).pathname;
const html=process.env.MANNA_HTML?fs.readFileSync(process.env.MANNA_HTML,'utf8'):(await import(pathToFileURL(source))).page();
const results=[],open=new Set(),pause=()=>new Promise(r=>setTimeout(r,8));
async function until(fn){for(let i=0;i<100;i++){if(fn())return;await pause();}throw Error('UI did not settle');}
const $=(d,s)=>{const e=d.window.document.querySelector(s);assert(e,'Missing '+s);return e;};
const edit=(d,s,value)=>{const e=$(d,s);e.value=value;e.dispatchEvent(new d.window.Event('input',{bubbles:true}));if(e.tagName==='SELECT')e.dispatchEvent(new d.window.Event('change',{bubbles:true}));};
async function boot(cfg={}){
 const calls=[],errors=[],intervals=[],event={id:'11111111-1111-4111-8111-111111111111',code:'TABLE',name:'Independent moderator',meetingMode:'roaming',lifecycle:cfg.lifecycle||'running',published:true,conversationCapacity:6,sessionMinutes:60,landmarks:[]};
 const person={id:'self',alias:'Alias self',intro:'MY PRIVATE INTRO',seek:'MY PRIVATE INTRO',offer:'',languages:['ko'],preference:'group'};
 const table={meetingMode:'roaming',eventStatus:event.lifecycle,question:cfg.question===null?null:{id:'q',text:'Approved common question',source:'template'},me:{configured:true,shareIntro:false,shareTopic:false,depth:'light',intro:person.intro,topic:'PRIVATE TOPIC',participating:cfg.active!==false,joinedAt:cfg.active===false?null:'2026-10-18T02:00:00Z',lastRequest:null},members:cfg.active===false?[]:Array.from({length:6},(_,i)=>({id:i?'peer'+i:'self',alias:'Alias '+i,...(i===1?{intro:'APPROVED INTRO',topic:'APPROVED TOPIC'}:{}),note:'PRIVATE PEER NOTE'})),participantCount:cfg.active===false?0:6,maxParticipants:6,followupPeers:[],round:cfg.round||null};
 const network={readiness:{ready:false,preference:'group',selectionMode:'browse',selectedTopicItemId:null},boundaries:{configured:true,revision:1,desiredSize:6,purpose:'networking',depth:'light',identityMode:'anonymous',identityPreference:'any',selfDescription:{},composition:[]},introduction:cfg.introduction||null,moderator:{topics:[{id:'topic-a',agendaId:'agenda-a',question:'Published approved topic?'}],ownTopic:null,pendingTopicCount:0,aiAvailable:true,round:null,checkin:null},inbox:[]};
 const vc=new VirtualConsole();vc.on('jsdomError',e=>{if(!e.message.startsWith('Not implemented: navigation'))errors.push(e.message);});
 const d=new JSDOM(html,{url:'https://manna.test/'+(cfg.host?'host/'+event.id:'/e/TABLE').replace(/^\//,''),runScripts:'dangerously',pretendToBeVisual:true,virtualConsole:vc,beforeParse(w){if(cfg.setup)cfg.setup(w);w.AbortController=AbortController;w.TextEncoder=TextEncoder;w.TextDecoder=TextDecoder;w.scrollTo=()=>{};w.HTMLElement.prototype.scrollIntoView=()=>{};w.confirm=()=>false;w.setInterval=(fn,ms)=>{intervals.push({fn,ms});return intervals.length;};w.fetch=async(url,o={})=>{const path=new URL(url,'https://manna.test').pathname,method=o.method||'GET',body=o.body?JSON.parse(o.body):null,c={path,method,body};calls.push(c);const res=(body,status=200)=>({ok:status<400,status,headers:{get:()=>null},json:async()=>structuredClone(body)});if(cfg.intercept){const r=await cfg.intercept(c,res,{event,table,person,network});if(r)return r;}
  if(path==='/api/events/TABLE')return res({event});
  if(path.endsWith('/me'))return cfg.anonymous?res({error:'not joined'},401):res({participant:person,csrf:'synthetic'});
  if(path.endsWith('/state'))return res(network);
  if(path.endsWith('/social'))return res({topics:[],myChats:[],checkins:[]});
  if(path.endsWith('/relationships'))return res({relationships:[]});
  if(path.endsWith('/history'))return res({history:[]});
  if(path.endsWith('/discovery'))return res({candidates:[],nextCursor:null});
  if(path.endsWith('/moderator'))return res(network.moderator);
  if(path.endsWith('/ready')){network.readiness={...network.readiness,ready:body.ready,selectedTopicItemId:body.topicItemId};return res(network);}
  if(path.endsWith('/moderator/topic-proposal')){network.moderator.ownTopic=body.withdraw?null:{topic:body.topic};return res(network.moderator);}
  if(path.endsWith('/moderator/round-checkin')){network.moderator.checkin={...body};return res(network.moderator);}
  if(path.endsWith('/table/state'))return res({...table,eventStatus:event.lifecycle});
  if(path.endsWith('/push/config'))return res({enabled:false,configured:false,deliveryAvailable:false,subscription:null});
  if(path.endsWith('/push/round-reminders'))return res({roundRemindersEnabled:false});
  if(path.endsWith('/agenda'))return res({available:false,reason:'no_draft',aiAvailable:false,approvedTopicCount:0,canGenerate:false});
  if(path.endsWith('/host-chat'))return res(method==='GET'?{available:cfg.available!==false,turns:cfg.turns||[]}:{available:true,mode:'ai',reply:'Private answer',icebreaker:'<img src=x onerror=alert(1)> Private question?'});
  if(path.endsWith('/table/start-request')){table.me.startRequestedAt='now';return res(table);}
  if(path.endsWith('/table/round-checkin')){table.me.roundCheckin=body;return res(table);}
  if(path.endsWith('/table/checkin')){table.me.lastRequest={request:body.request,private:true,suggestion:'Private basic help'};return res(table);}
  if(path.endsWith('/table/feedback')){table.me.feedback=body.category?{category:body.category,aggregateConsent:true}:null;return res(table);}
  if(path==='/api/host/session')return res({role:'host',csrf:'synthetic-host',events:[event]});
  if(path.endsWith('/participants'))return res({event,participants:[],counts:{total:6,waiting:0,registered:0,participating:6,left:0,ended:0,pending:0,matched:6},nextCursor:null});
  if(path.endsWith('/table')&&path.startsWith('/api/host/'))return res({round:table.round,question:table.question,roundCheckinSignals:{categories:[],minimumRespondents:3,consensus:false},eventStatus:event.lifecycle,meetingMode:'roaming',participantCount:table.participantCount,maxParticipants:6});
  if(path.endsWith('/round')){table.round={id:'new-round',number:1,status:'running',durationMinutes:body.durationMinutes,remainingSeconds:body.durationMinutes*60,question:{text:body.question}};return res({round:table.round});}
  throw Error('Unexpected synthetic route '+path);
 };}});
 Object.assign(d,{calls,errors,event,table,network,cfg,tick:async()=>{for(const {fn,ms}of intervals)if(ms===12000)await fn();await pause();}});open.add(d);await until(()=>cfg.anonymous?d.window.document.body.textContent.includes('행사가 종료됐어요.'):d.window.document.querySelector(cfg.host?'#host-operating':'#dashboard-heading'));await pause();assert.deepEqual(errors,[]);return d;
}
const close=d=>{d.window.close();open.delete(d);};async function check(name,fn){try{await fn();results.push({name,pass:true});console.log('PASS '+name);}catch(e){results.push({name,pass:false,error:e.message,stack:e.stack});console.log('FAIL '+name+': '+e.message);}}
await check('roaming private coach before readiness performs only the explicitly consented private message',async()=>{
 const d=await boot({lifecycle:'setup'});
 try{
  assert.equal(d.window.document.querySelector('input[type="checkbox"]'),null);
  edit(d,'#table-moderator-message','PRIVATE COACH ONLY');
  $(d,'#table-moderator-form').requestSubmit();
  await pause();
  const disclosure=$(d,'#action-confirm-dialog').textContent;
  assert.match(disclosure,/PRIVATE COACH ONLY/);
  assert.match(disclosure,/이번 메시지와 대화 준비 정보를 OpenAI에 보내/);
  assert.match(disclosure,/이전 대화는 보내지 않고 답변은 나에게만 보여요/);
  assert.match(disclosure,/모임에 질문을 공유하는 동의와 별개/);
  assert.equal(d.window.document.querySelector('input[type="checkbox"]'),null);
  assert.equal(d.calls.filter(c=>c.method==='POST').length,0);
  $(d,'#action-confirm-cancel').click();
  await pause();
  assert.equal(d.window.document.querySelector('#action-confirm-dialog'),null);
  assert.equal($(d,'#table-moderator-message').value,'PRIVATE COACH ONLY');
  assert.equal(d.calls.filter(c=>c.method==='POST').length,0);
  assert.equal(d.network.readiness.ready,false);
  assert.equal(d.network.introduction,null);
  $(d,'#table-moderator-form').requestSubmit();
  await pause();
  assert.match($(d,'#action-confirm-dialog').textContent,/PRIVATE COACH ONLY/);
  assert.equal(d.calls.filter(c=>c.method==='POST').length,0);
  $(d,'#action-confirm-approve').click();
  await until(()=>$(d,'#table-moderator-messages').textContent.includes('Private answer'));
  assert.equal(d.window.document.querySelector('#action-confirm-dialog'),null);
  const posts=d.calls.filter(c=>c.method==='POST');
  assert.equal(posts.length,1);
  assert.equal(posts[0].path,'/api/events/TABLE/host-chat');
  assert.equal(posts[0].body.message,'PRIVATE COACH ONLY');
  assert.equal(posts[0].body.consent,true);
  assert.equal(posts[0].body.includeHistory,false);
  assert.match(posts[0].body.requestId,/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.equal(d.network.readiness.ready,false);
  assert.equal(d.network.introduction,null);
 }finally{close(d);}
});
await check('event-wide topic review never preloads private chat and requires the explicit fourth audience grant',async()=>{const d=await boot();try{edit(d,'#table-moderator-message','PRIVATE DRAFT');$(d,'#table-review-topic').click();assert.equal($(d,'#table-topic-proposal').value,'');assert.match($(d,'#table-topic-dialog').textContent,/이 행사의 모든 참여자.*호스트.*OpenAI/s);edit(d,'#table-topic-proposal','Reviewed event topic');$(d,'#table-topic-approve').click();await until(()=>!d.window.document.querySelector('#table-topic-dialog'));const posts=d.calls.filter(c=>c.method==='POST');assert.equal(posts.length,1);assert.deepEqual(posts[0].body,{topic:'Reviewed event topic',groupConsent:true,hostConsent:true,aiConsent:true,eventAudienceConsent:true});assert.equal(posts[0].path,'/api/events/TABLE/moderator/topic-proposal');assert(!JSON.stringify(posts).includes('PRIVATE DRAFT'));assert.equal(d.network.readiness.ready,false);assert.equal(d.network.introduction,null);}finally{close(d);}});
await check('published-topic choice sends no action until readiness; twelve-topic batch wording never claims a participant cap',async()=>{const d=await boot({intercept(c,res,{network}){if(c.path.endsWith('/state')){network.moderator.pendingTopicCount=14;network.moderator.ownTopicInclusion={status:'pending',included:false};return res(network);}}});try{$(d,'#open-ready').click();assert.match($(d,'#roaming-topics').textContent,/참여 인원 제한은 아니에요/);assert.match($(d,'#roaming-topics').textContent,/누구나 공개된 주제/);edit(d,'#ready-topic','topic-a');assert.equal(d.calls.filter(c=>c.method==='POST').length,0);$(d,'#ready-form').requestSubmit();await until(()=>d.network.readiness.ready);const posts=d.calls.filter(c=>c.method==='POST');assert.equal(posts.length,1);assert(posts[0].path.endsWith('/ready'));assert.equal(posts[0].body.topicItemId,'topic-a');assert.equal(posts[0].body.ready,true);assert.equal(d.network.introduction,null);}finally{close(d);}});
const intro=()=>({id:'intro-a',status:'pending',kind:'group',durationMinutes:15,topic:'Published approved topic?',moderatorTopic:{id:'topic-a',question:'Published approved topic?'},members:Array.from({length:6},(_,i)=>({id:i?'peer'+i:'self',alias:'Person '+i,intro:'Approved intro '+i,languages:['ko'],accepted:i>0,arrived:false})),landmark:null,sharedCode:null,round:null});
await check('six-person acceptance, assigned table, own arrival and all-arrived round remain separate steps',async()=>{
 const q=intro(),d=await boot({introduction:q,intercept(c,res,{network}){if(c.path.endsWith('/introductions/intro-a/accept')){q.status='confirmed';q.members[0].accepted=true;q.landmark={id:'table-a',name:'Approved Table A',description:'Approved exact description',kind:'conversation'};q.sharedCode='CODE-A';return res({saved:true});}if(c.path.endsWith('/introductions/intro-a/arrive')){q.members[0].arrived=c.body.arrived;return res({saved:true});}}});
 try{assert.equal(d.window.document.querySelectorAll('[data-table-profile]').length,5);assert(!$(d,'#app').textContent.includes('Approved Table A'));assert.equal(d.window.document.querySelector('#roaming-round'),null);$(d,'[data-intro-action="accept"]').click();await until(()=>$(d,'#app').textContent.includes('Approved Table A'));assert.equal(d.window.document.querySelector('#roaming-round'),null);$(d,'[data-intro-action="arrive"]').click();await until(()=>d.calls.some(c=>c.path.endsWith('/arrive')));await pause();assert.equal(d.window.document.querySelector('#roaming-round'),null);assert.equal(d.calls.filter(c=>c.method==='POST').length,2);
  q.members.forEach(m=>m.arrived=true);q.round={id:'round-a',number:1,status:'running',durationMinutes:15,remainingSeconds:720,checkinDue:false,question:{text:q.topic}};d.network.moderator.round=q.round;await d.tick();assert.match($(d,'#roaming-round').textContent,/15분 이야기/);assert.equal(d.calls.filter(c=>c.method==='POST').length,2);assert.equal(d.window.document.querySelector('#soft-timer'),null);assert.equal(d.window.document.querySelector('[data-round-action]'),null);
  $(d,'[data-roaming-checkin="change_topic"]').click();await until(()=>d.network.moderator.checkin);assert.deepEqual(d.calls.filter(c=>c.method==='POST').at(-1).body,{roundId:'round-a',choice:'change_topic',aggregateConsent:false});assert.equal(q.round.id,'round-a');assert.equal(d.window.document.querySelector('#table-share-round-choice'),null);assert.match($(d,'#roaming-round').textContent,/Published approved topic/);
 }finally{close(d);}
});
await check('roaming host operating screen is limited to QR, lifecycle controls and participant counts',async()=>{const d=await boot({host:true});try{assert($(d,'#host-operating .qr svg'));assert.equal(d.window.document.querySelector('#host-table-tools'),null);assert.equal(d.window.document.querySelector('#host-round-question'),null);assert.equal(d.window.document.querySelector('#host-event-title'),null);assert.equal(d.window.document.querySelector('#host-access-settings'),null);const buttons=Array.from($(d,'#host-operating').querySelectorAll('button'));assert(buttons.every(b=>['start','pause','resume','end'].includes(b.dataset.eventAction)));assert(!d.calls.some(c=>c.path.endsWith('/agenda')||c.path.endsWith('/round')));assert.equal(d.calls.filter(c=>c.method==='POST').length,0);}finally{close(d);}});
const publicPoint=Buffer.from('046b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c2964fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5','hex').toString('base64url');
await check('group notification opt-in waits for own accepted arrival; leave retains only unsubscribe access',async()=>{
 const q=intro();q.status='confirmed';q.members[0].accepted=true;q.landmark={name:'Approved Table A'};q.sharedCode='CODE-A';let enabled=false;const d=await boot({introduction:q,setup(w){Object.defineProperty(w,'isSecureContext',{value:true});w.PushManager=function(){};w.Notification={permission:'granted',requestPermission:()=>{throw Error('Unexpected permission prompt');}};Object.defineProperty(w.navigator,'serviceWorker',{value:{}});},intercept(c,res){if(c.path.endsWith('/push/config'))return res({enabled:true,configured:true,deliveryAvailable:true,publicKey:publicPoint,subscription:{id:'fixture',active:true}});if(c.path.endsWith('/push/round-reminders')){if(c.method==='POST')enabled=c.body.enabled;return res({roundRemindersEnabled:enabled});}}});
 try{await until(()=>d.window.document.querySelector('#round-push-toggle'));await pause();assert.equal($(d,'#round-push-toggle').disabled,true);assert.equal(d.calls.filter(c=>c.method==='POST').length,0);q.members[0].arrived=true;q.round={id:'round-a',status:'running',durationMinutes:15,remainingSeconds:600,question:{text:q.topic}};d.network.moderator.round=q.round;await d.tick();assert.equal($(d,'#round-push-toggle').disabled,false);$(d,'#round-push-toggle').click();await until(()=>enabled);assert.deepEqual(d.calls.filter(c=>c.method==='POST').at(-1).body,{enabled:true});assert.equal(d.calls.filter(c=>c.path.endsWith('/push/subscription')).length,0);
  q.members[0].departed=true;q.round.status='ended';enabled=false;await d.tick();$(d,'#round-push-refresh').click();await pause();assert.equal($(d,'#round-push-toggle').disabled,true);assert($(d,'#round-push-disable-event'));assert.equal(d.calls.filter(c=>c.method==='POST').length,1);
 }finally{close(d);}
});
for(const d of open)close(d);const result={timestamp:new Date().toISOString(),htmlSHA256:createHash('sha256').update(html).digest('hex'),source,layer:process.env.MANNA_HTML?'exact bundle-emitted HTML in JSDOM, synthetic fetch and device APIs':'source HTML in JSDOM',results,pass:results.every(x=>x.pass),limitations:['No actual pixels, phone, physical attendance, provider calls, live writes or native browser-to-database E2E.']};fs.mkdirSync(new URL('../evaluation/one-table-independent/phase3/',import.meta.url),{recursive:true});fs.writeFileSync(new URL('../evaluation/one-table-independent/phase3/'+(process.env.MANNA_HTML?'ui-compiled-results.json':'ui-source-results.json'),import.meta.url),JSON.stringify(result,null,2)+'\n');console.log(JSON.stringify({pass:result.pass,total:results.length,passed:results.filter(x=>x.pass).length}));process.exitCode=result.pass?0:1;
