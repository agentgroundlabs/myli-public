import {moderatorAgendaSchema,saveModeratorTopic,ownModeratorTopic} from './moderator-agenda.ts';
import {assert,text} from './domain.ts';
import {moderatorRoundSchema,readModeratorRound,ownRoundCheckin,roundCheckinSignals,saveRoundCheckin,syncModeratorRoundLifecycle,withdrawModeratorSharing} from './moderator-rounds.ts';
import {chatAllowed} from './social.ts';

/** One-table participation is a separate, explicit self-report. It never creates a
 * roaming introduction, marks an arrival, or represents verified physical presence. */
export const tableSchema=moderatorRoundSchema+moderatorAgendaSchema+`
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS attendance_policy text NOT NULL DEFAULT 'legacy-capacity';
CREATE TABLE IF NOT EXISTS manna_table_consents (
 event_id text NOT NULL,participant_id text NOT NULL,share_intro boolean NOT NULL,share_topic boolean NOT NULL,
 depth text NOT NULL CHECK(depth IN ('light','focused','deep')),topic text NOT NULL DEFAULT '',updated_at timestamptz NOT NULL DEFAULT now(),
 PRIMARY KEY(event_id,participant_id),FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS manna_table_participations (
 id text PRIMARY KEY,event_id text NOT NULL,participant_id text NOT NULL,joined_at timestamptz NOT NULL DEFAULT now(),left_at timestamptz,
 participation_consent_at timestamptz NOT NULL DEFAULT now(),consent_version text NOT NULL DEFAULT 'one-table-up-to-six-v1',
 CHECK(left_at IS NULL OR left_at>=joined_at),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS manna_table_one_active ON manna_table_participations(event_id,participant_id) WHERE left_at IS NULL;
CREATE INDEX IF NOT EXISTS manna_table_history ON manna_table_participations(event_id,participant_id,joined_at);
CREATE TABLE IF NOT EXISTS manna_table_private_requests (
 event_id text NOT NULL,participant_id text NOT NULL,request text NOT NULL CHECK(request IN ('easier','change_topic','rest')),
 updated_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(event_id,participant_id),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS manna_table_moderator_preferences (
 event_id text NOT NULL,participant_id text NOT NULL,start_requested_at timestamptz,
 feedback text CHECK(feedback IN ('easier','change_topic','rest')),feedback_at timestamptz,
 note text NOT NULL DEFAULT '' CHECK(length(note)<=1000),note_updated_at timestamptz,
 PRIMARY KEY(event_id,participant_id),FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
`;
const at=(value?:number|Date)=>value===undefined?new Date():new Date(value);
const openAttendance=(e:any)=>e.attendance_policy==='open-single-table-v1';
const tableLimit=(e:any)=>openAttendance(e)?1000:Math.max(2,Math.min(6,Number(e.conversation_capacity)||6));
const attendanceView=(e:any)=>({maxParticipants:openAttendance(e)?null:tableLimit(e),resourceLimit:openAttendance(e)?1000:null,attendancePolicy:e.attendance_policy||'legacy-capacity'});
const ended=(e:any,now:Date)=>e.status==='ended'||+new Date(e.ends_at)<=+now;
export const TABLE_QUESTION={id:'table-safe-1',text:'요즘 작게 즐기거나 궁금해진 것은 무엇인가요? 듣기만 하거나 이번 차례를 건너뛰어도 괜찮아요.',source:'template'};
export const TABLE_PRIVATE_SUGGESTIONS={easier:'나만 보는 쉬운 질문: 오늘 좋았던 작은 일 하나가 있나요? 답하지 않고 들어도 괜찮아요.',change_topic:'나만 보는 다른 질문: 최근 즐긴 음식이나 산책 장소가 있나요? 공통 주제는 바뀌지 않았어요.',rest:'쉬고 싶은 마음은 나에게만 저장했어요. 테이블 참여를 마치려면 나가기를 직접 선택해 주세요.'};
export function normalizeTableConsent(input:any){
 assert(input&&typeof input==='object'&&!Array.isArray(input),400,'공유 선택을 확인해 주세요.');
 assert(typeof input.shareIntro==='boolean'&&typeof input.shareTopic==='boolean',400,'소개와 주제를 공유할지 각각 직접 선택해 주세요.');
 assert(['light','focused','deep'].includes(input.depth),400,'나에게 편한 대화 깊이를 직접 선택해 주세요.');
 assert(input.topic===undefined||typeof input.topic==='string',400,'주제를 확인해 주세요.');
 const topic=input.topic?.trim()?text(input.topic,160):'';
 assert(!(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(topic)||/(?:\+?\d[\s().-]*){9,}/.test(topic)||/(?:https?:\/\/|www\.)/i.test(topic)),400,'연락처 대신 편하게 나눌 주제를 적어 주세요.');
 assert(!input.shareTopic||topic.length>0,400,'공유할 주제를 입력하거나 주제 공유를 꺼 주세요.');
 if(input.intro!==undefined){assert(typeof input.intro==='string',400,'소개를 확인해 주세요.');if(input.intro.trim()){const intro=text(input.intro,300);assert(!(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/i.test(intro)||/(?:\+?\d[\s().-]*){9,}/.test(intro)||/(?:https?:\/\/|www\.)/i.test(intro)),400,'연락처 대신 편하게 나눌 소개를 적어 주세요.');}}
 return {shareIntro:input.shareIntro,shareTopic:input.shareTopic,depth:input.depth,topic,...(input.intro!==undefined?{intro:input.intro.trim()}: {})};
}
async function question(tx:any,e:any){const [topic]=await tx`SELECT id,body FROM manna_event_topics WHERE event_id=${e.id} ORDER BY created_at DESC,id DESC LIMIT 1`;return topic?{id:topic.id,text:topic.body,source:'host'}:TABLE_QUESTION;}
/** The overlap is recorded only by participants' explicit join actions. An interval
 * must have ended before it can qualify for optional, separately mutual follow-up. */
async function followupPeers(tx:any,e:any,pid:string,now:Date){
 const rows=await tx`SELECT DISTINCT p.id,p.alias FROM manna_table_participations mine JOIN manna_table_participations other ON other.event_id=mine.event_id AND other.participant_id<>mine.participant_id JOIN manna_participants p ON p.event_id=other.event_id AND p.id=other.participant_id WHERE mine.event_id=${e.id} AND mine.participant_id=${pid} AND mine.participation_consent_at IS NOT NULL AND other.participation_consent_at IS NOT NULL AND mine.joined_at<LEAST(COALESCE(other.left_at,${now}),${e.ends_at}::timestamptz) AND other.joined_at<LEAST(COALESCE(mine.left_at,${now}),${e.ends_at}::timestamptz) AND (mine.left_at IS NOT NULL OR other.left_at IS NOT NULL OR ${ended(e,now)}) ORDER BY p.id LIMIT 100`;
 const result=[];for(const peer of rows){const [choice]=await tx`SELECT want_chat FROM manna_chat_choices WHERE event_id=${e.id} AND author_id=${pid} AND recipient_id=${peer.id}`;result.push({id:peer.id,alias:peer.alias,wantChat:choice?.want_chat===true,open:await chatAllowed(tx,e.id,pid,peer.id)});}return result;
}
/** Only explicit category-sharing consent enters this table; private check-ins and
 * chat text are never inputs. Suppress small category groups and all identities. */
export async function tableModeratorSignals(tx:any,e:any){
 const [requests]=await tx`SELECT count(*)::int count,max(start_requested_at) AS latest_at FROM manna_table_moderator_preferences WHERE event_id=${e.id} AND start_requested_at IS NOT NULL`;
 const rows=await tx`SELECT f.feedback,count(*)::int count FROM manna_table_moderator_preferences f JOIN manna_table_participations m ON m.event_id=f.event_id AND m.participant_id=f.participant_id WHERE f.event_id=${e.id} AND f.feedback IS NOT NULL AND m.left_at IS NULL GROUP BY f.feedback`;
 const categories=rows.filter((r:any)=>r.count>=3).map((r:any)=>r.feedback);
 return {startRequests:{count:e.status==='setup'?requests.count:0,latestAt:e.status==='setup'?requests.latest_at:null},feedback:{minimumRespondents:3,available:categories.length>0,categories}};
}
async function ownModeratorData(tx:any,e:any,p:any){
 const [own]=await tx`SELECT start_requested_at,feedback,feedback_at,note,note_updated_at FROM manna_table_moderator_preferences WHERE event_id=${e.id} AND participant_id=${p.id}`;
 return {startRequestedAt:own?.start_requested_at||null,feedback:own?.feedback?{category:own.feedback,updatedAt:own.feedback_at,aggregateConsent:true}:null,note:{text:own?.note||'',updatedAt:own?.note_updated_at||null,scope:'private'}};
}
export async function tableHostState(tx:any,e:any,now=new Date()){
 assert(e.meeting_mode==='table',409,'한 테이블 행사에서만 사용할 수 있어요.');
 const participants=ended(e,now)?[]:await tx`SELECT p.id,p.alias FROM manna_table_participations m JOIN manna_participants p ON p.event_id=m.event_id AND p.id=m.participant_id WHERE m.event_id=${e.id} AND m.left_at IS NULL ORDER BY m.joined_at,p.id LIMIT ${tableLimit(e)}`;
 const round=await readModeratorRound(tx,e,now);
 return {round,roundCheckinSignals:await roundCheckinSignals(tx,e,round?.id),serverNow:now,...await tableModeratorSignals(tx,e),meetingMode:'table',eventStatus:ended(e,now)?'ended':e.status,question:round?.question||await question(tx,e),participants,participantCount:participants.length,...attendanceView(e),presenceMeaning:'self-reported'};
}
/** Host-only, read-only registration projection. Registration never asserts presence,
 * and a private rest request never changes the participant's explicit table status. */
export async function tableHostRoster(tx:any,e:any,after:unknown,now?:number|Date,search:unknown=''){
 assert(e.meeting_mode==='table',409,'한 테이블 행사에서만 사용할 수 있어요.');
 const cursor=after===undefined||after===null||after===''?'':text(after,100),eventStatus=ended(e,at(now))?'ended':e.status;
 assert(typeof search==='string',400,'검색어를 확인해 주세요.');const term=search.trim()?text(search,80):'',pattern='%'+term.replace(/[\\%_]/g,'\\$&')+'%';
 const rows=await tx`SELECT p.id,p.alias,
 EXISTS(SELECT 1 FROM manna_table_participations m WHERE m.event_id=p.event_id AND m.participant_id=p.id AND m.left_at IS NULL AND m.participation_consent_at IS NOT NULL) AS active,
 EXISTS(SELECT 1 FROM manna_table_participations m WHERE m.event_id=p.event_id AND m.participant_id=p.id AND m.participation_consent_at IS NOT NULL) AS joined
 FROM manna_participants p WHERE p.event_id=${e.id} AND p.id>${cursor} AND (${!term} OR p.alias ILIKE ${pattern} ESCAPE '\\') ORDER BY p.id LIMIT 101`;
 const [totals]=await tx`WITH roster AS (
 SELECT EXISTS(SELECT 1 FROM manna_table_participations m WHERE m.event_id=p.event_id AND m.participant_id=p.id AND m.left_at IS NULL AND m.participation_consent_at IS NOT NULL) AS active,
 EXISTS(SELECT 1 FROM manna_table_participations m WHERE m.event_id=p.event_id AND m.participant_id=p.id AND m.participation_consent_at IS NOT NULL) AS joined
 FROM manna_participants p WHERE p.event_id=${e.id} AND (${!term} OR p.alias ILIKE ${pattern} ESCAPE '\\'))
 SELECT count(*)::int total,count(*) FILTER (WHERE active)::int participating,count(*) FILTER (WHERE joined AND NOT active)::int left,count(*) FILTER (WHERE NOT joined)::int registered FROM roster`;
 const isEnded=eventStatus==='ended',setup=eventStatus==='setup',participating=isEnded||setup?0:totals.participating,left=isEnded||setup?0:totals.left,registered=isEnded||setup?0:totals.registered;
 // Compatibility buckets retain their previous names; tableStatus and the explicit
 // counters are authoritative. Ended participants are never counted as resting.
 const counts={total:totals.total,resting:left,waiting:isEnded?0:setup?totals.total:registered,pending:0,matched:participating,registered,participating,left,ended:isEnded?totals.total:0};
 const participants=rows.slice(0,100).map((p:any)=>{const tableStatus=isEnded?'ended':setup?'waiting':p.active?'participating':p.joined?'left':'registered';return {id:p.id,alias:p.alias,tableStatus,status:tableStatus==='participating'?'matched':tableStatus==='left'?'resting':tableStatus==='ended'?'ended':'waiting',counterparts:[]};});
 return {meetingMode:'table',eventStatus,participants,counts,nextCursor:rows.length>100?participants[99].id:null,presenceMeaning:'self-reported'};
}
async function tableState(tx:any,e:any,p:any,now:Date){
 const [profile]=await tx`SELECT intro FROM manna_participants WHERE event_id=${e.id} AND id=${p.id}`;
 const [consent]=await tx`SELECT share_intro,share_topic,depth,topic FROM manna_table_consents WHERE event_id=${e.id} AND participant_id=${p.id}`;
 const [mine]=await tx`SELECT joined_at FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;
 const [request]=await tx`SELECT request,updated_at FROM manna_table_private_requests WHERE event_id=${e.id} AND participant_id=${p.id}`;
 const participating=!!mine&&!ended(e,now),round=await readModeratorRound(tx,e,now);
 // Only somebody currently in this explicit shared table can read its shared introductions.
 const rows=participating?await tx`SELECT p.id,p.alias,p.intro,c.share_intro,c.share_topic,c.topic FROM manna_table_participations m JOIN manna_participants p ON p.event_id=m.event_id AND p.id=m.participant_id JOIN manna_table_consents c ON c.event_id=m.event_id AND c.participant_id=m.participant_id WHERE m.event_id=${e.id} AND m.left_at IS NULL AND NOT EXISTS(SELECT 1 FROM manna_participant_blocks b WHERE b.event_id=${e.id} AND ((b.author_id=${p.id} AND b.recipient_id=p.id) OR (b.author_id=p.id AND b.recipient_id=${p.id}))) ORDER BY m.joined_at,p.id LIMIT ${tableLimit(e)}`:[];
 const [{count}]=ended(e,now)?[{count:0}]:await tx`SELECT count(*)::int count FROM manna_table_participations WHERE event_id=${e.id} AND left_at IS NULL`;
 return {round,meetingMode:'table',eventStatus:ended(e,now)?'ended':e.status,question:round?.question||await question(tx,e),me:{agendaTopic:await ownModeratorTopic(tx,e,p.id),roundCheckin:await ownRoundCheckin(tx,e,p.id,round?.id),...await ownModeratorData(tx,e,p),configured:!!consent,intro:profile?.intro||'',shareIntro:consent?.share_intro??false,shareTopic:consent?.share_topic??false,depth:consent?.depth??null,topic:consent?.topic??'',participating,joinedAt:participating?mine.joined_at:null,lastRequest:request?{request:request.request,updatedAt:request.updated_at,private:true,suggestion:TABLE_PRIVATE_SUGGESTIONS[request.request as keyof typeof TABLE_PRIVATE_SUGGESTIONS]}:null},members:rows.map((m:any)=>({id:m.id,alias:m.alias,...(m.share_intro?{intro:m.intro}:{}),...(m.share_topic?{topic:m.topic}:{})})),participantCount:count,...attendanceView(e),followupPeers:await followupPeers(tx,e,p.id,now),serverNow:now,presenceMeaning:'self-reported'};
}
/** Own-only export; never includes peers or somebody else's private request. */
export async function tableOwnDataExport(tx:any,e:any,p:any,after:unknown=''){
 const cursor=after===null||after===''?'':text(after,80);
 const [consent]=await tx`SELECT share_intro,share_topic,depth,topic,updated_at FROM manna_table_consents WHERE event_id=${e.id} AND participant_id=${p.id}`;
 const [request]=await tx`SELECT request,updated_at FROM manna_table_private_requests WHERE event_id=${e.id} AND participant_id=${p.id}`;
 const rows=await tx`SELECT id,joined_at,left_at,participation_consent_at,consent_version FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND id>${cursor} ORDER BY id LIMIT 101`;
 const checkins=await tx`SELECT round_id,choice,aggregate_consent,updated_at FROM manna_moderator_checkins WHERE event_id=${e.id} AND participant_id=${p.id} ORDER BY updated_at DESC LIMIT 100`;
 return {agendaTopic:await ownModeratorTopic(tx,e,p.id),roundCheckins:checkins,moderator:await ownModeratorData(tx,e,p),consent:consent||null,lastRequest:request||null,participations:rows.slice(0,100),nextCursor:rows.length>100?rows[99].id:null,presenceMeaning:'self-reported',scope:'own-event-data'};
}
/** Caller holds the event lock. Closing is lifecycle cleanup, never attendance inference. */
export async function endTableEvent(tx:any,e:any,now=new Date()){
 if(e.meeting_mode!=='table')return;
 await syncModeratorRoundLifecycle(tx,e,'end',now);
 await tx`UPDATE manna_table_participations SET left_at=GREATEST(joined_at,LEAST(${now},${e.ends_at}::timestamptz)) WHERE event_id=${e.id} AND left_at IS NULL`;
}
export async function tableAction(ctx:any){
 const {sql,event,participant,action,method,input={}}=ctx;
 if(!action.startsWith('table/'))return null;
 assert(!participant.isAgent,403,'테이블 참여는 본인 브라우저에서 직접 선택해 주세요.');
 assert((action==='table/state'&&method==='GET')||(['table/consent','table/join','table/leave','table/checkin','table/chat-choice','table/start-request','table/feedback','table/note','table/round-checkin','table/topic-proposal'].includes(action)&&method==='POST'),404,'테이블 기능을 찾을 수 없어요.');
 return sql.begin(async(tx:any)=>{
  const [e]=method==='GET'?await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR SHARE`:await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR UPDATE`;
  assert(e&&e.meeting_mode==='table',409,'한 테이블 행사에서만 사용할 수 있어요.');
  const p=await ctx.authorize(tx,e);assert(p&&p.id===participant.id&&p.event_id===e.id,401,'참여 권한을 확인해 주세요.');const now=at(ctx.now);
  if(action==='table/state')return tableState(tx,e,p,now);
  if(action==='table/topic-proposal'){
   await saveModeratorTopic(tx,e,p,input,now);
  }else if(action==='table/round-checkin'){
   await saveRoundCheckin(tx,e,p,input,now);
  }else if(['table/start-request','table/feedback','table/note'].includes(action)){
   assert((action==='table/feedback'&&input.category===null)||!ended(e,now),409,'종료된 행사예요.');
   if(action==='table/start-request'){
    assert(e.status==='setup',409,'준비 중인 행사에서만 시작을 요청할 수 있어요.');
    // One durable request per participant; repeated clicks cannot increase the count.
    await tx`INSERT INTO manna_table_moderator_preferences(event_id,participant_id,start_requested_at) VALUES(${e.id},${p.id},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET start_requested_at=COALESCE(manna_table_moderator_preferences.start_requested_at,EXCLUDED.start_requested_at)`;
   }else if(action==='table/feedback'){
    assert(input.aggregateConsent===true&&['easier','change_topic','rest',null].includes(input.category),400,'이름 없이 항목만 진행자에게 공유할지 확인해 주세요.');
    if(input.category===null){await tx`UPDATE manna_table_moderator_preferences SET feedback=NULL,feedback_at=${now} WHERE event_id=${e.id} AND participant_id=${p.id}`;return {...await tableState(tx,e,p,now),saved:true};}
    const [mine]=await tx`SELECT id FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;assert(mine,409,'테이블 참여 후 의견을 남겨 주세요.');
    await tx`INSERT INTO manna_table_moderator_preferences(event_id,participant_id,feedback,feedback_at) VALUES(${e.id},${p.id},${input.category},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET feedback=EXCLUDED.feedback,feedback_at=EXCLUDED.feedback_at`;
   }else{
    assert(typeof input.text==='string'&&input.text.length<=1000,400,'메모는 1,000자까지 적어 주세요.');
    await tx`INSERT INTO manna_table_moderator_preferences(event_id,participant_id,note,note_updated_at) VALUES(${e.id},${p.id},${input.text.trim()},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET note=EXCLUDED.note,note_updated_at=EXCLUDED.note_updated_at`;
   }
  }else if(action==='table/consent'){
   assert(!ended(e,now),409,'종료된 행사예요.');const c=normalizeTableConsent(input);assert(!c.shareIntro||(c.intro??p.intro)?.trim(),400,'공유할 소개를 먼저 입력해 주세요.');
   if(c.intro!==undefined)await tx`UPDATE manna_participants SET intro=${c.intro},seek=${c.intro},ai_chat_revision=ai_chat_revision+1 WHERE event_id=${e.id} AND id=${p.id}`;
   await tx`INSERT INTO manna_table_consents(event_id,participant_id,share_intro,share_topic,depth,topic,updated_at) VALUES(${e.id},${p.id},${c.shareIntro},${c.shareTopic},${c.depth},${c.topic},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET share_intro=EXCLUDED.share_intro,share_topic=EXCLUDED.share_topic,depth=EXCLUDED.depth,topic=EXCLUDED.topic,updated_at=EXCLUDED.updated_at`;
  }else if(action==='table/join'){
   assert(e.status==='running'&&!ended(e,now),409,'진행자가 테이블을 시작하거나 다시 연 뒤 참여해 주세요.');
   assert(input.present===true&&input.participationConsent===true,400,'지금 이 자리에 있고 한 테이블 대화에 참여할지 직접 확인해 주세요.');
   const [consent]=await tx`SELECT participant_id FROM manna_table_consents WHERE event_id=${e.id} AND participant_id=${p.id}`;assert(consent,400,'공유 여부와 대화 깊이를 먼저 직접 선택해 주세요.');
   const [mine]=await tx`SELECT id FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;
   if(!mine){const [{count}]=await tx`SELECT count(*)::int count FROM manna_table_participations WHERE event_id=${e.id} AND left_at IS NULL`;assert(count<tableLimit(e),409,openAttendance(e)?'이 모임의 서비스 참여 한도에 도달했어요. 진행자에게 확인해 주세요.':'이 테이블의 참여 정원이 찼어요. 진행자에게 확인해 주세요.');await tx`INSERT INTO manna_table_participations(id,event_id,participant_id,joined_at,participation_consent_at,consent_version) VALUES(${crypto.randomUUID()},${e.id},${p.id},${now},${now},${openAttendance(e)?'one-table-open-v2':'one-table-up-to-six-v1'})`;}
  }else if(action==='table/leave'){
   await withdrawModeratorSharing(tx,e.id,p.id,now);
   await tx`UPDATE manna_table_participations SET left_at=GREATEST(joined_at,${now}) WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;
  }else if(action==='table/checkin'){
   assert(!ended(e,now),409,'종료된 행사예요.');assert(['easier','change_topic','rest'].includes(input.request),400,'원하는 도움을 선택해 주세요.');
   const [mine]=await tx`SELECT id FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;assert(mine,409,'테이블에 참여한 뒤 나만의 도움을 선택해 주세요.');
   await tx`INSERT INTO manna_table_private_requests(event_id,participant_id,request,updated_at) VALUES(${e.id},${p.id},${input.request},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET request=EXCLUDED.request,updated_at=EXCLUDED.updated_at`;
  }else if(action==='table/chat-choice'){
   assert(typeof input.wantChat==='boolean',400,'다시 대화할지 직접 선택해 주세요.');const recipient=text(input.recipientId,80),peers=await followupPeers(tx,e,p.id,now);assert(peers.some((peer:any)=>peer.id===recipient),403,'함께 동의해 참여한 테이블 대화를 마친 뒤 선택할 수 있어요.');
   await tx`INSERT INTO manna_chat_choices(event_id,author_id,recipient_id,want_chat,updated_at) VALUES(${e.id},${p.id},${recipient},${input.wantChat},${now}) ON CONFLICT(event_id,author_id,recipient_id) DO UPDATE SET want_chat=EXCLUDED.want_chat,updated_at=EXCLUDED.updated_at`;
   if(!input.wantChat)await tx`DELETE FROM manna_saved_relationships WHERE event_id=${e.id} AND ((author_id=${p.id} AND recipient_id=${recipient}) OR (author_id=${recipient} AND recipient_id=${p.id}))`;
   return {...await tableState(tx,e,p,now),saved:true,open:await chatAllowed(tx,e.id,p.id,recipient)};
  }
  return {...await tableState(tx,e,p,now),saved:true,...(action==='table/checkin'?{private:true,actionTaken:false}: {})};
 });
}
