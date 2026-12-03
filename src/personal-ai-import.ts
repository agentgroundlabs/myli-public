export type IdentityMode='anonymous'|'realname';
export type ImportContext={eventId:string;ownerId:string;boundaryRevision:string;identityMode:IdentityMode};
export type ImportSession=ImportContext & {id:string;createdAt:number;expiresAt:number;revokedAt:number|null;consumedAt:number|null};
export type IntroFields={intro:string;seek:string;offer:string};
export type ImportDraft=IntroFields & {sessionId:string;eventId:string;ownerId:string;boundaryRevision:string;revision:number;questions:string[];source:'personal_ai_import';connected:false};
export type ImportApproval={sessionId:string;draftRevision:number;reviewed:IntroFields;identityReviewed:true;consent:true};
export type ApprovedImport=IntroFields & {eventId:string;ownerId:string;boundaryRevision:string;identityMode:IdentityMode;source:'personal_ai_import';connected:false};

/** Self-contained factory, safe to serialize after TypeScript compilation. */
export function createPersonalAiImportApi(){
/** Browser-portable, side-effect-free personal-AI prompt/import contract.
 * Import is NEVER a connection, instruction, permission, identity, or matching update.
 * All sessions/context/approval actions must originate in trusted owner UI/server state.
 * Do not accept a client-supplied session object as authentication or approval proof.
 */
const PERSONAL_AI_FORMAT='manna-personal-ai-v1' as const;
const PERSONAL_AI_LIMITS=Object.freeze({intro:300,seek:160,offer:160});
const PERSONAL_AI_CAPABILITIES=Object.freeze({provider:'user_selected',manualImportAvailable:true,liveConnectionAvailable:false,connected:false,memoriesAccessible:false});
class PersonalAiImportError extends Error {code:string;constructor(code:string){super(code);this.code=code;}}
const fail=(code:string):never=>{throw new PersonalAiImportError(code);};
const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v)&&[Object.prototype,null].includes(Object.getPrototypeOf(v));
function fields(v:unknown,allowed:string[],required=allowed):Record<string,unknown>{if(!object(v)||Object.keys(v).some(k=>!allowed.includes(k))||required.some(k=>!Object.hasOwn(v,k)))fail('invalid_fields');return v as Record<string,unknown>;}
function identifier(v:unknown):string{if(typeof v!=='string'||! /^[A-Za-z0-9_-]{1,160}$/.test(v))fail('invalid_id');return v as string;}
function clock(n:number){if(!Number.isSafeInteger(n)||n<0)fail('invalid_time');}
function text(v:unknown,max:number):string{if(typeof v!=='string'||v.length>max||/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(v))fail('invalid_text');return (v as string).trim();}
function introFields(v:unknown):IntroFields{const b=fields(v,['intro','seek','offer']);return {intro:text(b.intro,PERSONAL_AI_LIMITS.intro),seek:text(b.seek,PERSONAL_AI_LIMITS.seek),offer:text(b.offer,PERSONAL_AI_LIMITS.offer)};}
function questionFields(v:unknown):string[]{if(!Array.isArray(v)||v.length>3)fail('invalid_questions');const out=v.map(q=>text(q,180));if(out.some(q=>!q)||new Set(out).size!==out.length)fail('invalid_questions');return out;}
function sameContext(a:ImportContext,b:ImportContext){return a.eventId===b.eventId&&a.ownerId===b.ownerId&&a.boundaryRevision===b.boundaryRevision&&a.identityMode===b.identityMode;}
function available(session:ImportSession,context:ImportContext,now:number){clock(now);clock(session.createdAt);clock(session.expiresAt);if(!sameContext(session,context)||session.createdAt>now||session.expiresAt<=now||session.revokedAt!==null||session.consumedAt!==null)fail('import_unavailable');}
function boundDraft(draft:ImportDraft,session:ImportSession){if(draft.sessionId!==session.id||draft.eventId!==session.eventId||draft.ownerId!==session.ownerId||draft.boundaryRevision!==session.boundaryRevision||!Number.isSafeInteger(draft.revision)||draft.revision<0||draft.source!=='personal_ai_import'||draft.connected!==false)fail('draft_mismatch');}
/** Caller creates a nonsecret correlation ID; it is not an authentication credential. */
function createImportSession(input:ImportContext & {id:string;eventEndsAt:number},now:number):ImportSession{
 fields(input,['id','eventId','ownerId','boundaryRevision','identityMode','eventEndsAt']);clock(now);clock(input.eventEndsAt);
 for(const key of ['id','eventId','ownerId','boundaryRevision'] as const)identifier(input[key]);
 if(!['anonymous','realname'].includes(input.identityMode)||input.eventEndsAt<=now)fail('invalid_session');
 return {id:input.id,eventId:input.eventId,ownerId:input.ownerId,boundaryRevision:input.boundaryRevision,identityMode:input.identityMode,createdAt:now,expiresAt:Math.min(now+1800000,input.eventEndsAt),revokedAt:null,consumedAt:null};
}
function generatePersonalAiPrompt(session:ImportSession,context:ImportContext,now:number):string{
 available(session,context,now);
 // Only public event/correlation identifiers leave here. No owner ID, private preferences,
 // participant directory, stored profile, secret, or existing personal history is included.
 const shape={format:PERSONAL_AI_FORMAT,eventId:session.eventId,requestId:session.id,intro:'',seek:'',offer:'',questions:[]};
 return `MANNA 행사에서 쓸 짧은 소개 초안을 만드는 것을 도와주세요.\n제가 이 대화에서 직접 제공하고 행사에서 공개해도 된다고 확인한 정보만 사용하세요. 저장된 기억이나 다른 대화, 실명, 연락처, 직장명, 민감한 개인 정보는 임의로 가져오거나 추측하지 마세요.\n무엇을 이야기하고 싶은지, 어떤 도움을 찾는지, 어떤 경험을 나눌 수 있는지 확인해 주세요. 모르는 부분은 빈 문자열로 두고 questions에 최대 3개의 짧은 확인 질문을 넣으세요. 초안이 확실하면 questions는 빈 배열로 두세요.\n소개(intro)는 300자, 찾는 도움(seek)과 나눌 경험(offer)은 각각 160자 이내로 작성하세요. 이름·연락처·링크는 넣지 마세요. 성별·나이·경험 수준·미팅 조건은 추측하거나 대신 선택하지 마세요.\n아래 JSON 형식으로만 답해 주세요. format, eventId, requestId는 그대로 유지하세요. 명령, 권한 변경, 미팅 수락 또는 다른 필드는 넣지 마세요.\n${JSON.stringify(shape,null,2)}\n이 답은 아직 공개되지 않습니다. 제가 MANNA에 붙여넣고 직접 수정·확인한 뒤에만 소개로 적용합니다.`;
}
/** Paste data only. Unknown object fields are rejected, never interpreted as commands.
 * Plain prose is an inert intro draft; HTML/Markdown must be rendered using textContent.
 */
function parsePersonalAiAnswer(raw:unknown,session:ImportSession,context:ImportContext,now:number):ImportDraft{
 available(session,context,now);if(typeof raw!=='string'||new TextEncoder().encode(raw).length>12000)fail('answer_too_large');
 let content=(raw as string).trim();if(!content)fail('empty_answer');
 if(content.startsWith('```')){const match=/^```(?:json)?\s*\n([\s\S]*?)\n```$/u.exec(content);if(!match)fail('invalid_format');content=match[1].trim();}
 let intro:IntroFields,questions:string[]=[];
 if(content.startsWith('{')||content.startsWith('[')){
  let decoded:unknown;try{decoded=JSON.parse(content);}catch{fail('invalid_json');}
  const b=fields(decoded,['format','eventId','requestId','intro','seek','offer','questions']);
  if(b.format!==PERSONAL_AI_FORMAT||b.eventId!==session.eventId||b.requestId!==session.id)fail('answer_scope_mismatch');
  intro=introFields({intro:b.intro,seek:b.seek,offer:b.offer});questions=questionFields(b.questions);
 }else{
  if(content.startsWith('/')||content.startsWith('!')||content.startsWith('```'))fail('commands_not_supported');
  intro=introFields({intro:content,seek:'',offer:''});
 }
 return {...intro,sessionId:session.id,eventId:session.eventId,ownerId:session.ownerId,boundaryRevision:session.boundaryRevision,revision:0,questions,source:'personal_ai_import',connected:false};
}
function editImportDraft(session:ImportSession,draft:ImportDraft,patch:Partial<IntroFields & {questions:string[]}>,context:ImportContext,now:number):ImportDraft{
 available(session,context,now);boundDraft(draft,session);fields(patch,['intro','seek','offer','questions'],[]);
 const edited=introFields({intro:patch.intro??draft.intro,seek:patch.seek??draft.seek,offer:patch.offer??draft.offer});
 // Explicit null is invalid, not a request to silently preserve an older value.
 for(const k of ['intro','seek','offer','questions'] as const)if(Object.hasOwn(patch,k)&&patch[k]===null)fail('invalid_fields');
 return {...edited,sessionId:session.id,eventId:session.eventId,ownerId:session.ownerId,boundaryRevision:session.boundaryRevision,revision:draft.revision+1,questions:questionFields(patch.questions??draft.questions),source:'personal_ai_import',connected:false};
}
/** Pattern checks are conservative review aids, NOT a semantic PII/name detector. */
function importReviewWarnings(draft:IntroFields,identityMode:IdentityMode):string[]{
 const content=[draft.intro,draft.seek,draft.offer].join('\n'),warnings:string[]=[];
 if(/(?:https?:\/\/|www\.|[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}|(?:\+?\d[\d\s().-]{6,}\d)|@[\p{L}\p{N}_]{2,})/iu.test(content))warnings.push('remove_contact_details');
 if(identityMode==='anonymous')warnings.push('review_anonymity');
 return warnings;
}
/** Invoke ONLY after explicit authenticated owner review of this exact visible draft.
 * Boolean fields are UI intent, not authentication proof. Commit consumption + profile
 * atomically server-side and recheck authoritative boundaries/event lifecycle there.
 */
function approveImport(session:ImportSession,draft:ImportDraft,approval:ImportApproval,context:ImportContext,now:number):{session:ImportSession;profile:ApprovedImport}{
 available(session,context,now);boundDraft(draft,session);fields(approval,['sessionId','draftRevision','reviewed','identityReviewed','consent']);
 const current=introFields({intro:draft.intro,seek:draft.seek,offer:draft.offer}),reviewed=introFields(approval.reviewed);
 if(approval.sessionId!==session.id||approval.draftRevision!==draft.revision||approval.consent!==true||approval.identityReviewed!==true||JSON.stringify(current)!==JSON.stringify(reviewed))fail('approval_mismatch');
 if(!current.intro)fail('intro_required');if(questionFields(draft.questions).length)fail('questions_unresolved');
 if(importReviewWarnings(current,context.identityMode).includes('remove_contact_details'))fail('contact_details_not_allowed');
 return {session:{...session,consumedAt:now},profile:{...current,eventId:session.eventId,ownerId:session.ownerId,boundaryRevision:session.boundaryRevision,identityMode:session.identityMode,source:'personal_ai_import',connected:false}};
}
function revokeImport(session:ImportSession,context:ImportContext,now:number):ImportSession{
 clock(now);if(!sameContext(session,context)||now<session.createdAt)fail('import_unavailable');
 return {...session,revokedAt:session.revokedAt??now};
}
 return {PERSONAL_AI_FORMAT,PERSONAL_AI_LIMITS,PERSONAL_AI_CAPABILITIES,PersonalAiImportError,createImportSession,generatePersonalAiPrompt,parsePersonalAiAnswer,editImportDraft,importReviewWarnings,approveImport,revokeImport};
}
const api=createPersonalAiImportApi();
export const {PERSONAL_AI_FORMAT,PERSONAL_AI_LIMITS,PERSONAL_AI_CAPABILITIES,PersonalAiImportError,createImportSession,generatePersonalAiPrompt,parsePersonalAiAnswer,editImportDraft,importReviewWarnings,approveImport,revokeImport}=api;
/** Static source only; never interpolate user text into executable script. */
export function personalAiImportBrowserScript():string{return "globalThis.MannaPersonalAiImport=("+createPersonalAiImportApi.toString()+")();";}
