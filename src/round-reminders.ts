import {assert} from './domain.ts';
/** Separate opt-in, unrelated to table attendance, AI requests, or shared feedback. */
export const roundReminderSchema=`
CREATE TABLE IF NOT EXISTS manna_round_reminder_preferences (
 event_id text NOT NULL,participant_id text NOT NULL,enabled boolean NOT NULL DEFAULT false,
 updated_at timestamptz NOT NULL,
 PRIMARY KEY(event_id,participant_id),
 FOREIGN KEY(event_id,participant_id) REFERENCES manna_participants(event_id,id) ON DELETE CASCADE
);
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS reminder_round_id text;
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS reminder_attendance_id text;
ALTER TABLE manna_outbox ADD COLUMN IF NOT EXISTS reminder_due_at timestamptz;
CREATE UNIQUE INDEX IF NOT EXISTS manna_round_reminder_once ON manna_outbox(event_id,participant_id,reminder_round_id) WHERE reminder_round_id IS NOT NULL;
`;
export async function roundReminderPreference(ctx:{sql:any;eventId:string;participantId:string;enabled?:boolean;authorize:(tx:any,e:any)=>Promise<any>;now?:Date}){
 const now=ctx.now||new Date();return ctx.sql.begin(async(tx:any)=>{
  const [e]=await tx`SELECT * FROM manna_events WHERE id=${ctx.eventId} FOR UPDATE`;
  assert(e,404,'행사를 찾을 수 없어요.');const p=await ctx.authorize(tx,e);assert(p?.id===ctx.participantId&&p.event_id===e.id&&!p.isAgent,403,'개인 브라우저에서 설정해 주세요.');
  if(ctx.enabled!==undefined){
   assert(typeof ctx.enabled==='boolean',400,'알림 선택을 확인해 주세요.');
   if(ctx.enabled){const [present]=e.meeting_mode==='table'?await tx`SELECT id FROM manna_table_participations WHERE event_id=${e.id} AND participant_id=${p.id} AND left_at IS NULL AND participation_consent_at IS NOT NULL`:await tx`SELECT q.id FROM manna_engagements g JOIN manna_introductions q ON q.event_id=g.event_id AND q.id=g.introduction_id JOIN manna_introduction_members m ON m.event_id=g.event_id AND m.introduction_id=g.introduction_id AND m.participant_id=g.participant_id WHERE g.event_id=${e.id} AND g.participant_id=${p.id} AND q.status='confirmed' AND q.capacity_held=true AND q.moderator_topic_item_id IS NOT NULL AND q.moderator_question IS NOT NULL AND q.continuation_required=false AND m.accepted=true AND m.arrived=true AND m.departed_at IS NULL`;assert(e.status==='running'&&e.published&&+new Date(e.ends_at)>+now&&present,409,'진행 중인 대화에 참여한 뒤 알림을 선택해 주세요.');}
   await tx`INSERT INTO manna_round_reminder_preferences(event_id,participant_id,enabled,updated_at) VALUES(${e.id},${p.id},${ctx.enabled},${now}) ON CONFLICT(event_id,participant_id) DO UPDATE SET enabled=EXCLUDED.enabled,updated_at=CASE WHEN manna_round_reminder_preferences.enabled=EXCLUDED.enabled THEN manna_round_reminder_preferences.updated_at ELSE EXCLUDED.updated_at END`;
   if(!ctx.enabled)await suppressRoundReminders(tx,e.id,p.id,now);
  }
  const [saved]=await tx`SELECT enabled FROM manna_round_reminder_preferences WHERE event_id=${e.id} AND participant_id=${p.id}`;return {roundRemindersEnabled:saved?.enabled===true};
 });
}
/** Caller holds the event lock. Recheck this at enqueue AND immediately before send.
 * Exact attendance and due time prevent a leave/rejoin or pause/resume reviving stale work. */
export async function roundReminderEligible(tx:any,eventId:string,participantId:string,source:any,now:Date){
 if(!source?.reminder_round_id)return true;
 const [scope]=await tx`SELECT group_introduction_id FROM manna_moderator_rounds WHERE event_id=${eventId} AND id=${source.reminder_round_id}`;
 if(scope?.group_introduction_id)return groupRoundReminderEligible(tx,eventId,participantId,source,now);
 const [eligible]=await tx`SELECT r.id FROM manna_moderator_rounds r
 JOIN manna_events e ON e.id=r.event_id
 JOIN manna_table_participations a ON a.event_id=r.event_id AND a.participant_id=${participantId} AND a.id=${source.reminder_attendance_id}
 JOIN manna_round_reminder_preferences pref ON pref.event_id=r.event_id AND pref.participant_id=a.participant_id
 WHERE r.event_id=${eventId} AND r.id=${source.reminder_round_id} AND r.group_key='main'
 AND r.closed_at IS NULL AND r.paused_at IS NULL AND r.ends_at=${source.reminder_due_at} AND r.ends_at<=${now} AND r.ends_at>${new Date(+now-300000)}
 AND NOT EXISTS(SELECT 1 FROM manna_moderator_rounds newer WHERE newer.event_id=r.event_id AND newer.group_key='main' AND newer.number>r.number)
 AND e.meeting_mode='table' AND e.published=true AND e.status='running' AND e.ends_at>${now}
 AND a.left_at IS NULL AND a.participation_consent_at IS NOT NULL AND a.joined_at<=r.ends_at
 AND pref.enabled=true AND pref.updated_at<=r.ends_at
 AND EXISTS(SELECT 1 FROM manna_push_subscriptions s WHERE s.event_id=r.event_id AND s.participant_id=a.participant_id AND s.revoked_at IS NULL AND s.expires_at>${now} AND s.updated_at<=r.ends_at)`;
 return !!eligible;
}
/** One generic in-app notification per participant and round, then existing push bridge.
 * No historical replay: five-minute validity and consent established by the due time. */
export async function enqueueRoundReminders(tx:any,e:any,now=new Date()){
 if(e.meeting_mode!=='table')return enqueueGroupRoundReminders(tx,e,now);
 if(e.status!=='running'||!e.published||+new Date(e.ends_at)<=+now)return 0;
 const [r]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_key='main' ORDER BY number DESC LIMIT 1`;
 if(!r||r.closed_at||r.paused_at||+new Date(r.ends_at)>+now||+new Date(r.ends_at)<=+now-300000)return 0;
 const members=await tx`SELECT a.participant_id,a.id FROM manna_table_participations a JOIN manna_round_reminder_preferences pref ON pref.event_id=a.event_id AND pref.participant_id=a.participant_id AND pref.enabled=true WHERE a.event_id=${e.id} AND a.left_at IS NULL AND a.joined_at<=${r.ends_at} AND pref.updated_at<=${r.ends_at} AND NOT EXISTS(SELECT 1 FROM manna_outbox o WHERE o.event_id=a.event_id AND o.participant_id=a.participant_id AND o.reminder_round_id=${r.id}) AND EXISTS(SELECT 1 FROM manna_push_subscriptions s WHERE s.event_id=a.event_id AND s.participant_id=a.participant_id AND s.revoked_at IS NULL AND s.expires_at>${now} AND s.updated_at<=${r.ends_at}) ORDER BY a.participant_id LIMIT 50`;let count=0;
 for(const a of members){const source={reminder_round_id:r.id,reminder_attendance_id:a.id,reminder_due_at:r.ends_at};if(!await roundReminderEligible(tx,e.id,a.participant_id,source,now))continue;
  const rows=await tx`INSERT INTO manna_outbox(event_id,participant_id,body,due_at,reminder_round_id,reminder_attendance_id,reminder_due_at) VALUES(${e.id},${a.participant_id},'라운드 시간이 지났어요. 편한 다음 선택을 확인해 주세요.',${now},${r.id},${a.id},${r.ends_at}) ON CONFLICT(event_id,participant_id,reminder_round_id) WHERE reminder_round_id IS NOT NULL DO NOTHING RETURNING id`;count+=rows.length;
 }return count;
}
/** Only table reminders are cancelled; unrelated event subscriptions are retained. */
export async function suppressRoundReminders(tx:any,eventId:string,participantId:string|null,now=new Date(),groupKey:string|null=null){
 await tx`UPDATE manna_outbox SET done_at=COALESCE(done_at,${now}) WHERE event_id=${eventId} AND (${participantId}::text IS NULL OR participant_id=${participantId}) AND reminder_round_id IS NOT NULL AND (${groupKey}::text IS NULL OR reminder_round_id IN(SELECT id FROM manna_moderator_rounds WHERE event_id=${eventId} AND group_key=${groupKey}))`;
 await tx`UPDATE manna_push_outbox SET status='suppressed',completed_at=${now},lease_id=NULL,lease_until=NULL,last_code='round_unavailable' WHERE event_id=${eventId} AND (${participantId}::text IS NULL OR participant_id=${participantId}) AND status IN ('queued','claimed') AND source_outbox_id IN(SELECT id FROM manna_outbox WHERE event_id=${eventId} AND reminder_round_id IS NOT NULL AND (${groupKey}::text IS NULL OR reminder_round_id IN(SELECT id FROM manna_moderator_rounds WHERE event_id=${eventId} AND group_key=${groupKey})))`;
}
/** Feature may be disabled: base table flows do not require push migrations. */
export async function cancelRoundRemindersIfInstalled(tx:any,eventId:string,participantId:string|null,now=new Date(),groupKey:string|null=null){
 const [installed]=await tx`SELECT to_regclass('manna_round_reminder_preferences') IS NOT NULL AND to_regclass('manna_push_outbox') IS NOT NULL AS ready`;
 if(!installed?.ready)return;
 if(participantId)await tx`UPDATE manna_round_reminder_preferences SET enabled=false,updated_at=${now} WHERE event_id=${eventId} AND participant_id=${participantId}`;
 await suppressRoundReminders(tx,eventId,participantId,now,groupKey);
}

/** Group source attendance is the exact immutable introduction session ID. */
async function groupRoundReminderEligible(tx:any,eventId:string,participantId:string,source:any,now:Date){
 const [eligible]=await tx`SELECT r.id FROM manna_moderator_rounds r JOIN manna_events e ON e.id=r.event_id
 JOIN manna_introductions q ON q.event_id=r.event_id AND q.id=r.group_introduction_id
 JOIN manna_introduction_members m ON m.event_id=q.event_id AND m.introduction_id=q.id AND m.participant_id=${participantId}
 JOIN manna_engagements g ON g.event_id=m.event_id AND g.introduction_id=m.introduction_id AND g.participant_id=m.participant_id
 JOIN manna_round_reminder_preferences pref ON pref.event_id=m.event_id AND pref.participant_id=m.participant_id
 WHERE r.event_id=${eventId} AND r.id=${source.reminder_round_id} AND r.group_introduction_id=${source.reminder_attendance_id}
 AND r.closed_at IS NULL AND r.paused_at IS NULL AND r.ends_at=${source.reminder_due_at} AND r.ends_at<=${now} AND r.ends_at>${new Date(+now-300000)}
 AND NOT EXISTS(SELECT 1 FROM manna_moderator_rounds newer WHERE newer.event_id=r.event_id AND newer.group_key=r.group_key AND newer.number>r.number)
 AND e.meeting_mode<>'table' AND e.published=true AND e.status='running' AND e.ends_at>${now}
 AND q.status='confirmed' AND q.capacity_held=true AND q.moderator_topic_item_id IS NOT NULL AND q.moderator_question IS NOT NULL AND q.continuation_required=false
 AND m.accepted=true AND m.arrived=true AND m.departed_at IS NULL
 AND (SELECT count(*) FROM manna_introduction_members a WHERE a.event_id=q.event_id AND a.introduction_id=q.id AND a.departed_at IS NULL)>=2
 AND NOT EXISTS(SELECT 1 FROM manna_introduction_members a LEFT JOIN manna_engagements h ON h.event_id=a.event_id AND h.introduction_id=a.introduction_id AND h.participant_id=a.participant_id WHERE a.event_id=q.event_id AND a.introduction_id=q.id AND a.departed_at IS NULL AND (a.accepted=false OR a.arrived=false OR h.participant_id IS NULL))
 AND pref.enabled=true AND pref.updated_at<=r.ends_at
 AND EXISTS(SELECT 1 FROM manna_push_subscriptions s WHERE s.event_id=r.event_id AND s.participant_id=m.participant_id AND s.revoked_at IS NULL AND s.expires_at>${now} AND s.updated_at<=r.ends_at)`;
 return !!eligible;
}
async function enqueueGroupRoundReminders(tx:any,e:any,now:Date){
 if(e.status!=='running'||!e.published||+new Date(e.ends_at)<=+now)return 0;
 const rounds=await tx`SELECT r.* FROM manna_moderator_rounds r JOIN manna_introductions q ON q.event_id=r.event_id AND q.id=r.group_introduction_id WHERE r.event_id=${e.id} AND r.closed_at IS NULL AND r.paused_at IS NULL AND r.ends_at<=${now} AND r.ends_at>${new Date(+now-300000)} AND q.status='confirmed' AND q.capacity_held=true AND q.continuation_required=false AND q.moderator_topic_item_id IS NOT NULL AND q.moderator_question IS NOT NULL
 AND (SELECT count(*) FROM manna_introduction_members a WHERE a.event_id=q.event_id AND a.introduction_id=q.id AND a.departed_at IS NULL)>=2
 AND NOT EXISTS(SELECT 1 FROM manna_introduction_members a LEFT JOIN manna_engagements g ON g.event_id=a.event_id AND g.introduction_id=a.introduction_id AND g.participant_id=a.participant_id WHERE a.event_id=q.event_id AND a.introduction_id=q.id AND a.departed_at IS NULL AND (a.accepted=false OR a.arrived=false OR g.participant_id IS NULL))
 AND EXISTS(SELECT 1 FROM manna_introduction_members m JOIN manna_round_reminder_preferences pref ON pref.event_id=m.event_id AND pref.participant_id=m.participant_id WHERE m.event_id=r.event_id AND m.introduction_id=r.group_introduction_id AND m.accepted=true AND m.arrived=true AND m.departed_at IS NULL AND pref.enabled=true AND pref.updated_at<=r.ends_at
 AND EXISTS(SELECT 1 FROM manna_push_subscriptions s WHERE s.event_id=m.event_id AND s.participant_id=m.participant_id AND s.revoked_at IS NULL AND s.expires_at>${now} AND s.updated_at<=r.ends_at)
 AND NOT EXISTS(SELECT 1 FROM manna_outbox o WHERE o.event_id=r.event_id AND o.participant_id=m.participant_id AND o.reminder_round_id=r.id)) ORDER BY r.ends_at,r.id LIMIT 10`;let count=0;
 for(const r of rounds){const members=await tx`SELECT participant_id FROM manna_introduction_members WHERE event_id=${e.id} AND introduction_id=${r.group_introduction_id} AND accepted=true AND arrived=true AND departed_at IS NULL ORDER BY participant_id LIMIT 6`;
  for(const m of members){const source={reminder_round_id:r.id,reminder_attendance_id:r.group_introduction_id,reminder_due_at:r.ends_at};if(!await groupRoundReminderEligible(tx,e.id,m.participant_id,source,now))continue;
   const rows=await tx`INSERT INTO manna_outbox(event_id,participant_id,body,due_at,reminder_round_id,reminder_attendance_id,reminder_due_at) VALUES(${e.id},${m.participant_id},'라운드 시간이 지났어요. 편한 다음 선택을 확인해 주세요.',${now},${r.id},${r.group_introduction_id},${r.ends_at}) ON CONFLICT(event_id,participant_id,reminder_round_id) WHERE reminder_round_id IS NOT NULL DO NOTHING RETURNING id`;count+=rows.length;
  }
 }return count;
}
