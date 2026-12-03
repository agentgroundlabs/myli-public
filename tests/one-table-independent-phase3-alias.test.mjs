import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {harness} from './one-table-independent-phase2-harness.mjs';
test('independent alias-change race rejects stale redaction without invalidating unrelated registration',async()=>{
 let f,event,hook;const payloads=[];
 f=await harness({providerMock:async(_url,o)=>{payloads.push(JSON.parse(o.body));if(hook)await hook();return {ok:true,json:async()=>({status:'completed',output:[{type:'message',content:[{type:'output_text',text:JSON.stringify({candidates:[{question:'최근 새롭게 해 보고 싶은 일은 무엇인가요?',sourceIndexes:[0]}]})}]}]})};}});
 const out=new URL('../evaluation/one-table-independent/phase3/',import.meta.url),result={startedAt:new Date().toISOString(),artifact:f.artifact,scenarios:[]};await fs.mkdir(out,{recursive:true});
 try{
  const host=await f.host();event=await f.create(host,{size:12,capacity:12});const author=await f.join(event,0,{intro:'가벼운 산책'});Object.assign(process.env,{MANNA_AI_ENABLED:'true',OPENAI_API_KEY:'synthetic-placeholder',MANNA_AI_EVENT_ALLOWLIST:event.id});
  f.expect(await f.act(author,'moderator/introduction-consent',{consent:true,topics:['취미','경험','관심사'],includeIntroduction:true,expectedIntroduction:'가벼운 산책'}));
  const path='/api/host/events/'+event.id+'/agenda';
  hook=async()=>{await f.join(event,1,{alias:'가벼운 산책'});};
  const first=f.expect(await f.request(path,'POST',{consent:true,requestId:'independent-alias-relevant'},host));assert.equal(first.available,false);assert.equal((await f.rows('SELECT count(*)::int n FROM manna_moderator_agendas'))[0].n,0);result.scenarios.push({name:'relevant alias introduced during mocked response prevents stale-redaction draft persistence',pass:true});
  hook=async()=>{await f.join(event,2,{alias:'완전히별개닉네임'});};
  const second=f.expect(await f.request(path,'POST',{consent:true,requestId:'independent-alias-unrelated'},host));assert.equal(second.available,true,JSON.stringify(second));assert.equal((await f.rows('SELECT count(*)::int n FROM manna_moderator_agendas'))[0].n,1);assert(!JSON.stringify(payloads[1].input).includes('가벼운 산책'));assert.equal(payloads.length,2);result.scenarios.push({name:'initial fresh redaction excludes current alias; unrelated arrival does not invalidate identical provider input',pass:true});
  result.pass=true;
 }catch(e){result.pass=false;result.failure={message:e.message,stack:e.stack};throw e;}finally{result.completedAt=new Date().toISOString();result.metrics=f.metrics;result.realProviderCalls=0;await fs.writeFile(new URL('alias-compiled-results.json',out),JSON.stringify(result,null,2)+'\n');await f.close();}
});
