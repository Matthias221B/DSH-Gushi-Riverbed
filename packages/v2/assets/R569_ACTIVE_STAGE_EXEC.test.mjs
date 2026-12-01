import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import {createModelTokenMeter} from '../src/model-token-meter.mjs';
import {createAppendOnlySourceProof} from '../src/append-only-source-proof.mjs';

const text=t=>({type:'text',text:t});
const image=i=>({type:'image',attachment:{attachmentId:`sha256:${String(i).padStart(64,'0')}`,width:1280,height:960,bytes:19200,mediaType:'image/png',name:'photo_'+i+'.png'}});
const file=i=>({type:'file',attachment:{attachmentId:`sha256:${String(i).padStart(64,'1')}`,name:`file_${i}.txt`,bytes:100,mediaType:'text/plain'}});
const source=fs.readFileSync(new URL('../src/shared-desktop.mjs',import.meta.url),'utf8');
const compiled=source.replace(/^import .+;\s*$/gm,'').replace(/^export /gm,'')+'\nreturn {apply};';
const fixtureRoot=fs.mkdtempSync(path.join(os.tmpdir(),'r575-stage-fixture-'));
test.after(()=>fs.rmSync(fixtureRoot,{recursive:true,force:true}));
const deps={
 crypto,fs,path,
 Session:class {},appendPluginRecord:()=>{},publishV1Owner:()=>()=>{},
 Llm:{isAgentLoopRequest:()=>true,createUserMessage:o=>({role:'user',id:crypto.randomUUID(),...o})},
 resolveDshHome:()=>fixtureRoot,isVolatile:()=>false,
 createEvidenceSearch:({events})=>({coverage:()=>({events:events.length})}),
 resolveSessionSource:async(_ctx,id)=>({source:{header:{id},events:Array.from({length:202},(_,seq)=>({type:'turn/end',seq,data:{turn:seq+1,reason:{kind:'completed'}}})),receipt:{fileSha256:'source'}},metadata:{presetId:'standard',provider:'deepseek-account'}}),
 admissionForEnrollment:()=>({stamp:{contractHash:'c',nonceHash:'n'},assert(){},fresh:false}),
 consumeControlledV05Adoption:()=>{},restoreCommittedApprovedSupply:()=>()=>null,
 consumeControlledPersonalFlow:()=>{},createPersonalFlowRuntime:()=>{},
 shadowEnrollmentState:()=>({load:()=>({phase:'ACTIVE'})}),
 shadowGenerationState:()=>({load:()=>({active:true,recipe:{generation:1},approvedSupply:{rows:[]}})}),
 createModelTokenMeter,createAppendOnlySourceProof,
 installScopedNativeStream:()=>({guard:{control:{status:{enabled:true}}},dispose(){}}),
 planNativeLoggedWindow:()=>{},commitNativeLoggedWindow:()=>{},
 assertNativeProtectedSurface:()=>{},preflightNativeGenerationSource:()=>{},
 toHistoryMessage:()=>{},v1SessionHash:s=>s,
 createSharedVerifiedGeneration:()=>{},completedNativeExchangeCount:()=>201,
 consumeDesktopPendingResume:()=>{},
};
const apply=new Function(...Object.keys(deps),compiled)(...Object.values(deps)).apply;

async function setup(){
 const hooks=new Map();const history=[{id:'u1',role:'user',source:{kind:'user'},content:[text('旧照片'),...Array.from({length:33},(_,i)=>image(i+1))]},
  {id:'a1',role:'assistant',source:{kind:'model',provider:'deepseek-account',model:'deepseek-flash'},content:[text('以前聊过')]},
  {id:'u2',role:'user',source:{kind:'user'},content:[text('这是新文件'),file(1)]}];
 let currentTools=[];let calls=0;let nativePricingCalls=0;let readonlyFileCalls=0;
 const events=Array.from({length:202},(_,seq)=>({type:'turn/end',seq,data:{turn:seq+1,reason:{kind:'completed'}}}));
 const live={id:'fish',surface:{nodes:[]},snapshotEvents:()=>events,deriveMessages:()=>history,requestHeader:()=>({config:{provider:'deepseek-account',model:'deepseek-flash'},tools:currentTools})};
 const agent={session:live,ctx:{}};
 const pricing={priceImages:items=>items.map(()=>({visualTokens:600,text:'native image request handle'}))};
 const reg={composedPreset:()=> 'standard',serviceFor:(_agent,type)=>type==='compaction'?{
  v1AllSessions:true,v1ProtectionIdentity:'protection',assertProtected:()=> 'protection',
 }: {v1AllSessions:true,protectsSession:()=>true}};
 const ctx={llm:{listProviders:()=>[{id:'deepseek-account'}],imageRequestPricing:()=>{nativePricingCalls++;return pricing;},fileRequestText:r=>{readonlyFileCalls++;return `/read-only/${r.name}`;}},
  sessions:{get:id=>id==='fish'?live:null,flush:async()=>true},agents:{get:id=>id==='fish'?agent:null},
  on(name,fn){if(!hooks.has(name))hooks.set(name,[]);hooks.get(name).push(fn)},
  effect:()=>{},get:name=>name==='agentPresets'?reg:name==='profileContext'?{dir:fixtureRoot}:null,
  provide:()=>{},
 };
 await apply(ctx,{sessions:[{id:'fish',preset:'standard',reviewedHistory:true}]});
 const step=hooks.get('agent/pre-step')?.[0];assert.equal(typeof step,'function');
 return {ctx,history,agent,hooks,pricing,step,setTools:ts=>currentTools=ts,
  get nativePricingCalls(){return nativePricingCalls},get readonlyFileCalls(){return readonlyFileCalls}};
}

test('real ACTIVE pre-step executes second text turn with retained images and a file, no Session writes',async()=>{
 const f=await setup();const original=structuredClone(f.history);let forward=0;
 const reply=await f.step({agent:f.agent,signal:new AbortController().signal},async()=>{forward++;return 'native-continue'});
 assert.equal(reply,'native-continue');assert.equal(forward,1);
 assert.ok(f.nativePricingCalls>0,'native image pricing must be read in ACTIVE pre-step');
 assert.ok(f.readonlyFileCalls>0,'native file reference must be accounted for');
 assert.deepEqual(f.history,original,'V1 must not rewrite attachments or messages');
});

test('existing tools and dynamically installed tool definitions pass ACTIVE pre-step unchanged across turns',async()=>{
 const f=await setup();
 const tools=[{name:'query',description:'Query',parameters:{type:'object'}}];
 const original=structuredClone(f.history);
 for(let i=0;i<8;i++){
  if(i===4)tools.push({name:'new_plugin_tool',description:'Added after plugin installation',parameters:{type:'object',properties:{path:{type:'string'}}}});
  f.setTools(tools);
  const result=await f.step({agent:f.agent,signal:new AbortController().signal},async()=>`turn-${i}`);
  assert.equal(result,`turn-${i}`);
 }
 assert.equal(tools.length,2);
 assert.deepEqual(f.history,original);
});

test('non-target pre-step and other-session LLM route are bypassed before using V1 target services',async()=>{
 const f=await setup();let stepCalls=0;
 const result=await f.step({agent:{session:{id:'other'}},signal:new AbortController().signal},async()=>{stepCalls++;return 1});
 assert.equal(result,1);assert.equal(stepCalls,1);
 const streamHooks=f.hooks.get('llm/stream');assert.ok(streamHooks.length>0);
 for(const hook of streamHooks){assert.equal(await hook({sessionId:'other',provider:'unrelated-provider',model:'other'},async()=>5),5)}
 assert.equal(f.nativePricingCalls,0);
});
