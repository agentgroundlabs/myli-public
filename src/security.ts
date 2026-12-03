import {createHash, timingSafeEqual, randomBytes} from 'node:crypto';
import {AppError,assert,LIMITS} from './domain.ts';
export const hash=(v:string)=>createHash('sha256').update(v).digest('hex');
export const token=()=>randomBytes(32).toString('base64url');
export const equal=(a:string,b:string)=>timingSafeEqual(Buffer.from(hash(a)),Buffer.from(hash(b)));
export function cookies(req:Request){return Object.fromEntries((req.headers.get('cookie')||'').split(';').map(x=>x.trim().split('=')).filter(x=>x.length===2));}
export function cookie(name:string,value:string,maxAge=86400){return `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;}
export function sameOrigin(req:Request){const expected=process.env.PUBLIC_ORIGIN||new URL(req.url).origin;assert(req.headers.get('origin')===expected,403,'다른 사이트에서는 요청할 수 없어요.');}
export async function body(req:Request){assert(Number(req.headers.get('content-length')||0)<=LIMITS.maxBodyBytes,413,'요청이 너무 커요.');const reader=req.body?.getReader();let n=0,parts:Uint8Array[]=[];if(reader){while(true){const x=await reader.read();if(x.done)break;n+=x.value.length;if(n>LIMITS.maxBodyBytes){await reader.cancel();throw new AppError(413,'요청이 너무 커요.')}parts.push(x.value)}}try{return JSON.parse(Buffer.concat(parts).toString('utf8')||'{}')}catch{throw new AppError(400,'JSON 형식으로 보내 주세요.')}}
export function headers(){return {'Cache-Control':'no-store','X-Content-Type-Options':'nosniff','Referrer-Policy':'no-referrer','Permissions-Policy':'camera=(), microphone=(), geolocation=()','Content-Security-Policy':"default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' https: data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"};}
