import {publishedModeratorTopics,assertPublishedModeratorTopic,ownModeratorTopic,moderatorTopicQueueStatus} from './moderator-agenda.ts';
import {ensureGroupModeratorRound,readGroupModeratorState,syncGroupModeratorRoundLifecycle} from './moderator-rounds.ts';
import {cancelRoundRemindersIfInstalled} from './round-reminders.ts';
import {aiHostAvailable} from './ai.ts';
import {AppError,assert,text,scoreCandidate} from './domain.ts';

export const NETWORKING_RULES={readyMinutes:10,pendingMinutes:2,pairMinutes:12,groupMinutes:15,bufferMinutes:2,candidatePool:120,maxGroupSize:6,searchNodes:6000};
type Context={sql:any;event:any;participant:any;action:string;method:string;input?:any;now?:number|Date;authorize:(tx:any,event:any)=>Promise<any>};
const uid=()=>crypto.randomUUID();
const date=(v:any)=>new Date(v);
const clock=(v?:number|Date)=>v===undefined?Date.now():+v;
const list=(v:any):any[]=>{try{return Array.isArray(v)?v:typeof v==='string'&&Array.isArray(JSON.parse(v))?JSON.parse(v):[];}catch{return [];}};
const languages=(p:any):string[]=>list(p.languages).filter((s:any)=>typeof s==='string').slice(0,12);
const preferences=['pair','group','either'];
const unavailable='지금은 이 소개를 시작할 수 없어요. 목록을 새로 확인해 주세요.';
const selectionModes=['automatic','browse'];
export const BOUNDARY_OPTIONS={purpose:['networking','learning','sharing','collaboration','social'],depth:['light','focused','deep'],identityMode:['anonymous','realname'],identityPreference:['any','anonymous','realname'],gender:['woman','man','nonbinary','self_described'],ageBand:['18_24','25_34','35_44','45_54','55_plus'],experience:['new','some','experienced'],desiredSize:[2,3,4,5,6]};
type Composition={attribute:'gender'|'ageBand'|'experience'|'identityMode';values:string[];min:number;max:number;strength:'hard'|'desired'};
type Boundaries={purpose:string;depth:string;identityMode:string;identityPreference:string;desiredSize:number;selfDescription:Record<string,string>;composition:Composition[]};
const object=(v:any)=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const jsonObject=(v:any):any=>{try{const o=typeof v==='string'?JSON.parse(v):v;return object(o)?o:null;}catch{return null;}};
const boundaryOf=(p:any):Boundaries|null=>jsonObject(p.boundary_config);
const attributeValue=(b:Boundaries,attribute:string)=>attribute==='identityMode'?b.identityMode:b.selfDescription[attribute];
function compositionFits(rule:Composition,values:(string|undefined)[],remaining=0){
 const known=values.filter(v=>v!==undefined&&rule.values.includes(v)).length,unknown=values.filter(v=>v===undefined).length;
 // Unknown attributes never prove a hard maximum (including exclusion) or minimum.
 return known+remaining>=rule.min&&known+unknown<=rule.max;
}
/** Validate one person's explicit choices. No demographic or identity values are inferred. */
export function normalizeNetworkingBoundaries(input:any,prior?:Boundaries|null):Boundaries{
 assert(object(input),400,'만남 조건을 확인해 주세요.');
 const allowed=['expectedRevision','purpose','depth','identityMode','identityPreference','desiredSize','selfDescription','composition'];
 assert(Object.keys(input).every(k=>allowed.includes(k)),400,'지원하지 않는 만남 조건이에요.');
 const merged={...prior,...input};
 for(const key of ['purpose','depth','identityMode','identityPreference'] as const)assert(BOUNDARY_OPTIONS[key].includes(merged[key]),400,'만남 목적, 깊이, 이름 공개 방식을 직접 선택해 주세요.');
 assert(BOUNDARY_OPTIONS.desiredSize.includes(merged.desiredSize),400,'만남 인원은 나를 포함해 2~6명 중에서 정확히 선택해 주세요.');
 const self=merged.selfDescription??{};assert(object(self)&&Object.keys(self).every(k=>['gender','ageBand','experience'].includes(k)),400,'직접 입력한 선택 정보만 사용할 수 있어요.');
 const selfDescription:Record<string,string>={};for(const key of ['gender','ageBand','experience'] as const)if(self[key]!==undefined){assert(BOUNDARY_OPTIONS[key].includes(self[key]),400,'선택 정보를 확인해 주세요.');selfDescription[key]=self[key];}
 const rules=merged.composition??[];assert(Array.isArray(rules)&&rules.length<=12,400,'구성 조건은 최대 12개까지 선택할 수 있어요.');
 const composition:Composition[]=rules.map((r:any)=>{
  assert(object(r)&&Object.keys(r).every(k=>['attribute','values','min','max','strength'].includes(k))&&['gender','ageBand','experience','identityMode'].includes(r.attribute)&&['hard','desired'].includes(r.strength),400,'구성 조건을 확인해 주세요.');
  const domain=BOUNDARY_OPTIONS[r.attribute as Composition['attribute']];
  assert(Array.isArray(r.values)&&r.values.length>0&&r.values.length<=domain.length&&new Set(r.values).size===r.values.length&&r.values.every((v:any)=>domain.includes(v)),400,'구성 조건의 선택 값을 확인해 주세요.');
  assert(Number.isInteger(r.min)&&Number.isInteger(r.max)&&r.min>=0&&r.min<=r.max&&r.max<=merged.desiredSize,400,'구성 조건 인원은 0명부터 선택한 만남 인원 사이여야 해요.');
  return {attribute:r.attribute,values:[...r.values].sort(),min:r.min,max:r.max,strength:r.strength};
 }).sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)));
 assert(new Set(composition.map(r=>JSON.stringify(r))).size===composition.length,400,'같은 구성 조건을 중복해서 선택할 수 없어요.');
 const result:Boundaries={purpose:merged.purpose,depth:merged.depth,identityMode:merged.identityMode,identityPreference:merged.identityPreference,desiredSize:merged.desiredSize,selfDescription,composition};
 // A bounded multiset search rejects internally impossible hard requirements, including
 // overlapping rules, the requester's own declaration and their identity preference.
 for(const attribute of ['gender','ageBand','experience','identityMode'] as const){
  const hard=composition.filter(r=>r.attribute===attribute&&r.strength==='hard');if(!hard.length)continue;
  const domain=attribute==='identityMode'&&result.identityPreference!=='any'?[result.identityPreference]:BOUNDARY_OPTIONS[attribute];
  const values:(string|undefined)[]=[attributeValue(result,attribute)];
  const feasible=(start:number):boolean=>{const remaining=result.desiredSize-values.length;if(!hard.every(r=>compositionFits(r,values,remaining)))return false;if(!remaining)return true;for(let i=start;i<domain.length;i++){values.push(domain[i]);if(feasible(i))return true;values.pop();}return false;};
  assert(feasible(0),400,'필수 구성 조건을 동시에 만족할 수 없어요. 나를 포함한 인원과 조건을 확인해 주세요.');
 }
 return result;
}
function ownBoundaryView(row:any){const b=jsonObject(row?.payload);return b?{configured:true,revision:row.revision,maxGroupSize:6,...b}:{configured:false,revision:0,maxGroupSize:6};}
async function ownBoundaries(tx:any,eid:string,pid:string){const [row]=await tx`SELECT revision,payload FROM manna_networking_boundaries WHERE event_id=${eid} AND participant_id=${pid}`;return ownBoundaryView(row);}
async function withBoundaries(tx:any,eid:string,people:any[]){
 if(!people.length)return [];
 const rows=await tx`SELECT participant_id,revision,payload FROM manna_networking_boundaries WHERE event_id=${eid} AND participant_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(people.map(p=>p.id))}::text::jsonb))`;
 return people.map(p=>{const b=rows.find((r:any)=>r.participant_id===p.id);return {...p,boundary_config:b?.payload||null,boundary_revision:b?.revision||0};});
}
function coreCompatible(a:any,b:any){
 const x=boundaryOf(a),y=boundaryOf(b);return !!x&&!!y&&x.purpose===y.purpose&&x.depth===y.depth&&x.desiredSize===y.desiredSize&&(x.identityPreference==='any'||x.identityPreference===y.identityMode)&&(y.identityPreference==='any'||y.identityPreference===x.identityMode);
}
/** Full-group test; never mistake a compatible seed/peer pair for a compatible group. */
export function networkingBoundaryCompatible(people:any[],partial=false){
 if(!people.length||people.length>6||people.some(p=>!boundaryOf(p)))return false;
 const size=boundaryOf(people[0])!.desiredSize;if(people.length>size||(!partial&&people.length!==size))return false;
 if(!people.every(a=>people.every(b=>a.id===b.id||coreCompatible(a,b))))return false;
 return people.every(p=>boundaryOf(p)!.composition.filter(r=>r.strength==='hard').every(r=>compositionFits(r,people.map(c=>attributeValue(boundaryOf(c)!,r.attribute)),partial?size-people.length:0)));
}
function desiredScore(people:any[]){return people.reduce((n,p)=>n+boundaryOf(p)!.composition.filter(r=>r.strength==='desired'&&compositionFits(r,people.map(c=>attributeValue(boundaryOf(c)!,r.attribute)))).length,0);}
async function hasExclusion(tx:any,eid:string,ids:string[]){
 const encoded=JSON.stringify(ids),rows=await tx`SELECT author_id,recipient_id FROM manna_networking_preferences WHERE event_id=${eid} AND preference='avoid' AND author_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) AND recipient_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) UNION SELECT author_id,recipient_id FROM manna_participant_blocks WHERE event_id=${eid} AND author_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) AND recipient_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) LIMIT 1`;
 return rows.length>0;
}
function frozenBoundaryMatches(person:any){
 try{return person.frozen_boundary_revision===person.boundary_revision&&person.boundary_revision>0&&JSON.stringify(normalizeNetworkingBoundaries(jsonObject(person.boundary_snapshot)))===JSON.stringify(normalizeNetworkingBoundaries(boundaryOf(person)));}catch{return false;}
}
function noMatch(boundaries?:any,searchLimited=false){return {noMatch:{code:'NO_COMPATIBLE_MATCH',message:searchLimited?'이번에 확인한 후보 안에서 조건에 맞는 소개를 찾지 못했어요. 전체 참가자를 모두 검색한 결과는 아니며, 조건은 바뀌지 않았어요.':'현재 선택한 조건을 모두 만족하는 소개를 찾지 못했어요. 조건은 바뀌지 않았어요.',maxGroupSize:6,searchLimited},alternatives:[{action:'wait',label:'현재 조건 그대로 기다리기'},{action:'review_size',label:'다른 인원을 직접 선택하기',sizes:[2,3,4,5,6].filter(n=>n!==boundaries?.desiredSize),requiresExplicitConsent:true},{action:'review_boundaries',label:'목적·깊이·공개 방식·구성 조건 직접 검토하기',requiresExplicitConsent:true}]};}
async function saveBoundaries(tx:any,e:any,p:any,input:any,now:number){
 assert(Number.isInteger(input.expectedRevision)&&input.expectedRevision>=0,400,'현재 조건의 버전을 확인해 주세요.');
 const [prior]=await tx`SELECT revision,payload FROM manna_networking_boundaries WHERE event_id=${e.id} AND participant_id=${p.id} FOR UPDATE`;
 assert(input.expectedRevision===(prior?.revision||0),409,'다른 화면에서 조건이 바뀌었어요. 새로고침 후 다시 선택해 주세요.');
 const next=normalizeNetworkingBoundaries(input,jsonObject(prior?.payload)),revision=(prior?.revision||0)+1;
 if(prior&&JSON.stringify(normalizeNetworkingBoundaries(jsonObject(prior.payload)))===JSON.stringify(next))return ownBoundaryView(prior);
 await tx`INSERT INTO manna_networking_boundaries(event_id,participant_id,revision,payload,updated_at) VALUES(${e.id},${p.id},${revision},${JSON.stringify(next)}::text::jsonb,${date(now)}) ON CONFLICT(participant_id) DO UPDATE SET revision=EXCLUDED.revision,payload=EXCLUDED.payload,updated_at=EXCLUDED.updated_at`;
 const pending=await tx`SELECT q.* FROM manna_introductions q JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id WHERE q.event_id=${e.id} AND m.participant_id=${p.id} AND q.status='pending' LIMIT 1 FOR UPDATE OF q`;
 for(const q of pending)await closeIntroduction(tx,e,q,'cancelled',now,false);
 return ownBoundaryView({revision,payload:next});
}
const running=(e:any,now:number)=>e.status==='running'&&(!e.ends_at||+date(e.ends_at)>now);
function requireRunning(e:any,now:number){assert(running(e,now),423,e.status==='setup'?'진행자가 시작하면 소개를 받을 수 있어요.':'지금은 새 소개를 시작할 수 없어요.');}
function basicPerson(p:any){return {id:p.id,alias:p.alias,intro:p.intro||'',seek:p.seek||'',offer:p.offer||'',languages:languages(p)};}
function commonLanguages(people:any[]){return people.length?languages(people[0]).filter(lang=>lang!=='other'&&people.every(p=>languages(p).includes(lang))):[];}
function allows(preference:string,kind:string){return preference==='either'||preference===kind;}
async function notice(tx:any,eventId:string,person:string,message:string,now:number,introductionId:string,expectedStatus:string){await tx`INSERT INTO manna_outbox(event_id,participant_id,body,due_at,introduction_id,expected_intro_status) VALUES(${eventId},${person},${message},${date(now)},${introductionId},${expectedStatus})`;}
function requireSessionTime(e:any,kind:string,now:number){requireRunning(e,now);assert(+date(e.ends_at)-now>=((kind==='group'?15:12)+2)*60000,409,'남은 행사 시간이 짧아 새 만남을 시작할 수 없어요.');}
async function members(tx:any,eid:string,id:string){return tx`SELECT p.*,m.accepted,m.arrived,m.departed_at,m.continue_accepted,m.boundary_revision AS frozen_boundary_revision,m.boundary_snapshot FROM manna_introduction_members m JOIN manna_participants p ON p.id=m.participant_id AND p.event_id=m.event_id WHERE m.event_id=${eid} AND m.introduction_id=${id} ORDER BY p.id LIMIT 6`;}
async function moderatorInstalled(tx:any){const [r]=await tx`SELECT to_regclass('manna_moderator_agendas') IS NOT NULL AS installed`;return r?.installed===true;}
async function publishedTopics(tx:any,e:any){return await moderatorInstalled(tx)?publishedModeratorTopics(tx,e):[];}
export async function roamingModeratorView(tx:any,e:any,pid:string,now=new Date()){if(!await moderatorInstalled(tx))return null;return {topics:await publishedTopics(tx,e),ownTopic:await ownModeratorTopic(tx,e,pid),...await moderatorTopicQueueStatus(tx,e,pid),aiAvailable:aiHostAvailable(e),...await readGroupModeratorState(tx,e,pid,now)};}
export async function roamingModeratorOwnExport(tx:any,e:any,pid:string,after=''){
 assert(typeof after==='string'&&after.length<=80,400,'잘못된 커서예요.');
 const rows=await tx`SELECT c.round_id,c.choice,c.aggregate_consent,c.updated_at FROM manna_moderator_checkins c JOIN manna_moderator_rounds r ON r.event_id=c.event_id AND r.id=c.round_id WHERE c.event_id=${e.id} AND c.participant_id=${pid} AND c.round_id>${after} AND r.group_introduction_id IS NOT NULL ORDER BY c.round_id LIMIT 101`;
 return {ownTopic:await ownModeratorTopic(tx,e,pid),checkins:rows.slice(0,100),nextCursor:rows.length>100?rows[99].round_id:null};
}
async function restMembers(tx:any,eid:string,id:string){
 await tx`UPDATE manna_networking_readiness SET ready_until=NULL,topic_item_id=NULL,updated_at=now() WHERE event_id=${eid} AND participant_id IN(SELECT participant_id FROM manna_introduction_members WHERE event_id=${eid} AND introduction_id=${id})`;
 await tx`DELETE FROM manna_engagements WHERE event_id=${eid} AND introduction_id=${id}`;
}
async function closeIntroduction(tx:any,e:any,q:any,status:string,now:number,notify=false){
 if(!['pending','confirmed'].includes(q.status))return;
 await tx`UPDATE manna_introductions SET status=${status},ended_at=${date(now)},capacity_held=false,landmark_held=false,continuation_required=false WHERE id=${q.id} AND event_id=${e.id}`;
 await tx`UPDATE manna_introduction_extensions SET status='rejected',resolved_at=${date(now)} WHERE introduction_id=${q.id} AND event_id=${e.id} AND status='pending'`;
 await syncGroupModeratorRoundLifecycle(tx,e,q.id,'end',date(now));
 if(q.status==='confirmed')for(const member of await members(tx,e.id,q.id))await cancelRoundRemindersIfInstalled(tx,e.id,member.id,date(now));
 await restMembers(tx,e.id,q.id);
 if(notify)for(const p of await members(tx,e.id,q.id))if(!p.departed_at)await notice(tx,e.id,p.id,'만남이 마무리되었어요. 지금은 쉬는 중이며, 다음 소개는 직접 준비를 켜면 시작돼요.',now,q.id,status);
}
/** Must be called under the event row lock. Quiet, bounded expiry never ends an accepted meeting. */
export async function cancelInvalidTopicOffers(tx:any,e:any,at?:number|Date){
 const valid=new Set((await publishedTopics(tx,e)).map((r:any)=>r.id));
 const pending=await tx`SELECT * FROM manna_introductions WHERE event_id=${e.id} AND status='pending' AND moderator_topic_item_id IS NOT NULL`;
 for(const q of pending)if(!valid.has(q.moderator_topic_item_id))await closeIntroduction(tx,e,q,'cancelled',clock(at),false);
}
export async function expireNetworking(tx:any,event:any,at?:number|Date,participantId?:string){
 await cancelInvalidTopicOffers(tx,event,at);
 const now=clock(at),ended=event.status==='ended'||(event.ends_at&&+date(event.ends_at)<=now);
 const due=await tx`SELECT q.* FROM manna_introductions q WHERE q.event_id=${event.id} AND q.status='pending' AND (q.expires_at<=${date(now)} OR ${!!ended} OR EXISTS(SELECT 1 FROM manna_introduction_members m LEFT JOIN manna_networking_readiness r ON r.participant_id=m.participant_id AND r.event_id=m.event_id WHERE m.introduction_id=q.id AND (r.ready_until IS NULL OR r.ready_until<=${date(now)}))) ORDER BY CASE WHEN EXISTS(SELECT 1 FROM manna_introduction_members m WHERE m.introduction_id=q.id AND m.participant_id=${participantId||null}) THEN 0 ELSE 1 END,q.expires_at,q.id LIMIT 120 FOR UPDATE`;
 for(const q of due)await closeIntroduction(tx,event,q,ended?'cancelled':'expired',now,false);
 return {expired:due.length};
}
/** Host end makes all pending reservations inert; accepted conversations remain available to finish. */
export async function endNetworkingEvent(tx:any,event:any,at?:number|Date){
 const now=clock(at);
 // Set based, so ending a large event cannot leave more than a bounded batch actionable.
 await tx`UPDATE manna_introduction_extensions SET status='rejected',resolved_at=${date(now)} WHERE event_id=${event.id} AND status='pending' AND introduction_id IN(SELECT id FROM manna_introductions WHERE event_id=${event.id} AND status='pending')`;
 await tx`UPDATE manna_networking_readiness SET ready_until=NULL,updated_at=${date(now)} WHERE event_id=${event.id}`;
 await tx`DELETE FROM manna_engagements WHERE event_id=${event.id} AND introduction_id IN(SELECT id FROM manna_introductions WHERE event_id=${event.id} AND status='pending')`;
 await tx`UPDATE manna_introductions SET status='cancelled',ended_at=${date(now)},capacity_held=false,landmark_held=false WHERE event_id=${event.id} AND status='pending'`;
 return {ended:true};
}
/** GETs project due pending offers without changing engagement/readiness or delivering notices. */
async function effectiveIntroduction(tx:any,e:any,q:any,now:number){
 if(q.status!=='pending')return q;
 if(q.moderator_topic_item_id&&!(await publishedTopics(tx,e)).some((r:any)=>r.id===q.moderator_topic_item_id))return {...q,status:'cancelled'};
 const [invalid]=await tx`SELECT 1 FROM manna_introduction_members m LEFT JOIN manna_networking_readiness r ON r.event_id=m.event_id AND r.participant_id=m.participant_id WHERE m.event_id=${e.id} AND m.introduction_id=${q.id} AND (r.ready_until IS NULL OR r.ready_until<=${date(now)}) LIMIT 1`;
 const ended=e.status==='ended'||+date(e.ends_at)<=now;
 return ended||+date(q.expires_at)<=now||invalid?{...q,status:ended?'cancelled':'expired'}:q;
}
async function introView(tx:any,e:any,q:any,viewer:string){
 const people=await members(tx,e.id,q.id);
 assert(people.some(p=>p.id===viewer),404,'소개를 찾을 수 없어요.');
 const [ext]=await tx`SELECT * FROM manna_introduction_extensions WHERE event_id=${e.id} AND introduction_id=${q.id} ORDER BY created_at DESC,id DESC LIMIT 1`;
 const votes=ext?await tx`SELECT participant_id FROM manna_extension_votes WHERE event_id=${e.id} AND extension_id=${ext.id} AND accepted=true`:[];
 const feedback=await tx`SELECT recipient_id,did_meet,useful,followup,contact_method,contact_value,contact_consent FROM manna_networking_feedback WHERE event_id=${e.id} AND introduction_id=${q.id} AND author_id=${viewer} LIMIT 5`;
 const shared=await tx`SELECT theirs.author_id AS participant_id,theirs.contact_method,theirs.contact_value FROM manna_networking_feedback mine JOIN manna_networking_feedback theirs ON theirs.event_id=mine.event_id AND theirs.introduction_id=mine.introduction_id AND theirs.author_id=mine.recipient_id AND theirs.recipient_id=mine.author_id WHERE mine.event_id=${e.id} AND mine.introduction_id=${q.id} AND mine.author_id=${viewer} AND mine.followup AND theirs.followup AND mine.contact_consent AND theirs.contact_consent LIMIT 5`;
 const myPreferences=await tx`SELECT recipient_id,preference FROM manna_networking_preferences WHERE event_id=${e.id} AND author_id=${viewer} AND recipient_id IN(SELECT participant_id FROM manna_introduction_members WHERE event_id=${e.id} AND introduction_id=${q.id}) ORDER BY recipient_id LIMIT 5`;
 const confirmed=!!q.confirmed_at;
 const landmark=confirmed?(typeof q.landmark_snapshot==='string'?JSON.parse(q.landmark_snapshot):q.landmark_snapshot):null;
 const mine=people.find(p=>p.id===viewer),snapshot=jsonObject(mine?.boundary_snapshot);
 const group=q.moderator_topic_item_id&&mine&&!mine.departed_at?await readGroupModeratorState(tx,e,viewer):null;
 return {id:q.id,testMode:e.test_mode===true,kind:q.kind,status:q.status,automatic:q.origin==='automatic',ownerId:q.owner_id,expiresAt:q.expires_at,createdAt:q.created_at,durationMinutes:q.duration_minutes,bufferMinutes:q.buffer_minutes,generalArea:e.venue||'행사장',
  topic:q.moderator_question||null,moderatorTopic:q.moderator_topic_item_id?{id:q.moderator_topic_item_id,question:q.moderator_question}:null,round:group?.introductionId===q.id?group.round:null,
  myBoundarySnapshot:snapshot?{...snapshot,revision:mine.frozen_boundary_revision,maxGroupSize:6}:null,
  members:people.map(p=>({...basicPerson(p),accepted:p.accepted,arrived:p.arrived,departed:!!p.departed_at,continueAccepted:p.continue_accepted})),
  sharedCode:confirmed?q.shared_code:null,landmark,confirmedAt:q.confirmed_at,softEndsAt:q.soft_ends_at,reportedMet:q.reported_met,reportedMetMeaning:'참여자들의 도착 표시이며 실제 만남을 검증한 기록은 아니에요.',continuationRequired:q.continuation_required,continuationId:q.continuation_id,
  movementInstructions:confirmed?`${e.test_mode===true?'가상 테스트 · 실제 장소 안내 아님. 실제로 이동하지 마세요. ':''}${landmark.name}${landmark.description?' · '+landmark.description:''}에서 공통 코드 ${q.shared_code}를 확인해 주세요.${landmark.kind==='rendezvous'?' 모두 도착하면 통로를 비우고 대화할 수 있는 곳으로 함께 이동해 주세요.':''}`:null,
  extension:ext?{id:ext.id,minutes:ext.minutes,status:ext.status,requesterId:ext.requester_id,approvedIds:votes.map((v:any)=>v.participant_id)}:null,
  myFeedback:feedback.map((f:any)=>({recipientId:f.recipient_id,didMeet:f.did_meet,useful:f.useful,followup:f.followup,contact:f.contact_consent?{method:f.contact_method,value:f.contact_value,consent:true}:null})),
  myPreferences:myPreferences.map((f:any)=>({recipientId:f.recipient_id,preference:f.preference})),
  sharedContacts:shared.map((f:any)=>({participantId:f.participant_id,method:f.contact_method,value:f.contact_value}))};
}
async function readiness(tx:any,e:any,p:any,now:number){
 const [r]=await tx`SELECT * FROM manna_networking_readiness WHERE event_id=${e.id} AND participant_id=${p.id}`;
 const [busy]=await tx`SELECT introduction_id FROM manna_engagements WHERE event_id=${e.id} AND participant_id=${p.id}`;
 return {ready:!!r?.ready_until&&+date(r.ready_until)>now&&!busy,readyUntil:r?.ready_until||null,preference:r?.preference||p.preference||'pair',selectionMode:r?.selection_mode||'automatic',selectedTopicItemId:r?.topic_item_id||null};
}
async function state(tx:any,e:any,p:any,now:number){
 const [q]=await tx`SELECT q.* FROM manna_introductions q JOIN manna_introduction_members m ON m.introduction_id=q.id AND m.event_id=q.event_id LEFT JOIN manna_engagements busy ON busy.introduction_id=q.id AND busy.participant_id=m.participant_id WHERE q.event_id=${e.id} AND m.participant_id=${p.id} ORDER BY CASE WHEN busy.participant_id IS NOT NULL THEN 0 ELSE 1 END,q.created_at DESC,q.id DESC LIMIT 1`;
 const inbox=await tx`SELECT id,body,created_at FROM manna_notifications WHERE event_id=${e.id} AND participant_id=${p.id} ORDER BY id DESC LIMIT 20`;
 return {moderator:await roamingModeratorView(tx,e,p.id,date(now)),boundaries:await ownBoundaries(tx,e.id,p.id),readiness:await readiness(tx,e,p,now),introduction:q?await introView(tx,e,await effectiveIntroduction(tx,e,q,now),p.id):null,inbox,serverNow:date(now),eventStatus:e.status};
}
/** Current-event, membership-scoped history. Cursor is an opaque introduction ID;
 * the database resolves its timestamp so keyset ordering retains sub-millisecond precision. */
async function networkingHistory(tx:any,e:any,p:any,after:unknown){
 const cursor=after===undefined||after===null||after===''?null:text(after,100);
 if(cursor){
  const [anchor]=await tx`SELECT q.id FROM manna_introductions q JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id WHERE q.event_id=${e.id} AND q.id=${cursor} AND m.participant_id=${p.id} AND q.status IN ('confirmed','completed') AND q.confirmed_at IS NOT NULL`;
  assert(anchor,400,'지난 만남 목록을 새로고침해 주세요.');
 }
 const rows=cursor
  ?await tx`SELECT q.* FROM manna_introductions q JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id WHERE q.event_id=${e.id} AND m.participant_id=${p.id} AND q.status IN ('confirmed','completed') AND q.confirmed_at IS NOT NULL AND (q.created_at,q.id)<(SELECT created_at,id FROM manna_introductions WHERE event_id=${e.id} AND id=${cursor}) ORDER BY q.created_at DESC,q.id DESC LIMIT 11`
  :await tx`SELECT q.* FROM manna_introductions q JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id WHERE q.event_id=${e.id} AND m.participant_id=${p.id} AND q.status IN ('confirmed','completed') AND q.confirmed_at IS NOT NULL ORDER BY q.created_at DESC,q.id DESC LIMIT 11`;
 const page=rows.slice(0,10),history=[];
 for(const q of page)history.push(await introView(tx,e,q,p.id));
 return {history,nextCursor:rows.length>10?page[page.length-1].id:null};
}
async function allocate(tx:any,e:any,q:any,people:any[],now:number){
 const [{n}]=await tx`SELECT count(*)::integer AS n FROM manna_introduction_members m JOIN manna_introductions q ON q.id=m.introduction_id AND q.event_id=m.event_id WHERE q.event_id=${e.id} AND q.capacity_held=true AND m.departed_at IS NULL`;
 assert(Number.isInteger(e.conversation_capacity)&&e.conversation_capacity>0&&n+people.length<=e.conversation_capacity,409,'지금 대화 자리가 모두 사용 중이에요. 잠시 후 다시 확인해 주세요.');
 const needsAccess=people.some(p=>p.access_needs==='step_free');
 const landmarks=list(e.landmarks).filter((l:any)=>l&&typeof l.id==='string'&&typeof l.name==='string'&&['rendezvous','conversation'].includes(l.kind)&&Number.isInteger(l.capacity)&&l.capacity>0&&(!needsAccess||l.accessible===true));
 const occupied=await tx`SELECT q.landmark_id,count(*)::integer AS n FROM manna_introductions q JOIN manna_introduction_members m ON m.introduction_id=q.id AND m.event_id=q.event_id WHERE q.event_id=${e.id} AND q.landmark_held=true AND m.departed_at IS NULL GROUP BY q.landmark_id`;
 const spot=landmarks.find((l:any)=>Number(occupied.find((o:any)=>o.landmark_id===l.id)?.n||0)+people.length<=l.capacity);
 assert(spot,409,needsAccess?'확인된 접근 가능한 만남 지점이 지금 사용 중이에요. 진행자에게 안내를 요청해 주세요.':'만남 지점이 지금 사용 중이에요. 잠시 후 다시 확인해 주세요.');
 const safeSpot={id:spot.id,name:spot.name,description:typeof spot.description==='string'?spot.description:'',kind:spot.kind,accessible:spot.accessible===true};
 // 40 bits plus event-scoped collision check. It is an encounter label, never an authentication token.
 let code='';for(let i=0;i<5;i++){code=uid().replaceAll('-','').slice(0,10).toUpperCase();const taken=await tx`SELECT id FROM manna_introductions WHERE event_id=${e.id} AND shared_code=${code} AND status='confirmed' LIMIT 1`;if(!taken.length)break;code='';}assert(code,503,'잠시 후 다시 시도해 주세요.');
 await tx`UPDATE manna_introductions SET status='confirmed',confirmed_at=${date(now)},soft_ends_at=${date(now+(q.duration_minutes+2)*60000)},landmark_id=${spot.id},landmark_snapshot=${JSON.stringify(safeSpot)}::text::jsonb,shared_code=${code},capacity_held=true,landmark_held=true WHERE event_id=${e.id} AND id=${q.id}`;
 await tx`UPDATE manna_networking_readiness SET ready_until=NULL,updated_at=${date(now)} WHERE event_id=${e.id} AND participant_id IN(SELECT participant_id FROM manna_introduction_members WHERE introduction_id=${q.id})`;
 for(const p of people)await notice(tx,e.id,p.id,'모두 소개를 수락했어요. 만남 카드에서 공통 코드와 이동 안내를 확인해 주세요.',now,q.id,'confirmed');
}
async function requireHeldCapacity(tx:any,e:any,q:any,active:any[]){
 assert(q.capacity_held===true,409,'대화 자리 상태를 확인할 수 없어요. 진행자에게 확인해 주세요.');
 const held=await tx`SELECT participant_id FROM manna_engagements WHERE event_id=${e.id} AND introduction_id=${q.id}`;
 assert(active.every(p=>held.some((h:any)=>h.participant_id===p.id)),409,'만남 구성이 바뀌었어요. 현재 카드를 다시 확인해 주세요.');
 const [{n}]=await tx`SELECT count(*)::integer AS n FROM manna_introduction_members m JOIN manna_introductions q ON q.id=m.introduction_id AND q.event_id=m.event_id WHERE q.event_id=${e.id} AND q.capacity_held AND m.departed_at IS NULL`;
 assert(n<=e.conversation_capacity,409,'진행자가 확인한 대화 수용 인원을 초과해 시간을 연장할 수 없어요.');
}
async function depart(tx:any,e:any,q:any,pid:string,now:number){
 await syncGroupModeratorRoundLifecycle(tx,e,q.id,'end',date(now));
 const people=await members(tx,e.id,q.id),self=people.find(p=>p.id===pid);
 assert(self,404,'소개를 찾을 수 없어요.');
 if(q.status!=='confirmed'||self.departed_at)return;
 await cancelRoundRemindersIfInstalled(tx,e.id,pid,date(now));
 if(await moderatorInstalled(tx)){await tx`DELETE FROM manna_moderator_topics WHERE event_id=${e.id} AND participant_id=${pid}`;await cancelInvalidTopicOffers(tx,e,now);}
 const remaining=people.filter(p=>!p.departed_at&&p.id!==pid);
 if(q.kind==='pair'||remaining.length<2){await closeIntroduction(tx,e,q,'completed',now,true);return;}
 await tx`UPDATE manna_introduction_members SET departed_at=${date(now)},arrived=false,continue_accepted=false WHERE event_id=${e.id} AND introduction_id=${q.id} AND participant_id=${pid}`;
 await tx`DELETE FROM manna_engagements WHERE event_id=${e.id} AND participant_id=${pid} AND introduction_id=${q.id}`;
 await tx`UPDATE manna_networking_readiness SET ready_until=NULL,topic_item_id=NULL,updated_at=${date(now)} WHERE event_id=${e.id} AND participant_id=${pid}`;
 await tx`UPDATE manna_introduction_members SET continue_accepted=false WHERE event_id=${e.id} AND introduction_id=${q.id} AND departed_at IS NULL`;
 await tx`UPDATE manna_introductions SET continuation_required=true,continuation_id=${uid()},reported_met=false WHERE event_id=${e.id} AND id=${q.id}`;
 await tx`UPDATE manna_introduction_extensions SET status='rejected',resolved_at=${date(now)} WHERE event_id=${e.id} AND introduction_id=${q.id} AND status='pending'`;
 await notice(tx,e.id,pid,'만남에서 나왔어요. 지금은 쉬는 중이에요.',now,q.id,'confirmed');
 for(const p of remaining)await notice(tx,e.id,p.id,'한 분이 만남을 마쳤어요. 남은 분들은 계속 대화할지 직접 선택해 주세요.',now,q.id,'confirmed');
}
/** Call before a participant deletion, while holding the event lock. */
export async function leaveNetworkingParticipant(tx:any,event:any,participantId:string,at?:number|Date){
 const now=clock(at);const [q]=await tx`SELECT q.* FROM manna_engagements g JOIN manna_introductions q ON q.id=g.introduction_id AND q.event_id=g.event_id WHERE g.event_id=${event.id} AND g.participant_id=${participantId}`;
 if(q?.status==='pending')await closeIntroduction(tx,event,q,'cancelled',now,false);
 else if(q?.status==='confirmed')await depart(tx,event,q,participantId,now);
}

/** Filter impossible routing conditions before the bounded sample. This never changes
 * a person's requirements or readiness; they become eligible again when space permits. */
async function discoveryWindow(tx:any,e:any,now:number){
 const [{n}]=await tx`SELECT count(*)::integer AS n FROM manna_introduction_members m JOIN manna_introductions q ON q.id=m.introduction_id AND q.event_id=m.event_id WHERE q.event_id=${e.id} AND q.status IN ('pending','confirmed') AND m.departed_at IS NULL`;
 const available=Math.max(0,Number(e.conversation_capacity)-n);
 const occupied=await tx`SELECT q.landmark_id,count(*)::integer AS n FROM manna_introductions q JOIN manna_introduction_members m ON m.introduction_id=q.id AND m.event_id=q.event_id WHERE q.event_id=${e.id} AND q.landmark_held AND m.departed_at IS NULL GROUP BY q.landmark_id`;
 const spots=list(e.landmarks).filter((s:any)=>s&&Number.isInteger(s.capacity)&&s.capacity>=2&&['rendezvous','conversation'].includes(s.kind)).map((s:any)=>({...s,free:s.capacity-Number(occupied.find((o:any)=>o.landmark_id===s.id)?.n||0)}));
 const possible=(size:number,minutes:number,access:boolean)=>available>=size&&+date(e.ends_at)-now>=minutes*60000&&spots.some((s:any)=>s.free>=size&&(!access||s.accessible===true));
 return {available,spots,pair:possible(2,14,false),group:possible(3,17,false),accessPair:possible(2,14,true),accessGroup:possible(3,17,true)};
}

/** Bounded incremental matching. Caller must hold the event row lock. No participant consent is inferred. */
export async function proposeNetworkingBatch(tx:any,event:any,limit=12,at?:number|Date,participantId?:string){
 const now=clock(at),e=event,count=Math.max(0,Math.min(12,Math.floor(limit)));
 if(e.meeting_mode==='table'||!running(e,now)||!Number.isInteger(e.conversation_capacity)||e.conversation_capacity<2||!count)return {proposed:0,...noMatch(undefined,true)};
 // Nothing found means no writes at all, including expiry cleanup performed for this attempt.
 await tx`SAVEPOINT networking_batch`;
 const empty=async()=>{await tx`ROLLBACK TO SAVEPOINT networking_batch`;await tx`RELEASE SAVEPOINT networking_batch`;return {proposed:0,...noMatch(undefined,true)};};
 await expireNetworking(tx,e,now,participantId);
 const window=await discoveryWindow(tx,e,now);if(!window.pair&&!window.group)return empty();
 const seed=participantId?await ownBoundaries(tx,e.id,participantId):null;
 if(participantId&&!seed?.configured)return empty();
 const rotation=Math.floor(now/30000);
 // Stratify by the explicitly agreed core, then rotate bounded six-person windows.
 // Different-purpose or impossible large cohorts cannot permanently hide a later pair.
 // Rotation is derived from time, so a no-match attempt never writes a fairness cursor.
 const pool=await withBoundaries(tx,e.id,await tx`WITH eligible AS (
 SELECT p.*,r.topic_item_id AS selected_topic_item_id,r.preference AS ready_preference,
 row_number() OVER(PARTITION BY COALESCE(r.topic_item_id,''),b.payload->>'purpose',b.payload->>'depth',b.payload->>'desiredSize' ORDER BY r.updated_at,p.id) AS cohort_row,
 count(*) OVER(PARTITION BY COALESCE(r.topic_item_id,''),b.payload->>'purpose',b.payload->>'depth',b.payload->>'desiredSize') AS cohort_size,
 dense_rank() OVER(ORDER BY COALESCE(r.topic_item_id,''),b.payload->>'purpose',b.payload->>'depth',b.payload->>'desiredSize') AS cohort_number
 FROM manna_participants p JOIN manna_networking_readiness r ON r.event_id=p.event_id AND r.participant_id=p.id JOIN manna_networking_boundaries b ON b.event_id=p.event_id AND b.participant_id=p.id
 WHERE p.event_id=${e.id} AND r.ready_until>${date(now)} AND r.selection_mode='automatic' AND p.consent_at IS NOT NULL AND NOT EXISTS(SELECT 1 FROM manna_engagements g WHERE g.participant_id=p.id)
 AND (${!participantId} OR p.id=${participantId||null} OR (b.payload->>'purpose'=${seed?.purpose||''} AND b.payload->>'depth'=${seed?.depth||''} AND b.payload->>'desiredSize'=${String(seed?.desiredSize||'')} AND (${seed?.identityPreference==='any'} OR b.payload->>'identityMode'=${seed?.identityPreference||''}) AND (b.payload->>'identityPreference'='any' OR b.payload->>'identityPreference'=${seed?.identityMode||''})))
 AND p.languages ?| ARRAY['ko','en','ja','zh','es','fr','de']
 AND (b.payload->>'desiredSize')::integer<=${window.available}
 AND EXISTS(SELECT 1 FROM jsonb_array_elements(${JSON.stringify(window.spots)}::text::jsonb) spot WHERE (spot->>'free')::integer>=(b.payload->>'desiredSize')::integer AND (p.access_needs<>'step_free' OR spot->>'accessible'='true'))
 AND ((r.preference IN ('pair','either') AND b.payload->>'desiredSize'='2' AND ((${window.pair} AND p.access_needs<>'step_free') OR (${window.accessPair} AND p.access_needs='step_free'))) OR (r.preference IN ('group','either') AND b.payload->>'desiredSize' IN ('3','4','5','6') AND ((${window.group} AND p.access_needs<>'step_free') OR (${window.accessGroup} AND p.access_needs='step_free'))))
 ), rotated AS (SELECT *,mod(cohort_row-1+${rotation*6},cohort_size) AS cohort_position,max(cohort_number) OVER() AS cohort_total FROM eligible)
 SELECT * FROM rotated ORDER BY CASE WHEN id=${participantId||null} THEN 0 ELSE 1 END,floor(cohort_position/6),mod(cohort_number-1+${rotation*20},cohort_total),cohort_position,id LIMIT 120`);
 if(pool.length<2)return empty();
 const published=new Map((await publishedTopics(tx,e)).map((t:any)=>[t.id,t]));
 const ids=pool.map((p:any)=>p.id),encoded=JSON.stringify(ids);
 const avoids=await tx`SELECT author_id,recipient_id FROM manna_networking_preferences WHERE event_id=${e.id} AND preference='avoid' AND author_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) AND recipient_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) UNION SELECT author_id,recipient_id FROM manna_participant_blocks WHERE event_id=${e.id} AND author_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb)) AND recipient_id IN (SELECT jsonb_array_elements_text(${encoded}::text::jsonb))`;
 const excluded=new Set(avoids.flatMap((r:any)=>[JSON.stringify([r.author_id,r.recipient_id]),JSON.stringify([r.recipient_id,r.author_id])]));
 const compatible=(a:any,b:any)=>(a.selected_topic_item_id||null)===(b.selected_topic_item_id||null)&&!excluded.has(JSON.stringify([a.id,b.id]))&&coreCompatible(a,b);
 let available=window.available,proposed=0,budget=NETWORKING_RULES.searchNodes;const used=new Set<string>(),spots=window.spots;
 const physical=(people:any[],size=people.length)=>spots.find((s:any)=>s.free>=size&&(!people.some(p=>p.access_needs==='step_free')||s.accessible===true));
 for(const [seedIndex,seed] of pool.entries()){
  if(proposed>=count||available<2||budget<=0)break;if(used.has(seed.id))continue;
  const topic:any=seed.selected_topic_item_id?published.get(seed.selected_topic_item_id):null;if(seed.selected_topic_item_id&&!topic)continue;
  const boundary=boundaryOf(seed);if(!boundary)continue;
  const size=boundary.desiredSize,kind=size===2?'pair':'group';
  if(available<size||!allows(seed.ready_preference,kind)||+date(e.ends_at)-now<(topic?17:kind==='pair'?14:17)*60000||!physical([seed],size))continue;
  const peers=pool.filter((c:any)=>c.id!==seed.id&&!used.has(c.id)&&allows(c.ready_preference,kind)&&compatible(seed,c)&&commonLanguages([seed,c]).length).sort((a:any,b:any)=>scoreCandidate(seed,b).score-scoreCandidate(seed,a).score||a.id.localeCompare(b.id));
  let people:any[]=[],best=-1,solutions=0,seedBudget=participantId&&seed.id===participantId?budget:Math.max(16,Math.floor(budget/Math.max(1,pool.length-seedIndex)));const selected=[seed];
  const search=(start:number)=>{
   if(--budget<0||--seedBudget<0||solutions>=32||selected.length+peers.length-start<size||!networkingBoundaryCompatible(selected,true))return;
   // Prune an impossible minimum using actual self-declarations still in this pool.
   // This is an upper bound, so it cannot reject a group that could meet the rule.
   const remaining=size-selected.length;
   if(selected.some(p=>boundaryOf(p)!.composition.filter(r=>r.strength==='hard').some(r=>{
    const known=selected.filter(c=>r.values.includes(attributeValue(boundaryOf(c)!,r.attribute))).length;
    const possible=peers.slice(start).filter(c=>r.values.includes(attributeValue(boundaryOf(c)!,r.attribute))).length;
    return known+Math.min(remaining,possible)<r.min;
   })))return;
   if(selected.length===size){const score=desiredScore(selected);solutions++;if(score>best){people=[...selected];best=score;}return;}
   for(let i=start;i<peers.length&&budget>0&&seedBudget>0&&solutions<32;i++){const c=peers[i];if(selected.every(p=>compatible(p,c))&&commonLanguages([...selected,c]).length&&physical([...selected,c],size)){selected.push(c);search(i+1);selected.pop();}}
  };
  search(0);if(!people.length||!networkingBoundaryCompatible(people))continue;
  const spot=physical(people);if(!spot)continue;
  const id=uid();await tx`INSERT INTO manna_introductions(id,event_id,owner_id,origin,kind,expires_at,created_at,duration_minutes,moderator_topic_item_id,moderator_question,moderator_agenda_id) VALUES(${id},${e.id},${seed.id},'automatic',${kind},${date(now+120000)},${date(now)},${topic?15:kind==='pair'?12:15},${topic?.id||null},${topic?.question||null},${topic?.agendaId||null})`;
  for(const person of people){await tx`INSERT INTO manna_introduction_members(event_id,introduction_id,participant_id,accepted,boundary_revision,boundary_snapshot) VALUES(${e.id},${id},${person.id},false,${person.boundary_revision},${JSON.stringify(boundaryOf(person))}::text::jsonb)`;await tx`INSERT INTO manna_engagements(participant_id,event_id,introduction_id) VALUES(${person.id},${e.id},${id})`;used.add(person.id);await notice(tx,e.id,person.id,'새 소개가 있어요. 서로의 소개를 보고 만날지 선택해 주세요.',now,id,'pending');}
  available-=people.length;spot.free-=people.length;proposed++;
 }
 if(!proposed)return empty();
 await tx`RELEASE SAVEPOINT networking_batch`;return {proposed};
}

/** Authenticated host-only roster projection. Never exposes feedback or private preferences. */
export async function networkingRoster(tx:any,e:any,after:unknown,at?:number|Date,search:unknown=''){
 const now=clock(at),cursor=after===undefined||after===null||after===''?'':text(after,100);
 assert(typeof search==='string',400,'검색어를 확인해 주세요.');const term=search.trim()?text(search,80):'',pattern='%'+term.replace(/[\\%_]/g,'\\$&')+'%';
 const rows=await tx`SELECT p.id,p.alias,q.id AS introduction_id,
 CASE WHEN q.status='confirmed' THEN 'matched'
 WHEN q.status='pending' AND q.expires_at>${date(now)} AND ${e.status!=='ended'&&+date(e.ends_at)>now} AND NOT EXISTS(SELECT 1 FROM manna_introduction_members m LEFT JOIN manna_networking_readiness rr ON rr.event_id=m.event_id AND rr.participant_id=m.participant_id WHERE m.event_id=q.event_id AND m.introduction_id=q.id AND (rr.ready_until IS NULL OR rr.ready_until<=${date(now)})) THEN 'pending'
 WHEN q.id IS NULL AND r.ready_until>${date(now)} AND ${e.status!=='ended'&&+date(e.ends_at)>now} THEN 'waiting' ELSE 'resting' END AS status
 FROM manna_participants p LEFT JOIN manna_networking_readiness r ON r.event_id=p.event_id AND r.participant_id=p.id LEFT JOIN manna_engagements g ON g.event_id=p.event_id AND g.participant_id=p.id LEFT JOIN manna_introductions q ON q.event_id=g.event_id AND q.id=g.introduction_id
 WHERE p.event_id=${e.id} AND p.id>${cursor} AND (${!term} OR p.alias ILIKE ${pattern} ESCAPE '\\') ORDER BY p.id LIMIT 101`;
 const totals=await tx`SELECT status,count(*)::integer AS n FROM (
 SELECT CASE WHEN q.status='confirmed' THEN 'matched'
 WHEN q.status='pending' AND q.expires_at>${date(now)} AND ${e.status!=='ended'&&+date(e.ends_at)>now} AND NOT EXISTS(SELECT 1 FROM manna_introduction_members m LEFT JOIN manna_networking_readiness rr ON rr.event_id=m.event_id AND rr.participant_id=m.participant_id WHERE m.event_id=q.event_id AND m.introduction_id=q.id AND (rr.ready_until IS NULL OR rr.ready_until<=${date(now)})) THEN 'pending'
 WHEN q.id IS NULL AND r.ready_until>${date(now)} AND ${e.status!=='ended'&&+date(e.ends_at)>now} THEN 'waiting' ELSE 'resting' END AS status
 FROM manna_participants p LEFT JOIN manna_networking_readiness r ON r.event_id=p.event_id AND r.participant_id=p.id LEFT JOIN manna_engagements g ON g.event_id=p.event_id AND g.participant_id=p.id LEFT JOIN manna_introductions q ON q.event_id=g.event_id AND q.id=g.introduction_id WHERE p.event_id=${e.id} AND (${!term} OR p.alias ILIKE ${pattern} ESCAPE '\\')) roster GROUP BY status`;
 const page=rows.slice(0,100),introIds=[...new Set(page.filter((p:any)=>['pending','matched'].includes(p.status)).map((p:any)=>p.introduction_id))];
 const peers=introIds.length?await tx`SELECT m.introduction_id,p.id,p.alias FROM manna_introduction_members m JOIN manna_participants p ON p.event_id=m.event_id AND p.id=m.participant_id WHERE m.event_id=${e.id} AND m.introduction_id IN (SELECT jsonb_array_elements_text(${JSON.stringify(introIds)}::text::jsonb)) AND m.departed_at IS NULL ORDER BY p.id LIMIT 600`:[];
 const counts={total:totals.reduce((n:number,r:any)=>n+r.n,0),resting:0,waiting:0,pending:0,matched:0};for(const r of totals)counts[r.status as 'resting'|'waiting'|'pending'|'matched']=r.n;
 return {participants:page.map((p:any)=>({id:p.id,alias:p.alias,status:p.status,counterparts:['pending','matched'].includes(p.status)?peers.filter((c:any)=>c.introduction_id===p.introduction_id&&c.id!==p.id).map((c:any)=>({id:c.id,alias:c.alias})):[]})),counts,nextCursor:rows.length>100?page[99].id:null};
}

export async function networkingAction(ctx:Context):Promise<any|null>{
 const {sql,event,participant,method}=ctx,input=ctx.input||{},action=ctx.action.replace(/^\/+|\/+$/g,'');
 const match=action.match(/^introductions\/([^/]+)\/(accept|cancel|arrive|finish|continue|extend|extension-response|feedback|preference)$/);
 if(!(['state','candidates','discovery','history'].includes(action)&&method==='GET')&&!(['ready','introductions','boundaries'].includes(action)&&method==='POST')&&!(match&&method==='POST'))return null;
 assert(!participant.isAgent,403,'만남 선택은 참가자 화면에서 직접 해 주세요.');
 assert(typeof ctx.authorize==='function',500,'참여 권한을 확인할 수 없어요.');
 const failure=Symbol('networking-failure');
 const result=await sql.begin(async(tx:any)=>{
  const [e]=method==='GET'?await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR SHARE`:await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR UPDATE`;assert(e,404,'행사를 찾을 수 없어요.');
  assert(e.meeting_mode!=='table',409,'한 테이블 행사에서는 테이블 화면을 이용해 주세요.');
  let p=await ctx.authorize(tx,e);assert(p&&p.id===participant.id&&p.event_id===e.id,401,'참여 권한이 종료되었어요.');
  const now=clock(ctx.now); // Read time after any wait for the event lock/authentication.
  if(method!=='GET'&&action!=='introductions')await expireNetworking(tx,e,now,p.id);
  // Keep due cleanup durable even if the requested mutation is rejected.
  // A savepoint prevents partial accepts/capacity allocation on error.
  await tx`SAVEPOINT networking_action`;
  try {
  if(action==='state')return state(tx,e,p,now);
  if(action==='boundaries'){const boundaries=await saveBoundaries(tx,e,p,input,now);return {...await state(tx,e,p,now),boundaries};}
  if(action==='history'){assert(!participant.isAgent,403,'지난 만남과 연락처는 참가자 화면에서 직접 확인해 주세요.');return networkingHistory(tx,e,p,input.after);}
  if(action==='ready'){
   assert(typeof input.ready==='boolean',400,'준비 상태를 선택해 주세요.');const prior=await readiness(tx,e,p,now),pref=input.preference||prior.preference,mode=input.selectionMode??prior.selectionMode;assert(preferences.includes(pref),400,'만남 방식을 선택해 주세요.');assert(selectionModes.includes(mode),400,'소개를 고르는 방식을 선택해 주세요.');
   const [busy]=await tx`SELECT introduction_id FROM manna_engagements WHERE participant_id=${p.id} AND event_id=${e.id}`;
   const topicItemId=input.topicItemId===undefined?prior.selectedTopicItemId:input.topicItemId;assert(topicItemId===null||typeof topicItemId==='string'&&topicItemId.length<=80,400,'주제를 확인해 주세요.');
   if(input.ready&&topicItemId)await assertPublishedModeratorTopic(tx,e,topicItemId);
   if(input.ready){const boundary=await ownBoundaries(tx,e.id,p.id);assert(boundary.configured,400,'만남 목적, 깊이, 공개 방식과 인원을 먼저 직접 선택해 주세요.');assert(allows(pref,boundary.desiredSize===2?'pair':'group'),400,'선택한 만남 인원과 준비 방식을 확인해 주세요.');assert(['setup','running','paused'].includes(e.status)&&+date(e.ends_at)>now,423,'종료된 행사에서는 새 소개를 준비할 수 없어요.');assert(!busy,409,'현재 소개를 마친 뒤 준비를 다시 켤 수 있어요.');
    if(input.languages!==undefined){assert(Array.isArray(input.languages)&&input.languages.length>=1&&input.languages.length<=8&&input.languages.every((v:any)=>['ko','en','ja','zh','es','fr','de','other'].includes(v))&&new Set(input.languages).size===input.languages.length,400,'대화할 수 있는 언어를 선택해 주세요.');await tx`UPDATE manna_participants SET languages=${JSON.stringify(input.languages)}::text::jsonb WHERE event_id=${e.id} AND id=${p.id}`;p={...p,languages:input.languages};}
    assert(languages(p).length>0,400,'대화할 수 있는 언어를 하나 이상 선택해 주세요.');
   }
   if(!input.ready&&busy){const [pending]=await tx`SELECT * FROM manna_introductions WHERE event_id=${e.id} AND id=${busy.introduction_id} AND status='pending'`;if(pending)await closeIntroduction(tx,e,pending,'cancelled',now,false);}
   await tx`INSERT INTO manna_networking_readiness(participant_id,event_id,ready_until,preference,updated_at,selection_mode,topic_item_id) VALUES(${p.id},${e.id},${input.ready?date(now+600000):null},${pref},${date(now)},${mode},${topicItemId}) ON CONFLICT(participant_id) DO UPDATE SET ready_until=EXCLUDED.ready_until,preference=EXCLUDED.preference,updated_at=EXCLUDED.updated_at,selection_mode=EXCLUDED.selection_mode,topic_item_id=EXCLUDED.topic_item_id`;
   const matched=input.ready&&mode==='automatic'&&running(e,now)?await proposeNetworkingBatch(tx,e,1,now,p.id):null;
   const result=await state(tx,e,p,now);return matched&&result.readiness.ready?{...result,...noMatch(result.boundaries,true)}:result;
  }
  if(action==='candidates'||action==='discovery'){
   const browse=action==='discovery',mine=await readiness(tx,e,p,now),[own]=await withBoundaries(tx,e.id,[p]),boundary=boundaryOf(own),cursor=input.after===undefined||input.after===null||input.after===''?'':text(input.after,100);
   if(!boundary||!running(e,now)||(!browse&&!mine.ready))return {candidates:[],nextCursor:null,...noMatch(boundary)};
   const [held]=await tx`SELECT q.* FROM manna_engagements g JOIN manna_introductions q ON q.id=g.introduction_id AND q.event_id=g.event_id WHERE g.event_id=${e.id} AND g.participant_id=${p.id}`;
   if(held&&['pending','confirmed'].includes((await effectiveIntroduction(tx,e,held,now)).status))return {candidates:[],nextCursor:null};
   const window=await discoveryWindow(tx,e,now),needsAccess=p.access_needs==='step_free';
   const pair=boundary.desiredSize===2&&allows(mine.preference,'pair')&&(needsAccess?window.accessPair:window.pair),group=boundary.desiredSize>2&&allows(mine.preference,'group')&&(needsAccess?window.accessGroup:window.group);
   if(!pair&&!group)return {candidates:[],nextCursor:null,...noMatch(boundary)};
   const pool=await tx`SELECT p.*,r.topic_item_id AS selected_topic_item_id,r.preference AS ready_preference FROM manna_participants p JOIN manna_networking_readiness r ON r.participant_id=p.id AND r.event_id=p.event_id JOIN manna_networking_boundaries b ON b.event_id=p.event_id AND b.participant_id=p.id WHERE p.event_id=${e.id} AND p.id<>${p.id} AND p.id>${browse?cursor:''} AND p.consent_at IS NOT NULL AND r.ready_until>${date(now)} AND NOT EXISTS(SELECT 1 FROM manna_engagements g WHERE g.participant_id=p.id)
   AND r.topic_item_id IS NOT DISTINCT FROM ${mine.selectedTopicItemId}
   AND b.payload->>'purpose'=${boundary.purpose} AND b.payload->>'depth'=${boundary.depth} AND b.payload->>'desiredSize'=${String(boundary.desiredSize)}
   AND (${boundary.identityPreference==='any'} OR b.payload->>'identityMode'=${boundary.identityPreference}) AND (b.payload->>'identityPreference'='any' OR b.payload->>'identityPreference'=${boundary.identityMode})
   AND NOT EXISTS(SELECT 1 FROM manna_networking_preferences f WHERE f.event_id=${e.id} AND f.preference='avoid' AND ((f.author_id=${p.id} AND f.recipient_id=p.id) OR (f.recipient_id=${p.id} AND f.author_id=p.id)))
   AND NOT EXISTS(SELECT 1 FROM manna_participant_blocks f WHERE f.event_id=${e.id} AND ((f.author_id=${p.id} AND f.recipient_id=p.id) OR (f.recipient_id=${p.id} AND f.author_id=p.id)))
   AND ((${browse&&languages(p).length===0} AND p.languages ?| ARRAY['ko','en','ja','zh','es','fr','de']) OR EXISTS(SELECT 1 FROM jsonb_array_elements_text(p.languages) lang WHERE ${JSON.stringify(languages(p).filter(lang=>lang!=='other'))}::text::jsonb ? lang.value))
   AND ((r.preference IN ('pair','either') AND ${pair} AND ((p.access_needs<>'step_free') OR ${window.accessPair})) OR (r.preference IN ('group','either') AND ${group} AND ((p.access_needs<>'step_free') OR ${window.accessGroup})))
   ORDER BY p.id LIMIT ${browse?13:120}`;
   const page=browse?pool.slice(0,12):pool;
   const configured=await withBoundaries(tx,e.id,page);
   let candidates=configured.filter((c:any)=>networkingBoundaryCompatible([own,c],boundary.desiredSize>2)).map((c:any)=>{
    const a=scoreCandidate({seek:p.seek||'',offer:''},{seek:'',offer:c.offer||''}).score>0,b=scoreCandidate({seek:c.seek||'',offer:''},{seek:'',offer:p.offer||''}).score>0;
    return {...basicPerson(c),preference:c.ready_preference,commonLanguages:commonLanguages([p,c]),reason:languages(p).length===0?'대화할 언어를 선택한 뒤 서로의 소개를 확인해 주세요.':a&&b?'서로 찾는 도움과 나눌 수 있는 경험이 이어져요.':a||b?'한쪽의 관심사와 다른 쪽의 경험이 이어져요. 서로의 소개를 확인해 주세요.':'공통 언어로 대화할 수 있어요. 서로의 소개를 확인해 주세요.',mutualBenefit:a&&b,_score:Number(a)+Number(b)};
   });
   if(!browse)candidates=candidates.sort((a:any,b:any)=>b._score-a._score).slice(0,8);
   return {candidates:candidates.map(({_score,...c}:any)=>c),nextCursor:browse&&pool.length>12?page[page.length-1].id:null,...(!candidates.length?noMatch(boundary,true):{})};
  }
  if(action==='introductions'){
   const targets=input.targetIds;assert(Array.isArray(targets)&&targets.length>=1&&targets.length<=5&&targets.every((v:any)=>typeof v==='string'&&v.length>0&&v.length<=100)&&new Set(targets).size===targets.length&&!targets.includes(p.id),400,'나를 포함해 최대 6명, 다른 참가자 1~5명을 선택해 주세요.');
   const key=input.requestId===undefined?null:text(input.requestId,100);
   if(key){const [existing]=await tx`SELECT * FROM manna_introductions WHERE event_id=${e.id} AND owner_id=${p.id} AND request_key=${key}`;if(existing){const prior=(await members(tx,e.id,existing.id)).map(c=>c.id).filter(id=>id!==p.id).sort();assert(JSON.stringify(prior)===JSON.stringify([...targets].sort()),409,'같은 요청 번호로 다른 소개를 만들 수 없어요.');return {introduction:await introView(tx,e,existing,p.id)};}}
   const kind=targets.length===1?'pair':'group';requireSessionTime(e,kind,now);let people:any[]=[];const ids=[p.id,...targets],own=await ownBoundaries(tx,e.id,p.id);
   const unmatched=async()=>{await tx`ROLLBACK TO SAVEPOINT networking_action`;return noMatch(own);};
   assert(!await hasExclusion(tx,e.id,ids),409,unavailable);
   await expireNetworking(tx,e,now,p.id);
   for(const id of [p.id,...targets].sort()){
    const [person]=await tx`SELECT p.*,r.topic_item_id AS selected_topic_item_id,r.preference AS ready_preference,r.ready_until FROM manna_participants p JOIN manna_networking_readiness r ON r.event_id=p.event_id AND r.participant_id=p.id WHERE p.event_id=${e.id} AND p.id=${id} FOR UPDATE OF p,r`;
    assert(person&&person.consent_at&&person.ready_until&&+date(person.ready_until)>now&&allows(person.ready_preference,kind),409,unavailable);
    const [busy]=await tx`SELECT participant_id FROM manna_engagements WHERE participant_id=${id}`;assert(!busy,409,unavailable);people.push(person);
   }
   if(!people.every(c=>(c.selected_topic_item_id||null)===(people[0].selected_topic_item_id||null)))return unmatched();
   const topic=people[0].selected_topic_item_id?await assertPublishedModeratorTopic(tx,e,people[0].selected_topic_item_id):null;
   if(topic)assert(+date(e.ends_at)-now>=17*60000,409,'남은 행사 시간이 짧아요.');
   if(!commonLanguages(people).length)return unmatched();
   people=await withBoundaries(tx,e.id,people);if(!networkingBoundaryCompatible(people))return unmatched();
   const window=await discoveryWindow(tx,e,now);if(window.available<people.length||!window.spots.some((s:any)=>s.free>=people.length&&(!people.some(c=>c.access_needs==='step_free')||s.accessible===true)))return unmatched();
   const id=uid(),duration=topic?15:kind==='pair'?12:15;
   await tx`INSERT INTO manna_introductions(id,event_id,owner_id,request_key,kind,expires_at,created_at,duration_minutes,moderator_topic_item_id,moderator_question,moderator_agenda_id) VALUES(${id},${e.id},${p.id},${key},${kind},${date(now+120000)},${date(now)},${duration},${topic?.id||null},${topic?.question||null},${topic?.agendaId||null})`;
   for(const person of people){await tx`INSERT INTO manna_introduction_members(event_id,introduction_id,participant_id,accepted,boundary_revision,boundary_snapshot) VALUES(${e.id},${id},${person.id},${person.id===p.id},${person.boundary_revision},${JSON.stringify(boundaryOf(person))}::text::jsonb)`;await tx`INSERT INTO manna_engagements(participant_id,event_id,introduction_id) VALUES(${person.id},${e.id},${id})`;if(person.id!==p.id)await notice(tx,e.id,person.id,'새 소개가 있어요. 서로의 소개를 보고 만날지 선택해 주세요.',now,id,'pending');}
   const [q]=await tx`SELECT * FROM manna_introductions WHERE id=${id}`;return {introduction:await introView(tx,e,q,p.id)};
  }
  const id=match![1],op=match![2];let [q]=await tx`SELECT q.* FROM manna_introductions q JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id WHERE q.event_id=${e.id} AND q.id=${id} AND m.participant_id=${p.id} FOR UPDATE OF q`;
  assert(q,404,'소개를 찾을 수 없어요.');let people=await members(tx,e.id,q.id),self=people.find(c=>c.id===p.id),active=people.filter(c=>!c.departed_at);
  if(op==='accept'){
   if(q.status==='confirmed')return {introduction:await introView(tx,e,q,p.id)};
   requireSessionTime(e,q.kind,now);assert(q.status==='pending',409,'이 소개는 이미 마무리되었어요.');
   if(q.moderator_topic_item_id){const topic=await assertPublishedModeratorTopic(tx,e,q.moderator_topic_item_id);assert(topic.question===q.moderator_question&&+date(e.ends_at)-now>=17*60000,409,unavailable);}
   const ids=people.map(c=>c.id);assert(!await hasExclusion(tx,e.id,ids),409,unavailable);
   people=await withBoundaries(tx,e.id,people);
   assert(people.every(frozenBoundaryMatches)&&networkingBoundaryCompatible(people),409,'만남 조건이 바뀌었어요. 현재 조건으로 새 소개를 확인해 주세요.');
   assert(commonLanguages(people).length&&people.every(c=>c.consent_at)&&q.kind===(people.length===2?'pair':'group'),409,unavailable);
   const readyRows=await tx`SELECT r.participant_id,r.ready_until,r.preference,r.topic_item_id FROM manna_networking_readiness r JOIN manna_introduction_members m ON m.event_id=r.event_id AND m.participant_id=r.participant_id WHERE r.event_id=${e.id} AND m.introduction_id=${q.id}`;
   assert(people.every(c=>readyRows.some((r:any)=>r.participant_id===c.id&&(r.topic_item_id||null)===(q.moderator_topic_item_id||null)&&r.ready_until&&+date(r.ready_until)>now&&allows(r.preference,q.kind))),409,'준비 상태가 바뀌어 이 소개를 마쳤어요.');
   const holds=await tx`SELECT participant_id FROM manna_engagements WHERE event_id=${e.id} AND introduction_id=${q.id}`;
   assert(holds.length===people.length&&people.every(c=>holds.some((h:any)=>h.participant_id===c.id)),409,unavailable);
   await tx`UPDATE manna_introduction_members SET accepted=true WHERE event_id=${e.id} AND introduction_id=${q.id} AND participant_id=${p.id}`;
   people=await members(tx,e.id,q.id);if(people.every(c=>c.accepted))await allocate(tx,e,q,people,now);
  }else if(op==='cancel'){
   assert(q.status!=='confirmed',409,'진행 중인 만남은 마무리 버튼을 이용해 주세요.');if(q.status==='pending')await closeIntroduction(tx,e,q,'cancelled',now,false);
  }else if(op==='arrive'){
   assert(q.status==='confirmed'&&!self.departed_at,409,'진행 중인 만남에서 도착 상태를 바꿀 수 있어요.');assert(typeof input.arrived==='boolean',400,'도착 여부를 선택해 주세요.');
   await tx`UPDATE manna_introduction_members SET arrived=${input.arrived} WHERE event_id=${e.id} AND introduction_id=${q.id} AND participant_id=${p.id}`;
   active=(await members(tx,e.id,q.id)).filter(c=>!c.departed_at);const all=active.length>=2&&active.every(c=>c.arrived);
   const spot=typeof q.landmark_snapshot==='string'?JSON.parse(q.landmark_snapshot):q.landmark_snapshot;
   // Undo never grabs a rendezvous already released to another group.
   await tx`UPDATE manna_introductions SET reported_met=${all&&!q.continuation_required},landmark_held=CASE WHEN ${all&&spot?.kind==='rendezvous'} THEN false ELSE landmark_held END WHERE event_id=${e.id} AND id=${q.id}`;
   if(!input.arrived)await syncGroupModeratorRoundLifecycle(tx,e,q.id,'end',date(now));else if(all)await ensureGroupModeratorRound(tx,e,q.id,date(now));
  }else if(op==='finish'){
   assert(input.endForAll===undefined||typeof input.endForAll==='boolean',400,'마무리 방식을 확인해 주세요.');
   assert(!(q.kind==='group'&&input.endForAll===true),403,'다른 참가자의 대화를 대신 마칠 수 없어요. 내 만남만 마무리해 주세요.');
   if(q.status==='pending')await closeIntroduction(tx,e,q,'cancelled',now,false);else await depart(tx,e,q,p.id,now);
  }else if(op==='continue'){
   assert(q.status==='confirmed'&&!self.departed_at,409,'진행 중인 만남에서 선택해 주세요.');assert(typeof input.continue==='boolean',400,'계속 대화할지 선택해 주세요.');
   if(!input.continue)await depart(tx,e,q,p.id,now);
   else if(q.continuation_required){assert(input.requestId===q.continuation_id,409,'구성원이 바뀌었어요. 현재 만남 카드를 확인하고 다시 선택해 주세요.');await tx`UPDATE manna_introduction_members SET continue_accepted=true WHERE event_id=${e.id} AND introduction_id=${q.id} AND participant_id=${p.id}`;active=(await members(tx,e.id,q.id)).filter(c=>!c.departed_at);if(active.every(c=>c.continue_accepted))await tx`UPDATE manna_introductions SET continuation_required=false,reported_met=${active.every(c=>c.arrived)} WHERE event_id=${e.id} AND id=${q.id}`;}
  }else if(op==='extend'){
   assert(q.status==='confirmed'&&!self.departed_at&&!q.continuation_required,409,'진행 중인 만남에서 연장을 제안해 주세요.');assert(input.minutes===5||input.minutes===10,400,'5분 또는 10분을 선택해 주세요.');await requireHeldCapacity(tx,e,q,active);
   const key=input.requestId===undefined?null:text(input.requestId,100);
   const prior=key?await tx`SELECT * FROM manna_introduction_extensions WHERE event_id=${e.id} AND introduction_id=${q.id} AND requester_id=${p.id} AND request_key=${key}`:[];
   if(prior.length)assert(prior[0].minutes===input.minutes,409,'같은 요청 번호의 연장 시간이 달라요.');
   else{
    const [pending]=await tx`SELECT * FROM manna_introduction_extensions WHERE event_id=${e.id} AND introduction_id=${q.id} AND status='pending'`;
    if(pending)assert(pending.requester_id===p.id&&pending.minutes===input.minutes,409,'다른 연장 제안에 먼저 답해 주세요.');
    else{const eid=uid();await tx`INSERT INTO manna_introduction_extensions(id,event_id,introduction_id,requester_id,request_key,minutes,created_at) VALUES(${eid},${e.id},${q.id},${p.id},${key},${input.minutes},${date(now)})`;await tx`INSERT INTO manna_extension_votes(event_id,extension_id,participant_id,accepted) VALUES(${e.id},${eid},${p.id},true)`;}
   }
  }else if(op==='extension-response'){
   assert(q.status==='confirmed'&&!self.departed_at&&!q.continuation_required,409,'진행 중인 만남에서 선택해 주세요.');assert(typeof input.accept==='boolean',400,'연장 여부를 선택해 주세요.');await requireHeldCapacity(tx,e,q,active);
   const requestId=text(input.requestId,100);const [ext]=await tx`SELECT * FROM manna_introduction_extensions WHERE event_id=${e.id} AND introduction_id=${q.id} AND id=${requestId}`;assert(ext,404,'연장 제안을 찾을 수 없어요.');
   if(ext.status==='pending'){
    await tx`INSERT INTO manna_extension_votes(event_id,extension_id,participant_id,accepted) VALUES(${e.id},${ext.id},${p.id},${input.accept}) ON CONFLICT(extension_id,participant_id) DO UPDATE SET accepted=EXCLUDED.accepted`;
    if(!input.accept)await tx`UPDATE manna_introduction_extensions SET status='rejected',resolved_at=${date(now)} WHERE id=${ext.id} AND event_id=${e.id}`;
    else{const votes=await tx`SELECT participant_id FROM manna_extension_votes WHERE event_id=${e.id} AND extension_id=${ext.id} AND accepted=true`;if(active.every(c=>votes.some((v:any)=>v.participant_id===c.id))){await tx`UPDATE manna_introduction_extensions SET status='granted',resolved_at=${date(now)} WHERE id=${ext.id} AND event_id=${e.id}`;await tx`UPDATE manna_introductions SET soft_ends_at=GREATEST(soft_ends_at,${date(now)}::timestamptz)+make_interval(mins=>${ext.minutes}) WHERE event_id=${e.id} AND id=${q.id}`;}}
   }
  }else if(op==='preference'){
   assert(!participant.isAgent,403,'만남 선호는 참가자 화면에서 직접 선택해 주세요.');
   assert(q.confirmed_at&&['confirmed','completed'].includes(q.status),409,'수락한 만남에만 선호를 남길 수 있어요.');
   const recipient=input.recipientId;
   assert(typeof recipient==='string'&&people.some(c=>c.id===recipient&&c.id!==p.id&&c.accepted),400,'만났던 상대를 선택해 주세요.');
   assert(['again','avoid','none'].includes(input.preference),400,'만남 선호를 선택해 주세요.');
   if(input.preference==='none')await tx`DELETE FROM manna_networking_preferences WHERE event_id=${e.id} AND author_id=${p.id} AND recipient_id=${recipient}`;
   else await tx`INSERT INTO manna_networking_preferences(event_id,author_id,recipient_id,introduction_id,preference,updated_at) VALUES(${e.id},${p.id},${recipient},${q.id},${input.preference},${date(now)}) ON CONFLICT(event_id,author_id,recipient_id) DO UPDATE SET introduction_id=EXCLUDED.introduction_id,preference=EXCLUDED.preference,updated_at=EXCLUDED.updated_at`;
   // A previous encounter can be edited while a new offer is pending. Withdraw that
   // unaccepted reservation quietly, with the same neutral result as any cancellation.
   // Existing confirmed conversations, feedback and contact consents are unchanged.
   if(input.preference==='avoid'){
    const pending=await tx`SELECT q.* FROM manna_introductions q WHERE q.event_id=${e.id} AND q.status='pending' AND EXISTS(SELECT 1 FROM manna_introduction_members m WHERE m.event_id=q.event_id AND m.introduction_id=q.id AND m.participant_id=${p.id}) AND EXISTS(SELECT 1 FROM manna_introduction_members m WHERE m.event_id=q.event_id AND m.introduction_id=q.id AND m.participant_id=${recipient}) LIMIT 1 FOR UPDATE`;
    for(const offer of pending)await closeIntroduction(tx,e,offer,'cancelled',now,false);
   }
  }else if(op==='feedback'){
   assert(q.confirmed_at&&['confirmed','completed'].includes(q.status),409,'수락한 만남에만 피드백을 남길 수 있어요.');
   assert(typeof input.followup==='boolean',400,'후속 대화 의사를 선택해 주세요.');for(const field of ['didMeet','useful'])assert(input[field]===undefined||input[field]===null||typeof input[field]==='boolean',400,'피드백 값을 확인해 주세요.');
   const recipient=q.kind==='pair'?people.find(c=>c.id!==p.id)?.id:input.recipientId;assert(typeof recipient==='string'&&people.some(c=>c.id===recipient&&c.id!==p.id&&c.accepted),400,'피드백을 나눌 상대를 선택해 주세요.');
   const contact=input.contact;assert(contact===undefined||contact===null||(typeof contact==='object'&&!Array.isArray(contact)&&typeof contact.consent==='boolean'),400,'연락처 공유 동의를 확인해 주세요.');
   const consent=input.followup===true&&contact?.consent===true,method=consent?text(contact.method,40):null,value=consent?text(contact.value,200):null;
   if(consent){assert(['email','phone','linkedin','instagram','kakao','other'].includes(method!),400,'연락 방법을 확인해 주세요.');assert(!/[<>]/.test(value!),400,'연락처 값을 확인해 주세요.');}
   await tx`INSERT INTO manna_networking_feedback(event_id,introduction_id,author_id,recipient_id,did_meet,useful,followup,contact_method,contact_value,contact_consent,updated_at) VALUES(${e.id},${q.id},${p.id},${recipient},${input.didMeet??null},${input.useful??null},${input.followup},${method},${value},${consent},${date(now)}) ON CONFLICT(introduction_id,author_id,recipient_id) DO UPDATE SET did_meet=EXCLUDED.did_meet,useful=EXCLUDED.useful,followup=EXCLUDED.followup,contact_method=EXCLUDED.contact_method,contact_value=EXCLUDED.contact_value,contact_consent=EXCLUDED.contact_consent,updated_at=EXCLUDED.updated_at`;
  }
  [q]=await tx`SELECT * FROM manna_introductions WHERE event_id=${e.id} AND id=${q.id}`;return {introduction:await introView(tx,e,q,p.id)};
  }catch(error){await tx`ROLLBACK TO SAVEPOINT networking_action`;return {[failure]:error};}
 });
 if(result&&result[failure])throw result[failure];
 return result;
}
