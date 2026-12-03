import test from 'node:test';
import assert from 'node:assert/strict';
import {harness} from './one-table-independent-phase2-harness.mjs';
test('moderator introduction audience consent is explicit, private to self, revocable and event-scoped',async()=>{
 const f=await harness();try{
  const h=await f.host(),a=await f.create(h,{name:'Intro scope A'}),b=await f.create(h,{name:'Intro scope B'});
  const p=await f.join(a,1,{intro:'제품을 만드는 경험을 함께 나누고 싶어요'}),q=await f.join(a,2),other=await f.join(b,3);
  const route='moderator/introduction-consent';
  assert.deepEqual(f.expect(await f.act(p,route)),{consent:false,needsRenewal:false,topics:[],includeIntroduction:false});
  assert.equal((await f.act(p,route,{consent:true,topics:['새로운 아이디어','창업','일과 관심사'],includeIntroduction:true,expectedIntroduction:'제품을 만드는 경험을 함께 나누고 싶어요'},'POST')).status,200);
  assert.deepEqual(f.expect(await f.act(q,route)),{consent:false,needsRenewal:false,topics:[],includeIntroduction:false});
  assert.deepEqual(f.expect(await f.act(other,route)),{consent:false,needsRenewal:false,topics:[],includeIntroduction:false});
  assert.equal((await f.request('/api/events/'+b.code+'/'+route,'POST',{consent:true,topics:['새로운 아이디어','창업','일과 관심사'],includeIntroduction:true,expectedIntroduction:'제품을 만드는 경험을 함께 나누고 싶어요'},p)).status,401);
  assert.equal((await f.request('/api/events/'+a.code+'/'+route,'POST',{consent:true,topics:['새로운 아이디어','창업','일과 관심사'],includeIntroduction:true,expectedIntroduction:'제품을 만드는 경험을 함께 나누고 싶어요'},{...p,csrf:'wrong'})).status,403);
  assert.equal((await f.act(p,route,{consent:true,topics:['다른 주제','창업','일과 관심사'],includeIntroduction:true,expectedIntroduction:'다른 탭에서 본 오래된 소개'})).status,409);
  const output=f.expect(await f.act(p,route));assert.equal(output.consent,true);assert.ok(!JSON.stringify(output).includes('제품'));
  await f.rows('UPDATE manna_participants SET intro=$1 WHERE id=$2 AND event_id=$3',['새로운 공개 소개',p.id,a.id]);
  assert.deepEqual(f.expect(await f.act(p,route)),{consent:false,needsRenewal:true,topics:[],includeIntroduction:false});
  await f.rows("UPDATE manna_events SET status='ended' WHERE id=$1",[a.id]);
  assert.equal((await f.act(p,route,{consent:true,topics:['새로운 아이디어','창업','일과 관심사'],includeIntroduction:true,expectedIntroduction:'제품을 만드는 경험을 함께 나누고 싶어요'})).status,409);
  assert.deepEqual(f.expect(await f.act(p,route,{consent:false})),{consent:false,needsRenewal:false,topics:[],includeIntroduction:false});
  assert.equal(f.metrics.providerCalls,0);
 }finally{await f.close();}
});
