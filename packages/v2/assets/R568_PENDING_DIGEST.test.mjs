import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,preflightNativeGenerationSource} from '../src/native-logged-window.mjs';
const user=n=>({id:'u'+n,role:'user',source:{kind:'user'},content:[{type:'text',text:'u'}]});
const assistant=n=>({id:'a'+n,role:'assistant',source:{kind:'model'},content:[{type:'reasoning',text:'r'},{type:'text',text:'a'}]});
const summary=version=>({id:'v05-'+version,role:'user',source:{kind:'v05-derived-historical-digest',documentHash:'hash'+version},content:[{type:'text',text:'approved-summary-'+version}]});
function fixture(){const events=[],nodes=[];const push=(type,data,op)=>{const e={seq:events.length,type,data,...op?{surfaceOp:op}:{}};events.push(e);if(op==='append')nodes.push(e.seq);return e};
for(let t=1;t<=208;t++){push('turn/start',{turn:t});push('user/message',user(t),'append');push('assistant/message',{turn:t,message:assistant(t)},'append');push('turn/end',{turn:t,reason:{kind:'completed'}});}
const old=nodes.filter(seq=>{const e=events[seq];return (e.type==='user/message'&&Number(e.data.id.slice(1))<=8)||(e.type==='assistant/message'&&e.data.turn<=8)});
const d=summary('A');const event=push('user/message',d,{op:'replace',startSeq:old[0],endSeq:old.at(-1)});
const i=nodes.indexOf(old[0]),j=nodes.indexOf(old.at(-1));nodes.splice(i,j-i+1,event.seq);
const visible=()=>nodes.map(s=>{const e=events[s];return e.type==='user/message'?e.data:e.data.message;});
const plan=(approved=d)=>planNativeLoggedWindow(events,nodes,{firstOrdinal:8,visibleMessages:visible(),approvedDigestMessage:approved,markerForSegment(i,_seg,_total,{approvedDigestPresent}={}){return i===0&&!approvedDigestPresent?approved:{id:'floor'+i,role:'user',source:{kind:'v1-history-floor'},content:[{type:'text',text:'boundary'}]}}});
return {events,nodes,d,visible,plan};}

test('R6 PENDING retry keeps the exact already-published digest with zero extra writes',()=>{
const f=fixture(),p=f.plan();assert.equal(p.operations.length,0);assert.equal(preflightNativeGenerationSource(f.events,f.nodes,p,{retainedDialogueTurns:200,visibleMessages:f.visible(),expectedDigest:f.d}).sourceGapCount,0);
});

test('different approved digest replaces old derived summary instead of keeping it',()=>{
const f=fixture(),d=summary('B'),p=f.plan(d);assert.equal(p.operations.length,1);assert.ok(p.operations[0].shadowedSeqs.includes(f.nodes[0]));assert.equal(p.operations[0].replacement.id,d.id);
assert.equal(preflightNativeGenerationSource(f.events,f.nodes,p,{retainedDialogueTurns:200,visibleMessages:f.visible(),expectedDigest:d}).sourceGapCount,0);
});

test('different expected digest content is not silently reused',()=>{
const f=fixture(),fake=summary('A');fake.content=[{type:'text',text:'tampered'}];const p=f.plan(fake);assert.equal(p.operations.length,1);assert.equal(p.operations[0].replacement.content[0].text,'tampered');
});
