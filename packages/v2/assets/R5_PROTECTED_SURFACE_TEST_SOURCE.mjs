import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow as oldPlan} from '../../v1_round4_work/package/src/native-logged-window.mjs';
import {planNativeLoggedWindow as newPlan,assertNativeProtectedSurface} from '../package/src/native-logged-window.mjs';
const usr=(i)=>({id:`U${i}`,role:'user',source:{kind:'user'},content:[{type:'text',text:`human exact ${i}`}]});
const bot=(i)=>({id:`A${i}`,role:'assistant',source:{kind:'model',provider:'deepseek-account',model:'deepseek-flash',replayState:{reasoning:i}},content:[{type:'text',text:`reply ${i}`},{type:'reasoning',text:`reasoning ${i}`}]});
function fixture(turns=205){
 const events=[],nodes=[];
 const append=(type,data,visible)=>{const seq=events.length;events.push({seq,type,data,...visible?{surfaceOp:'append'}:{}});if(visible)nodes.push(seq);return seq};
 for(let t=1;t<=turns;t++){
  append('turn/start',{turn:t});append('user/message',usr(t),true);append('assistant/message',{turn:t,step:1,message:bot(t),stream:[]},true);append('turn/end',{turn:t,reason:{kind:'completed'}});
 }
 return {events,nodes};
}
const marker=i=>({id:`M${i}`,role:'user',source:{kind:'v1-history-floor'},content:[{type:'text',text:'non-user history boundary'}]});
function compactPair({events,nodes},t){
 const a=events.find(e=>e.type==='user/message'&&e.data.id===`U${t}`).seq;
 const b=events.find(e=>e.type==='assistant/message'&&e.data.message.id===`A${t}`).seq;
 const at=nodes.indexOf(a);assert.equal(nodes[at+1],b);
 const seq=events.length;
 events.push({seq,type:'user/message',data:marker(1000+t),surfaceOp:{op:'replace',startSeq:a,endSeq:b}});
 nodes.splice(at,2,seq);
}
test('R4 false PASS reproduced: native checkpoint hid one of the newest 200 complete turns',()=>{
 const x=fixture();compactPair(x,180);
 const before=structuredClone(x.events),surface=structuredClone(x.nodes);
 const r4=oldPlan(x.events,x.nodes,{firstOrdinal:5,markerForSegment:marker});
 assert.equal(r4.reason,'ready','R4 used to regard the incomplete window as ready');
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:5,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_NOT_VISIBLE'});
 assert.deepEqual(x.events,before,'preflight never changed the underlying events');
 assert.deepEqual(x.nodes,surface,'preflight never changed the model surface');
});
test('older native compaction outside protected band remains permitted',()=>{
 const x=fixture();compactPair(x,2);
 assert.ok(assertNativeProtectedSurface(x.events,x.nodes).protectedMessages>=400);
 const p=newPlan(x.events,x.nodes,{firstOrdinal:5,markerForSegment:marker});
 assert.equal(p.reason,'ready');
});
test('text and reasoning must be byte-exact even when node identity is unchanged',()=>{
 const x=fixture();const view=x.nodes.map(seq=>x.events[seq].type==='user/message'?x.events[seq].data:x.events[seq].data.message);
 const at=view.findIndex(x=>x.id==='A204');const changed=structuredClone(view[at]);changed.content[1].text='modified reasoning';view[at]=changed;
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:5,visibleMessages:view,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_CONTENT_MISMATCH'});
});
test('without a trimming operation, protection is still verified for sessions under 200 turns',()=>{
 const x=fixture(120);compactPair(x,40);
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:0,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_NOT_VISIBLE'});
});
test('newest 200 turns and exact reasoning pass when all originals are live',()=>{
 const x=fixture();const view=x.nodes.map(seq=>x.events[seq].type==='user/message'?x.events[seq].data:x.events[seq].data.message);
 const p=newPlan(x.events,x.nodes,{firstOrdinal:5,visibleMessages:view,markerForSegment:marker});
 assert.equal(p.floorSeq,20);
 assert.ok(p.operations.length>0);
});
test('after V1 unmount, original native Session can append later dialogue without deleting its old events',()=>{
 const x=fixture();const before=structuredClone(x.events),p=newPlan(x.events,x.nodes,{firstOrdinal:5,markerForSegment:marker});
 // Simulate official native Session.surface replacement and then V1 uninstall.
 for(const op of p.operations){
  const a=x.nodes.indexOf(op.startSeq),b=x.nodes.indexOf(op.endSeq),seq=x.events.length;
  assert.ok(a>=0&&b>=a);
  x.events.push({seq,type:'user/message',data:op.replacement,surfaceOp:{op:'replace',startSeq:op.startSeq,endSeq:op.endSeq}});
  x.nodes.splice(a,b-a+1,seq);
 }
 const append=(type,data,visible=false)=>{const seq=x.events.length;x.events.push({seq,type,data,...visible?{surfaceOp:'append'}:{}});if(visible)x.nodes.push(seq);};
 append('turn/start',{turn:206});append('user/message',usr(206),true);
 append('assistant/message',{turn:206,step:1,message:bot(206),stream:[]},true);
 append('turn/end',{turn:206,reason:{kind:'completed'}});
 assert.deepEqual(x.events.slice(0,before.length),before,'initial raw history was never rewritten');
 assert.equal(x.nodes.filter(seq=>x.events[seq]?.data?.id==='U206').length,1);
 assert.equal(x.nodes.filter(seq=>x.events[seq]?.data?.message?.id==='A206').length,1);
 assert.equal(x.events.some(e=>e.data?.message?.id==='A1'&&e.data.message.source.replayState.reasoning===1),true);
 assert.ok(x.nodes.some(seq=>x.events[seq]?.data?.source?.kind==='v1-history-floor'),
   'native surface remains compacted; this is NOT a claim of exact pre-V1 view restoration');
});

test('verified native OneBot messages receive exactly the same 200-turn protection as Web user messages',()=>{
 const x=fixture();const e=x.events.find(e=>e.type==='user/message'&&e.data.id==='U190');
 e.data.source={kind:'plugin:dsh-onebot'};
 assert.ok(assertNativeProtectedSurface(x.events,x.nodes).protectedMessages>=400);
 x.nodes.splice(x.nodes.indexOf(e.seq),1);
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:5,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_NOT_VISIBLE'});
});

test('a changed attachment or tool-call block is not falsely classified as preserved text',()=>{
 const x=fixture();
 const attached=x.events.find(e=>e.type==='user/message'&&e.data.id==='U200');
 attached.data.content.push({type:'file',ref:'original-file-ref'});
 const called=x.events.find(e=>e.type==='assistant/message'&&e.data.message.id==='A200');
 called.data.message.content.push({type:'tool-call',id:'call42',name:'read',arguments:'{}'});
 const view=x.nodes.map(seq=>structuredClone(x.events[seq].type==='user/message'?x.events[seq].data:x.events[seq].data.message));
 view.find(m=>m.id==='U200').content[1].ref='different-attachment';
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:5,visibleMessages:view,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_CONTENT_MISMATCH'});
 view.find(m=>m.id==='U200').content[1].ref='original-file-ref';
 view.find(m=>m.id==='A200').content.at(-1).name='changed-tool';
 assert.throws(()=>newPlan(x.events,x.nodes,{firstOrdinal:5,visibleMessages:view,markerForSegment:marker}),{code:'V1_NATIVE_PROTECTED_ORIGINAL_CONTENT_MISMATCH'});
});
