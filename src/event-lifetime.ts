/** New meetings have one fixed activity deadline. Starting or pausing never resets it.
 * Legacy rows retain their historical session policy; reopening is operator-only. */
export const MEETING_LIFETIME_MS=24*60*60*1000;
export const creationDeadline=(createdAt:Date|number)=>new Date(+new Date(createdAt)+MEETING_LIFETIME_MS);
export const eventActivityExpired=(e:any,now=Date.now())=>e?.status==='ended'||(e?.ends_at!==undefined&&Number.isFinite(+new Date(e.ends_at))&&+new Date(e.ends_at)<=now);
export function eventStartDeadline(e:any,now=new Date()){
 return ['creation-24h','manual-renewal-24h'].includes(e.lifetime_policy)?new Date(e.ends_at):new Date(+now+e.session_minutes*60000);
}
