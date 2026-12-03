import {consumeModeratorAgendaItem} from './moderator-agenda.ts';
import {cancelRoundRemindersIfInstalled} from './round-reminders.ts';
import {assert,text} from './domain.ts';

/** Durable sequential rounds. Group identity is reserved for later consenting
 * breakout support; phase one only admits the single shared table. No chat text,
 * inferred preferences, participant identities or LLM calls enter this model. */
export const moderatorRoundSchema=`
CREATE TABLE IF NOT EXISTS manna_moderator_rounds (
 id text PRIMARY KEY,event_id text NOT NULL REFERENCES manna_events(id) ON DELETE CASCADE,
 group_key text NOT NULL DEFAULT 'main',group_introduction_id text,number integer NOT NULL CHECK(number>0),
 question text NOT NULL CHECK(length(question) BETWEEN 1 AND 500),
 duration_minutes integer NOT NULL CHECK(duration_minutes BETWEEN 10 AND 15),
 started_at timestamptz NOT NULL,ends_at timestamptz NOT NULL,
 paused_at timestamptz,remaining_ms integer,closed_at timestamptz,
 CHECK(ends_at>=started_at),CHECK((paused_at IS NULL AND remaining_ms IS NULL) OR (paused_at IS NOT NULL AND remaining_ms>=0)),
 UNIQUE(event_id,group_key,number),UNIQUE(event_id,id)
);
ALTER TABLE manna_moderator_rounds ADD COLUMN IF NOT EXISTS group_introduction_id text;
ALTER TABLE manna_moderator_rounds DROP CONSTRAINT IF EXISTS manna_moderator_rounds_group_key_check;
ALTER TABLE manna_moderator_rounds ADD CONSTRAINT manna_moderator_rounds_group_key_check CHECK((group_key='main' AND group_introduction_id IS NULL) OR (group_introduction_id IS NOT NULL AND group_key='intro:'||group_introduction_id));
DO $$ BEGIN
 IF to_regclass('manna_introductions') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conname='manna_moderator_round_introduction') THEN
 ALTER TABLE manna_moderator_rounds ADD CONSTRAINT manna_moderator_round_introduction FOREIGN KEY(event_id,group_introduction_id) REFERENCES manna_introductions(event_id,id) ON DELETE CASCADE;
 END IF;
END $$;
CREATE UNIQUE INDEX IF NOT EXISTS manna_moderator_one_round ON manna_moderator_rounds(event_id,group_key) WHERE closed_at IS NULL;
ALTER TABLE manna_moderator_rounds ADD COLUMN IF NOT EXISTS question_source text NOT NULL DEFAULT 'host-approved';
CREATE TABLE IF NOT EXISTS manna_moderator_checkins (
 event_id text NOT NULL,round_id text NOT NULL,participant_id text NOT NULL,
 choice text NOT NULL CHECK(choice IN ('continue','change_topic','pause','leave')),
 aggregate_consent boolean NOT NULL DEFAULT false,updated_at timestamptz NOT NULL,
 PRIMARY KEY(event_id,round_id,participant_id),
 FOREIGN KEY(event_id,round_id) REFERENCES manna_moderator_rounds(event_id,id) ON DELETE CASCADE,
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
`;
export const ROUND_QUESTIONS=[
 '요즘 작게 즐기거나 궁금해진 것은 무엇인가요? 듣기만 하거나 건너뛰어도 괜찮아요.',
 '최근 새로 배웠거나 한번 해 보고 싶은 것이 있나요? 편한 만큼만 나눠 주세요.',
 '요즘 이야기 나누고 싶은 가벼운 주제는 무엇인가요? 답하지 않고 들어도 괜찮아요.'
];
const eventEnded=(e:any,now:Date)=>e.status==='ended'||+new Date(e.ends_at)<=+now;
export function projectModeratorRound(row:any,e:any,now:Date){
 if(!row)return null;
 const finished=eventEnded(e,now)||!!row.closed_at;
 const paused=!!row.paused_at||e.status==='paused';
 const remaining=Math.max(0,Math.min(Number(row.remaining_ms??Infinity),+new Date(row.ends_at)-+now));
 const remainingMs=row.paused_at?Math.max(0,Number(row.remaining_ms)):remaining;
 return {id:row.id,number:row.number,groupKey:row.group_key&&row.group_key!=='main'?'current':'main',status:finished?'ended':paused?'paused':remainingMs===0?'checkin':'running',
  question:{id:'round:'+row.id,text:row.question,source:row.group_introduction_id?'mutually-selected-topic':row.question_source||'host-approved'},durationMinutes:row.duration_minutes,
  startedAt:row.started_at,endsAt:row.ends_at,pausedAt:row.paused_at||null,
  remainingSeconds:finished?0:Math.ceil(remainingMs/1000),checkinDue:!finished&&!paused&&remainingMs===0,
  transitionPolicy:row.group_introduction_id?'unanimous-arrival-once':['template','approved-inputs'].includes(row.question_source)?'server-timed':'host-explicit',breakouts:!!row.group_introduction_id};
}
export async function readModeratorRound(tx:any,e:any,now=new Date()){
 const [row]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_key='main' ORDER BY number DESC LIMIT 1`;
 return projectModeratorRound(row,e,now);
}
export async function ownRoundCheckin(tx:any,e:any,pid:string,roundId?:string){
 if(!roundId)return null;
 const [row]=await tx`SELECT choice,aggregate_consent,updated_at FROM manna_moderator_checkins WHERE event_id=${e.id} AND round_id=${roundId} AND participant_id=${pid}`;
 return row?{roundId,choice:row.choice,aggregateConsent:row.aggregate_consent,updatedAt:row.updated_at}:null;
}
export async function roundCheckinSignals(tx:any,e:any,roundId?:string){
 if(!roundId)return {minimumRespondents:3,categories:[],consensus:false};
 const rows=await tx`SELECT choice,count(*)::int count FROM manna_moderator_checkins WHERE event_id=${e.id} AND round_id=${roundId} AND aggregate_consent=true GROUP BY choice`;
 // Even approved categories are suppressed below three. No per-person decisions,
 // counts, raw messages or identity joins are returned to the host/group.
 return {minimumRespondents:3,categories:rows.filter((r:any)=>r.count>=3).map((r:any)=>r.choice),consensus:false};
}
/** Caller owns the event write lock and has authorized the host. */
export async function hostRoundAction(tx:any,e:any,input:any,now=new Date()){
 assert(e.meeting_mode==='table',409,'한 테이블 대화에서만 순서대로 라운드를 진행할 수 있어요.');
 assert(e.status==='running'&&!eventEnded(e,now),409,'진행 중인 행사에서 라운드를 진행해 주세요.');
 assert(['start','next','pause','resume'].includes(input.action),400,'라운드 동작을 확인해 주세요.');
 const [current]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_key='main' ORDER BY number DESC LIMIT 1`;
 assert((input.expectedRoundId??null)===(current?.id??null),409,'라운드가 바뀌었어요. 새로고침하고 확인해 주세요.');
 if(input.action==='pause'||input.action==='resume'){
  assert(current&&!current.closed_at,409,'먼저 라운드를 시작해 주세요.');
  await syncModeratorRoundLifecycle(tx,e,input.action,now);
 }else{
  assert(input.action==='start'?!current:!!current,409,'현재 라운드를 확인해 주세요.');
  assert(Number.isInteger(input.durationMinutes)&&input.durationMinutes>=10&&input.durationMinutes<=15,400,'라운드는 10분에서 15분으로 선택해 주세요.');
  const number=(current?.number||0)+1;
  assert(input.agendaItemId===undefined||input.question===undefined,400,'승인한 후보 또는 직접 작성한 질문 중 하나를 선택해 주세요.');
  const question=input.agendaItemId!==undefined?await consumeModeratorAgendaItem(tx,e,text(input.agendaItemId,80),now):input.question===undefined?ROUND_QUESTIONS[(number-1)%ROUND_QUESTIONS.length]:text(input.question,500);
  if(current)await cancelRoundRemindersIfInstalled(tx,e.id,null,now);
  if(current)await tx`UPDATE manna_moderator_rounds SET closed_at=${now} WHERE event_id=${e.id} AND id=${current.id} AND closed_at IS NULL`;
  const id=crypto.randomUUID(),endsAt=new Date(Math.min(+now+input.durationMinutes*60000,+new Date(e.ends_at)));
  await tx`INSERT INTO manna_moderator_rounds(id,event_id,number,question,duration_minutes,started_at,ends_at) VALUES(${id},${e.id},${number},${question},${input.durationMinutes},${now},${endsAt})`;
 }
 return {round:await readModeratorRound(tx,e,now),serverNow:now};
}
/** Event and round pause/resume share persisted timestamps, never browser timers. */
export async function syncModeratorRoundLifecycle(tx:any,e:any,action:string,now=new Date()){
 if(action==='pause'||action==='end')await cancelRoundRemindersIfInstalled(tx,e.id,null,now);
 if(action==='pause')await tx`UPDATE manna_moderator_rounds SET paused_at=${now},remaining_ms=GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (ends_at-${now}::timestamptz))*1000))::integer WHERE event_id=${e.id} AND closed_at IS NULL AND paused_at IS NULL`;
 if(action==='resume')await tx`UPDATE manna_moderator_rounds SET ends_at=LEAST(${e.ends_at}::timestamptz,${now}::timestamptz+remaining_ms*interval '1 millisecond'),paused_at=NULL,remaining_ms=NULL WHERE event_id=${e.id} AND closed_at IS NULL AND paused_at IS NOT NULL`;
 if(action==='resume'&&e.meeting_mode!=='table')await tx`UPDATE manna_moderator_rounds r SET ends_at=LEAST(r.ends_at,q.soft_ends_at) FROM manna_introductions q WHERE r.event_id=${e.id} AND r.group_introduction_id=q.id AND q.event_id=r.event_id AND r.closed_at IS NULL`;
 if(action==='end')await tx`UPDATE manna_moderator_rounds SET closed_at=${now} WHERE event_id=${e.id} AND closed_at IS NULL`;
}
/** A check-in changes only the author's choice. Leaving is an explicit action;
 * pause/change/continue do not silently change the group or claim consensus. */
export async function saveRoundCheckin(tx:any,e:any,p:any,input:any,now:Date){
 // Withdrawal updates an existing own record only, including after departure,
 // event end or a newer round. It never creates a response or restores attendance.
 if(input.aggregateConsent===false&&typeof input.roundId==='string'){
  const [own]=await tx`SELECT choice FROM manna_moderator_checkins WHERE event_id=${e.id} AND round_id=${input.roundId} AND participant_id=${p.id}`;
  if(own&&own.choice===input.choice){await tx`UPDATE manna_moderator_checkins SET aggregate_consent=false,updated_at=${now} WHERE event_id=${e.id} AND round_id=${input.roundId} AND participant_id=${p.id}`;return;}
 }
 assert(!eventEnded(e,now),409,'종료된 행사예요.');
 const round=await readModeratorRound(tx,e,now);
 assert(round&&round.id===input.roundId&&round.status!=='ended',409,'현재 라운드를 확인해 주세요.');
 assert(['continue','change_topic','pause','leave'].includes(input.choice)&&typeof input.aggregateConsent==='boolean',400,'나의 선택과 이름 없는 항목 공유 여부를 확인해 주세요.');
 const [mine]=await tx`SELECT id FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;
 assert(mine,409,'테이블에 참여한 뒤 선택해 주세요.');
 await tx`INSERT INTO manna_moderator_checkins(event_id,round_id,participant_id,choice,aggregate_consent,updated_at) VALUES(${e.id},${round.id},${p.id},${input.choice},${input.aggregateConsent},${now}) ON CONFLICT(event_id,round_id,participant_id) DO UPDATE SET choice=EXCLUDED.choice,aggregate_consent=EXCLUDED.aggregate_consent,updated_at=EXCLUDED.updated_at`;
 if(input.choice==='leave'){await tx`UPDATE manna_table_participations SET left_at=GREATEST(joined_at,${now}) WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL`;await withdrawModeratorSharing(tx,e.id,p.id,now);}
}

/** Leaving removes current aggregate contributions, never private own history. */
export async function withdrawModeratorSharing(tx:any,eventId:string,participantId:string,now=new Date()){
 await cancelRoundRemindersIfInstalled(tx,eventId,participantId,now);
 await tx`DELETE FROM manna_moderator_topics WHERE event_id=${eventId} AND participant_id=${participantId}`;
 await tx`UPDATE manna_moderator_checkins SET aggregate_consent=false WHERE event_id=${eventId} AND participant_id=${participantId} AND aggregate_consent=true`;
 await tx`UPDATE manna_table_moderator_preferences SET feedback=NULL,feedback_at=NULL WHERE event_id=${eventId} AND participant_id=${participantId}`;
}

/** All group entrypoints derive authorization from the exact current engagement.
 * Introduction identifiers enter only from trusted networking lifecycle code. */
export async function currentGroupModeratorSession(tx:any,e:any,participantId:string,now=new Date()){
 if(e.meeting_mode==='table'||eventEnded(e,now)||!['running','paused'].includes(e.status))return null;
 const [q]=await tx`SELECT q.* FROM manna_engagements g JOIN manna_introductions q ON q.event_id=g.event_id AND q.id=g.introduction_id JOIN manna_introduction_members m ON m.event_id=g.event_id AND m.introduction_id=g.introduction_id AND m.participant_id=g.participant_id WHERE g.event_id=${e.id} AND g.participant_id=${participantId} AND q.status='confirmed' AND q.capacity_held=true AND q.moderator_topic_item_id IS NOT NULL AND q.moderator_question IS NOT NULL AND q.continuation_required=false AND m.accepted=true AND m.arrived=true AND m.departed_at IS NULL`;
 return q||null;
}
export async function ensureGroupModeratorRound(tx:any,e:any,introductionId:string,now=new Date()){
 if(e.meeting_mode==='table'||e.status!=='running'||eventEnded(e,now))return null;
 const [q]=await tx`SELECT * FROM manna_introductions WHERE event_id=${e.id} AND id=${introductionId} AND status='confirmed' AND capacity_held=true AND moderator_topic_item_id IS NOT NULL AND moderator_question IS NOT NULL AND continuation_required=false`;
 if(!q||q.duration_minutes!==15||!q.soft_ends_at||+new Date(q.soft_ends_at)<=+now)return null;
 const members=await tx`SELECT m.*,g.introduction_id AS engaged FROM manna_introduction_members m LEFT JOIN manna_engagements g ON g.event_id=m.event_id AND g.participant_id=m.participant_id AND g.introduction_id=m.introduction_id WHERE m.event_id=${e.id} AND m.introduction_id=${q.id} AND m.departed_at IS NULL`;
 if(members.length<2||members.length>6||members.some((m:any)=>!m.accepted||!m.arrived||!m.engaged))return null;
 const key='intro:'+q.id;
 const [old]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_key=${key} ORDER BY number DESC LIMIT 1`;
 if(old)return projectModeratorRound(old,e,now); // Never restart or auto-advance this session.
 const id=crypto.randomUUID(),end=new Date(Math.min(+now+900000,+new Date(e.ends_at),+new Date(q.soft_ends_at)));
 await tx`INSERT INTO manna_moderator_rounds(id,event_id,group_key,group_introduction_id,number,question,duration_minutes,started_at,ends_at) VALUES(${id},${e.id},${key},${q.id},1,${text(q.moderator_question,500)},15,${now},${end})`;
 const [created]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND id=${id}`;return projectModeratorRound(created,e,now);
}
export async function readGroupModeratorState(tx:any,e:any,participantId:string,now=new Date()){
 const q=await currentGroupModeratorSession(tx,e,participantId,now);if(!q)return {introductionId:null,round:null,checkin:null};
 const [row]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_introduction_id=${q.id} ORDER BY number DESC LIMIT 1`;
 const round=projectModeratorRound(row,e,now);return {introductionId:q.id,round,checkin:round?await ownRoundCheckin(tx,e,participantId,round.id):null};
}
export async function saveGroupRoundCheckin(tx:any,e:any,p:any,input:any,now=new Date()){
 const consent=input.aggregateConsent??false;
 if(consent===false&&typeof input.roundId==='string'){
  const [own]=await tx`SELECT c.choice FROM manna_moderator_checkins c JOIN manna_moderator_rounds r ON r.event_id=c.event_id AND r.id=c.round_id WHERE c.event_id=${e.id} AND c.participant_id=${p.id} AND c.round_id=${input.roundId} AND r.group_introduction_id IS NOT NULL`;
  if(own&&own.choice===input.choice){await tx`UPDATE manna_moderator_checkins SET aggregate_consent=false,updated_at=${now} WHERE event_id=${e.id} AND participant_id=${p.id} AND round_id=${input.roundId}`;return {leaveRequested:false};}
 }
 assert(typeof consent==='boolean'&&['continue','change_topic','pause','leave'].includes(input.choice),400,'나의 선택을 확인해 주세요.');
 const state=await readGroupModeratorState(tx,e,p.id,now);assert(state.round&&state.round.id===input.roundId&&state.round.status!=='ended',409,'현재 대화에 참여한 뒤 선택해 주세요.');
 // First bridge keeps every choice private; no host/group category signal is emitted.
 assert(consent===false,400,'이 대화의 선택은 나에게만 저장돼요.');
 await tx`INSERT INTO manna_moderator_checkins(event_id,round_id,participant_id,choice,aggregate_consent,updated_at) VALUES(${e.id},${state.round.id},${p.id},${input.choice},false,${now}) ON CONFLICT(event_id,round_id,participant_id) DO UPDATE SET choice=EXCLUDED.choice,aggregate_consent=false,updated_at=EXCLUDED.updated_at`;
 return {leaveRequested:input.choice==='leave'};
}
export async function syncGroupModeratorRoundLifecycle(tx:any,e:any,introductionId:string,action:string,now=new Date()){
 assert(['pause','resume','end'].includes(action),400,'라운드 동작을 확인해 주세요.');
 const [topic]=await tx`SELECT id FROM manna_introductions WHERE event_id=${e.id} AND id=${introductionId} AND moderator_topic_item_id IS NOT NULL AND moderator_question IS NOT NULL`;if(!topic)return;
 const key='intro:'+introductionId;
 if(action==='pause'||action==='end')await cancelRoundRemindersIfInstalled(tx,e.id,null,now,key);
 if(action==='pause')await tx`UPDATE manna_moderator_rounds SET paused_at=${now},remaining_ms=GREATEST(0,FLOOR(EXTRACT(EPOCH FROM (ends_at-${now}::timestamptz))*1000))::integer WHERE event_id=${e.id} AND group_introduction_id=${introductionId} AND closed_at IS NULL AND paused_at IS NULL`;
 if(action==='resume')await tx`UPDATE manna_moderator_rounds SET ends_at=LEAST(${e.ends_at}::timestamptz,${now}::timestamptz+remaining_ms*interval '1 millisecond',(SELECT soft_ends_at FROM manna_introductions WHERE event_id=${e.id} AND id=${introductionId})),paused_at=NULL,remaining_ms=NULL WHERE event_id=${e.id} AND group_introduction_id=${introductionId} AND closed_at IS NULL AND paused_at IS NOT NULL`;
 if(action==='end')await tx`UPDATE manna_moderator_rounds SET closed_at=${now} WHERE event_id=${e.id} AND group_introduction_id=${introductionId} AND closed_at IS NULL`;
}
