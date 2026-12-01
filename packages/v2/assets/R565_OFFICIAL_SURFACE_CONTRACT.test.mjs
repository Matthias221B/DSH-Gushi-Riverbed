import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,commitNativeLoggedWindow} from '../src/native-logged-window.mjs';

// Faithful executable subset of the dsh-v0.2.1-rc.3 Session Surface contract,
// sourced from packages/core/session/src/surface.ts at validation sites
// assertSourceEventReferences() / replacementRange() / assertSystemHeadRewrite().
// It is a strict TEST DOUBLE, not the actual Windows DSH runtime.
const text=s=>[{type:'text',text:s}];
class DshContractSurface {
  constructor(){this.events=[];this.surface={nodes:[]};this.flushCalls=0;this.mutationAt=[];}
  append(type,data,opts={}) {
    const seq=this.events.length,op=opts.surfaceOp;
    if(op&&op!=='append') {
      assert.equal(op.op,'replace');
      assert.ok(Number.isSafeInteger(op.startSeq)&&op.startSeq>=0&&op.startSeq<seq);
      assert.ok(Number.isSafeInteger(op.endSeq)&&op.endSeq>=0&&op.endSeq<seq);
      const start=this.surface.nodes.indexOf(op.startSeq),end=this.surface.nodes.indexOf(op.endSeq);
      assert.ok(start>=0&&end>=start,'official replacement requires current ordered surface endpoints');
      const shadowed=this.surface.nodes.slice(start,end+1);
      const refs=opts.sourceEventSeqs;
      if(!Array.isArray(refs)||!refs.length)throw Error('sourceEventSeqs must not be empty');
      assert.equal(new Set(refs).size,refs.length,'sourceEventSeqs must not contain duplicates');
      for(const ref of refs)assert.ok(Number.isSafeInteger(ref)&&ref>=0&&ref<seq,'sourceEventSeqs must reference earlier events');
      const missing=shadowed.filter(x=>!refs.includes(x));
      if(missing.length)throw Error('surface replace: sourceEventSeqs must include every shadowed surface node; missing '+missing.join(', '));
      if(start===0&&this.events[this.surface.nodes[0]].type==='system/message') {
        assert.equal(type,'system/message','must not replace system prompt with a user node');
        assert.equal(shadowed.length,1);
      }
      const ev={type,seq,time:seq,data:structuredClone(data),surfaceOp:structuredClone(op),sourceEventSeqs:structuredClone(refs)};
      this.events.push(ev);this.surface.nodes.splice(start,shadowed.length,seq);this.mutationAt.push(seq);return ev;
    }
    const ev={type,seq,time:seq,data:structuredClone(data),...(op?{surfaceOp:op}:{})};
    this.events.push(ev);if(op==='append')this.surface.nodes.push(seq);return ev;
  }
  deriveMessages(){return this.surface.nodes.map(seq=>this.events[seq]).map(e=>e.type==='user/message'?e.data:e.data.message)}
  async flush(){this.flushCalls++;return true;}
}
function fill(s,first,last){for(let t=first;t<=last;t++){
 s.append('turn/start',{turn:t});
 s.append('user/message',{id:'u'+t,role:'user',source:{kind:'user'},content:text('user'+t)},{surfaceOp:'append'});
 s.append('assistant/message',{turn:t,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:text('answer'+t)}},{surfaceOp:'append'});
 s.append('turn/end',{turn:t,reason:{kind:'completed'}});
}}
const repl=(i,n)=>({id:'d'+n+'-'+i,role:'user',source:{kind:i===0?'v05-derived-historical-digest':'v1-history-floor'},content:text('summary'+n)});
function plan(s,cut,n){return planNativeLoggedWindow(s.events,s.surface.nodes,{firstOrdinal:cut,visibleMessages:s.deriveMessages(),markerForSegment:i=>repl(i,n)});}
async function land(s,p){return commitNativeLoggedWindow(s,p,{flush:()=>s.flush(),validateAfter:()=>assert.ok(s.deriveMessages().every(x=>x&&x.id))});}

test('DSH contract: original R5.6.4 loses provenance and fails atomically',()=>{
 const s=new DshContractSurface();
 s.append('system/message',{turn:1,step:1,message:{id:'sys',role:'system',content:text('system')}},{surfaceOp:'append'});
 fill(s,1,205);const p=plan(s,5,1);
 assert.ok(p.operations.length>0);
 const {startSeq,endSeq,replacement}=p.operations[0];
 const before=s.events.length;
 assert.throws(()=>s.append('user/message',replacement,{surfaceOp:{op:'replace',startSeq,endSeq}}),/sourceEventSeqs/);
 assert.equal(s.events.length,before);
});

test('DSH contract: patched commit cites EVERY shadowed surface node exactly',async()=>{
 const s=new DshContractSurface();s.append('system/message',{turn:1,step:1,message:{id:'sys',role:'system',content:text('sys')}},{surfaceOp:'append'});
 fill(s,1,205);const before=structuredClone(s.events),p=plan(s,5,1);
 const ids=await land(s,p);
 assert.equal(ids.length,p.operations.length);
 for(let i=0;i<ids.length;i++)assert.deepEqual(s.events[ids[i]].sourceEventSeqs,p.operations[i].shadowedSeqs);
 assert.deepEqual(s.events.slice(0,before.length),before,'all original event bytes preserved');
 assert.ok(s.deriveMessages().some(m=>m.id==='u205'));
 assert.ok(s.deriveMessages().some(m=>m.id==='a205'));
});

test('DSH contract: two segmented replacements with retained compact checkpoint',async()=>{
 const s=new DshContractSurface();s.append('system/message',{turn:1,step:1,message:{id:'sys',role:'system',content:text('sys')}},{surfaceOp:'append'});
 fill(s,1,3);
 s.append('user/message',{id:'native-checkpoint',role:'user',source:{kind:'compact-checkpoint'},content:text('native checkpoint')},{surfaceOp:'append'});
 fill(s,4,205);
 const p=plan(s,5,1);
 assert.ok(p.operations.length>=2,`segments=${p.operations.length}`);
 const receipt=await land(s,p);
 assert.equal(receipt.length,p.operations.length);
 assert.ok(s.deriveMessages().some(m=>m.id==='native-checkpoint'));
});

test('DSH contract: three generations preserve only the current S2.3 digest',async()=>{
 const s=new DshContractSurface();s.append('system/message',{turn:1,step:1,message:{id:'sys',role:'system',content:text('sys')}},{surfaceOp:'append'});
 fill(s,1,205);await land(s,plan(s,5,1));
 fill(s,206,300);await land(s,plan(s,100,2));
 fill(s,301,405);await land(s,plan(s,205,3));
 const digests=s.deriveMessages().filter(x=>x.source?.kind==='v05-derived-historical-digest');
 assert.deepEqual(digests.map(x=>x.id),['d3-0']);
 assert.ok(s.events.filter(e=>e.type==='user/message'&&e.data.source?.kind==='user').length===405);
});

test('DSH contract: stale ranges and corrupt provenance cannot partially append',async()=>{
 const s=new DshContractSurface();fill(s,1,205);const p=plan(s,5,1);
 const op=p.operations[0],before=s.events.length;
 assert.throws(()=>s.append('user/message',op.replacement,{surfaceOp:{op:'replace',startSeq:op.startSeq,endSeq:op.endSeq},sourceEventSeqs:op.shadowedSeqs.slice(1)}),/sourceEventSeqs/);
 assert.equal(s.events.length,before);
 const wrong={...p,operations:[{...op,shadowedSeqs:[op.shadowedSeqs[0]]}]};
 await assert.rejects(()=>land(s,wrong),/V1_NATIVE_WINDOW_COMMIT_PLAN_INVALID/);
 assert.equal(s.events.length,before);
});

test('DSH contract: repeated append ref sequence remains replayable',async()=>{
 const s=new DshContractSurface();fill(s,1,205);await land(s,plan(s,5,1));
 const current=structuredClone(s.surface.nodes),replay=new DshContractSurface();
 for(const e of s.events)replay.append(e.type,e.data,{...(e.surfaceOp?{surfaceOp:e.surfaceOp}:{}),...(e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{})});
 assert.deepEqual(replay.surface.nodes,current);
 assert.deepEqual(replay.deriveMessages(),s.deriveMessages());
});


test('preflight rejects a bad SECOND segment without appending the first',async()=>{
 const s=new DshContractSurface();
 s.append('system/message',{turn:1,step:1,message:{id:'system-preflight',role:'system',content:text('sys')}},{surfaceOp:'append'});
 fill(s,1,3);
 s.append('user/message',{id:'checkpoint-preflight',role:'user',source:{kind:'compact-checkpoint'},content:text('checkpoint')},{surfaceOp:'append'});
 fill(s,4,205);
 const p=plan(s,5,9);
 assert.ok(p.operations.length>=2);
 const malformed={...p,operations:p.operations.map((op,i)=>i===1?{...op,shadowedSeqs:op.shadowedSeqs.slice(1)}:op)};
 const old=structuredClone(s.events);
 await assert.rejects(()=>land(s,malformed),{code:'V1_NATIVE_WINDOW_COMMIT_PLAN_INVALID'});
 assert.deepEqual(s.events,old,'the entire multi-segment batch must reject BEFORE the first append');
});

test('preflight refuses stale Surface after planning but before commit',async()=>{
 const s=new DshContractSurface();fill(s,1,205);
 const p=plan(s,5,1);
 s.append('user/message',{id:'unexpected-new-user',role:'user',source:{kind:'user'},content:text('new')},{surfaceOp:'append'});
 const old=structuredClone(s.events);
 await assert.rejects(()=>land(s,p),{code:'V1_NATIVE_WINDOW_COMMIT_SURFACE_CHANGED'});
 assert.deepEqual(s.events,old);
});
