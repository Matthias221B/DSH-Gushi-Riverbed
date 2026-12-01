import test from 'node:test';
import assert from 'node:assert/strict';
import {completedNativeExchangeCount} from '../src/native-turn-facts.mjs';
import {createRequestControl} from '../src/request-control.mjs';
import {planNativeLoggedWindow,commitNativeLoggedWindow,assertNativeProtectedSurface} from '../src/native-logged-window.mjs';
import {twoTierContextView} from '../src/two-tier-context.mjs';

const text=t=>[{type:'text',text:t}];
function fixture(){
 const events=[],nodes=[];
 const append=(type,data,op)=>{const e={seq:events.length,type,data,...op?{surfaceOp:op}:{}};events.push(e);if(op==='append')nodes.push(e.seq);if(op?.op==='replace'){
  const a=nodes.indexOf(op.startSeq),b=nodes.indexOf(op.endSeq);assert.ok(a>=0&&b>=a);nodes.splice(a,b-a+1,e.seq);
 }return e;};
 const turn=(t,kind='completed')=>{append('turn/start',{turn:t});if(kind==='completed'){
  append('user/message',{id:'u'+t,role:'user',source:{kind:'user'},content:text('U'+t)},'append');
  append('assistant/message',{turn:t,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:text('A'+t)}},'append');
 }append('turn/end',{turn:t,reason:{kind}});};
 const messages=()=>nodes.map(seq=>{const e=events[seq];return e.type==='user/message'?e.data:e.data.message;});
 const marker=(i,idx=1)=>i===0?{id:'d'+idx,role:'user',source:{kind:'v05-derived-historical-digest'},content:text('derived'+idx)}:
  {id:'floor'+idx+'-'+i,role:'user',source:{kind:'v1-history-floor'},content:text('floor')};
 const plan=(ordinal,idx=1)=>planNativeLoggedWindow(events,nodes,{firstOrdinal:ordinal,markerForSegment:i=>marker(i,idx),visibleMessages:messages()});
 const commit=async p=>commitNativeLoggedWindow({surface:{nodes},append:(type,data,options)=>append(type,data,options.surfaceOp)},p,{flush:async()=>true,validateAfter:()=>{}});
 return {events,nodes,append,turn,messages,plan,commit};
}
test('failed and aborted turns do not displace 200 genuine user/assistant exchanges',()=>{
 const f=fixture();for(let t=1;t<=200;t++)f.turn(t);f.turn(201,'blocked');f.turn(202,'aborted');f.turn(203,'error');
 assert.equal(completedNativeExchangeCount(f.events),200);
 const view=twoTierContextView(f.messages(),f.events,{dialogueTurns:200,taskTurns:50});
 assert.equal(view.status,'shadow-candidate');
 assert.ok(view.messages.some(m=>m.id==='u1'));assert.ok(view.messages.some(m=>m.id==='a1'));
 const plan=f.plan(3);const removed=new Set(plan.operations.flatMap(op=>op.shadowedSeqs));
 assert.ok(!removed.has(1));assert.ok(!removed.has(2));
 const proof=assertNativeProtectedSurface(f.events,f.nodes,{visibleMessages:f.messages()});
 assert.equal(proof.floorSeq,0);
});
test('201st real exchange may archive earliest, but preserves 200 real replies',()=>{
 const f=fixture();for(let t=1;t<=200;t++)f.turn(t);f.turn(201,'blocked');f.turn(202);assert.equal(completedNativeExchangeCount(f.events),201);
 const p=f.plan(2),removed=new Set(p.operations.flatMap(op=>op.shadowedSeqs));
 assert.ok(removed.has(1)&&removed.has(2)); // the only now-excess genuine round
 assert.ok(!removed.has(5)&&!removed.has(6)); // second genuine round
});
test('multiple replacements retain one newest derived summary and original log prefix',async()=>{
 const f=fixture();for(let t=1;t<=205;t++)f.turn(t);const prefix=structuredClone(f.events);
 await f.commit(f.plan(5,1));assert.equal(f.messages().filter(m=>m.source?.kind==='v05-derived-historical-digest').length,1);
 for(let t=206;t<=300;t++)f.turn(t);await f.commit(f.plan(100,2));
 assert.deepEqual(f.messages().filter(m=>m.source?.kind==='v05-derived-historical-digest').map(m=>m.id),['d2']);
 assert.deepEqual(f.events.slice(0,prefix.length),prefix);
});
test('failed response receipt disables model guard without retrying already delivered reply',async()=>{
 let sent=0;
 const delegate={async prepareCall(){return {model:{id:'deepseek-flash'},stream:async function*(){sent++;yield {type:'text-delta',text:'answer'};yield {type:'finish',reason:{kind:'stop'}};}}},stream:async function*(){throw new Error('unexpected');}};
 const control=createRequestControl(delegate,{getEvents:()=>[],project:messages=>({status:'shadow-candidate',messages}),projectionFailure:'stop',
  isTargetRequest:q=>q.sessionId==='fish',validateTargetRequest:()=> 'fish-owner',onSuccessfulFinish:async()=>{throw new Error('receipt disk failed');}});
 control.setBeforeDispatch(async r=>r);control.enable();
 const prepared=await control.adapter.prepareCall('deepseek-account','deepseek-flash');
 const request={sessionId:'fish',provider:'deepseek-account',model:'deepseek-flash',messages:[],tools:[]};
 const chunks=[];for await (const chunk of prepared.stream(request))chunks.push(chunk);
 assert.equal(sent,1);assert.equal(chunks.at(-1).reason.kind,'stop');
 assert.equal(control.status.enabled,false);assert.equal(control.status.lastFailure,'post-response-checkpoint-failed');
 const followup=await control.adapter.prepareCall('deepseek-account','deepseek-flash');
 await assert.rejects(async()=>{for await(const x of followup.stream(request)){}}, {code:'V1_REQUEST_NOT_READY'});
 assert.equal(sent,1);
});
