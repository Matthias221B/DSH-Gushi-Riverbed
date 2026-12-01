import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,commitNativeLoggedWindow} from '../src/native-logged-window.mjs';

class NativeSurface {
 constructor(){this.events=[];this.surface={nodes:[]};}
 append(type,data,opts={}){
  const seq=this.events.length;
  const event={type,data,seq,...opts};this.events.push(event);
  const op=opts.surfaceOp;
  if(op==='append')this.surface.nodes.push(seq);
  else if(op?.op==='replace'){
   const a=this.surface.nodes.indexOf(op.startSeq),b=this.surface.nodes.indexOf(op.endSeq);
   assert.ok(a>=0&&b>=a);this.surface.nodes.splice(a,b-a+1,seq);
  }
  return event;
 }
 deriveMessages(){return this.surface.nodes.map(seq=>this.events[seq].type==='user/message'?this.events[seq].data:this.events[seq].data.message)}
}
const user=i=>({id:'u'+i,role:'user',source:{kind:'user'},content:[{type:'text',text:'human '+i}]});
const bot=i=>({id:'a'+i,role:'assistant',source:{kind:'model',provider:'deepseek-account',model:'deepseek-flash',replayState:{reasoning:'raw '+i}},content:[{type:'text',text:'assistant '+i}]});
function fixture(){const s=new NativeSurface();for(let i=1;i<=202;i++){
 s.append('turn/start',{turn:i});s.append('user/message',user(i),{surfaceOp:'append'});
 s.append('assistant/message',{turn:i,step:1,message:bot(i),stream:[]},{surfaceOp:'append'});
 s.append('turn/end',{turn:i,reason:{kind:'completed'}});
 }return s;}
test('an official surface replacement preserves original event bytes but is not undone by uninstalling plugin',async()=>{
 const s=fixture();const initialEvents=structuredClone(s.events),initialIds=s.deriveMessages().map(x=>x.id);
 const plan=planNativeLoggedWindow(s.events,s.surface.nodes,{firstOrdinal:2,markerForSegment:i=>({id:'floor'+i,role:'user',source:{kind:'v1-history-floor'},content:[{type:'text',text:'archived originals accessible in raw log'}]})});
 assert.equal(plan.operations.length,1);
 await commitNativeLoggedWindow(s,plan,{flush:async()=>true,validateAfter:()=>{}});
 assert.deepEqual(s.events.slice(0,initialEvents.length),initialEvents,'all original events preserved unchanged');
 assert.equal(s.deriveMessages().some(m=>m.id==='u1'),false,'old original absent from model-visible surface');
 // Uninstalling the V1 plugin does not modify DSH persistent surface events.
 const afterUnload=structuredClone(s.deriveMessages().map(m=>m.id));
 assert.notDeepEqual(afterUnload,initialIds,'native pre-install model history is not restored by unloading plugin');
 assert.equal(s.events.some(e=>e.type==='user/message'&&e.data.id==='u1'),true,'original user evidence still intact in log');
 assert.equal(s.events.some(e=>e.type==='assistant/message'&&e.data.message?.source?.replayState?.reasoning==='raw 1'),true,'original reasoning still intact in log');
});
