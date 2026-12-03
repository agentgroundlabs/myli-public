import {randomBytes,scrypt,timingSafeEqual} from 'node:crypto';
import {AppError,assert} from './domain.ts';
import {hash} from './security.ts';

// These limits deliberately apply across browsers and replicas. A four-digit PIN
// is low entropy: per-session or IP-only throttles are not sufficient.
export const HOST_PIN_LIMITS={event:{hour:5,day:10},ip:{hour:20,day:50},session:{hour:10,day:20},global:{minute:30}} as const;
export const hostPinSchema=`
ALTER TABLE manna_events ADD COLUMN IF NOT EXISTS host_pin_enabled boolean NOT NULL DEFAULT false;
ALTER TABLE manna_host_access ADD COLUMN IF NOT EXISTS pin_salt text;
ALTER TABLE manna_host_access ADD COLUMN IF NOT EXISTS pin_hash text;
ALTER TABLE manna_host_sessions ADD COLUMN IF NOT EXISTS pin_rate_key text;
CREATE TABLE IF NOT EXISTS manna_host_pin_attempts(id bigserial PRIMARY KEY,attempted_at timestamptz NOT NULL DEFAULT now(),event_key text NOT NULL,ip_key text NOT NULL,session_key text NOT NULL);
ALTER TABLE manna_host_pin_attempts ADD COLUMN IF NOT EXISTS purpose text NOT NULL DEFAULT 'recovery';
ALTER TABLE manna_host_pin_attempts ADD COLUMN IF NOT EXISTS guess_counted boolean NOT NULL DEFAULT true;
CREATE INDEX IF NOT EXISTS manna_host_pin_attempts_time ON manna_host_pin_attempts(attempted_at);
CREATE INDEX IF NOT EXISTS manna_host_pin_attempts_event ON manna_host_pin_attempts(event_key,attempted_at);
CREATE INDEX IF NOT EXISTS manna_host_pin_attempts_ip ON manna_host_pin_attempts(ip_key,attempted_at);
CREATE INDEX IF NOT EXISTS manna_host_pin_attempts_session ON manna_host_pin_attempts(session_key,attempted_at);
CREATE TABLE IF NOT EXISTS manna_host_settings_access(session_hash text NOT NULL REFERENCES manna_host_sessions(token_hash) ON DELETE CASCADE,event_id text NOT NULL REFERENCES manna_host_access(event_id) ON DELETE CASCADE,generation integer NOT NULL,proof_hash text NOT NULL,verified_at timestamptz NOT NULL DEFAULT now(),expires_at timestamptz NOT NULL,PRIMARY KEY(session_hash,event_id));
`;
const PIN_FAILURE='참여 링크와 관리 코드를 확인해 주세요.';
const SCRYPT_OPTIONS={N:32768,r:8,p:1,maxmem:64*1024*1024};
const derive=(pin:string,salt:string):Promise<Buffer>=>new Promise((resolve,reject)=>scrypt(pin,Buffer.from(salt,'hex'),32,SCRYPT_OPTIONS,(error,key)=>error?reject(error):resolve(key)));
export function managementPin(value:unknown):string{assert(typeof value==='string'&&/^[0-9]{4}$/.test(value),400,'관리 PIN은 숫자 4자리로 입력해 주세요.');return value as string;}
export function validPinEventCode(value:unknown):value is string{return typeof value==='string'&&/^[A-Za-z0-9_-]{1,64}$/.test(value);}
export async function makeManagementPin(value:unknown){const pin=managementPin(value),salt=randomBytes(16).toString('hex');return {salt,hash:'scrypt-v1$'+(await derive(pin,salt)).toString('hex')};}
export async function verifyManagementPin(pin:string,access:any){
 const valid=!!access&&typeof access.pin_salt==='string'&&/^[0-9a-f]{32}$/.test(access.pin_salt)&&typeof access.pin_hash==='string'&&/^scrypt-v1\$[0-9a-f]{64}$/.test(access.pin_hash);
 // Unknown events and legacy capability-only events take the same KDF path.
 const actual=await derive(pin,valid?access.pin_salt:'00000000000000000000000000000000');
 const expected=Buffer.from(valid?access.pin_hash.slice(10):'0'.repeat(64),'hex');
 return timingSafeEqual(actual,expected)&&valid;
}
export function pinFailure(){return new AppError(401,PIN_FAILURE);}

// Called on the root database handle, before any grant/event transaction. Only
// reserve a verification attempt here; a failed PIN must never roll it back.
// The short global lock bounds total expensive KDF work and serializes counters,
// but is released before checking a PIN or locking an event/session.
export async function reservePinAttempt(sql:any,eventCode:unknown,ip:string|null,sessionKey:string,purpose:'recovery'|'settings'='recovery'){
 const eventKey=hash('manna-pin-event\0'+(validPinEventCode(eventCode)?eventCode:'invalid')),
 ipKey=hash('manna-pin-ip\0'+(ip||'unknown')),browserKey=hash('manna-pin-browser\0'+sessionKey);
 const outcome=await sql.begin(async(tx:any)=>{
  await tx`SELECT pg_advisory_xact_lock(672943024)`;
  const [clock]=await tx`SELECT clock_timestamp() AS now`;
  const now=+new Date(clock.now),cutoff=new Date(now-86400000),minuteCutoff=new Date(now-60000);
  await tx`DELETE FROM manna_host_pin_attempts WHERE attempted_at<=${cutoff}`;
  const attempts=await tx`SELECT attempted_at,event_key,ip_key,session_key,guess_counted FROM manna_host_pin_attempts WHERE attempted_at>${cutoff} AND (attempted_at>${minuteCutoff} OR (guess_counted AND (event_key=${eventKey} OR ip_key=${ipKey} OR session_key=${browserKey}))) ORDER BY attempted_at`;
  let retryAfter=0;
  const scopes=[{windows:[[60000,HOST_PIN_LIMITS.global.minute]],rows:attempts},...[{limits:HOST_PIN_LIMITS.event,rows:attempts.filter((a:any)=>a.guess_counted&&a.event_key===eventKey)},{limits:HOST_PIN_LIMITS.ip,rows:attempts.filter((a:any)=>a.guess_counted&&a.ip_key===ipKey)},{limits:HOST_PIN_LIMITS.session,rows:attempts.filter((a:any)=>a.guess_counted&&a.session_key===browserKey)}].map(({limits,rows})=>({windows:[[3600000,limits.hour],[86400000,limits.day]],rows}))];
  for(const {windows,rows} of scopes)for(const [span,limit] of windows){
   const recent=rows.filter((a:any)=>+new Date(a.attempted_at)>now-span);
   if(recent.length>=limit)retryAfter=Math.max(retryAfter,Math.ceil((+new Date(recent[recent.length-limit].attempted_at)+span-now)/1000));
  }
  if(retryAfter)return {allowed:false,retryAfter};
  const [attempt]=await tx`INSERT INTO manna_host_pin_attempts(attempted_at,event_key,ip_key,session_key,purpose) VALUES(${clock.now},${eventKey},${ipKey},${browserKey},${purpose}) RETURNING id`;
  return {allowed:true,retryAfter:0,reservationId:attempt.id};
 });
 // Throw after the reservation transaction has committed, never inside it.
 if(!outcome.allowed)throw new AppError(429,'관리 PIN 시도 횟수를 초과했어요. 잠시 후 다시 시도해 주세요.',Math.max(1,outcome.retryAfter));
 return outcome.reservationId;
}
// Only the current settings verification may release its own guessing slot.
// This must commit atomically with its current-generation settings proof. The
// immutable attempt remains in the global KDF/resource window; no prior attempt
// is cleared, and ordinary recovery continues counting successes as before.
export async function completeSettingsPinAttempt(sql:any,reservationId:any){
 const [attempt]=await sql`UPDATE manna_host_pin_attempts SET guess_counted=false WHERE id=${reservationId} AND purpose='settings' AND guess_counted=true RETURNING id`;assert(attempt,503,'설정 확인을 완료하지 못했어요. 다시 시도해 주세요.');
}
