import {ensureAutomaticModeratorAgenda,latestModeratorAgenda} from './moderator-agenda.ts';
import {hostRoundAction} from './moderator-rounds.ts';

/** Existing scheduler only. No membership/readiness changes and no provider call inside a transaction. */
export async function runAutomaticModerator(sql:any,eventId?:string,fetcher:typeof fetch=fetch,now=new Date(),signal?:AbortSignal){
 const events=await sql.begin(async(tx:any)=>{
  const rows=eventId?await tx`SELECT * FROM manna_events WHERE id=${eventId} AND moderator_auto_enabled=true AND status='running' AND ends_at>${now} FOR UPDATE SKIP LOCKED`:
   await tx`SELECT * FROM manna_events WHERE moderator_auto_enabled=true AND status='running' AND ends_at>${now} ORDER BY moderator_auto_checked_at NULLS FIRST,id LIMIT 10 FOR UPDATE SKIP LOCKED`;
  for(const e of rows)await tx`UPDATE manna_events SET moderator_auto_checked_at=${now} WHERE id=${e.id}`;
  return rows;
 });
 let advanced=0;
 const aiCandidate=[...events].sort((a:any,b:any)=>(a.moderator_ai_checked_at?+new Date(a.moderator_ai_checked_at):0)-(b.moderator_ai_checked_at?+new Date(b.moderator_ai_checked_at):0)||a.id.localeCompare(b.id))[0];
 if(aiCandidate&&!signal?.aborted){
  await sql`UPDATE manna_events SET moderator_ai_checked_at=now() WHERE id=${aiCandidate.id}`;
  // At most one bounded model candidate per scheduler tick, with durable request/cost deduplication.
  try{await ensureAutomaticModeratorAgenda(sql,aiCandidate,fetcher);}catch{/* A provider failure leaves the safe template path available. */}
 }
 for(const event of events){
  if(signal?.aborted)break;
  const tick=new Date(Math.max(+now,Date.now()));
  await sql.begin(async(tx:any)=>{
   const [e]=await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR UPDATE`;
   if(!e||!e.moderator_auto_enabled||e.status!=='running'||+new Date(e.ends_at)<=+tick||e.meeting_mode!=='table')return;
   const [members]=await tx`SELECT count(*)::int n FROM manna_table_participations WHERE event_id=${e.id} AND left_at IS NULL`;
   if(Number(members?.n)<2)return;
   const [round]=await tx`SELECT * FROM manna_moderator_rounds WHERE event_id=${e.id} AND group_key='main' ORDER BY number DESC LIMIT 1`;
   if(round&&(round.paused_at||!round.closed_at&&+new Date(round.ends_at)>+tick))return;
   const agenda=await latestModeratorAgenda(tx,e,tick);
   const item=agenda.available&&agenda.approved?(agenda.queue||[]).find((x:any)=>!x.consumed):null;
   const result=await hostRoundAction(tx,e,{action:round?'next':'start',expectedRoundId:round?.id??null,durationMinutes:15,...(item?{agendaItemId:item.id}:{})},tick);
   await tx`UPDATE manna_moderator_rounds SET question_source=${item?'approved-inputs':'template'} WHERE event_id=${e.id} AND id=${result.round.id}`;
   advanced++;
  });
 }
 return {checked:events.length,advanced};
}
