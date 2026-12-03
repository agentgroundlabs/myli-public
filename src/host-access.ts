import {createHmac} from 'node:crypto';
import {AppError,assert} from './domain.ts';
import {hash,token,equal,cookies,cookie,sameOrigin} from './security.ts';
import {hostPinSchema,managementPin,makeManagementPin,verifyManagementPin,validPinEventCode,pinFailure,reservePinAttempt,completeSettingsPinAttempt} from './host-pin.ts';

export const HOST_COOKIE='__Host-manna_host';
export const HOST_TTL=30*86400;
export const hostSchema=`
CREATE TABLE IF NOT EXISTS manna_host_sessions(token_hash text PRIMARY KEY,csrf text NOT NULL,expires_at timestamptz NOT NULL,host_bootstrap boolean NOT NULL DEFAULT true);
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS self_service boolean NOT NULL DEFAULT false;
CREATE TABLE IF NOT EXISTS manna_host_access(event_id text PRIMARY KEY REFERENCES manna_events(id) ON DELETE CASCADE,token_hash text UNIQUE NOT NULL,generation integer NOT NULL DEFAULT 1 CHECK(generation>0),expires_at timestamptz NOT NULL,created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS manna_host_grants(session_hash text NOT NULL REFERENCES manna_host_sessions(token_hash) ON DELETE CASCADE,event_id text NOT NULL REFERENCES manna_host_access(event_id) ON DELETE CASCADE,generation integer NOT NULL,PRIMARY KEY(session_hash,event_id));
CREATE TABLE IF NOT EXISTS manna_host_requests(session_hash text NOT NULL REFERENCES manna_host_sessions(token_hash) ON DELETE CASCADE,request_id text NOT NULL,action text NOT NULL,payload_hash text NOT NULL,event_id text NOT NULL,credential_hash text NOT NULL,created_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(session_hash,request_id));
ALTER TABLE manna_host_requests DROP CONSTRAINT IF EXISTS manna_host_requests_event_id_fkey;
CREATE TABLE IF NOT EXISTS manna_host_quotas(key text PRIMARY KEY,bucket bigint NOT NULL,count integer NOT NULL CHECK(count>0));
CREATE INDEX IF NOT EXISTS manna_host_grants_event ON manna_host_grants(event_id);
${hostPinSchema}
`;
export function hostRequestId(value:any){assert(typeof value==='string'&&/^[A-Za-z0-9_-]{16,80}$/.test(value),400,'요청 정보를 확인해 주세요.');return value;}
export function hostCapability(raw:string,requestId:string,action:string){return createHmac('sha256',raw).update('manna-host-v1\0'+action+'\0'+requestId).digest('base64url');}
function canonical(value:any):string{return JSON.stringify(value&&typeof value==='object'&&!Array.isArray(value)?Object.fromEntries(Object.keys(value).sort().map(k=>[k,JSON.parse(canonical(value[k]))])):Array.isArray(value)?value.map(x=>JSON.parse(canonical(x))):value);}
export function hostPayloadHash(value:any){const {requestId,accessToken,...rest}=value;return hash(canonical(rest));}
// Keyed with the unpersisted browser secret: a database payload digest must not
// become a cheap offline oracle for a four-digit PIN. Legacy hashes stay intact.
export function hostPinPayloadHash(value:any,raw:string,action='create'){const {requestId,accessToken,...rest}=value;return createHmac('sha256',raw).update('manna-host-pin-'+action+'-v1\0'+canonical(rest)).digest('hex');}
export async function hostSession(sql:any,req:Request,eventId?:string,lock=false){
 if(lock&&eventId){const [event]=await sql`SELECT id FROM manna_events WHERE id=${eventId} FOR UPDATE`;assert(event,404,'행사를 찾을 수 없어요.');}
 const raw=cookies(req)[HOST_COOKIE];assert(raw&&/^[A-Za-z0-9_-]{43}$/.test(raw),401,'호스트 화면을 다시 열어 주세요.');
 const found=lock?await sql`SELECT * FROM manna_host_sessions WHERE token_hash=${hash(raw)} AND expires_at>now() FOR UPDATE`:await sql`SELECT * FROM manna_host_sessions WHERE token_hash=${hash(raw)} AND expires_at>now()`;
 const s=found[0];assert(s,401,'호스트 화면을 다시 열어 주세요.');
 if(req.method!=='GET'){sameOrigin(req);assert(equal(req.headers.get('x-csrf')||'',s.csrf),403,'호스트 화면을 새로고침해 주세요.');}
 if(eventId){const [grant]=await sql`SELECT g.event_id FROM manna_host_grants g JOIN manna_host_access a ON a.event_id=g.event_id AND a.generation=g.generation WHERE g.session_hash=${s.token_hash} AND g.event_id=${eventId} AND a.expires_at>now()`;assert(grant,403,'이 행사의 호스트 권한이 없거나 만료되었어요.');}
 return {...s,raw,role:'host'};
}
export const HOST_SETTINGS_TTL=10*60;
function settingsToken(req:Request){const raw=req.headers.get('x-host-settings')||'';return /^[A-Za-z0-9_-]{43}$/.test(raw)?raw:null;}
async function settingsProof(sql:any,req:Request,s:any,eventId:string){
 const raw=settingsToken(req);if(!raw)return null;
 const [proof]=await sql`SELECT p.expires_at FROM manna_host_settings_access p JOIN manna_host_access a ON a.event_id=p.event_id AND a.generation=p.generation JOIN manna_host_grants g ON g.session_hash=p.session_hash AND g.event_id=p.event_id AND g.generation=p.generation WHERE p.session_hash=${s.token_hash} AND p.event_id=${eventId} AND p.proof_hash=${hash(raw)} AND p.expires_at>clock_timestamp() AND a.expires_at>clock_timestamp()`;return proof||null;
}
async function mintSettingsProof(sql:any,s:any,a:any){
 const raw=token();const [proof]=await sql`INSERT INTO manna_host_settings_access(session_hash,event_id,generation,proof_hash,verified_at,expires_at) VALUES(${s.token_hash},${a.event_id},${a.generation},${hash(raw)},clock_timestamp(),LEAST(clock_timestamp()+interval '10 minutes',${s.expires_at}::timestamptz,${a.expires_at}::timestamptz)) ON CONFLICT(session_hash,event_id) DO UPDATE SET generation=EXCLUDED.generation,proof_hash=EXCLUDED.proof_hash,verified_at=EXCLUDED.verified_at,expires_at=EXCLUDED.expires_at RETURNING expires_at`;
 return {eventId:a.event_id,settingsUnlocked:true,settingsAccessToken:raw,settingsAccessExpiresAt:new Date(proof.expires_at).toISOString()};
}
// Call inside the same transaction as the settings mutation. Lock order is
// event -> browser, also used by verification, cancellation, and PIN rotation.
export async function requireFreshHostSettings(sql:any,req:Request,eventId:string){
 const s=await hostSession(sql,req,eventId,true),proof=await settingsProof(sql,req,s,eventId);
 assert(proof,403,'설정을 변경하려면 관리 코드를 다시 입력해 주세요.');return s;
}
export async function hostEvents(sql:any,s:any,options:any={}){const after=options.after||'',query=options.query||'';assert(typeof after==='string'&&after.length<=80&&typeof query==='string'&&query.length<=80,400,'검색 조건을 확인해 주세요.');const pattern='%'+query.toLowerCase().replace(/[\\%_]/g,'\\$&')+'%';return sql`SELECT e.*,a.expires_at AS host_access_expires_at FROM manna_events e JOIN manna_host_grants g ON g.event_id=e.id JOIN manna_host_access a ON a.event_id=e.id AND a.generation=g.generation WHERE g.session_hash=${s.token_hash} AND a.expires_at>now() AND e.id>${after} AND lower(e.name) LIKE ${pattern} ORDER BY e.id LIMIT 21`;}
async function quota(sql:any,key:string,limit:number){
 const bucket=Math.floor(Date.now()/86400000);const [q]=await sql`INSERT INTO manna_host_quotas(key,bucket,count) VALUES(${hash(key)},${bucket},1) ON CONFLICT(key) DO UPDATE SET count=CASE WHEN manna_host_quotas.bucket=EXCLUDED.bucket THEN manna_host_quotas.count+1 ELSE 1 END,bucket=EXCLUDED.bucket RETURNING count`;
 if(q.count>limit)throw new AppError(429,'오늘 만들 수 있는 행사 수에 도달했어요. 내일 다시 시도해 주세요.',Math.ceil((86400000-Date.now()%86400000)/1000));
}
function accessView(req:Request,e:any,raw:string,expires:any,eventView:any,csrf:string){const origin=process.env.PUBLIC_ORIGIN||new URL(req.url).origin;return {event:eventView(e),csrf,role:'host',manageUrl:origin+'/host/'+encodeURIComponent(e.id)+'#key='+raw,recoveryCode:e.id+'.'+raw,accessExpiresAt:expires};}
async function mintBrowser(sql:any,authorized=false,pinRateKey?:string){const raw=token(),csrf=token(),expires=new Date(Date.now()+(authorized?HOST_TTL:3600)*1000);const [s]=await sql`INSERT INTO manna_host_sessions(token_hash,csrf,expires_at,host_bootstrap,pin_rate_key) VALUES(${hash(raw)},${csrf},${expires},${!authorized},${pinRateKey||hash(raw)}) RETURNING *`;return {...s,raw,role:'host'};}
async function grantBrowserAccess(tx:any,s:any,a:any){
 const [count]=await tx`SELECT count(*)::int n FROM manna_host_grants g JOIN manna_host_access a ON a.event_id=g.event_id AND a.generation=g.generation WHERE g.session_hash=${s.token_hash} AND a.expires_at>now()`;assert(count.n<20||!!(await tx`SELECT event_id FROM manna_host_grants WHERE session_hash=${s.token_hash} AND event_id=${a.event_id}`)[0],429,'이 브라우저에 저장한 행사 하나를 먼저 로그아웃해 주세요.');
 // Recovery elevates authority: replace cookie and CSRF and preserve the stable
 // throttle identity, existing event grants, and idempotency records.
 const next=await mintBrowser(tx,true,s.pin_rate_key||s.token_hash);await tx`UPDATE manna_host_grants SET session_hash=${next.token_hash} WHERE session_hash=${s.token_hash}`;await tx`UPDATE manna_host_requests SET session_hash=${next.token_hash} WHERE session_hash=${s.token_hash}`;
 await tx`INSERT INTO manna_host_grants(session_hash,event_id,generation) VALUES(${next.token_hash},${a.event_id},${a.generation}) ON CONFLICT(session_hash,event_id) DO UPDATE SET generation=EXCLUDED.generation`;
 await tx`DELETE FROM manna_host_sessions WHERE token_hash=${s.token_hash}`;return next;
}
export async function hostPublicRoute({sql,req,path,method,input,rate,clientIP,createEvent,eventView,json}:any):Promise<Response|null>{
 if(path==='/api/host/session'){
  if(method==='GET'){const s=await hostSession(sql,req);await rate(sql,'host-read:'+s.token_hash,60);return json({csrf:s.csrf,role:'host',events:(await hostEvents(sql,s)).map(eventView)});}
  if(method==='POST'){
   sameOrigin(req);
   const raw=cookies(req)[HOST_COOKIE];if(raw&&/^[A-Za-z0-9_-]{43}$/.test(raw)){const [s]=await sql`SELECT * FROM manna_host_sessions WHERE token_hash=${hash(raw)} AND expires_at>now()`;if(s)return json({csrf:s.csrf,role:'host',events:(await hostEvents(sql,s)).map(eventView)});}
   await rate(sql,'host-browser-global',60);await rate(sql,'host-browser-ip:'+(clientIP(req)||'unknown'),10);
   const s=await mintBrowser(sql);return json({csrf:s.csrf,role:'host',events:[]},200,{'Set-Cookie':cookie(HOST_COOKIE,s.raw,HOST_TTL)});
  }
 }
 if(path==='/api/host/access'&&method==='POST'){
  sameOrigin(req);await rate(sql,'host-exchange-global',60);const ip=clientIP(req);if(ip)await rate(sql,'host-exchange-ip:'+ip,10);const initial=await hostSession(sql,req);await rate(sql,'host-exchange:'+initial.token_hash,10);const b=await input(req);
  assert(typeof b.eventId==='string'&&/^[0-9a-f-]{36}$/.test(b.eventId)&&typeof b.token==='string'&&/^[A-Za-z0-9_-]{43}$/.test(b.token),401,'복구 코드나 비공개 링크를 확인해 주세요.');
  const result=await sql.begin(async(tx:any)=>{
   const [event]=await tx`SELECT id FROM manna_events WHERE id=${b.eventId} FOR UPDATE`;assert(event,401,'복구 코드나 비공개 링크를 확인해 주세요.');
   const s=await hostSession(tx,req,undefined,true);
   const [a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${b.eventId} AND token_hash=${hash(b.token)} AND pin_hash IS NULL AND pin_salt IS NULL AND expires_at>now() FOR UPDATE`;assert(a,401,'복구 코드나 비공개 링크가 만료되었어요.');
   const next=await grantBrowserAccess(tx,s,a),settings=await mintSettingsProof(tx,next,a);const [e]=await tx`SELECT * FROM manna_events WHERE id=${a.event_id}`;return {s:next,e,a,settings};
  });
  return json({event:eventView(result.e),csrf:result.s.csrf,role:'host',accessExpiresAt:result.a.expires_at,...result.settings},200,{'Set-Cookie':cookie(HOST_COOKIE,result.s.raw,HOST_TTL)});
 }
 if(path==='/api/host/pin-access'&&method==='POST'){
  sameOrigin(req);const initial=await hostSession(sql,req),b=await input(req);
  await reservePinAttempt(sql,b.eventCode,clientIP(req),initial.pin_rate_key||initial.token_hash);
  if(!validPinEventCode(b.eventCode)||typeof b.managementPin!=='string'||!/^[0-9]{4}$/.test(b.managementPin))throw pinFailure();
  const [snapshot]=await sql`SELECT a.* FROM manna_host_access a JOIN manna_events e ON e.id=a.event_id WHERE e.code=${b.eventCode} AND a.expires_at>now()`;
  if(!await verifyManagementPin(b.managementPin,snapshot))throw pinFailure();
  const result=await sql.begin(async(tx:any)=>{
   const [e]=await tx`SELECT * FROM manna_events WHERE id=${snapshot.event_id} FOR UPDATE`;if(!e)throw pinFailure();
   const s=await hostSession(tx,req,undefined,true);
   const [a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${snapshot.event_id} AND expires_at>now() FOR UPDATE`;
   if(!a||a.pin_hash!==snapshot.pin_hash||a.pin_salt!==snapshot.pin_salt||a.generation!==snapshot.generation)throw pinFailure();
   const next=await grantBrowserAccess(tx,s,a);return {s:next,e,a};
  });
  return json({event:eventView(result.e),csrf:result.s.csrf,role:'host',accessMode:'pin',accessExpiresAt:result.a.expires_at},200,{'Set-Cookie':cookie(HOST_COOKIE,result.s.raw,HOST_TTL)});
 }
 if(path==='/api/host/events'&&method==='POST'){
  const s=await hostSession(sql,req);await rate(sql,'host-create-global',20);await rate(sql,'host-create:'+s.token_hash,6);const b=await input(req),requestId=hostRequestId(b.requestId);managementPin(b.managementPin);
  const payloadHash=hostPinPayloadHash(b,s.raw),digest=hash(token()),ip=clientIP(req);
  const result=await sql.begin(async(tx:any)=>{
   const current=await hostSession(tx,req,undefined,true);
   const [old]=await tx`SELECT * FROM manna_host_requests WHERE session_hash=${current.token_hash} AND request_id=${requestId}`;
   if(old){assert(old.action==='create'&&old.payload_hash===payloadHash,409,'같은 요청으로 다른 행사를 만들 수 없어요.');const [a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${old.event_id} AND expires_at>now()`;assert(a&&a.pin_hash&&a.pin_salt&&old.credential_hash===a.token_hash,409,'이미 만든 행사예요. 저장된 호스트 화면에서 열어 주세요.');await hostSession(tx,req,old.event_id);const [e]=await tx`SELECT * FROM manna_events WHERE id=${old.event_id}`;return {e,a,reused:true};}
   const [count]=await tx`SELECT count(*)::int n FROM manna_host_grants g JOIN manna_host_access a ON a.event_id=g.event_id AND a.generation=g.generation WHERE g.session_hash=${current.token_hash} AND a.expires_at>now()`;assert(count.n<20,429,'이 브라우저에 저장한 행사 하나를 먼저 로그아웃해 주세요.');
   // Derive before taking the short global create lock. No raw PIN is persisted.
   const pin=await makeManagementPin(b.managementPin);
   await tx`SELECT pg_advisory_xact_lock(672943022)`;await quota(tx,'host-create-global',100);await quota(tx,'host-create-browser:'+current.token_hash,5);await quota(tx,'host-create-ip:'+(ip||'unknown'),10);
   const e=await createEvent(tx,b);await tx`UPDATE manna_host_sessions SET expires_at=CASE WHEN host_bootstrap THEN now()+interval '30 days' ELSE expires_at END,host_bootstrap=false WHERE token_hash=${current.token_hash}`;await tx`UPDATE manna_events SET self_service=true,host_pin_enabled=true WHERE id=${e.id}`;e.self_service=true;e.host_pin_enabled=true;const [a]=await tx`INSERT INTO manna_host_access(event_id,token_hash,expires_at,pin_salt,pin_hash) VALUES(${e.id},${digest},now()+interval '30 days',${pin.salt},${pin.hash}) RETURNING *`;
   await tx`INSERT INTO manna_host_grants(session_hash,event_id,generation) VALUES(${current.token_hash},${e.id},1)`;
   await tx`INSERT INTO manna_host_requests(session_hash,request_id,action,payload_hash,event_id,credential_hash) VALUES(${current.token_hash},${requestId},'create',${payloadHash},${e.id},${digest})`;
   return {e,a,reused:false};
  });return json({event:eventView(result.e),csrf:s.csrf,role:'host',accessMode:'pin',accessExpiresAt:result.a.expires_at,reused:result.reused},result.reused?200:201);
 }
 const settingsAccess=path.match(/^\/api\/host\/events\/([^/]+)\/settings-access$/);
 if(settingsAccess&&['GET','POST','DELETE'].includes(method)){
  const id=settingsAccess[1],initial=await hostSession(sql,req,id);
  if(method==='GET'){
   await rate(sql,'host-read:'+initial.token_hash,60);const [a]=await sql`SELECT pin_hash FROM manna_host_access WHERE event_id=${id}`,proof=await settingsProof(sql,req,initial,id);
   return json({eventId:id,settingsUnlocked:!!proof,settingsAccessExpiresAt:proof?new Date(proof.expires_at).toISOString():null,accessMode:a?.pin_hash?'pin':'capability',csrf:initial.csrf});
  }
  if(method==='DELETE'){
   const raw=settingsToken(req);await sql.begin(async(tx:any)=>{const current=await hostSession(tx,req,id,true);if(raw)await tx`DELETE FROM manna_host_settings_access WHERE session_hash=${current.token_hash} AND event_id=${id} AND proof_hash=${hash(raw)}`;});
   return json({eventId:id,settingsUnlocked:false,settingsAccessExpiresAt:null,csrf:initial.csrf});
  }
  const b=await input(req),[snapshot]=await sql`SELECT a.*,e.code FROM manna_host_access a JOIN manna_events e ON e.id=a.event_id WHERE a.event_id=${id} AND a.expires_at>now()`;
  assert(snapshot?.pin_hash&&snapshot?.pin_salt,409,'기존 관리 링크나 복구 코드로 다시 인증해 주세요.');
  // Shared durable budget prevents settings reauthentication becoming a second
  // PIN guessing channel. Failure cannot roll back the reservation.
  const reservationId=await reservePinAttempt(sql,snapshot.code,clientIP(req),initial.pin_rate_key||initial.token_hash,'settings');
  if(typeof b.managementPin!=='string'||!/^[0-9]{4}$/.test(b.managementPin)||!await verifyManagementPin(b.managementPin,snapshot))throw pinFailure();
  assert(!req.signal.aborted,409,'설정 확인이 취소되었어요.');
  const settings=await sql.begin(async(tx:any)=>{
   const current=await hostSession(tx,req,id,true),[a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${id} AND expires_at>now() FOR UPDATE`;
   if(!a||a.generation!==snapshot.generation||a.pin_hash!==snapshot.pin_hash||a.pin_salt!==snapshot.pin_salt)throw pinFailure();
   assert(!req.signal.aborted,409,'설정 확인이 취소되었어요.');const proof=await mintSettingsProof(tx,current,a);
   assert(!req.signal.aborted,409,'설정 확인이 취소되었어요.');await completeSettingsPinAttempt(tx,reservationId);return proof;
 });return json({...settings,accessMode:'pin',csrf:initial.csrf});
 }
 const pinRotate=path.match(/^\/api\/host\/events\/([^/]+)\/pin\/rotate$/);
 if(pinRotate&&method==='POST'){
  const id=pinRotate[1],s=await hostSession(sql,req,id),b=await input(req),requestId=hostRequestId(b.requestId);managementPin(b.managementPin);assert(b.confirm===true,400,'다른 브라우저의 이 행사 관리 권한이 종료됨을 확인해 주세요.');
  const payloadHash=hostPinPayloadHash(b,s.raw,'rotate:'+id);await rate(sql,'host-pin-rotate:'+s.token_hash,6);
  const result=await sql.begin(async(tx:any)=>{
   // Match all host mutation lock ordering: event, then browser, then access.
   const current=await requireFreshHostSettings(tx,req,id),[a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${id} FOR UPDATE`;assert(a&&a.pin_hash&&a.pin_salt,409,'이 행사는 관리 PIN 변경을 사용할 수 없어요.');
   const [old]=await tx`SELECT * FROM manna_host_requests WHERE session_hash=${current.token_hash} AND request_id=${requestId}`;
   if(old){assert(old.action==='pin-rotate'&&old.event_id===id&&old.payload_hash===payloadHash&&old.credential_hash===a.token_hash,409,'이미 처리되었거나 변경된 요청이에요. 화면을 새로고침해 주세요.');const [e]=await tx`SELECT * FROM manna_events WHERE id=${id}`;return {e,a,reused:true};}
   const pin=await makeManagementPin(b.managementPin),digest=hash(token());
   const [updated]=await tx`UPDATE manna_host_access SET pin_salt=${pin.salt},pin_hash=${pin.hash},token_hash=${digest},generation=generation+1 WHERE event_id=${id} RETURNING *`;
   await tx`DELETE FROM manna_host_settings_access WHERE event_id=${id}`;await tx`DELETE FROM manna_host_grants WHERE event_id=${id}`;await tx`INSERT INTO manna_host_grants(session_hash,event_id,generation) VALUES(${current.token_hash},${id},${updated.generation})`;
   await tx`DELETE FROM manna_sessions WHERE role='organizer' AND event_id=${id}`;await tx`DELETE FROM manna_invites WHERE event_id=${id}`;
   await tx`INSERT INTO manna_host_requests(session_hash,request_id,action,payload_hash,event_id,credential_hash) VALUES(${current.token_hash},${requestId},'pin-rotate',${payloadHash},${id},${digest})`;
   // Existing access expiry and every recovery-attempt counter remain unchanged.
   const [e]=await tx`SELECT * FROM manna_events WHERE id=${id}`;return {e,a:updated,reused:false};
  });return json({event:eventView(result.e),csrf:s.csrf,role:'host',accessMode:'pin',accessExpiresAt:result.a.expires_at,reused:result.reused});
 }
 const rotate=path.match(/^\/api\/host\/events\/([^/]+)\/access\/rotate$/);
 if(rotate&&method==='POST'){
  const id=rotate[1],s=await hostSession(sql,req,id),b=await input(req),requestId=hostRequestId(b.requestId),payloadHash=hostPayloadHash(b),raw=hostCapability(s.raw,requestId,'rotate:'+id),digest=hash(raw);assert(b.confirm===true,400,'기존 링크와 다른 브라우저의 권한이 종료됨을 확인해 주세요.');await rate(sql,'host-rotate:'+s.token_hash,6);
  const result=await sql.begin(async(tx:any)=>{
   const current=await hostSession(tx,req,id,true);const [a]=await tx`SELECT * FROM manna_host_access WHERE event_id=${id} FOR UPDATE`;assert(a&&!a.pin_hash&&!a.pin_salt,409,'이 행사에서는 관리 링크 재발급을 사용할 수 없어요.');
   const [old]=await tx`SELECT * FROM manna_host_requests WHERE session_hash=${current.token_hash} AND request_id=${requestId}`;
   if(old){assert(old.action==='rotate'&&old.event_id===id&&old.payload_hash===payloadHash&&old.credential_hash===digest&&a.token_hash===digest,409,'이미 처리된 요청이에요. 화면을 새로고침해 주세요.');const [e]=await tx`SELECT * FROM manna_events WHERE id=${id}`;return {e,a,reused:true};}
   // An exact completed receipt may only re-display its current credential.
   // Every new rotation still requires a fresh, active settings visit proof.
   await requireFreshHostSettings(tx,req,id);
   const [updated]=await tx`UPDATE manna_host_access SET token_hash=${digest},generation=generation+1,expires_at=now()+interval '30 days' WHERE event_id=${id} RETURNING *`;
   await tx`DELETE FROM manna_host_settings_access WHERE event_id=${id}`;await tx`DELETE FROM manna_host_grants WHERE event_id=${id}`;await tx`INSERT INTO manna_host_grants(session_hash,event_id,generation) VALUES(${current.token_hash},${id},${updated.generation})`;
   // Legacy organizer invites/sessions for this event are also revoked. Operator sessions stay separate.
   await tx`DELETE FROM manna_sessions WHERE role='organizer' AND event_id=${id}`;await tx`DELETE FROM manna_invites WHERE event_id=${id}`;
   await tx`INSERT INTO manna_host_requests(session_hash,request_id,action,payload_hash,event_id,credential_hash) VALUES(${current.token_hash},${requestId},'rotate',${payloadHash},${id},${digest})`;
   const [e]=await tx`SELECT * FROM manna_events WHERE id=${id}`;return {e,a:updated,reused:false};
  });return json({...accessView(req,result.e,raw,result.a.expires_at,eventView,s.csrf),reused:result.reused});
 }
 const logout=path.match(/^\/api\/host\/events\/([^/]+)\/logout$/);
 if(logout&&method==='POST'){const s=await sql.begin(async(tx:any)=>{const s=await hostSession(tx,req,undefined,true);await tx`DELETE FROM manna_host_settings_access WHERE session_hash=${s.token_hash} AND event_id=${logout[1]}`;await tx`DELETE FROM manna_host_grants WHERE session_hash=${s.token_hash} AND event_id=${logout[1]}`;return s;});return json({loggedOut:true,csrf:s.csrf});}
 return null;
}
