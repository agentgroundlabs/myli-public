export const MEETING_RULES={durationMinutes:10,arrivalEarlyMinutes:5,completionGraceMinutes:5};
export function meetingDeadline(value:unknown){return +new Date(value as string)+(MEETING_RULES.durationMinutes+MEETING_RULES.completionGraceMinutes)*60000;}
export function meetingClock(value:unknown,now=Date.now()){const start=+new Date(value as string);return {canArrive:now>=start-MEETING_RULES.arrivalEarlyMinutes*60000&&now<meetingDeadline(value),canComplete:now>=start&&now<meetingDeadline(value),expired:now>=meetingDeadline(value)};}
export class AppError extends Error { constructor(public status:number, message:string, public retryAfter?:number){super(message)} }
export const assert=(ok:unknown,status:number,message:string):void=>{if(!ok)throw new AppError(status,message)};
export function text(value:unknown,max=160):string {assert(typeof value==='string',400,'문자열 입력이 필요해요.');const s=(value as string).trim();assert(!/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(s),400,'입력에 지원하지 않는 제어 문자가 있어요.');assert(s.length>0&&s.length<=max,400,`1~${max}자로 입력해 주세요.`);return s;}
export function instant(value:unknown):Date{
 assert(typeof value==='string',400,'시간을 입력해 주세요.');
 // API instants must carry their offset. Never resolve DST ambiguity in server TZ,
 // and never allow Date's permissive normalization of impossible calendar dates.
 const m=/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(value as string);
 assert(m,400,'시간대가 포함된 ISO 시간을 입력해 주세요.');
 const year=Number(m![1]),month=Number(m![2]),day=Number(m![3]),hour=Number(m![4]),minute=Number(m![5]),second=Number(m![6]||0);
 const leap=year%4===0&&(year%100!==0||year%400===0),days=[31,leap?29:28,31,30,31,30,31,31,30,31,30,31];
 const zone=m![8],offsetHour=zone==='Z'?0:Number(zone.slice(1,3)),offsetMinute=zone==='Z'?0:Number(zone.slice(4,6));
 assert(month>=1&&month<=12&&day>=1&&day<=days[month-1]&&hour<24&&minute<60&&second<60&&offsetHour<=14&&offsetMinute<60&&(offsetHour<14||offsetMinute===0),400,'올바른 날짜와 시간을 입력해 주세요.');
 const d=new Date(value as string);assert(Number.isFinite(+d),400,'올바른 시간을 입력해 주세요.');return d;
}
export function validWindow(start:Date,end:Date,eventStart:Date,eventEnd:Date){assert(+start>=+eventStart&&+end<=+eventEnd&&+end-+start>=15*60000,400,'행사 시간 안에서 최소 15분을 선택해 주세요.');}
export function meetingTime(a:any,b:any,now=Date.now()):Date|null{const start=Math.max(+new Date(a.availability_start),+new Date(b.availability_start),now+60000);const rounded=Math.ceil(start/300000)*300000;const end=Math.min(+new Date(a.availability_end),+new Date(b.availability_end));return rounded+MEETING_RULES.durationMinutes*60000<=end?new Date(rounded):null;}
// Small transparent vocabulary, never a person-quality or popularity score.
const concepts:Record<string,string[]>={
 funding:['투자','투자자','펀딩','자금','vc','investor','fundraising','funding'],
 design:['디자인','디자이너','ux','ui','design','designer'],
 engineering:['개발','개발자','코딩','엔지니어','프로그래밍','developer','engineering','coding'],
 marketing:['마케팅','홍보','브랜딩','브랜드','고객획득','marketing','branding','growth'],
 career:['커리어','이직','취업','채용','구직','career','hiring','recruiting','job'],
 research:['연구','리서치','논문','research'],
 community:['커뮤니티','네트워킹','친구','community','networking'],
};
export function scoreCandidate(a:any,b:any){
 const positive=(s:string)=>s.toLowerCase().replace(/[’‘`]/g,"'").replace(/(않고|말고|아니고)/g,'$1;').split(/[;.!?]|\bbut\b|하지만|대신/).filter(clause=>!/(\bnot\b|\bno\b|\bwithout\b|don'?t|원하지|원치|싫|거절|않고|말고|아니고|필요\s*없|관심\s*없)/.test(clause)).join(' ');
 a={seek:positive(a.seek),offer:positive(a.offer)};b={seek:positive(b.seek),offer:positive(b.offer)};
 const tags=(s:string)=>new Set(Object.entries(concepts).filter(([,terms])=>terms.some(t=>/^[a-z0-9]+$/.test(t)?new RegExp('(?:^|[^a-z0-9])'+t+'(?:$|[^a-z0-9])').test(s):s.includes(t))).map(([k])=>k));
 const words=(s:string)=>new Set(s.toLowerCase().split(/[\s,.;/]+/).filter(x=>x.length>1));
 const overlap=(x:Set<string>,y:Set<string>)=>[...x].filter(w=>y.has(w)).length;
 const semantic=overlap(tags(a.seek),tags(b.offer))+overlap(tags(a.offer),tags(b.seek));
 const lexical=overlap(words(a.seek),words(b.offer))+overlap(words(a.offer),words(b.seek));
 return {score:semantic*3+Math.min(lexical,2),reason:semantic?'찾는 도움과 나눌 경험의 주제가 이어져요.':lexical?'찾는 것과 나눌 수 있는 소개가 겹쳐요.':'가능한 시간이 겹쳐요. 소개를 확인해 보세요.'};
}
export const LIMITS={candidatePool:120,shortlist:8,ratePerMinute:40,joinPerMinute:8,maxBodyBytes:16384,proposalMinutes:10,jobBatch:200,jobAttempts:4,aiCallsPerEvent:0,aiTokensPerEvent:0,monthlyBudgetKRW:100000};
export function publicEvent(e:any){return {id:e.id,code:e.code,name:e.name,startsAt:e.starts_at,endsAt:e.ends_at,timezone:e.timezone,venue:e.venue,landmark:e.landmark,photoUrl:e.photo_url,purpose:e.purpose,capacity:null,admissionLimit:null,published:e.published,meetingRules:MEETING_RULES,matchingMode:'rules',notifications:'in-app',agentProtocol:'manna-agent/1'};}
/** One physical landmark, one pair at a time; called under event transaction lock. */
export function earliestMeetingSlot(a:any,b:any,booked:any[],now=Date.now()):Date|null{
 const first=meetingTime(a,b,now);if(!first)return null;
 const end=Math.min(+new Date(a.availability_end),+new Date(b.availability_end));
 for(let start=+first;start+MEETING_RULES.durationMinutes*60000<=end;start+=300000){
  if(!booked.some(q=>{const occupied=+new Date(q.meeting_at);return start<occupied+MEETING_RULES.durationMinutes*60000&&start+MEETING_RULES.durationMinutes*60000>occupied}))return new Date(start);
 }
 return null;
}
