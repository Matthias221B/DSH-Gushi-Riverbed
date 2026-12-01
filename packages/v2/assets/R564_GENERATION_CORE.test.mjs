import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {createGenerations} from '../src/generation-core.mjs';
import {twoTierContextView} from '../src/two-tier-context.mjs';
const sha=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const blocks=t=>[{type:'text',text:t}];
function makeSource(){const events=[],messages=[];function append(type,data){const e={seq:events.length,type,data};events.push(e);if(type==='user/message')messages.push(e.data);if(type==='assistant/message')messages.push(e.data.message)}function turn(t,kind='completed'){append('turn/start',{turn:t});if(kind==='completed'){append('user/message',{id:'u'+t,role:'user',source:{kind:'user'},content:blocks('U'+t)});append('assistant/message',{turn:t,message:{id:'a'+t,role:'assistant',source:{kind:'model'},content:blocks('A'+t)}});}append('turn/end',{turn:t,reason:{kind}})}return{events,messages,turn};}
function engine(src){const origins=new Map();for(const e of src.events){const m=e.type==='user/message'?e.data:e.data?.message;if(m?.id)origins.set(m.id,e.seq);}return createGenerations({project:twoTierContextView,measure:q=>q.messages.length*20+100,encode:q=>({provider:q.provider,model:q.model,messages:q.messages.map(m=>({id:m.id,content:m.content}))}),verify(q){assert.ok(q.messages.length);},originOf:id=>{const event=src.events.find(e=>e.type==='user/message'&&e.data.id===id||e.type==='assistant/message'&&e.data.message.id===id);return event?.seq??origins.get(id)},prefixHash:cut=>sha(src.events.slice(0,cut+1)),warning:680000,hardLimit:727040,extraMode:'minimum'});}
function opts(src,structuralChanged=false){const completed=src.events.filter(e=>e.type==='turn/end').map(e=>e.data.turn);return {completed:completed.length,completedIds:completed,structuralChanged,historyConfigHash:'history-config',toolDefinitionsHash:sha([]),capacity:{version:1,contextWindow:1048576,reservedOutput:256000,headroomTokens:65536,threshold:727040,model:{provider:'deepseek-account',id:'deepseek-flash'}}};}
function req(src){return {sessionId:'fish',provider:'deepseek-account',model:'deepseek-flash',messages:src.messages,tools:[]};}
test('generation core first, frozen append, next generation: 200 original exchanges never lost',()=>{
 const s=makeSource();for(let t=1;t<=205;t++)s.turn(t);const core=engine(s);
 const first=core.preview(req(s),s.events,opts(s));assert.equal(first.facts.newGeneration,true);assert.equal(first.facts.selectedTurns,200);assert.ok(first.request.messages.some(m=>m.id==='a6'));assert.ok(!first.request.messages.some(m=>m.id==='a5'));first.commit();
 for(let t=206;t<=210;t++)s.turn(t);
 const same=core.preview(req(s),s.events,opts(s));assert.equal(same.facts.newGeneration,false);assert.ok(same.request.messages.some(m=>m.id==='a210'));same.commit();
 const next=core.preview(req(s),s.events,opts(s,true));assert.equal(next.facts.newGeneration,true);assert.ok(next.request.messages.some(m=>m.id==='a11'));assert.ok(!next.request.messages.some(m=>m.id==='a10'));next.commit();
});
test('generation core accepts 200 genuine replies plus one blocked without losing oldest original',()=>{
 const s=makeSource();for(let t=1;t<=200;t++)s.turn(t);s.turn(201,'blocked');const core=engine(s);
 const first=core.preview(req(s),s.events,opts(s));assert.equal(first.facts.selectedTurns,200);
 assert.ok(first.request.messages.some(m=>m.id==='u1'));assert.ok(first.request.messages.some(m=>m.id==='a1'));first.abort();
});

test('generation recipe cold restore reproduces frozen base then appends new turns',()=>{
 const s=makeSource();for(let t=1;t<=205;t++)s.turn(t);
 const baseEvents=structuredClone(s.events),baseRequest=structuredClone(req(s));
 const c=engine(s),a=c.preview(baseRequest,baseEvents,opts(s));a.commit();
 const cold=engine(s);cold.restore(a.recipe,baseRequest,baseEvents);
 for(let t=206;t<=210;t++)s.turn(t);
 const next=cold.preview(req(s),s.events,opts(s));
 assert.equal(next.facts.newGeneration,false);assert.ok(next.request.messages.some(m=>m.id==='a210'));next.commit();
});
