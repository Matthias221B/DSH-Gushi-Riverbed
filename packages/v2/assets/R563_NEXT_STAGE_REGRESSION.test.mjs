import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,commitNativeLoggedWindow} from '../src/native-logged-window.mjs';
import {createGenerations} from '../src/generation-core.mjs';
import {enrollmentContract,authorizeSyntheticEnrollment,admissionForEnrollment} from '../src/controlled-enrollment.mjs';
const text=t=>[{type:'text',text:t}];
class NativeSurface {
 constructor(){this.events=[];this.surface={nodes:[]}}
 append(type,data,options={}){
  const e={seq:this.events.length,time:this.events.length*1000,type,data,...options};this.events.push(e);
  if(options.surfaceOp==='append')this.surface.nodes.push(e.seq);
  if(options.surfaceOp?.op==='replace'){
   const a=this.surface.nodes.indexOf(options.surfaceOp.startSeq),b=this.surface.nodes.indexOf(options.surfaceOp.endSeq);
   assert.ok(a>=0&&b>=a);this.surface.nodes.splice(a,b-a+1,e.seq);
  }
  return e;
 }
 deriveMessages(){return this.surface.nodes.map(seq=>{const e=this.events[seq];return e.type==='user/message'?e.data:e.data.message})}
}
function addRounds(s,start,end,{toolTurn,visibleResult=true}={}){
 for(let t=start;t<=end;t++){
  s.append('turn/start',{turn:t});s.append('user/message',{id:'u'+t,role:'user',source:{kind:'user'},content:text('user'+t)},{surfaceOp:'append'});
  if(t===toolTurn){s.append('assistant/message',{turn:t,step:1,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:[{type:'tool-call',id:'call-x',name:'tool-x',arguments:'{}'}]}},{surfaceOp:'append'});
    s.append('tool/result',{turn:t,step:1,callId:'call-x',message:{id:'r'+t,role:'tool',toolCallId:'call-x',content:text('result')}},{surfaceOp:visibleResult?'append':undefined});
  }else{s.append('assistant/message',{turn:t,step:1,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:text('assistant'+t)}},{surfaceOp:'append'});}
  s.append('turn/end',{turn:t,reason:{kind:'completed'}});
 }
}
const digest=x=>({id:x,role:'user',source:{kind:'v05-derived-historical-digest'},content:text(x)});
const plan=(s,firstOrdinal,idx)=>planNativeLoggedWindow(s.events,s.surface.nodes,{firstOrdinal,visibleMessages:s.deriveMessages(),markerForSegment:i=>i===0?digest('digest-'+idx):({id:'floor-'+idx+'-'+i,role:'user',source:{kind:'v1-history-floor'},content:text('old archive')})});
const land=async (s,p)=>commitNativeLoggedWindow(s,p,{flush:async()=>true,validateAfter:()=>{}});
const visibleDigests=s=>s.deriveMessages().filter(m=>m.source?.kind==='v05-derived-historical-digest');
test('two consecutive generations do not retain duplicate old summaries',async()=>{
 const s=new NativeSurface();addRounds(s,1,205);const raw=structuredClone(s.events);
 await land(s,plan(s,5,1));assert.equal(visibleDigests(s).length,1);
 addRounds(s,206,300);await land(s,plan(s,100,2));assert.deepEqual(visibleDigests(s).map(m=>m.id),['digest-2']);
 addRounds(s,301,405);await land(s,plan(s,205,3));assert.deepEqual(visibleDigests(s).map(m=>m.id),['digest-3']);
 assert.deepEqual(s.events.slice(0,raw.length),raw);
 for(let t=206;t<=405;t++)assert.ok(s.deriveMessages().some(m=>m.id==='u'+t || m.id==='a'+t) || t<206);
});
test('orphan outside 200 band is archived and downstream generation can proceed',()=>{
 const s=new NativeSurface();addRounds(s,1,205,{toolTurn:2,visibleResult:false});const p=plan(s,5,1);
 assert.ok(p.operations.length);const discarded=new Set(p.operations.flatMap(x=>x.shadowedSeqs));
 assert.ok(!s.surface.nodes.filter(x=>!discarded.has(x)).some(x=>s.events[x].data?.message?.content?.some(b=>b.type==='tool-call')));
});
test('orphan inside protected 200 band is refused BEFORE any replacement append',()=>{
 const s=new NativeSurface();addRounds(s,1,205,{toolTurn:80,visibleResult:false});const before=s.events.length;
 assert.throws(()=>plan(s,5,1),{code:'V1_NATIVE_WINDOW_SURVIVING_TOOL_PAIR_INVALID'});
 assert.equal(s.events.length,before); // no mutation was even attempted
});
test('balanced protected tool pair is still kept together',()=>{
 const s=new NativeSurface();addRounds(s,1,205,{toolTurn:80,visibleResult:true});const p=plan(s,5,1);
 const discarded=new Set(p.operations.flatMap(x=>x.shadowedSeqs));assert.ok(![...s.surface.nodes].some(x=>discarded.has(x)&&s.events[x].data?.message?.content?.some(b=>b.type==='tool-call')));
});
test('native synthetic R6 PENDING -> ACTIVE requires committed proof, and state restores',async()=>{
 const sessionId='SYNTHETIC_R6_TEST',sourceHeader={id:sessionId};const index={id:'fixed-source',checkpoint:()=>({events:900,digest:'f'.repeat(64)}),verifiesCheckpoint:()=>true};
 const provider='deepseek-account',presetId='standard',actualPolicy={enabled:true,extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true};
 let state=null;const store={load:()=>structuredClone(state),save:x=>{state=structuredClone(x)}};
 const contract=enrollmentContract({sessionId,index,sourceHeader,protectedProvider:provider,presetId});
 const permit=authorizeSyntheticEnrollment({explicitOperatorApproval:'THIS_ISOLATED_OPERATION_ONLY',sessionId,contract});
 const params={permit,store,prior:null,sessionId,index,sourceHeader,protectedProvider:provider,presetId,actualPolicy};
 const a=admissionForEnrollment(params);assert.equal(state.phase,'PENDING');
 await assert.rejects(()=>a.complete({active:true,controlledEnrollment:a.stamp}),{code:'R6_GENERATION_COMMIT_UNCONFIRMED'});
 const committed={active:true,controlledEnrollment:a.stamp,committed:{bodyHash:'b'.repeat(64)}};
 await a.complete(committed);assert.equal(state.phase,'ACTIVE');
 const b=admissionForEnrollment({...params,permit:undefined,prior:committed});assert.equal(b.fresh,false);b.assert();
});
