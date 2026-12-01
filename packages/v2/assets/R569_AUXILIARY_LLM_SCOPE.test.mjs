import test from 'node:test';
import assert from 'node:assert/strict';
import {installScopedNativeStream} from '../src/native-stream-bridge.mjs';

async function harness(){
 const events=[];let guarded=0,checked=0,providerCalls=0;
 const llm={listProviders:()=>[{id:'deepseek-account'}],resolveModelInfo:async(provider,id)=>({provider,id}),imageRequestPricing:()=>undefined};
 const ctx={get:key=>key==='llm'?llm:null,llm,on:(name,fn)=>events.push([name,fn])};
 const bridge=installScopedNativeStream(ctx,{provider:'deepseek-account',isManagedSession:id=>id==='fish',isNativeAgentRequest:r=>r.nativeAgentLoop===true,
  validateLogRequest:()=>{checked++},createVerified:delegate=>({adapter:{prepareCall:async(provider,model,signal)=>{
   guarded++;return {stream:request=>delegate.stream(request)};
  }},dispose(){}})});
 const listener=events.find(([name])=>name==='llm/stream')?.[1];assert.equal(typeof listener,'function');
 const send=async request=>{
  const initial=structuredClone(request);
  const result=[];let sent=0;
  const next=()=>{sent++;return (async function*(){yield {type:'finish',reason:{kind:'stop'}}})();};
  for await (const part of listener(request,next))result.push(part);
  assert.deepEqual(request,initial);
  return {result,sent};
 };
 return {send,bridge,get guarded(){return guarded},get checked(){return checked}};
}

test('plugin auxiliary LLM request tagged with fish Session id never enters V1 guard or R6, despite other model route',async()=>{
 const h=await harness();
 const sent=await h.send({sessionId:'fish',provider:'third-party',model:'plugin-model',purpose:'tool',nativeAgentLoop:false,messages:[]});
 assert.equal(sent.sent,1);assert.equal(h.guarded,0);assert.equal(h.checked,0);
 h.bridge.dispose();
});

test('official fish AgentLoop request is checked, dispatched exactly once and not rewritten',async()=>{
 const h=await harness();
 const sent=await h.send({sessionId:'fish',provider:'deepseek-account',model:'deepseek-flash',nativeAgentLoop:true,messages:[],tools:[]});
 assert.equal(sent.sent,1);assert.equal(h.guarded,1);assert.equal(h.checked,1);
 h.bridge.dispose();
});

test('other sessions never enter V1 guard; fish native route still cannot be silently changed',async()=>{
 const h=await harness();
 const other=await h.send({sessionId:'other',provider:'different',model:'different',nativeAgentLoop:true,messages:[]});
 assert.equal(other.sent,1);assert.equal(h.guarded,0);
 await assert.rejects(async()=>{
  await h.send({sessionId:'fish',provider:'different',model:'different',nativeAgentLoop:true,messages:[]});
 },/V1_NATIVE_TARGET_ROUTE_UNAVAILABLE/);
 h.bridge.dispose();
});
