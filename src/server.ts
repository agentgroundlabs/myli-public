import {runAutomaticModerator} from './automatic-moderator.ts';
import {creationDeadline,eventStartDeadline,eventActivityExpired} from './event-lifetime.ts';
import {generateModeratorAgenda,latestModeratorAgenda,approveModeratorAgenda,saveModeratorTopic,ownModeratorTopic,saveModeratorIntroductionConsent,ownModeratorIntroductionConsent} from './moderator-agenda.ts';
import {enqueueRoundReminders,roundReminderPreference} from './round-reminders.ts';
import {hostRoundAction,syncModeratorRoundLifecycle,saveGroupRoundCheckin} from './moderator-rounds.ts';
import {SQL} from 'bun';
import {isIP} from 'node:net';
import {AppError,assert,text,LIMITS} from './domain.ts';
import {hash,token,equal,cookies,cookie,sameOrigin,body,headers} from './security.ts';
import {schema} from './schema.ts';
import {hostSchema,hostPublicRoute,hostSession,hostEvents,requireFreshHostSettings} from './host-access.ts';
import {eventSchema} from './event-schema.ts';
import {tableSchema,tableAction,tableHostState,tableHostRoster,endTableEvent,tableOwnDataExport} from './table-conversation.ts';
import {networkingSchema} from './networking-schema.ts';
import {socialSchema,socialAction,hostSocialAction,pruneSocialData} from './social.ts';
import {pushSchema} from './push-schema.ts';
import {pushSubscriptionAction,enqueuePushNotification,prunePushSubscriptions} from './push-store.ts';
import {pwaManifest,pwaIcon,pwaWorker} from './pwa.ts';
import {webPushConfiguration,runWebPushBatch} from './push-provider.ts';
import {pushSchedulerSchema,startPushScheduler} from './push-scheduler.ts';
import {networkingAction,expireNetworking,endNetworkingEvent,leaveNetworkingParticipant,proposeNetworkingBatch,networkingRoster,roamingModeratorView,cancelInvalidTopicOffers,roamingModeratorOwnExport} from './networking.ts';
import {page} from './ui.ts';
import {aiHostAvailable,aiEnabled} from './ai.ts';
import {aiIntroDraft,aiHostChat,readStoredHostResult,currentModeratorChatScope} from './chat.ts';

const hostReadAggregateLimit=Number.isInteger(Number(process.env.MANNA_HOST_READ_AGGREGATE_LIMIT))&&Number(process.env.MANNA_HOST_READ_AGGREGATE_LIMIT)>=300&&Number(process.env.MANNA_HOST_READ_AGGREGATE_LIMIT)<=10000?Number(process.env.MANNA_HOST_READ_AGGREGATE_LIMIT):3000;
const webPushEnabled=process.env.MANNA_WEB_PUSH_ENABLED==='true';
const webPushConfig=webPushConfiguration(process.env);
const webPushDeliveryReady=!!webPushConfig;
const webPushPublicKey=webPushConfig?.publicKey||'';
const webPushConfigured=webPushEnabled&&webPushDeliveryReady;
const db=process.env.DATABASE_URL?new SQL(process.env.DATABASE_URL):null;
let ready:Promise<any>|null=null;
async function database(){
  assert(db,503,'서비스 준비 중이에요.');
  if(!ready)ready=db!.begin(async(tx:any)=>{
    await tx`SELECT pg_advisory_xact_lock(672943018)`;
    await tx.unsafe(schema);await tx.unsafe(eventSchema);await tx.unsafe(hostSchema);await tx.unsafe(networkingSchema);await tx.unsafe(socialSchema);await tx.unsafe(tableSchema);await tx.unsafe(pushSchedulerSchema);if(webPushEnabled){await tx.unsafe(pushSchema);}
  }).catch(e=>{ready=null;throw e});
  await ready;return db!;
}
const json=(x:any,status=200,extra:any={})=>new Response(JSON.stringify(x),{status,headers:{...headers(),'Content-Type':'application/json; charset=utf-8',...extra}});
const serverUid=()=>crypto.randomUUID();
const storedJSON=(value:any,fallback:any)=>{try{return typeof value==='string'?JSON.parse(value):value??fallback;}catch{return fallback;}};
const eventView=(e:any)=>({id:e.id,code:e.code,name:e.name,topicSeeds:storedJSON(e.topic_seeds,[]),version:e.flow_version,meetingMode:e.meeting_mode||'roaming',accessMode:e.host_pin_enabled===true?'pin':'capability',lifecycle:eventActivityExpired(e)?'ended':e.status,lifetimePolicy:e.lifetime_policy||'legacy-session',createdAt:e.created_at,testMode:e.test_mode===true,spaceSafety:e.test_mode===true?'simulation-assumptions-only':e.safety_confirmed_at?'host-confirmed':'unverified',startsAt:e.starts_at,endsAt:e.ends_at,networkingStartsAt:e.networking_started_at,timezone:e.timezone,venue:e.venue,purpose:e.purpose,landmarks:storedJSON(e.landmarks,[]),conversationCapacity:e.conversation_capacity,expectedCount:e.expected_count,sessionMinutes:e.session_minutes,published:e.published,paused:e.status==='paused'||eventActivityExpired(e),aiAvailable:aiHostAvailable(e),importMode:'portable-text',agentConnection:'not-automatically-connected',notifications:'open-web-inbox',photoUrl:e.photo_url,...(e.host_access_expires_at?{accessExpiresAt:e.host_access_expires_at}:{})});
// This is a basic guard, not a claim that all personal information can be detected.
function profileText(value:unknown,max:number){
  const s=text(value,max);
  const contact=/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(s)
    ||/(?:\+?\d[\s().-]*){9,}/.test(s)
    ||/(?:https?:\/\/|www\.)/i.test(s)
    ||/(?:^|\s)@[a-z0-9_]{3,}/i.test(s);
  assert(!contact,400,'이메일, 전화번호, 연락처 링크 대신 관심사와 나눌 수 있는 것을 적어 주세요.');
  return s;
}
// Use only behind a trusted ingress that supplies/sanitizes forwarded headers.
// The event-wide ceiling still applies if a client can spoof or omit an IP header.
function clientIP(req:Request){
  const raw=req.headers.get('x-real-ip')||req.headers.get('x-forwarded-for')?.split(',').at(-1)?.trim()||'';
  return isIP(raw)?raw:null;
}
const safeProposal=(q:any)=>{const {request_key,...rest}=q;return rest;};
const safeParticipant=(p:any)=>({id:p.id,alias:p.alias,intro:p.intro||p.seek,seek:p.seek,offer:p.offer,languages:storedJSON(p.languages,[]),accessNeeds:p.access_needs||'none',preference:p.preference||'pair',source:p.source,aiConsent:p.ai_consent===true});
async function input(req:Request){const b=await body(req);assert(b&&typeof b==='object'&&!Array.isArray(b),400,'JSON 객체로 보내 주세요.');return b;}
async function rate(sql:any,key:string,limit=LIMITS.ratePerMinute){
  const bucket=Math.floor(Date.now()/60000);
  const [r]=await sql`INSERT INTO manna_rates(key,bucket,count) VALUES(${hash(key)},${bucket},1) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN manna_rates.bucket=EXCLUDED.bucket THEN manna_rates.count+1 ELSE 1 END,bucket=EXCLUDED.bucket RETURNING count`;
  assert(r.count<=limit,429,'잠시 후 다시 시도해 주세요.');
}
async function session(sql:any,req:Request,eventId?:string){
  const raw=cookies(req).manna_admin;assert(raw,401,'운영자 로그인이 필요해요.');
  const [s]=await sql`SELECT * FROM manna_sessions WHERE token_hash=${hash(raw)} AND expires_at>now()`;
  assert(s&&(s.role==='admin'||s.role==='creator'||(s.role==='organizer'&&s.event_id)),401,'운영자 로그인이 필요해요.');
  if(eventId)assert(s.role==='admin'||s.event_id===eventId,403,'이 행사의 운영 권한이 없어요.');
  if(req.method!=='GET'){sameOrigin(req);assert(equal(req.headers.get('x-csrf')||'',s.csrf),403,'페이지를 새로고침해 주세요.');}
  return s;
}
async function attendee(sql:any,req:Request,e:any){
  const bearer=req.headers.get('authorization');let p,agent=false;
  if(bearer){
    assert(bearer.startsWith('Bearer ')&&bearer.length<=300,401,'인증 토큰을 확인해 주세요.');
    const digest=hash(bearer.slice(7));
    [p]=await sql`SELECT p.* FROM manna_agent_tokens t JOIN manna_participants p ON p.id=t.participant_id AND p.event_id=t.event_id WHERE t.token_hash=${digest} AND t.event_id=${e.id} AND t.expires_at>now()`;
    if(p){agent=true;await sql`UPDATE manna_agent_tokens SET last_used_at=now() WHERE token_hash=${digest}`;}
  }else{
    const raw=cookies(req)[`manna_${e.code}`];assert(raw,401,'먼저 참여해 주세요.');
    [p]=await sql`SELECT * FROM manna_participants WHERE token_hash=${hash(raw)} AND event_id=${e.id}`;
  }
  assert(p,401,'먼저 참여해 주세요.');
  if(req.method!=='GET'&&!agent){sameOrigin(req);assert(equal(req.headers.get('x-csrf')||'',p.csrf),403,'페이지를 새로고침해 주세요.');}
  await rate(sql,'participant:'+p.id);return {...p,isAgent:agent,authHash:agent?hash(bearer!.slice(7)):p.token_hash};
}
async function currentParticipant(sql:any,e:any,p:any){
 const [current]=await sql`SELECT * FROM manna_participants WHERE id=${p.id} AND event_id=${e.id}`;assert(current,401,'참여가 종료되었어요.');
 if(!p.isAgent)assert(equal(current.token_hash,p.authHash),401,'참여 세션이 변경되었어요.');
 if(p.isAgent){const [grant]=await sql`SELECT token_hash FROM manna_agent_tokens WHERE token_hash=${p.authHash} AND participant_id=${p.id} AND event_id=${e.id} AND expires_at>now()`;assert(grant,401,'에이전트 권한이 종료되었어요.');}
 return current;
}
type Notice={proposalId?:string;expectedStatus?:string;due?:Date};
async function notify(sql:any,eventId:string,participantId:string,message:string,notice:Notice={}){
  await sql`INSERT INTO manna_outbox(event_id,participant_id,proposal_id,expected_status,body,due_at) VALUES(${eventId},${participantId},${notice.proposalId||null},${notice.expectedStatus||null},${message},${notice.due||new Date()})`;
}
// All writes affecting participation, matching, or notices take the event row first.
// This makes status checks and delivery atomic with cancellation even across replicas.
async function lockEvent(sql:any,eventId:string){const [e]=await sql`SELECT * FROM manna_events WHERE id=${eventId} FOR UPDATE`;assert(e,404,'행사를 찾을 수 없어요.');return e;}
let nextMaintenanceAt=0;
async function pump(sql:any,eventId?:string,participantId?:string,allowMatching=true){
  const maintain=!eventId||Date.now()>=nextMaintenanceAt;if(maintain)nextMaintenanceAt=Date.now()+60000;
  return sql.begin(async(tx:any)=>{
    const events=eventId
      ?await tx`SELECT * FROM manna_events WHERE id=${eventId} FOR UPDATE SKIP LOCKED`
      :await tx`SELECT e.* FROM manna_events e WHERE EXISTS(SELECT 1 FROM manna_outbox o WHERE o.event_id=e.id AND o.done_at IS NULL AND o.due_at<=now()) OR (${webPushConfigured} AND e.status='running' AND EXISTS(SELECT 1 FROM manna_moderator_rounds r WHERE r.event_id=e.id AND r.closed_at IS NULL AND r.paused_at IS NULL AND r.ends_at<=now() AND r.ends_at>now()-interval '5 minutes')) OR (e.flow_version=10 AND e.status IN ('setup','running','paused') AND e.ends_at<=now()) OR EXISTS(SELECT 1 FROM manna_introductions q WHERE q.event_id=e.id AND q.status='pending' AND (q.expires_at<=now() OR EXISTS(SELECT 1 FROM manna_introduction_members m LEFT JOIN manna_networking_readiness r ON r.event_id=m.event_id AND r.participant_id=m.participant_id WHERE m.event_id=q.event_id AND m.introduction_id=q.id AND (r.ready_until IS NULL OR r.ready_until<=now())))) OR (e.flow_version=10 AND e.meeting_mode<>'table' AND e.status='running' AND e.ends_at>now() AND EXISTS(SELECT 1 FROM manna_networking_readiness r WHERE r.event_id=e.id AND r.selection_mode='automatic' AND r.ready_until>now() AND NOT EXISTS(SELECT 1 FROM manna_engagements g WHERE g.participant_id=r.participant_id))) ORDER BY e.networking_checked_at NULLS FIRST,e.id LIMIT 10 FOR UPDATE SKIP LOCKED`;
    let remaining=participantId?20:LIMITS.jobBatch,processed=0;
    for(const e of events){
      await tx`UPDATE manna_events SET networking_checked_at=now() WHERE id=${e.id}`;
      if(e.flow_version===10){if(['setup','running','paused'].includes(e.status)&&+new Date(e.ends_at)<=Date.now()){await tx`UPDATE manna_events SET moderator_ai_revision=moderator_ai_revision+1,status='ended',paused=true WHERE id=${e.id}`;e.status='ended';await endNetworkingEvent(tx,e);await endTableEvent(tx,e);}if(e.meeting_mode!=='table')await expireNetworking(tx,e,undefined,participantId);if(allowMatching&&e.status==='running'&&e.meeting_mode!=='table')await proposeNetworkingBatch(tx,e,participantId?1:4);}if(remaining<=0)continue;
      if(webPushConfigured)await enqueueRoundReminders(tx,e);
      const batch=Math.min(remaining,participantId?20:Math.max(20,Math.floor(LIMITS.jobBatch/Math.max(events.length,1))));
      const done=await tx`WITH claimed AS (SELECT * FROM manna_outbox WHERE event_id=${e.id} AND done_at IS NULL AND due_at<=now() AND (${participantId||null}::text IS NULL OR participant_id=${participantId||null}) ORDER BY due_at,id LIMIT ${batch} FOR UPDATE SKIP LOCKED), delivered AS (INSERT INTO manna_notifications(event_id,participant_id,proposal_id,outbox_id,body) SELECT c.event_id,c.participant_id,c.proposal_id,c.id,c.body FROM claimed c WHERE (c.expected_status IS NULL OR EXISTS(SELECT 1 FROM manna_proposals q WHERE q.id=c.proposal_id AND q.event_id=c.event_id AND q.status=c.expected_status)) AND (c.expected_intro_status IS NULL OR EXISTS(SELECT 1 FROM manna_introductions i WHERE i.id=c.introduction_id AND i.event_id=c.event_id AND i.status=c.expected_intro_status)) ON CONFLICT(outbox_id) DO NOTHING RETURNING id) UPDATE manna_outbox o SET attempts=o.attempts+1,done_at=now(),lease_until=NULL FROM claimed c WHERE o.id=c.id RETURNING o.id`;
      if(webPushConfigured&&done.length){const notices=await tx`SELECT id,participant_id FROM manna_notifications WHERE event_id=${e.id} AND outbox_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(done.map((o:any)=>String(o.id)))}::text::jsonb)::bigint) ORDER BY id LIMIT ${batch}`;for(const n of notices)await enqueuePushNotification(tx,e.id,n.participant_id,n.id);}
      remaining-=done.length;processed+=done.length;
    }
    if(maintain){
    await tx`DELETE FROM manna_rates WHERE bucket<${Math.floor(Date.now()/60000)-120}`;
    await tx`DELETE FROM manna_sessions WHERE expires_at<=now()`;
    await tx`DELETE FROM manna_host_sessions WHERE expires_at<=now()`;
    await tx`DELETE FROM manna_host_quotas WHERE bucket<${Math.floor(Date.now()/86400000)-2}`;
    await tx`DELETE FROM manna_host_requests WHERE created_at<now()-interval '30 days'`;
    await tx`DELETE FROM manna_invites WHERE expires_at<=now()`;
    await tx`DELETE FROM manna_creator_invites WHERE expires_at<=now()`;
    await tx`DELETE FROM manna_agent_tokens WHERE expires_at<=now()`;
    }
    return {processed};
  });
}
function profileInput(b:any,table=false){
 assert(b.intro===undefined||typeof b.intro==='string',400,'소개를 확인해 주세요.');
 const intro=!b.intro?.trim()?'':profileText(b.intro,300),alias=profileText(b.alias,40),seek=b.seek?profileText(b.seek,160):intro,offer=b.offer?profileText(b.offer,160):'';
 const languages=b.languages??[];assert(Array.isArray(languages)&&languages.length<=8&&languages.every((x:any)=>['ko','en','ja','zh','es','fr','de','other'].includes(x)),400,'사용할 대화 언어를 직접 골라 주세요.');
 const access=b.accessNeeds??'none',preference=b.preference??'pair';assert(['none','step_free'].includes(access)&&['pair','group','either'].includes(preference),400,'선호 설정을 확인해 주세요.');
 return {intro,alias,seek,offer,languages:[...new Set(languages)],access,preference};
}
async function createEvent(sql:any,b:any){
 const meetingMode=b.meetingMode??'roaming';assert(['table','roaming'].includes(meetingMode),400,'진행 방식을 확인해 주세요.');const table=meetingMode==='table';
 const rawSeeds=b.topicSeeds??['AI','창업','취업','런닝'];assert(Array.isArray(rawSeeds)&&rawSeeds.length>=3&&rawSeeds.length<=6,400,'주제는 3~6개 입력해 주세요.');const topicSeeds=rawSeeds.map((x:any)=>profileText(x,60).normalize('NFKC').replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g,'').replace(/\s+/g,' ').trim());assert(topicSeeds.every((x:string)=>x.length>0&&x.length<=60)&&new Set(topicSeeds.map((x:string)=>x.toLowerCase())).size===topicSeeds.length,400,'서로 다른 주제를 3개 이상 입력해 주세요.');assert(topicSeeds.join(' · ').length<=300,400,'주제 전체를 300자 이내로 줄여 주세요.');
 const name=text(b.name,100),minutes=1440,capacity=Number(b.conversationCapacity??(table?6:undefined));
 // Retained for legacy storage only; matching uses actual readiness and capacity, never this estimate.
 const expected=Number(b.expectedCount??capacity);
 assert(Number.isInteger(expected)&&expected>=1&&expected<=1000000,400,'예상 참여 인원을 입력해 주세요. 실제 참가 정원 제한은 아니에요.');
 assert(Number.isInteger(capacity)&&capacity>=2&&capacity<=(table?6:1000000),400,'안전하게 동시에 대화할 수 있는 인원을 확인해 주세요.');
 assert(b.testMode===undefined||typeof b.testMode==='boolean',400,'테스트 행사 여부를 확인해 주세요.');const testMode=b.testMode===true;
 if(testMode)assert(b.testAcknowledged===true,400,'가상 시뮬레이션임을 확인해 주세요.');
 const rawLandmarks=table?(b.landmarks??[]):b.landmarks;assert(Array.isArray(rawLandmarks)&&rawLandmarks.length>=(table?0:1)&&rawLandmarks.length<=30,400,'구분 가능한 약속 장소를 1~30곳 입력해 주세요.');
 const landmarks=rawLandmarks.map((x:any,i:number)=>{const kind=x.kind,cap=Number(x.capacity);assert(['rendezvous','conversation'].includes(kind)&&Number.isInteger(cap)&&cap>=2&&cap<=10000&&typeof x.accessible==='boolean',400,'각 장소의 용도·인원·접근성을 확인해 주세요.');return {id:'spot-'+(i+1),name:text(x.name,80),description:text(x.description,240),kind,capacity:cap,accessible:x.accessible};});
 assert(new Set(landmarks.map((x:any)=>x.name)).size===landmarks.length,400,'장소 이름을 서로 구분해 주세요.');
 const timezone=text(b.timezone||'Asia/Seoul',80);try{new Intl.DateTimeFormat('ko',{timeZone:timezone});}catch{throw new AppError(400,'시간대를 확인해 주세요.');}
 const photo=b.photoUrl?text(b.photoUrl,1000):null;if(photo){let u;try{u=new URL(photo);}catch{throw new AppError(400,'사진 주소를 확인해 주세요.');}assert(u.protocol==='https:'&&!u.username&&!u.password,400,'사진은 비밀 정보가 없는 HTTPS 주소로 입력해 주세요.');}
 const start=new Date(),end=creationDeadline(start);
 const [e]=await sql`INSERT INTO manna_events(id,code,name,starts_at,ends_at,timezone,venue,landmark,meeting_spots,photo_url,purpose,capacity,published,flow_version,status,expected_count,session_minutes,landmarks,conversation_capacity,safety_confirmed_at,test_mode,test_assumptions_at,meeting_mode,created_at,lifetime_policy,topic_seeds,attendance_policy) VALUES(${serverUid()},${token().slice(0,12)},${name},${start},${end},${timezone},${b.venue?text(b.venue,150):'운영자가 안내한 행사 장소'},${landmarks[0]?.name||'한 테이블'},${JSON.stringify(landmarks.map((x:any)=>x.name))}::text::jsonb,${photo},${b.purpose?text(b.purpose,300):'서로에게 필요한 이야기를 나누는 시간'},NULL,true,10,'setup',${expected},${minutes},${JSON.stringify(landmarks)}::text::jsonb,${capacity},${null},${testMode},${testMode?start:null},${meetingMode},${start},'creation-24h',${JSON.stringify(topicSeeds)}::text::jsonb,${table?'open-single-table-v1':'legacy-capacity'}) RETURNING *`;
 return e;
}
async function handler(req:Request){
  try{
    const url=new URL(req.url),path=url.pathname,method=req.method;
    if(method==='GET'&&path==='/manifest.webmanifest')return new Response(JSON.stringify(pwaManifest),{headers:{...headers(),'Content-Type':'application/manifest+json'}});
    if(method==='GET'&&path==='/icons/manna.svg')return new Response(pwaIcon,{headers:{...headers(),'Content-Type':'image/svg+xml'}});
    if(method==='GET'&&path==='/sw.js')return new Response(pwaWorker,{headers:{...headers(),'Content-Type':'text/javascript; charset=utf-8','Service-Worker-Allowed':'/'}});
    const pushPath=/^\/api\/events\/[A-Za-z0-9_-]+\/push\//.test(path);
    if(pushPath&&!webPushEnabled)return json({error:'알림 기능은 아직 제공되지 않아요.'},404);
    if(path==='/health'&&method==='GET')return json({status:'ok',service:'manna',databaseConfigured:!!db,adminConfigured:!!process.env.ADMIN_SECRET&&process.env.ADMIN_SECRET.length>=24,matching:'rules'});
    if(method==='GET'&&(path==='/'||/^\/(admin|privacy|host)\/?$/.test(path)||/^\/host\/new\/?$/.test(path)||/^\/host\/[0-9a-f-]{36}(?:\/qr)?\/?$/.test(path)||/^\/e\/[A-Za-z0-9_-]+\/?$/.test(path))){
      const eventCode=path.startsWith('/e/')?path.split('/')[2]:null,extra:any={};
      if(eventCode&&!cookies(req)['manna_'+eventCode])extra['Set-Cookie']=cookie('manna_'+eventCode,token(),7*86400);
      return new Response(page(),{headers:{...headers(),'Content-Type':'text/html; charset=utf-8',...extra}});
    }
    const sql=await database();
    const hostPath=path==='/api/host'||path.startsWith('/api/host/');
    if(hostPath){if(method==='GET'){await rate(sql,'host-read-aggregate',hostReadAggregateLimit);const hostCookie=cookies(req)['__Host-manna_host'];const [known]=hostCookie&&/^[A-Za-z0-9_-]{43}$/.test(hostCookie)?await sql`SELECT 1 FROM manna_host_sessions WHERE token_hash=${hash(hostCookie)} AND expires_at>now()`:[];if(!known){const ip=clientIP(req)||'unknown';await rate(sql,'host-read-anonymous:'+ip,120);}}const response=await hostPublicRoute({sql,req,path,method,input,rate,clientIP,createEvent,eventView,json});if(response)return response;}
    if(hostPath||path==='/api/admin'||path.startsWith('/api/admin/')){
      if(!hostPath)assert(process.env.ADMIN_SECRET&&process.env.ADMIN_SECRET.length>=24,503,'운영자 설정이 아직 완료되지 않았어요.');
      if(path==='/api/admin/login'&&method==='POST'){
        sameOrigin(req);await rate(sql,'admin-login',10);const b=await input(req);
        assert(typeof b.secret==='string'&&equal(b.secret,process.env.ADMIN_SECRET!),401,'로그인 정보를 확인해 주세요.');
        const t=token(),csrf=token();
        await sql`INSERT INTO manna_sessions(token_hash,role,csrf,expires_at) VALUES(${hash(t)},'admin',${csrf},now()+interval '8 hours')`;
        return json({csrf},200,{'Set-Cookie':cookie('manna_admin',t,28800)});
      }
      if(path==='/api/admin/invite/redeem'&&method==='POST'){
        sameOrigin(req);await rate(sql,'organizer-invite',20);const b=await input(req);
        const t=token(),csrf=token();
        await sql.begin(async(tx:any)=>{
          const [i]=await tx`SELECT * FROM manna_invites WHERE token_hash=${hash(text(b.token,200))} AND used_at IS NULL AND expires_at>now() FOR UPDATE`;
          if(i){await tx`UPDATE manna_invites SET used_at=now() WHERE token_hash=${i.token_hash}`;
            await tx`INSERT INTO manna_sessions(token_hash,role,event_id,csrf,expires_at) VALUES(${hash(t)},'organizer',${i.event_id},${csrf},now()+interval '24 hours')`;
          }else{const [creator]=await tx`SELECT * FROM manna_creator_invites WHERE token_hash=${hash(text(b.token,200))} AND used_at IS NULL AND expires_at>now() FOR UPDATE`;assert(creator,401,'초대 링크가 만료되었어요.');
            await tx`UPDATE manna_creator_invites SET used_at=now() WHERE token_hash=${creator.token_hash}`;
            await tx`INSERT INTO manna_sessions(token_hash,role,csrf,expires_at) VALUES(${hash(t)},'creator',${csrf},now()+interval '24 hours')`;
          }
        });
        return json({csrf},200,{'Set-Cookie':cookie('manna_admin',t)});
      }
      const em=path.match(/^\/api\/(?:admin|host)\/events\/([^/]+)(?:\/(publish|invite|export|participants|start|pause|resume|end|topic|move|meetings|settings|table|round|agenda|agenda\/approve))?$/);
      const authorize=async(tx:any,eventId?:string,lock=false)=>{if(hostPath)return hostSession(tx,req,eventId,lock);if(lock&&eventId)await lockEvent(tx,eventId);return session(tx,req,eventId);};
      const s=await authorize(sql,em?.[1]);
      if(hostPath&&method==='GET')await rate(sql,'host-read:'+s.token_hash,60);
      if(path==='/api/admin/creator-invite'&&method==='POST'){assert(s.role==='admin',403,'관리자만 호스트를 초대할 수 있어요.');const t=token();await sql`INSERT INTO manna_creator_invites(token_hash,expires_at) VALUES(${hash(t)},now()+interval '48 hours')`;return json({token:t,expiresIn:172800,scope:'create-one-event-then-organize-it'});}
      if(path==='/api/admin/reports'&&method==='GET'){assert(s.role==='admin',403,'운영자만 신고를 확인할 수 있어요.');const after=url.searchParams.get('after')||'';assert(after.length<=80,400,'잘못된 커서예요.');const reports=await sql`SELECT id,event_id,author_id,recipient_id,reason,created_at FROM manna_private_reports WHERE id>${after} ORDER BY id LIMIT 50`;return json({reports,nextCursor:reports.at(-1)?.id||null});}
      if(path==='/api/admin/session'&&method==='GET')return json({csrf:s.csrf,role:s.role,eventId:s.event_id});
      if(path==='/api/admin/logout'&&method==='POST'){await sql`DELETE FROM manna_sessions WHERE token_hash=${s.token_hash}`;return json({loggedOut:true},200,{'Set-Cookie':cookie('manna_admin','',0)});}
      if((path==='/api/admin/events'||path==='/api/host/events')&&method==='GET'){
        const es=hostPath?await hostEvents(sql,s,{after:url.searchParams.get('after')||'',query:url.searchParams.get('q')||''}):s.role==='admin'?await sql`SELECT * FROM manna_events WHERE flow_version=10 ORDER BY created_at DESC LIMIT 100`:await sql`SELECT * FROM manna_events WHERE id=${s.event_id}`;
        const events=[];
        for(const e of hostPath?es.slice(0,20):es){
          const [c]=await sql`SELECT count(*)::int count FROM manna_participants WHERE event_id=${e.id}`;
          const states=e.flow_version===10?await sql`SELECT status,count(*)::int count FROM manna_introductions WHERE event_id=${e.id} GROUP BY status`:[];
          const [connections]=await sql`SELECT count(DISTINCT participant_id)::int count FROM manna_agent_tokens WHERE event_id=${e.id} AND last_used_at IS NOT NULL`;
          const sources=await sql`SELECT source,count(*)::int count FROM manna_participants WHERE event_id=${e.id} GROUP BY source`;
          const [queue]=await sql`SELECT count(*)::int pending,COALESCE(EXTRACT(EPOCH FROM now()-min(due_at)),0)::int AS lag_seconds FROM manna_outbox WHERE event_id=${e.id} AND done_at IS NULL AND due_at<=now()`;
          const [current]=await sql`SELECT * FROM manna_events WHERE id=${e.id}`;
          const [ready]=await sql`SELECT count(*)::int count FROM manna_networking_readiness r WHERE r.event_id=${e.id} AND r.ready_until>now() AND NOT EXISTS(SELECT 1 FROM manna_engagements g WHERE g.participant_id=r.participant_id)`;
          events.push({...eventView(current||e),...(hostPath?{accessExpiresAt:e.host_access_expires_at}:{}),participantCount:c.count,states,networkingStats:{ready:ready.count,active:states.find((x:any)=>x.status==='confirmed')?.count||0,pending:states.find((x:any)=>x.status==='pending')?.count||0},agentConnectedCount:connections.count,participantSources:sources,notificationBacklog:queue.pending,notificationLagSeconds:Math.max(0,queue.lag_seconds)});
        }
        return json({events,csrf:s.csrf,nextCursor:hostPath&&es.length>20?events.at(-1)?.id:null});
      }
      if(path==='/api/admin/events'&&method==='POST'){
        assert(s.role==='admin'||s.role==='creator',403,'새 행사 초대가 필요해요.');const b=await input(req);
        if(s.role==='admin')return json({event:eventView(await createEvent(sql,b)),role:'admin'},201);
        const event=await sql.begin(async(tx:any)=>{const [current]=await tx`SELECT * FROM manna_sessions WHERE token_hash=${s.token_hash} AND expires_at>now() FOR UPDATE`;assert(current?.role==='creator',409,'이 초대로 이미 행사를 만들었어요.');const e=await createEvent(tx,b);await tx`UPDATE manna_sessions SET role='organizer',event_id=${e.id} WHERE token_hash=${s.token_hash}`;return e;});
        return json({event:eventView(event),role:'organizer'},201);
      }
      if(em){
        const id=em[1];
        if(em[2]==='settings'&&method==='POST'){const b=await input(req);assert(b.meetingMode===undefined,400,'진행 방식은 행사 생성 뒤 변경할 수 없어요.');const changed=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);if(hostPath)await requireFreshHostSettings(tx,req,id);assert(b.name!==undefined||b.landmarks!==undefined,400,'변경할 항목을 선택해 주세요.');if(b.name!==undefined)await tx`UPDATE manna_events SET name=${text(b.name,100)} WHERE id=${id}`;if(b.landmarks!==undefined){assert(e.meeting_mode!=='table',409,'한 테이블 행사에는 이동 장소 설정이 필요하지 않아요.');assert(['setup','paused'].includes(e.status),409,'장소 변경 전 새 소개를 잠시 멈춰 주세요.');const [busy]=await tx`SELECT 1 FROM manna_introductions WHERE event_id=${id} AND status IN ('pending','confirmed') LIMIT 1`;assert(!busy,409,'진행 중인 제안과 만남이 끝난 뒤 장소를 수정해 주세요. 이동은 별도 동의 제안을 이용해 주세요.');if(e.test_mode)assert(b.testAcknowledged===true,400,'가상 시뮬레이션임을 확인해 주세요.');assert(Array.isArray(b.landmarks)&&b.landmarks.length>=1&&b.landmarks.length<=30,400,'장소를 1~30곳 입력해 주세요.');const landmarks=b.landmarks.map((l:any,i:number)=>{assert(['rendezvous','conversation'].includes(l.kind)&&Number.isInteger(l.capacity)&&l.capacity>=2&&l.capacity<=10000&&typeof l.accessible==='boolean',400,'장소의 용도와 안전 인원을 확인해 주세요.');return {id:'spot-'+(i+1),name:text(l.name,80),description:text(l.description,240),kind:l.kind,capacity:l.capacity,accessible:l.accessible};});assert(new Set(landmarks.map((l:any)=>l.name)).size===landmarks.length,400,'서로 다른 장소 이름을 입력해 주세요.');const capacity=b.conversationCapacity??e.conversation_capacity;assert(Number.isInteger(capacity)&&capacity>=2&&capacity<=1000000,400,'전체 대화 인원을 확인해 주세요.');await tx`UPDATE manna_events SET landmarks=${JSON.stringify(landmarks)}::text::jsonb,landmark=${landmarks[0].name},meeting_spots=${JSON.stringify(landmarks.map((l:any)=>l.name))}::text::jsonb,conversation_capacity=${capacity},safety_confirmed_at=NULL WHERE id=${id}`;}const [current]=await tx`SELECT * FROM manna_events WHERE id=${id}`;return current;});return json({event:eventView(changed),existingMeetingSnapshotsUnchanged:true});}
        if(em[2]==='agenda'&&method==='GET'){return json(await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);return latestModeratorAgenda(tx,e);}));}
        if(em[2]==='agenda'&&method==='POST'){const b=await input(req);const e=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);return lockEvent(tx,id);});const result=await generateModeratorAgenda(sql,e,b,fetch,undefined,async(tx:any)=>authorize(tx,id,true));const latest=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);return latestModeratorAgenda(tx,await lockEvent(tx,id));});return json({...latest,...result},result.reason==='consent_required'?403:200);}
        if(em[2]==='agenda/approve'&&method==='POST'){const b=await input(req);return json(await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);const result=await approveModeratorAgenda(tx,e,b);return {...await latestModeratorAgenda(tx,e),...result};}));}
        if(em[2]==='round'&&method==='POST'){const b=await input(req);return json(await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);return {...await hostRoundAction(tx,e,b),agenda:await latestModeratorAgenda(tx,e)};}));}
        if(em[2]==='table'&&method==='GET'){const result=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);return tableHostState(tx,e);});return json(result);}
        if(em[2]==='meetings'&&method==='GET'){const meetings=await sql`SELECT id,kind,status,landmark_snapshot,shared_code FROM manna_introductions WHERE event_id=${id} AND status='confirmed' ORDER BY created_at DESC LIMIT 100`;const views=[];for(const q of meetings){const members=await sql`SELECT p.alias FROM manna_introduction_members m JOIN manna_participants p ON p.event_id=m.event_id AND p.id=m.participant_id WHERE m.event_id=${id} AND m.introduction_id=${q.id} AND m.departed_at IS NULL ORDER BY p.id LIMIT 6`;views.push({id:q.id,kind:q.kind,status:q.status,members,landmark:storedJSON(q.landmark_snapshot,null)});}return json({meetings:views});}
        if(['topic','move'].includes(em[2]||'')&&method==='POST'){const b=await input(req);return json(await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const e=await lockEvent(tx,id);assert(e.meeting_mode!=='table'||em[2]!=='move',409,'한 테이블 행사에서는 이동 제안을 사용하지 않아요.');return hostSocialAction(tx,e,em[2],b);}));}
        if(['start','pause','resume','end'].includes(em[2]||'')&&method==='POST'){
          const changed=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const current=await lockEvent(tx,id);assert(current.flow_version===10,409,'이전 행사는 보관 상태예요. 새 행사를 만들어 주세요.');let transitioned=true;
            if(em[2]==='start'&&current.status==='running'&&current.moderator_auto_enabled===true&&!eventActivityExpired(current)){transitioned=false;}
            else if(em[2]==='resume'&&current.status==='running'&&current.moderator_auto_enabled===true&&!eventActivityExpired(current)){transitioned=false;}
            else if(em[2]==='pause'&&current.status==='paused'){transitioned=false;}
            else if(em[2]==='end'&&current.status==='ended'){transitioned=false;}
            else if(em[2]==='start'){assert(current.status==='setup'&&!eventActivityExpired(current),409,'준비 중이며 만료되지 않은 행사만 시작할 수 있어요.');assert((current.test_mode!==true||current.test_assumptions_at)&&current.conversation_capacity>=2,409,'장소와 수용 인원을 확인해 주세요.');const now=new Date(),end=eventStartDeadline(current,now);await tx`UPDATE manna_events SET moderator_auto_enabled=true,moderator_ai_revision=moderator_ai_revision+1,status='running',paused=false,starts_at=${now},networking_started_at=${now},ends_at=${end} WHERE id=${id}`;}
            else if(em[2]==='pause'){assert(['running','paused'].includes(current.status),409,'진행 중인 행사만 잠시 멈출 수 있어요.');await tx`UPDATE manna_events SET moderator_ai_revision=moderator_ai_revision+1,status='paused',paused=true WHERE id=${id}`;await syncModeratorRoundLifecycle(tx,current,'pause');}
            else if(em[2]==='resume'){assert(current.status==='paused'&&+new Date(current.ends_at)>Date.now(),409,'잠시 멈춘 행사만 다시 시작할 수 있어요.');await tx`UPDATE manna_events SET moderator_auto_enabled=true,moderator_ai_revision=moderator_ai_revision+1,status='running',paused=false WHERE id=${id}`;await syncModeratorRoundLifecycle(tx,current,'resume');}
            else{await tx`UPDATE manna_events SET moderator_ai_revision=moderator_ai_revision+1,status='ended',paused=true WHERE id=${id}`;await endNetworkingEvent(tx,{...current,status:'ended'});await endTableEvent(tx,current);}
            const [updated]=await tx`SELECT * FROM manna_events WHERE id=${id}`;if(transitioned&&(em[2]==='start'||em[2]==='resume')&&updated.meeting_mode!=='table')await proposeNetworkingBatch(tx,updated,12);return updated;});return json({event:eventView(changed)});
        }
        if(em[2]==='publish'&&method==='POST'){const e=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);await lockEvent(tx,id);const [e]=await tx`UPDATE manna_events SET published=true WHERE id=${id} RETURNING *`;return e;});return json({event:eventView(e)});}
        if(em[2]==='invite'&&method==='POST'){
          assert(s.role==='admin',403,'관리자만 초대할 수 있어요.');const t=token();
          const [e]=await sql`SELECT id FROM manna_events WHERE id=${id}`;assert(e,404,'행사를 찾을 수 없어요.');
          await sql`INSERT INTO manna_invites(token_hash,event_id,expires_at) VALUES(${hash(t)},${id},now()+interval '24 hours')`;
          return json({token:t,expiresIn:86400});
        }
        if(em[2]==='participants'&&method==='GET'){
          const roster=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const current=await lockEvent(tx,id);const effective=eventActivityExpired(current)?{...current,status:'ended'}:current;const roster=effective.meeting_mode==='table'?tableHostRoster:networkingRoster;return {...await roster(tx,effective,url.searchParams.get('after'),undefined,url.searchParams.get('q')||''),event:eventView(effective)};});
          return json(roster);
        }
        if(em[2]==='export'&&method==='GET'){
          const participantAfter=url.searchParams.get('participantAfter')||'',proposalAfter=url.searchParams.get('proposalAfter')||'';
          assert(participantAfter.length<=60&&proposalAfter.length<=60,400,'잘못된 페이지 기준이에요.');
          const exported=await sql.begin(async(tx:any)=>{await authorize(tx,id,true);const current=await lockEvent(tx,id);
          const participants=current.meeting_mode==='table'?await tx`SELECT id,alias,source,created_at FROM manna_participants WHERE event_id=${id} AND id>${participantAfter} ORDER BY id LIMIT 501`:await tx`SELECT id,alias,seek,offer,source,consent_at,created_at FROM manna_participants WHERE event_id=${id} AND id>${participantAfter} ORDER BY id LIMIT 501`;
          const proposals=await tx`SELECT id,event_id,status,created_at FROM manna_introductions WHERE event_id=${id} AND id>${proposalAfter} ORDER BY id LIMIT 501`;
          return {participants:participants.slice(0,500),proposals:proposals.slice(0,500).map(safeProposal),hasMoreParticipants:participants.length>500,hasMoreProposals:proposals.length>500,nextParticipantAfter:participants.length>500?participants[499].id:null,nextProposalAfter:proposals.length>500?proposals[499].id:null};});return json(exported);
        }
        if(method==='DELETE'&&!em[2]){
          const b=await input(req);assert(b.confirm===id,400,'행사 ID로 삭제를 확인해 주세요.');
          await sql.begin(async(tx:any)=>{await authorize(tx,id,true);await lockEvent(tx,id);await tx`DELETE FROM manna_events WHERE id=${id}`;});
          return json({deleted:true});
        }
      }
      throw new AppError(404,'운영 기능을 찾을 수 없어요.');
    }
    if(path==='/api/jobs/pump'&&method==='POST'){
      assert(process.env.JOB_SECRET&&process.env.JOB_SECRET.length>=24&&equal(req.headers.get('authorization')||'',`Bearer ${process.env.JOB_SECRET}`),401,'인증이 필요해요.');
      const job=await pump(sql);const moderation=await runAutomaticModerator(sql);if(webPushEnabled)await prunePushSubscriptions({sql,limit:100});const push=webPushConfigured?await runWebPushBatch({sql,config:webPushConfig}):{status:'disabled'};return json({ok:true,...job,moderation,push});
    }
    const m=path.match(/^\/api\/events\/([A-Za-z0-9_-]+)(?:\/(.*))?$/);assert(m,404,'페이지를 찾을 수 없어요.');
    const code=m![1],action=m![2]||'';
    const [e]=await sql`SELECT * FROM manna_events WHERE code=${code} AND published=true`;assert(e,404,'공개된 행사를 찾을 수 없어요.');
    if((action===''||action==='manifest')&&method==='GET')return json(action===''?{event:eventView(e)}:{protocol:'manna-agent/2',event:eventView(e),capabilities:['read-approved-own-profile','poll-own-inbox'],import:{mode:'portable-text',requiresOwnerPreview:true,liveConnection:false},agentRelay:{implemented:false,connectionNotAssumed:true},contactSharing:'mutual-followup-and-both-contact-consents',pollAfterSeconds:30});
    if(action==='intro-draft/session'&&method==='POST'){
      sameOrigin(req);assert(e.status!=='ended'&&+new Date(e.ends_at)>Date.now(),410,'행사가 종료되었어요.');const ip=clientIP(req);await rate(sql,'draft-session:'+e.id,30);if(ip)await rate(sql,'draft-session-ip:'+e.id+':'+ip,10);
      const existing=cookies(req)['manna_draft_'+code];if(existing){const [saved]=await sql`SELECT key,csrf FROM manna_ai_draft_sessions WHERE key=${hash(existing)} AND event_id=${e.id} AND expires_at>now()`;if(saved)return json({csrf:saved.csrf});}
      const raw=token(),csrf=token();await sql`DELETE FROM manna_ai_draft_sessions WHERE key IN (SELECT key FROM manna_ai_draft_sessions WHERE expires_at<=now() LIMIT 100)`;
      await sql`INSERT INTO manna_ai_draft_sessions(key,event_id,csrf,expires_at) VALUES(${hash(raw)},${e.id},${csrf},now()+interval '1 hour')`;
      return json({csrf},200,{'Set-Cookie':cookie('manna_draft_'+code,raw,3600)});
    }
    if(action==='intro-draft'&&method==='POST'){
      sameOrigin(req);assert(e.status!=='ended'&&+new Date(e.ends_at)>Date.now(),410,'행사가 종료되었어요.');const raw=cookies(req)['manna_draft_'+code];assert(raw,401,'소개 준비를 다시 열어 주세요.');
      const [session]=await sql`SELECT key,csrf FROM manna_ai_draft_sessions WHERE key=${hash(raw)} AND event_id=${e.id} AND expires_at>now()`;assert(session&&equal(req.headers.get('x-csrf')||'',session.csrf),403,'소개 준비 화면을 다시 열어 주세요.');
      await rate(sql,'draft:'+session.key,4);const ip=clientIP(req);if(ip)await rate(sql,'draft-ip:'+e.id+':'+ip,10);
      const result=await aiIntroDraft(sql,e,session,await input(req));return json(result,result.reason==='consent_required'?403:200);
    }
    if(action==='join'&&method==='POST'){
      assert(e.flow_version===10&&e.status!=='ended'&&+new Date(e.ends_at)>Date.now(),410,'참여할 수 없는 행사예요.');sameOrigin(req);await rate(sql,'join:'+e.id,240);const ip=clientIP(req);if(ip)await rate(sql,'join-ip:'+e.id+':'+ip,120);const b=await input(req);assert(e.meeting_mode==='table'?typeof b.consent==='boolean':b.consent===true,400,'공개할 소개를 직접 확인하고 승인해 주세요.');const fields=profileInput(b,e.meeting_mode==='table');
      const prior=cookies(req)['manna_'+code],t=prior&&/^[A-Za-z0-9_-]{43}$/.test(prior)?prior:token(),csrf=token();let person,reused=false;
      await sql.begin(async(tx:any)=>{const current=await lockEvent(tx,e.id);assert(current.status!=='ended'&&+new Date(current.ends_at)>Date.now(),410,'행사가 종료되었어요.');const [existing]=await tx`SELECT * FROM manna_participants WHERE token_hash=${hash(t)} AND event_id=${e.id}`;if(existing){person=existing;reused=true;return;}
        [person]=await tx`INSERT INTO manna_participants(id,event_id,token_hash,csrf,alias,intro,seek,offer,languages,access_needs,preference,availability_start,availability_end,source,ai_consent) VALUES(${serverUid()},${e.id},${hash(t)},${csrf},${fields.alias},${fields.intro},${fields.seek},${fields.offer},${JSON.stringify(fields.languages)}::text::jsonb,${fields.access},${fields.preference},now(),now()+interval '48 hours',${b.source==='manual'?'manual':'browser'},false) RETURNING *`;
      });return json({participant:safeParticipant(person),csrf:person.csrf,resting:true},reused?200:201,reused?{}:{'Set-Cookie':cookie('manna_'+code,t,7*86400)});
    }
    if(action.startsWith('push/'))assert(!req.headers.has('authorization'),403,'개인 브라우저에서 알림을 설정해 주세요.');
    const p=await attendee(sql,req,e);
    if(action.startsWith('push/')){
      assert(webPushEnabled&&!p.isAgent,403,'개인 브라우저에서 알림을 설정해 주세요.');
      assert((action==='push/config'&&method==='GET')||(action==='push/subscription'&&['POST','DELETE'].includes(method))||(action==='push/round-reminders'&&['GET','POST'].includes(method)),404,'이 경로는 제공되지 않아요.');
      const raw=cookies(req).manna_push_device,validDevice=raw&&/^[A-Za-z0-9_-]{43}$/.test(raw),device=validDevice?raw:token();
      const authorize=async(tx:any,locked:any)=>{const current=await currentParticipant(tx,locked,p);assert(equal(current.token_hash,p.authHash),401,'참여 세션이 변경되었어요.');if(method!=='GET'){sameOrigin(req);assert(equal(req.headers.get('x-csrf')||'',current.csrf),403,'페이지를 새로고침해 주세요.');}return current;};
      if(action==='push/round-reminders'){const b=method==='POST'?await input(req):{};if(method==='POST')assert(Object.keys(b).length===1&&typeof b.enabled==='boolean',400,'알림 선택을 확인해 주세요.');return json(await roundReminderPreference({sql,eventId:e.id,participantId:p.id,authorize,...(method==='POST'?{enabled:b.enabled}:{})}));}
      if(method==='GET'){const state=validDevice?await pushSubscriptionAction({sql,event:e,participant:p,deviceHash:hash(device),method:'GET',input:{},authorize}):{subscription:null,remainingDeviceSubscriptions:0};return json({enabled:true,configured:webPushConfigured,deliveryAvailable:webPushDeliveryReady,publicKey:webPushConfigured?webPushPublicKey:null,...state},200,webPushConfigured&&!validDevice?{'Set-Cookie':cookie('manna_push_device',device,30*86400)}:{});}
      assert(validDevice,403,'이 기기에서 알림 설정을 다시 열어 주세요.');if(method==='POST')assert(webPushConfigured,503,'실제 알림 발송 설정은 아직 준비 중이에요.');
      return json(await pushSubscriptionAction({sql,event:e,participant:p,deviceHash:hash(device),method,input:await input(req),authorize}));
    }
    if(p.isAgent)assert((method==='GET'&&['me','profile','messages'].includes(action))||(method==='DELETE'&&action==='agent-token'),403,'이 연결은 승인한 소개와 알림 조회만 가능해요. 만남 선택은 브라우저에서 직접 해 주세요.');
    // Reads never advance matching, expire reservations or deliver notices.
    if(method!=='GET')await pump(sql,e.id,p.id,false);
    if((action==='me'||action==='profile')&&method==='GET')return json({participant:safeParticipant(p),csrf:p.isAgent?undefined:p.csrf,legacy:e.flow_version!==10});
    if(action==='me/export'&&method==='GET'){const choicesAfter=url.searchParams.get('choicesAfter')||'',checkinsAfter=url.searchParams.get('checkinsAfter')||'',savedAfter=url.searchParams.get('savedAfter')||'';assert([choicesAfter,checkinsAfter,savedAfter].every(x=>x.length<=80),400,'잘못된 커서예요.');const choices=await sql`SELECT recipient_id,want_chat,updated_at FROM manna_chat_choices WHERE event_id=${e.id} AND author_id=${p.id} AND recipient_id>${choicesAfter} ORDER BY recipient_id LIMIT 101`;const checkins=await sql`SELECT introduction_id,score,updated_at FROM manna_private_checkins WHERE event_id=${e.id} AND participant_id=${p.id} AND introduction_id>${checkinsAfter} ORDER BY introduction_id LIMIT 101`;const saved=await sql`SELECT recipient_id,saved_at,expires_at FROM manna_saved_relationships WHERE event_id=${e.id} AND author_id=${p.id} AND expires_at>now() AND recipient_id>${savedAfter} ORDER BY recipient_id LIMIT 101`;return json({participant:safeParticipant(p),moderator:e.meeting_mode!=='table'?await roamingModeratorOwnExport(sql,e,p.id,url.searchParams.get('moderatorAfter')||''):undefined,table:e.meeting_mode==='table'?await tableOwnDataExport(sql,e,p,url.searchParams.get('tableAfter')||''):undefined,choices:choices.slice(0,100),checkins:checkins.slice(0,100),saved:saved.slice(0,100),nextCursors:{choicesAfter:choices.length>100?choices[99].recipient_id:null,checkinsAfter:checkins.length>100?checkins[99].introduction_id:null,savedAfter:saved.length>100?saved[99].recipient_id:null},eventId:e.id,scope:'own-event-data'});}
    if(action==='me'&&method==='DELETE'){
      await sql.begin(async(tx:any)=>{const current=await lockEvent(tx,e.id);await currentParticipant(tx,e,p);if(e.flow_version===10)await leaveNetworkingParticipant(tx,current,p.id);await tx`DELETE FROM manna_participants WHERE id=${p.id} AND event_id=${e.id}`;await tx`DELETE FROM manna_ai_cache WHERE event_id=${e.id}`;});return json({deleted:true},200,{'Set-Cookie':cookie('manna_'+code,'',0)});
    }
    if(action==='messages'&&method==='GET'){const after=Number(url.searchParams.get('after')||0);assert(Number.isSafeInteger(after)&&after>=0,400,'잘못된 커서예요.');const messages=await sql`SELECT id,body,created_at FROM manna_notifications WHERE event_id=${e.id} AND participant_id=${p.id} AND id>${after} ORDER BY id LIMIT 50`;return json({messages,nextCursor:messages.at(-1)?.id||after,pollAfterSeconds:30});}
    if(action==='agent-token'&&method==='DELETE'){await sql.begin(async(tx:any)=>{await lockEvent(tx,e.id);await currentParticipant(tx,e,p);await tx`DELETE FROM manna_agent_tokens WHERE participant_id=${p.id} AND event_id=${e.id}`;});return json({revoked:true});}
    if(action==='agent-token'&&method==='POST'){const b=await input(req);assert(b.consent===true,400,'조회 연결의 범위를 승인해 주세요.');const t=token();await sql.begin(async(tx:any)=>{await lockEvent(tx,e.id);await currentParticipant(tx,e,p);await tx`DELETE FROM manna_agent_tokens WHERE participant_id=${p.id}`;await tx`INSERT INTO manna_agent_tokens(token_hash,event_id,participant_id,expires_at) VALUES(${hash(t)},${e.id},${p.id},LEAST(${e.ends_at}::timestamptz,now()+interval '2 hours'))`;});return json({token:t,scope:'read-approved-own-profile poll-own-inbox',liveAgentVerified:false,warning:'발급만으로 개인 AI가 연결되거나 자동 응답하지 않아요.'});}
    if(action==='ai-consent'&&method==='POST'){const b=await input(req);assert(b.consent===false,400,'이 경로는 동의 철회 전용이에요.');await sql.begin(async(tx:any)=>{await lockEvent(tx,e.id);await currentParticipant(tx,e,p);await tx`UPDATE manna_participants SET ai_consent=false,ai_chat_revision=ai_chat_revision+1 WHERE id=${p.id} AND event_id=${e.id}`;await tx`DELETE FROM manna_ai_cache WHERE event_id=${e.id}`;});return json({aiConsent:false,meetingUnchanged:true});}
    if(action==='moderator/introduction-consent'&&(method==='GET'||method==='POST')){const b=method==='POST'?await input(req):null;return json(await sql.begin(async(tx:any)=>{const current=await lockEvent(tx,e.id);const person=await currentParticipant(tx,current,p);if(b){await saveModeratorIntroductionConsent(tx,current,person,b);if(current.meeting_mode!=='table')await cancelInvalidTopicOffers(tx,current);}return ownModeratorIntroductionConsent(tx,current,person);}));}
    if(action==='host-chat/revoke'&&method==='POST'){await sql.begin(async(tx:any)=>{await lockEvent(tx,e.id);await currentParticipant(tx,e,p);await tx`UPDATE manna_participants SET ai_chat_revision=ai_chat_revision+1 WHERE id=${p.id} AND event_id=${e.id}`;});return json({revoked:true,meetingUnchanged:true});}
    if(action==='host-chat'&&method==='GET'){const history=await sql.begin(async(tx:any)=>{const current=await lockEvent(tx,e.id);await currentParticipant(tx,current,p);const scope=await currentModeratorChatScope(tx,current,p.id);return tx`SELECT request_id,user_message,result,created_at FROM manna_chat_turns WHERE event_id=${e.id} AND participant_id=${p.id} AND context_scope=${scope} ORDER BY created_at DESC LIMIT 10`;});return json({turns:history.reverse().flatMap((t:any)=>{const result=readStoredHostResult(t.result,p.alias);return result?[{requestId:t.request_id,message:t.user_message,...result,createdAt:t.created_at}]:[]}),available:aiHostAvailable(e)});}
    assert(e.flow_version===10,410,'이전 버전 행사는 보관 상태예요. 새 행사 링크를 이용해 주세요.');
    if(action==='profile'&&method==='POST'){const b=await input(req);assert(b.consent===true,400,'변경할 공개 소개를 확인해 주세요.');const f=profileInput(b,e.meeting_mode==='table');await sql.begin(async(tx:any)=>{await lockEvent(tx,e.id);await currentParticipant(tx,e,p);const [busy]=await tx`SELECT participant_id FROM manna_engagements WHERE participant_id=${p.id}`;assert(!busy,409,'진행 중인 제안이나 만남을 마친 뒤 소개를 바꿔 주세요.');await tx`UPDATE manna_participants SET ai_chat_revision=ai_chat_revision+1,alias=${f.alias},intro=${f.intro},seek=${f.seek},offer=${f.offer},languages=${JSON.stringify(f.languages)}::text::jsonb,access_needs=${f.access},preference=${f.preference},consent_at=now() WHERE id=${p.id} AND event_id=${e.id}`;if(e.meeting_mode==='table')await tx`UPDATE manna_table_consents SET share_intro=false,updated_at=now() WHERE event_id=${e.id} AND participant_id=${p.id}`;await tx`DELETE FROM manna_ai_cache WHERE event_id=${e.id}`;});return json({updated:true});}
    if(action==='host-chat'&&method==='POST'){const result=await aiHostChat(sql,e,p,await input(req));return json(result,result.reason==='consent_required'?403:200);}
    if(['moderator','moderator/topic-proposal','moderator/round-checkin'].includes(action)){
      assert(e.meeting_mode!=='table',409,'한 테이블 화면을 이용해 주세요.');
      assert((action==='moderator'&&method==='GET')||(action!=='moderator'&&method==='POST'),405,'지원하지 않는 동작이에요.');
      const b=method==='POST'?await input(req):{};
      return json(await sql.begin(async(tx:any)=>{const current=await lockEvent(tx,e.id);const person=await currentParticipant(tx,current,p);
        if(action==='moderator/topic-proposal'){await saveModeratorTopic(tx,current,person,b);await cancelInvalidTopicOffers(tx,current);}
        if(action==='moderator/round-checkin'){assert(b.aggregateConsent!==true,400,'그룹 진행 선택은 비공개로만 저장해요.');const result=await saveGroupRoundCheckin(tx,current,person,b);if(result.leaveRequested)await leaveNetworkingParticipant(tx,current,person.id);}
        return roamingModeratorView(tx,current,person.id);
      }));
    }
    const actionInput=method==='POST'?await input(req):action.startsWith('chats/')?{before:url.searchParams.get('before')||''}:['history','candidates','discovery'].includes(action)?{after:url.searchParams.get('after')||''}:{};
    const context={sql,event:e,participant:p,action,method,input:actionInput,authorize:(tx:any,locked:any)=>currentParticipant(tx,locked,p)};
    const table=await tableAction(context);if(table!==null)return json(table);
    if(e.meeting_mode==='table')assert(!(['state','candidates','discovery','history','ready','introductions','boundaries'].includes(action)||action.startsWith('introductions/')||action.startsWith('moves/')),409,'한 테이블 행사에서는 테이블 화면을 이용해 주세요.');
    const social=await socialAction(context);if(social!==null)return json(social);
    const result=await networkingAction(context);
    if(result!==null)return json(result,action==='introductions'&&method==='POST'&&result.introduction?201:200);
    throw new AppError(404,'이 버전에서 지원하지 않는 경로예요.');
  }catch(err:any){
    if(err instanceof AppError)return json({error:err.message},err.status,err.status===429?{'Retry-After':String(err.retryAfter??Math.max(1,Math.ceil((60000-Date.now()%60000)/1000)))}:{});
    // Do not log SQL arguments, free text, credentials, or request bodies.
    console.error('manna_request_failed',err?.code||err?.name||'unknown');
    return json({error:'처리하지 못했어요. 잠시 후 다시 시도해 주세요.'},err?.code==='23505'?409:500);
  }
}
async function startBackgroundJobs(){
 if(!db)return startPushScheduler({sql:null,enabled:false,run:async()=>{}});
 const sql=await database();return startPushScheduler({sql,enabled:true,leaseName:'manna-background',run:async({signal})=>{
  if(signal.aborted)return;await pump(sql);if(signal.aborted)return;await runAutomaticModerator(sql,undefined,fetch,new Date(),signal);await pruneSocialData(sql);if(signal.aborted||!webPushEnabled)return;await prunePushSubscriptions({sql,limit:100});if(signal.aborted||!webPushConfigured)return;await runWebPushBatch({sql,config:webPushConfig,signal});
 }});
}
export {handler,pump,startBackgroundJobs};
// Explicit process entry only. Deployment must keep Railway sleep disabled.
if(import.meta.main){const jobs=await startBackgroundJobs();const server=Bun.serve({port:Number(process.env.PORT||3000),fetch:handler,idleTimeout:30});const stop=async()=>{await jobs.stop();server.stop(true);process.exit(0)};process.once('SIGTERM',stop);process.once('SIGINT',stop);}

