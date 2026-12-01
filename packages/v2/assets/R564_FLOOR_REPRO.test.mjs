import test from 'node:test';
import assert from 'node:assert/strict';
import {planNativeLoggedWindow,assertNativeProtectedSurface} from '../src/native-logged-window.mjs';
import {twoTierContextView} from '../src/two-tier-context.mjs';
const block=t=>[{type:'text',text:t}];
const s={events:[],surface:[]};
function push(type,data,visible=false){const e={seq:s.events.length,type,data,...visible?{surfaceOp:'append'}:{}};s.events.push(e);if(visible)s.surface.push(e.seq);return e;}
for(let t=1;t<=200;t++){
 push('turn/start',{turn:t});push('user/message',{id:'u'+t,role:'user',source:{kind:'user'},content:block('U'+t)},true);
 push('assistant/message',{turn:t,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:block('A'+t)}},true);
 push('turn/end',{turn:t,reason:{kind:'completed'}});
}
push('turn/start',{turn:201});push('turn/end',{turn:201,reason:{kind:'blocked'}});
const view=()=>s.surface.map(seq=>{const e=s.events[seq];return e.type==='user/message'?e.data:e.data.message});
const plan=()=>planNativeLoggedWindow(s.events,s.surface,{firstOrdinal:1,visibleMessages:view(),markerForSegment:()=>({id:'floor',role:'user',source:{kind:'v1-history-floor'},content:block('F')})});
test('blocked turn must not push out first of 200 real completed replies',()=>{
 const p=plan(),discarded=new Set(p.operations.flatMap(op=>op.shadowedSeqs));
 assert.ok(!discarded.has(1),'first user message removed');
 assert.ok(!discarded.has(2),'first assistant message removed');
});
test('two-tier view must include 200 real exchanges despite blocked turn',()=>{
 const v=twoTierContextView(view(),s.events,{dialogueTurns:200,taskTurns:50,throughSeq:s.events.at(-1).seq});
 assert.equal(v.status,'shadow-candidate');
 assert.ok(v.messages.some(m=>m.id==='u1'),'first human original omitted');
 assert.ok(v.messages.some(m=>m.id==='a1'),'first assistant original omitted');
});
