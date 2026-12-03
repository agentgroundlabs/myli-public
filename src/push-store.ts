import {roundReminderEligible} from './round-reminders.ts';
import {createHash,ECDH} from 'node:crypto';
import {AppError} from './domain.ts';

export const PUSH_STORE_CONTRACT=Object.freeze({enabledByDefault:false,networkSideEffects:false,transport:'injected-mock-only',identity:'browser-cookie-and-csrf-plus-server-device-cookie',payload:'generic-only'});
export const PUSH_STORE_LIMITS=Object.freeze({maxEndpointLength:2048,maxSubscriptionAgeMs:30*86400000,eventRetentionMs:86400000,maxNotificationAgeMs:300000,leaseMs:30000,maxAttempts:5,maxDevicesPerParticipant:5});
export const PUSH_PROVIDER_HOSTS=Object.freeze(['fcm.googleapis.com','updates.push.services.mozilla.com','web.push.apple.com']);
export type PushSubscriptionInput={endpoint:string;expirationTime?:number|null;keys:{p256dh:string;auth:string}};
export type PushBrowserContext={sql:any;event:{id:string};participant:{id:string;isAgent?:boolean};deviceHash:string;method:string;input?:any;authorize:(tx:any,event:any)=>Promise<any>;now?:number|Date};
export type PushClaim={id:string;eventId:string;leaseId:string;attempts:number;leaseUntil:Date};
export type PushOutcome={kind:'sent'}|{kind:'gone';status:404|410}|{kind:'rate_limited';retryAfterMs:number}|{kind:'transient';definitelyNotSent:boolean}|{kind:'permanent'}|{kind:'unknown'};
export type PushSend={subscription:PushSubscriptionInput;payload:{title:'MANNA';body:'MANNA에 새 알림이 있어요';url:string};ttlSeconds:number};
const psDate=(v:any)=>new Date(v),psClock=(v?:number|Date)=>v===undefined?Date.now():+v;
const psDigest=(v:string)=>createHash('sha256').update(v).digest('hex');
const psUid=()=>crypto.randomUUID();
function psFail(status:number,code:string,message:string):never{const error=new AppError(status,message) as AppError&{code:string};error.code=code;throw error;}
function psNeed(value:any,status:number,code:string,message='알림 설정을 확인해 주세요.'):asserts value{if(!value)psFail(status,code,message);}
function psFields(value:any,allowed:string[]){psNeed(value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).every(k=>allowed.includes(k)),400,'invalid_fields');}
function psBrowserDevice(v:unknown):asserts v is string{psNeed(typeof v==='string'&&/^[a-f0-9]{64}$/.test(v),401,'browser_device_required','이 브라우저에서 알림 설정을 다시 열어 주세요.');}
function psActiveEvent(e:any,now:number){return !!e&&e.published===true&&['setup','running','paused'].includes(e.status)&&+psDate(e.ends_at)>now;}
function psSubscriptionView(s:any,now:number){return s?{id:s.id,active:s.revoked_at===null&&+psDate(s.expires_at)>now,expiresAt:s.expires_at}:null;}
function psBase64Key(value:unknown,bytes:number,code:string){psNeed(typeof value==='string'&&/^[A-Za-z0-9_-]+$/.test(value)&&value.length===Math.ceil(bytes*4/3),400,code);const raw=Buffer.from(value,'base64url');psNeed(raw.length===bytes&&raw.toString('base64url')===value,400,code);return raw;}
/** Fixed provider destinations only: no network/DNS lookup, URLs in query strings, or redirects. */
export function validatePushSubscription(value:unknown,at:number|Date=Date.now()):PushSubscriptionInput{
 const now=+at;psFields(value,['endpoint','keys','expirationTime']);const v=value as any;
 psNeed(typeof v.endpoint==='string'&&v.endpoint.length<=PUSH_STORE_LIMITS.maxEndpointLength&&!/[?#]/.test(v.endpoint)&&!/[\s\\\u0000-\u001f\u007f]/.test(v.endpoint),400,'invalid_push_endpoint');
 let u:URL;try{u=new URL(v.endpoint);}catch{psFail(400,'invalid_push_endpoint','알림 주소를 확인해 주세요.');}
 psNeed(u!.protocol==='https:'&&!u!.username&&!u!.password&&!u!.port&&!u!.search&&!u!.hash&&u!.pathname.length>1&&PUSH_PROVIDER_HOSTS.includes(u!.hostname)&&u!.href===v.endpoint,400,'invalid_push_endpoint');
 psFields(v.keys,['p256dh','auth']);const publicKey=psBase64Key(v.keys.p256dh,65,'invalid_push_public_key');psNeed(publicKey[0]===4,400,'invalid_push_public_key');try{ECDH.convertKey(publicKey,'prime256v1');}catch{psFail(400,'invalid_push_public_key','알림 키를 확인해 주세요.');}psBase64Key(v.keys.auth,16,'invalid_push_auth');
 psNeed(v.expirationTime===undefined||v.expirationTime===null||(Number.isSafeInteger(v.expirationTime)&&v.expirationTime>now),400,'invalid_push_expiration');
 return {endpoint:v.endpoint,expirationTime:v.expirationTime??null,keys:{p256dh:v.keys.p256dh,auth:v.keys.auth}};
}
/** Relative URL is generated from a validated event code, never accepted from a request/notification. */
export function genericPushPayload(eventCode:string):PushSend['payload']{psNeed(typeof eventCode==='string'&&/^[A-Za-z0-9_-]{1,100}$/.test(eventCode),400,'invalid_event_code');return {title:'MANNA',body:'MANNA에 새 알림이 있어요',url:'/e/'+eventCode};}
async function psDeviceCount(tx:any,deviceHash:string,now:number){const [r]=await tx`SELECT count(*)::int AS n FROM manna_push_subscriptions s JOIN manna_events e ON e.id=s.event_id WHERE s.device_hash=${deviceHash} AND s.revoked_at IS NULL AND s.expires_at>${psDate(now)} AND e.published=true AND e.status IN ('setup','running','paused') AND e.ends_at>${psDate(now)}`;return r.n;}
async function psSuppressSubscription(tx:any,id:string,now:number){await tx`UPDATE manna_push_outbox SET status='suppressed',completed_at=${psDate(now)},lease_id=NULL,lease_until=NULL,last_code='subscription_revoked' WHERE subscription_id=${id} AND status IN ('queued','claimed')`;}
/** Caller authenticates the participant cookie, Origin and CSRF before entry. authorize must recheck
 * that exact cookie-backed identity inside this event row lock; deviceHash must come from a trusted
 * server-issued HttpOnly cookie, never request JSON. A bearer/agent principal is forbidden. */
export async function pushSubscriptionAction(ctx:PushBrowserContext):Promise<any>{
 const {sql,event,participant,method}=ctx,input=ctx.input||{};psNeed(['GET','POST','DELETE'].includes(method),405,'method_not_allowed');psBrowserDevice(ctx.deviceHash);psNeed(!participant.isAgent&&typeof ctx.authorize==='function',403,'browser_authorization_required');
 return sql.begin(async(tx:any)=>{
  const [e]=await tx`SELECT * FROM manna_events WHERE id=${event.id} FOR UPDATE`;psNeed(e,404,'event_unavailable');
  const p=await ctx.authorize(tx,e);psNeed(p&&p.id===participant.id&&p.event_id===e.id&&!p.isAgent,401,'browser_authorization_required');const now=psClock(ctx.now);
  if(method==='GET'){
   psFields(input,[]);const [s]=await tx`SELECT id,revoked_at,expires_at FROM manna_push_subscriptions WHERE event_id=${e.id} AND participant_id=${p.id} AND device_hash=${ctx.deviceHash} ORDER BY (revoked_at IS NULL) DESC,updated_at DESC,id DESC LIMIT 1`;
   const view=psSubscriptionView(s,now);if(view&&!psActiveEvent(e,now))view.active=false;return {subscription:view,remainingDeviceSubscriptions:await psDeviceCount(tx,ctx.deviceHash,now)};
  }
  if(method==='DELETE'){
   psFields(input,['id']);psNeed(typeof input.id==='string'&&input.id.length<=100,400,'invalid_subscription_id');
   const [s]=await tx`SELECT * FROM manna_push_subscriptions WHERE id=${input.id} AND event_id=${e.id} AND participant_id=${p.id} AND device_hash=${ctx.deviceHash} FOR UPDATE`;psNeed(s,404,'subscription_unavailable');
   await tx`UPDATE manna_push_subscriptions SET revoked_at=COALESCE(revoked_at,${psDate(now)}),revocation_reason=COALESCE(revocation_reason,'user'),updated_at=${psDate(now)} WHERE id=${s.id}`;await psSuppressSubscription(tx,s.id,now);
   return {deleted:true,remainingDeviceSubscriptions:await psDeviceCount(tx,ctx.deviceHash,now)};
  }
  psFields(input,['consent','subscription']);psNeed(input.consent===true,400,'explicit_push_consent_required');psNeed(psActiveEvent(e,now),410,'event_unavailable','종료된 행사에서는 알림을 켤 수 없어요.');
  const v=validatePushSubscription(input.subscription,now),endpointHash=psDigest(v.endpoint),expires=Math.min(now+PUSH_STORE_LIMITS.maxSubscriptionAgeMs,+psDate(e.ends_at)+PUSH_STORE_LIMITS.eventRetentionMs,v.expirationTime??Infinity);
  // Unique endpoint registry serializes claims across different event locks and prevents hijacking.
  await tx`INSERT INTO manna_push_endpoints(endpoint_hash,device_hash,endpoint,p256dh,auth,created_at) VALUES(${endpointHash},${ctx.deviceHash},${v.endpoint},${v.keys.p256dh},${v.keys.auth},${psDate(now)}) ON CONFLICT(endpoint_hash) DO NOTHING`;
  const [endpoint]=await tx`SELECT * FROM manna_push_endpoints WHERE endpoint_hash=${endpointHash} FOR UPDATE`;
  psNeed(endpoint?.device_hash===ctx.deviceHash,409,'endpoint_owned_by_another_device','이 알림 연결은 다른 브라우저 설정에 속해 있어요.');
  psNeed(endpoint.endpoint===v.endpoint&&endpoint.p256dh===v.keys.p256dh&&endpoint.auth===v.keys.auth,409,'endpoint_key_mismatch');
  const [bound]=await tx`SELECT * FROM manna_push_subscriptions WHERE endpoint_hash=${endpointHash} AND event_id=${e.id} FOR UPDATE`;
  psNeed(!bound||bound.participant_id===p.id,409,'endpoint_owned_by_another_participant');
  const old=await tx`SELECT * FROM manna_push_subscriptions WHERE event_id=${e.id} AND participant_id=${p.id} AND device_hash=${ctx.deviceHash} AND revoked_at IS NULL FOR UPDATE`;
  for(const prior of old)if(prior.id!==bound?.id){await tx`UPDATE manna_push_subscriptions SET revoked_at=${psDate(now)},revocation_reason='replaced',updated_at=${psDate(now)} WHERE id=${prior.id}`;await psSuppressSubscription(tx,prior.id,now);}
  const [{n}]=await tx`SELECT count(*)::int AS n FROM manna_push_subscriptions WHERE event_id=${e.id} AND participant_id=${p.id} AND revoked_at IS NULL AND expires_at>${psDate(now)} AND device_hash<>${ctx.deviceHash}`;
  psNeed(n<PUSH_STORE_LIMITS.maxDevicesPerParticipant,409,'too_many_push_devices');
  let saved:any;
  if(bound){[saved]=await tx`UPDATE manna_push_subscriptions SET revoked_at=NULL,revocation_reason=NULL,updated_at=${psDate(now)},expires_at=${psDate(expires)} WHERE id=${bound.id} RETURNING *`;}
  else{[saved]=await tx`INSERT INTO manna_push_subscriptions(id,event_id,participant_id,endpoint_hash,device_hash,created_at,updated_at,expires_at) VALUES(${psUid()},${e.id},${p.id},${endpointHash},${ctx.deviceHash},${psDate(now)},${psDate(now)},${psDate(expires)}) RETURNING *`;}
  return {subscription:psSubscriptionView(saved,now),remainingDeviceSubscriptions:await psDeviceCount(tx,ctx.deviceHash,now)};
 });
}
/** Bridge only persisted notifications created by the existing authorized event transaction.
 * The caller already holds the event row lock. Replays dedupe per notification+subscription. */
export async function enqueuePushNotification(tx:any,eventId:string,participantId:string,notificationId:string|number,at?:number|Date){
 const now=psClock(at);psNeed(/^\d+$/.test(String(notificationId)),400,'invalid_notification_id');
 const [e]=await tx`SELECT * FROM manna_events WHERE id=${eventId}`;if(!psActiveEvent(e,now))return {queued:0};const payload=genericPushPayload(e.code);
 const [n]=await tx`SELECT id,created_at,outbox_id FROM manna_notifications WHERE id=${notificationId} AND event_id=${eventId} AND participant_id=${participantId}`;psNeed(n,404,'notification_unavailable');
 const [roundSource]=n.outbox_id?await tx`SELECT reminder_round_id,reminder_attendance_id,reminder_due_at FROM manna_outbox WHERE id=${n.outbox_id} AND event_id=${eventId} AND participant_id=${participantId}`:[];if(!await roundReminderEligible(tx,eventId,participantId,roundSource,psDate(now)))return {queued:0};
 const notificationTime=+psDate(n.created_at);if(notificationTime>now||notificationTime+PUSH_STORE_LIMITS.maxNotificationAgeMs<=now)return {queued:0};
 const subscriptions=await tx`SELECT id,expires_at FROM manna_push_subscriptions WHERE event_id=${eventId} AND participant_id=${participantId} AND revoked_at IS NULL AND expires_at>${psDate(now)} AND updated_at<=${psDate(notificationTime)} ORDER BY id LIMIT ${PUSH_STORE_LIMITS.maxDevicesPerParticipant}`;
 let queued=0;for(const s of subscriptions){if(roundSource?.reminder_due_at){const [current]=await tx`SELECT updated_at FROM manna_push_subscriptions WHERE id=${s.id}`;if(!current||+psDate(current.updated_at)>+psDate(roundSource.reminder_due_at))continue;}const expiry=Math.min(+psDate(s.expires_at),+psDate(e.ends_at),notificationTime+PUSH_STORE_LIMITS.maxNotificationAgeMs);if(expiry<=now)continue;
  const rows=await tx`INSERT INTO manna_push_outbox(id,event_id,participant_id,notification_id,subscription_id,source_outbox_id,event_path,created_at,expires_at,next_attempt_at) VALUES(${psUid()},${eventId},${participantId},${notificationId},${s.id},${n.outbox_id},${payload.url},${psDate(now)},${psDate(expiry)},${psDate(now)}) ON CONFLICT(notification_id,subscription_id) DO NOTHING RETURNING id`;queued+=rows.length;
 }return {queued};
}
function psClaimView(o:any):PushClaim{return {id:o.id,eventId:o.event_id,leaseId:o.lease_id,attempts:o.attempts,leaseUntil:o.lease_until};}
function psValidClaim(o:any,c:PushClaim,now:number,status:string){psNeed(o&&o.id===c.id&&o.event_id===c.eventId&&o.status===status&&o.lease_id===c.leaseId&&+psDate(o.lease_until)>now,409,'lease_invalid');}
/** No timers or network side effects. Multiple workers compete safely with SKIP LOCKED. */
export async function claimPushOutput({sql,now:at}:{sql:any;now?:number|Date}):Promise<PushClaim|null>{
 return sql.begin(async(tx:any)=>{const now=psClock(at);
  await tx`UPDATE manna_push_outbox SET status='unknown',lease_id=NULL,lease_until=NULL,completed_at=${psDate(now)},last_code='send_lease_expired' WHERE id IN (SELECT id FROM manna_push_outbox WHERE status='sending' AND lease_until<=${psDate(now)} ORDER BY lease_until,id LIMIT 100 FOR UPDATE SKIP LOCKED)`;
  await tx`UPDATE manna_push_outbox SET status=CASE WHEN expires_at<=${psDate(now)} THEN 'suppressed' ELSE 'failed' END,lease_id=NULL,lease_until=NULL,completed_at=${psDate(now)},last_code='expired_or_attempts_exhausted' WHERE id IN (SELECT id FROM manna_push_outbox WHERE status IN ('queued','claimed') AND (expires_at<=${psDate(now)} OR (attempts>=${PUSH_STORE_LIMITS.maxAttempts} AND (status='queued' OR lease_until<=${psDate(now)}))) ORDER BY expires_at,id LIMIT 100 FOR UPDATE SKIP LOCKED)`;
  const [o]=await tx`SELECT o.* FROM manna_push_outbox o JOIN manna_push_subscriptions s ON s.id=o.subscription_id JOIN manna_events e ON e.id=o.event_id WHERE ((o.status='queued' AND o.next_attempt_at<=${psDate(now)}) OR (o.status='claimed' AND o.lease_until<=${psDate(now)})) AND o.expires_at>${psDate(now)} AND o.attempts<${PUSH_STORE_LIMITS.maxAttempts} AND s.revoked_at IS NULL AND s.expires_at>${psDate(now)} AND e.published=true AND e.status IN ('setup','running','paused') AND e.ends_at>${psDate(now)} ORDER BY o.next_attempt_at,o.id LIMIT 1 FOR UPDATE OF o SKIP LOCKED`;
  if(!o)return null;const [saved]=await tx`UPDATE manna_push_outbox SET status='claimed',attempts=attempts+1,lease_id=${psUid()},lease_until=${psDate(now+PUSH_STORE_LIMITS.leaseMs)} WHERE id=${o.id} RETURNING *`;return psClaimView(saved);
 });
}
async function psSuppress(tx:any,o:any,now:number,code='source_unavailable'){await tx`UPDATE manna_push_outbox SET status='suppressed',lease_id=NULL,lease_until=NULL,completed_at=${psDate(now)},last_code=${code} WHERE id=${o.id}`;}
/** Final scope/revocation/expiry check under event lock. Once marked sending, an ambiguous crash
 * is terminal unknown. A future real transport must send promptly, disallow redirects and preserve
 * the allowlist; this module intentionally does not implement or enable that transport. */
export async function preparePushOutputForSend({sql,claim,now:at}:{sql:any;claim:PushClaim;now?:number|Date}):Promise<PushSend|null>{
 return sql.begin(async(tx:any)=>{
  const [e]=await tx`SELECT * FROM manna_events WHERE id=${claim.eventId} FOR UPDATE`;const [o]=await tx`SELECT * FROM manna_push_outbox WHERE id=${claim.id} FOR UPDATE`;const now=psClock(at);psValidClaim(o,claim,now,'claimed');
  const [s]=await tx`SELECT s.*,p.endpoint,p.p256dh,p.auth FROM manna_push_subscriptions s JOIN manna_push_endpoints p ON p.endpoint_hash=s.endpoint_hash AND p.device_hash=s.device_hash WHERE s.id=${o.subscription_id} AND s.event_id=${o.event_id} AND s.participant_id=${o.participant_id}`;
  const [n]=await tx`SELECT n.id,src.reminder_round_id,src.reminder_attendance_id,src.reminder_due_at,src.id AS source_id,src.expected_status,src.expected_intro_status,q.status AS proposal_status,q.expires_at AS proposal_expires_at,i.status AS intro_status,i.expires_at AS intro_expires_at FROM manna_notifications n LEFT JOIN manna_outbox src ON src.id=${o.source_outbox_id} AND src.event_id=n.event_id AND src.participant_id=n.participant_id LEFT JOIN manna_proposals q ON q.id=src.proposal_id AND q.event_id=src.event_id LEFT JOIN manna_introductions i ON i.id=src.introduction_id AND i.event_id=src.event_id WHERE n.id=${o.notification_id} AND n.event_id=${o.event_id} AND n.participant_id=${o.participant_id}`;
  const sourceCurrent=n&&(!o.source_outbox_id||n.source_id)&&(!n.expected_status||n.proposal_status===n.expected_status)&&(!n.expected_intro_status||n.intro_status===n.expected_intro_status)&&(!(n.expected_status==='pending')||+psDate(n.proposal_expires_at)>now)&&(!(n.expected_intro_status==='pending')||+psDate(n.intro_expires_at)>now);
  if(!psActiveEvent(e,now)||!sourceCurrent||!await roundReminderEligible(tx,o.event_id,o.participant_id,n,psDate(now))||!s||(n?.reminder_due_at&&+psDate(s.updated_at)>+psDate(n.reminder_due_at))||s.revoked_at||+psDate(s.expires_at)<=now||+psDate(o.expires_at)<=now){await psSuppress(tx,o,now);return null;}
  const subscription=validatePushSubscription({endpoint:s.endpoint,keys:{p256dh:s.p256dh,auth:s.auth},expirationTime:+psDate(s.expires_at)},now),payload=genericPushPayload(e.code);psNeed(payload.url===o.event_path,409,'event_path_changed');
  await tx`UPDATE manna_push_outbox SET status='sending' WHERE id=${o.id}`;
  return {subscription,payload,ttlSeconds:Math.max(0,Math.floor((Math.min(+psDate(o.expires_at),+psDate(s.expires_at))-now)/1000))};
 });
}
/** Retry-After accepts seconds or a future HTTP date. Never caps/shortens the server delay. */
export function pushRetryAfterMs(value:unknown,at:number|Date=Date.now()):number|null{
 if(typeof value!=='string'||!value.trim()||value.length>128)return null;const v=value.trim(),now=+at;
 if(/^\d+(?:\.\d+)?$/.test(v)){const ms=Math.ceil(Number(v)*1000);return Number.isSafeInteger(ms)&&ms>=0?ms:null;}
 if(!/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(v))return null;const stamp=Date.parse(v);return Number.isFinite(stamp)&&stamp>=now?stamp-now:null;
}
export async function completePushOutput({sql,claim,outcome,now:at}:{sql:any;claim:PushClaim;outcome:PushOutcome;now?:number|Date}):Promise<any>{
 return sql.begin(async(tx:any)=>{
  await tx`SELECT id FROM manna_events WHERE id=${claim.eventId} FOR UPDATE`;
  // A terminal provider removal cascades to every event sharing this endpoint. Lock the
  // endpoint before the outbox, matching refresh/retention cleanup and avoiding lock inversion.
  if(outcome?.kind==='gone'){const [route]=await tx`SELECT s.endpoint_hash FROM manna_push_subscriptions s JOIN manna_push_outbox o ON o.subscription_id=s.id WHERE o.id=${claim.id} AND o.event_id=${claim.eventId}`;if(route)await tx`SELECT endpoint_hash FROM manna_push_endpoints WHERE endpoint_hash=${route.endpoint_hash} FOR UPDATE`;}
  const [o]=await tx`SELECT * FROM manna_push_outbox WHERE id=${claim.id} FOR UPDATE`;const now=psClock(at);psValidClaim(o,claim,now,'sending');
  psNeed(outcome&&['sent','gone','rate_limited','transient','permanent','unknown'].includes(outcome.kind),400,'invalid_push_outcome');
  if(outcome.kind==='gone'){
   psNeed(outcome.status===404||outcome.status===410,400,'invalid_push_outcome');const [s]=await tx`SELECT endpoint_hash FROM manna_push_subscriptions WHERE id=${o.subscription_id}`;
   if(s)await tx`DELETE FROM manna_push_endpoints WHERE endpoint_hash=${s.endpoint_hash}`;return {status:'pruned'};
  }
  let status='unknown',delay:number|null=null,code:string=outcome.kind;
  if(outcome.kind==='sent')status='sent';else if(outcome.kind==='permanent')status='failed';
  else if(outcome.kind==='rate_limited'){psNeed(Number.isSafeInteger(outcome.retryAfterMs)&&outcome.retryAfterMs>=0,400,'invalid_retry_after');delay=Math.max(1000,outcome.retryAfterMs);}
  else if(outcome.kind==='transient'&&outcome.definitelyNotSent===true)delay=Math.min(60000,1000*2**(o.attempts-1));
  if(delay!==null){const next=now+delay;status=o.attempts<PUSH_STORE_LIMITS.maxAttempts&&Number.isSafeInteger(next)&&next<+psDate(o.expires_at)?'queued':'failed';if(status!=='queued')code='retry_budget_exhausted';}
  const nextAttemptAt=status==='queued'?psDate(now+delay!):o.next_attempt_at;
  await tx`UPDATE manna_push_outbox SET status=${status},next_attempt_at=${nextAttemptAt},lease_id=NULL,lease_until=NULL,completed_at=${status==='queued'?null:psDate(now)},last_code=${code} WHERE id=${o.id}`;
  return {status,nextAttemptAt:status==='queued'?nextAttemptAt:null};
 });
}
/** Explicit bounded retention cleanup; no automatic job is installed. */
export async function prunePushSubscriptions({sql,now:at,limit=100}:{sql:any;now?:number|Date;limit?:number}){
 const now=psClock(at),bound=Math.max(1,Math.min(500,Math.floor(limit)||100));return sql.begin(async(tx:any)=>{
  // Match browser refresh lock order: endpoint before subscription, never the reverse.
  const endpoints=await tx`SELECT p.endpoint_hash FROM manna_push_endpoints p WHERE EXISTS (SELECT 1 FROM manna_push_subscriptions s JOIN manna_events e ON e.id=s.event_id WHERE s.endpoint_hash=p.endpoint_hash AND (s.expires_at<=${psDate(now)} OR e.ends_at+interval '24 hours'<=${psDate(now)})) ORDER BY p.endpoint_hash LIMIT ${bound} FOR UPDATE OF p SKIP LOCKED`;
  let count=0;for(const p of endpoints){if(count>=bound)break;const removed=await tx`DELETE FROM manna_push_subscriptions WHERE id IN (SELECT s.id FROM manna_push_subscriptions s JOIN manna_events e ON e.id=s.event_id WHERE s.endpoint_hash=${p.endpoint_hash} AND (s.expires_at<=${psDate(now)} OR e.ends_at+interval '24 hours'<=${psDate(now)}) ORDER BY s.expires_at,s.id LIMIT ${bound-count} FOR UPDATE OF s SKIP LOCKED) RETURNING id`;count+=removed.length;}return {removed:count};});
}
/** A deterministic test seam, deliberately requiring an explicitly labelled mock. No production
 * provider, VAPID secret, HTTP client, scheduler or runtime configuration exists in this module. */
export async function runMockPushOnce({sql,provider,now:at}:{sql:any;provider:{mock:true;send:(value:PushSend)=>Promise<PushOutcome>};now?:number|Date}){
 psNeed(provider?.mock===true&&typeof provider.send==='function',400,'mock_provider_required');const claim=await claimPushOutput({sql,now:at});if(!claim)return {status:'idle'};
 const send=await preparePushOutputForSend({sql,claim,now:at});if(!send)return {status:'suppressed'};
 let outcome:PushOutcome;try{outcome=await provider.send(send);}catch{outcome={kind:'unknown'};}
 return completePushOutput({sql,claim,outcome,now:at});
}
