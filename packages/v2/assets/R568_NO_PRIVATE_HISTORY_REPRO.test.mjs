import test from 'node:test';
import assert from 'node:assert/strict';
import {twoTierContextView} from '../src/two-tier-context.mjs';

function buildFixture({before=8,after=200,failed=8}={}) {
  const events=[];let seq=0,turn=0;
  const push=(type,data,surfaceOp)=>{
    const event={seq:seq++,type,data,...surfaceOp?{surfaceOp}:{}};
    events.push(event);return event;
  };
  const utter=(kind,id,t)=>({id,role:kind==='human'?'user':'assistant',source:kind==='human'?{kind:'user'}:{kind:'model',provider:'mock',model:'mock'},content:kind==='human'?[{type:'text',text:'u'}]:[{type:'reasoning',text:'reason'}, {type:'text',text:'response'}]});
  function round({good}) {
    turn++;push('turn/start',{turn});
    if(good){push('user/message',utter('human','u'+turn,turn),'append');push('assistant/message',{turn,step:1,message:utter('bot','a'+turn,turn)},'append');}
    push('turn/end',{turn,reason:{kind:good?'completed':'error'}});
  }
  for(let i=0;i<before;i++)round({good:true});
  const digestThrough=before;
  for(let i=0;i<after;i++)round({good:true});
  for(let i=0;i<failed;i++)round({good:false});
  const messages=events.filter(e=>e.surfaceOp==='append' && e.data?.message?.role || e.surfaceOp==='append' && e.data?.role)
    .filter(e=>e.data.turn>=before+1||e.type==='user/message'&&Number(e.data.id.slice(1))>before)
    .map(e=>e.type==='user/message'?e.data:e.data.message);
  return {events,messages,digestThrough};
}

test('approved digest covers old real turns; failed completed turns do not demand those originals again',()=>{
 const f=buildFixture(),n=f.events.filter(e=>e.type==='turn/end').length-f.digestThrough;
 assert.equal(n,208);
 const result=twoTierContextView(f.messages,f.events,{dialogueTurns:n,taskTurns:50,throughSeq:f.events.at(-1).seq});
 assert.equal(result.status,'shadow-candidate');
 const visible=new Set(f.messages.map(m=>m.id));
 assert.ok(result.messages.every(m=>visible.has(m.id)));
 assert.equal(result.retainedCompletedTurns[0],f.digestThrough+1);
 assert.equal(result.retainedCompletedTurns.length,208);
 assert.equal(result.messages.some(m=>m.id==='a1'),false);
});

test('more than 200 real unsummarized turns remain included when requested',()=>{
 const f=buildFixture({before:8,after:220,failed:0}),n=220;
 const result=twoTierContextView(f.messages,f.events,{dialogueTurns:n,taskTurns:50,throughSeq:f.events.at(-1).seq});
 assert.equal(result.status,'shadow-candidate');
 const visible=new Set(f.messages.map(m=>m.id));
 assert.equal(result.retainedCompletedTurns.length,220);
 assert.ok(result.messages.every(m=>visible.has(m.id)));
 assert.ok(result.messages.some(m=>m.id==='a9'));
 assert.equal(result.messages.some(m=>m.id==='a8'),false);
});

test('native 200+50 baseline retains the 200 latest assistant-completed exchanges',()=>{
 const f=buildFixture({before:8,after:200,failed:8});
 const result=twoTierContextView(f.messages,f.events,{dialogueTurns:200,taskTurns:50,throughSeq:f.events.at(-1).seq});
 assert.equal(result.status,'shadow-candidate');
 const visible=new Set(f.messages.map(m=>m.id));
 assert.ok(result.messages.every(m=>visible.has(m.id)));
 assert.equal(result.retainedCompletedTurns.filter(t=>t>8&&t<=208).length,200);
});
