/** Real RFC Web Push encryption/VAPID through unmodified web-push3.6.7 (MPL-2.0).
 * No key generation. No send occurs on import. Configuration and scheduling are explicit. */
import webPush from 'web-push';
import {createECDH as ppCreateECDH,timingSafeEqual as ppTimingSafeEqual} from 'node:crypto';
import {validatePushSubscription,genericPushPayload,pushRetryAfterMs,claimPushOutput,preparePushOutputForSend,completePushOutput} from './push-store.ts';
import type {PushSend,PushOutcome} from './push-store.ts';
export type WebPushConfiguration={publicKey:string;privateKey:string;subject:string};
export function webPushConfiguration(env:Record<string,string|undefined>):WebPushConfiguration|null{
 if(env.MANNA_WEB_PUSH_ENABLED!=='true'||env.ECE_KEYLOG==='1')return null;
 const publicKey=env.MANNA_WEB_PUSH_PUBLIC_KEY||'',privateKey=env.MANNA_WEB_PUSH_PRIVATE_KEY||'',subject=env.MANNA_WEB_PUSH_SUBJECT||'';
 if(!/^[A-Za-z0-9_-]{87}$/.test(publicKey)||!/^[A-Za-z0-9_-]{43}$/.test(privateKey)||subject.length>200||/[\r\n]/.test(subject))return null;
 try{const url=new URL(subject);if(!['mailto:','https:'].includes(url.protocol)||url.username||url.password||url.hash||url.search)return null;if(url.protocol==='mailto:'&&!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(url.pathname))return null;
  const ecdh=ppCreateECDH('prime256v1');ecdh.setPrivateKey(Buffer.from(privateKey,'base64url'));const expected=ecdh.getPublicKey(),actual=Buffer.from(publicKey,'base64url');if(actual.length!==65||!ppTimingSafeEqual(actual,expected))return null;
 }catch{return null;}return {publicKey,privateKey,subject};
}
/** No redirects, proxy, retry loops or arbitrary endpoint hosts. A2xx is provider
 * acceptance only. Ambiguous timeout/5xx is unknown and is not automatically replayed. */
export async function sendWebPush(value:PushSend,config:WebPushConfiguration,transport:typeof fetch=fetch,signal?:AbortSignal):Promise<PushOutcome>{
 try{
  if(signal?.aborted)return {kind:'rate_limited',retryAfterMs:1000}; // No transport started; safe deferred retry.
  if(process.env.ECE_KEYLOG==='1')return {kind:'permanent'};
  const subscription=validatePushSubscription(value.subscription),path=value.payload?.url;
  if(typeof path!=='string'||!/^\/e\/[A-Za-z0-9_-]{1,80}$/.test(path))return {kind:'permanent'};
  const payload=genericPushPayload(path.slice(3));if(value.payload.title!==payload.title||value.payload.body!==payload.body)return {kind:'permanent'};
  const ttl=Math.floor(value.ttlSeconds);if(!Number.isFinite(ttl)||ttl<1||ttl>300)return {kind:'permanent'};
  // generateRequestDetails encrypts locally; it never performs an HTTP request.
  const request=webPush.generateRequestDetails(subscription,JSON.stringify(payload),{vapidDetails:config,TTL:ttl,urgency:'normal',contentEncoding:'aes128gcm'});
  if(request.endpoint!==subscription.endpoint||request.method!=='POST')return {kind:'permanent'};
  const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),5000);
  let response:Response;try{response=await transport(request.endpoint,{method:'POST',headers:request.headers,body:request.body,redirect:'error',credentials:'omit',referrerPolicy:'no-referrer',cache:'no-store',signal:signal?AbortSignal.any([controller.signal,signal]):controller.signal});}catch{return {kind:'unknown'};}finally{clearTimeout(timer);}
  const status=response.status,retry=response.headers.get('retry-after');try{await response.body?.cancel();}catch{/* Cleanup cannot undo a known provider response. */}
  if(status>=200&&status<300)return {kind:'sent'};
  if(status===404||status===410)return {kind:'gone',status};
  if(status===429){const delay=pushRetryAfterMs(retry);return delay===null?{kind:'permanent'}:{kind:'rate_limited',retryAfterMs:delay};}
  if(status>=500)return {kind:'unknown'};return {kind:'permanent'};
 }catch{return {kind:'permanent'};}
}
/** One bounded job only; caller authenticates scheduler and controls iteration budget. */
export async function runWebPushOnce(ctx:{sql:any;config:WebPushConfiguration|null;transport?:typeof fetch;signal?:AbortSignal}){
 if(!ctx.config)return {status:'disabled'};if(ctx.signal?.aborted)return {status:'stopped'};const claim=await claimPushOutput({sql:ctx.sql});if(!claim)return {status:'idle'};
 const value=await preparePushOutputForSend({sql:ctx.sql,claim});if(!value)return {status:'suppressed'};
 const outcome=await sendWebPush(value,ctx.config,ctx.transport,ctx.signal);await completePushOutput({sql:ctx.sql,claim,outcome});return {status:outcome.kind};
}

/** Scheduler-only bounded drain: <=10 jobs, <=2 concurrent sends, no persistent timer.
 * The inbox remains authoritative; scheduler cadence determines push latency. */
export async function runWebPushBatch(ctx:{sql:any;config:WebPushConfiguration|null;transport?:typeof fetch;signal?:AbortSignal}){
 if(!ctx.config)return {status:'disabled',processed:0};const counts:Record<string,number>={};let claimed=0;const deadline=Date.now()+20000;
 const worker=async()=>{while(claimed<10&&Date.now()<deadline&&!ctx.signal?.aborted){claimed++;const result=await runWebPushOnce(ctx);counts[result.status]=(counts[result.status]||0)+1;if(result.status==='idle')break;}};
 await Promise.all([worker(),worker()]);return {status:'processed',processed:Object.entries(counts).reduce((n,[k,v])=>n+(k==='idle'?0:v),0),counts};
}
