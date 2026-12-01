import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,commitNativeLoggedWindow,assertNativeProtectedSurface} from '../src/native-logged-window.mjs';
import {twoTierContextView} from '../src/two-tier-context.mjs';
const text=t=>[{type:'text',text:t}];
function sample(seed){
 const events=[],nodes=[],good=[];let turn=0;
 const append=(type,data,op)=>{const e={seq:events.length,type,data,...op?{surfaceOp:op}:{}};events.push(e);if(op==='append')nodes.push(e.seq);else if(op?.op==='replace'){const a=nodes.indexOf(op.startSeq),b=nodes.indexOf(op.endSeq);assert.ok(a>=0&&b>=a);nodes.splice(a,b-a+1,e.seq);}return e};
 const message=(t,role)=>({id:role+t,role,source:{kind:role==='user'?'user':'model'},content:role==='assistant'?[{type:'reasoning',text:'reason'+t},...text('answer'+t)]:text('prompt'+t)});
 function add(kind){turn++;append('turn/start',{turn});if(kind==='completed'){
   const u=append('user/message',message(turn,'user'),'append'),a=append('assistant/message',{turn,message:message(turn,'assistant')},'append');good.push([u.seq,a.seq]);
 }append('turn/end',{turn,reason:{kind}});}
 for(let i=0;i<235;i++){if((i*7+seed*13)%31===0)add('blocked');if((i*11+seed*17)%43===0)add('aborted');add('completed');}
 for(let i=0;i<12;i++)add('blocked');
 const visible=()=>nodes.map(seq=>events[seq].type==='user/message'?events[seq].data:events[seq].data.message);
 return {events,nodes,good,append,visible};
}
test('20 deterministic interleavings protect 200 last real exchanges, including reasoning',async()=>{
 for(let seed=0;seed<20;seed++){
  const f=sample(seed),raw=f.events.filter(e=>e.type==='turn/end').length,older=raw-200;
  const p=planNativeLoggedWindow(f.events,f.nodes,{firstOrdinal:older,visibleMessages:f.visible(),markerForSegment:i=>({id:'m'+i+'-'+seed,role:'user',source:{kind:'v1-history-floor'},content:text('archive')})});
  const recent=f.good.slice(-200).flat(),discarded=new Set(p.operations.flatMap(o=>o.shadowedSeqs));
  for(const seq of recent)assert.ok(!discarded.has(seq),`seed=${seed} protected seq=${seq} discarded`);
  const copy=structuredClone(f.events);
  await commitNativeLoggedWindow({surface:{nodes:f.nodes},append:(t,d,o)=>f.append(t,d,o.surfaceOp)},p,{flush:async()=>true,validateAfter:()=>{}});
  assert.deepEqual(f.events.slice(0,copy.length),copy);
  assertNativeProtectedSurface(f.events,f.nodes,{visibleMessages:f.visible()});
  const view=twoTierContextView(f.visible(),f.events,{dialogueTurns:200,taskTurns:50});
  assert.equal(view.status,'shadow-candidate',`seed=${seed}: ${view.unresolved?.map(x=>x.reason)}`);
  for(const seq of recent){const e=f.events[seq],m=e.type==='user/message'?e.data:e.data.message;
   assert.ok(view.messages.some(x=>x.id===m.id),`seed=${seed} original id=${m.id} missing`);
  }
 }
});
