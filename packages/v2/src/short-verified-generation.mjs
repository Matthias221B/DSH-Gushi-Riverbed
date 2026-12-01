import crypto from 'node:crypto';
import {isDeepStrictEqual} from 'node:util';
import {twoTierContextView} from './two-tier-context.mjs';
import {createNativeCheckpointPolicy,NATIVE_CHECKPOINT_POLICY} from './native-checkpoints.mjs';
import {extendSourceCheckpoint} from './evidence-search.mjs';
import {completedNativeExchangeCount} from './native-turn-facts.mjs';

// Narrow all-history lane for 0..200 completed turns. No fabricated long
// generation recipe; raw events remain the only body store. The same native
// source index, public Session replay and tool projection as the full V1 lane.
export const SHORT_SCOPE='v1-short-native-source-proof-v1';
const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const die=code=>{throw Object.assign(new Error(code),{code});};
const canonical=p=>p==='fish-memory-v1-protected'?'deepseek-account':p;
const shape=q=>({config:{provider:canonical(q.provider),model:q.model,maxTokens:q.maxTokens??null,reasoningEffort:q.reasoningEffort??null},tools:q.tools??[],messages:q.messages.map(m=>({role:m.role,content:m.content,replay:m.source?.replayState??null,model:m.source?.model??null}))});
const completed=completedNativeExchangeCount;
function point(source,cut){
 const index=source.index,tip=index.checkpoint();
 const p=cut<tip.events?index.checkpointAt(cut):extendSourceCheckpoint(tip,source.events.slice(tip.events,cut+1));
 if(p?.events!==cut+1||typeof p.digest!=='string')die('V1_SHORT_SOURCE_PREFIX_UNVERIFIABLE');
 return p;
}
function capacity(cap,request){
 if(cap?.version!==1||canonical(cap.model?.provider)!==canonical(request.provider)||cap.model?.id!==request.model||
   !['threshold','contextWindow','reservedOutput','headroomTokens'].every(k=>Number.isSafeInteger(cap[k])&&cap[k]>0)||
   cap.threshold>727040||cap.reservedOutput<256000||cap.headroomTokens<65536||
   cap.threshold>cap.contextWindow-cap.reservedOutput-cap.headroomTokens||
   request.maxTokens!=null&&(!Number.isSafeInteger(request.maxTokens)||request.maxTokens<1||cap.reservedOutput<request.maxTokens))
   die('V1_SHORT_MODEL_CAPACITY_UNVERIFIED');
 return cap;
}
function sourceReplay({source,Session,appendPluginRecord,projectToolUpdates,events,mode,config}){
 const replayHeader=source.header?.isSeeded?{...source.header,isSeeded:false}:source.header,replay=typeof Session.create==='function'?Session.create(source.sessionId,undefined,replayHeader):new Session(source.sessionId,undefined,replayHeader);
 for(const e of events){
  if(e.ignorable===true){
   if(typeof appendPluginRecord!=='function')die('V1_SHORT_PLUGIN_RECORD_REPLAY_UNAVAILABLE');
   appendPluginRecord(replay,e.type,e.data);
  }else replay.append(e.type,e.data,{surfaceOp:e.surfaceOp,...e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{}});
 }
 const head=replay.requestHeader();
 if(!head||!['addition-only','in-history',null].includes(mode))die('V1_SHORT_NATIVE_REQUEST_HEADER_UNAVAILABLE');
 const h=events.findLast(e=>e.type==='request/header');
 if(!h||head.tools!==undefined&&!Array.isArray(head.tools)||!h.data?.header?.config)die('V1_SHORT_HEADER_EVENT_UNVERIFIED');
 const projected=projectToolUpdates(replay.deriveMessages(),head.tools,mode??undefined,replay.toolHistory());
 if(!Array.isArray(projected?.messages)||projected.tools!==undefined&&!Array.isArray(projected.tools))die('V1_SHORT_NATIVE_PROJECTION_UNAVAILABLE');
 return {h,request:{...head.config,...config,sessionId:source.sessionId,messages:projected.messages,tools:projected.tools??[]}};
}
function viewFor(request,source,events,Session,nativeLogged=false,appendPluginRecord){
 const cut=events.at(-1)?.seq,turns=completed(events);
 if(!Number.isSafeInteger(cut)||turns>200)die('V1_SHORT_HISTORY_BOUNDARY_INVALID');
 const view=twoTierContextView(request.messages,events,{dialogueTurns:200,taskTurns:50,throughSeq:cut});
 if(view.status!=='shadow-candidate')die('V1_SHORT_SOURCE_STRUCTURE_INVALID:'+view.unresolved?.[0]?.reason);
 const origins=new Map();for(const e of events){const m=e.type==='user/message'?e.data:e.data?.message;if(m?.id&&!origins.has(m.id))origins.set(m.id,e.seq);}
 const prefixAt=seq=>point({...source,events},seq);
 const check=createNativeCheckpointPolicy({Session,appendPluginRecord,sourceHeader:source.header,prefixAt,originOf:id=>origins.get(id)});
 try{
  const extended=nativeLogged?view:check.project(view,request.messages,events),native=check.snapshot(events);
  if(extended.status!=='shadow-candidate')die('V1_SHORT_NATIVE_CHECKPOINT_UNRESOLVED');
  return {messages:nativeLogged?request.messages:extended.messages,native,turns,requiredMessages:extended.messages};
 }finally{check.close();}
}
function assertSource(source,id){
 if(source?.sessionId!==id||source?.verified!==true||source.header?.id!==id||!Array.isArray(source.events)||!source.events.length||
    typeof source.index?.checkpoint!=='function'||typeof source.index?.checkpointAt!=='function'||
    source.events.some((e,i)=>e.seq!==i))die('V1_SHORT_SOURCE_UNVERIFIED');
}
function currentRequest(request,source,{Session,appendPluginRecord,projectToolUpdates,modelCapacity,measure,bound}){
 if(request.messages.some(m=>m.source?.kind==='v05-derived-historical-digest'))die('V1_SHORT_UNSUPPORTED_DERIVED_HISTORY');
 const cap=capacity(modelCapacity(request,bound),request),events=source.events,cut=events.at(-1).seq;
 const mode=bound?.model?.toolUpdate??null;
 const native=sourceReplay({source,Session,appendPluginRecord,projectToolUpdates,events,mode,config:shape(request).config});
 if(!isDeepStrictEqual(native.request.tools,request.tools??[]))die('V1_SHORT_TOOLS_NOT_FROM_NATIVE_SOURCE');
 const sourceConfig=shape({...request,...native.h.data.header.config}).config;
 if(hash(sourceConfig)!==hash(shape(request).config))die('V1_SHORT_CONFIG_NOT_FROM_NATIVE_HEADER');
 const selection=viewFor(request,source,events,Session,bound?.nativeLogged===true,appendPluginRecord);
 // If an existing request explicitly includes original words or signed
 // reasoning, the native view must not silently change or remove them.
 const ids=new Map(selection.messages.map(m=>[m.id,m]));
 for(const m of request.messages){if(!ids.has(m.id))continue;const chosen=ids.get(m.id);
   const words=x=>x.content.filter(b=>b.type==='text'||b.type==='reasoning');
   if((m.role==='user'||m.role==='assistant')&&!isDeepStrictEqual(words(m),words(chosen)))die('V1_SHORT_ORIGINAL_WORDS_CHANGED');
 }
 const selected={...request,messages:selection.messages},tokens=measure(selected,bound);
 if(!Number.isSafeInteger(tokens)||tokens<0||tokens>=Math.min(680000,cap.threshold))die('V1_SHORT_WARNING_CAPACITY_BLOCKED');
 const checkpoint=point(source,cut),h=native.h;
 const toolProof={version:1,projectionMode:mode,headerSeq:h.seq,headerHash:hash(h.data.header),cut,prefixHash:checkpoint.digest,toolsHash:hash(selected.tools??[])};
 return {request:selected,capacity:cap,cut,checkpoint,completed:selection.turns,toolProof, nativeCheckpoints:selection.native,
   sourceHeaderHash:hash(source.header),bodyHash:hash(shape(selected)),config:shape(request).config};
}
export function isVerifiedShortReceipt(record){return record?.schemaVersion===1&&record.scope===SHORT_SCOPE;}
export function validateShortReceipt(receipt,source,{Session,appendPluginRecord,projectToolUpdates,nativeLogged=false}){
 assertSource(source,source?.sessionId);
 const fields=Object.keys(receipt??{}).sort().join('|'),expected=['schemaVersion','scope','sessionHash','active','sourceHeaderHash','completed','config','toolProof','nativeCheckpoints','controlledEnrollment','committed'];
 if(fields!==expected.slice().sort().join('|')&&fields!==[...expected,'previousShortHash'].sort().join('|'))die('V1_SHORT_RECEIPT_SCHEMA_INVALID');
 if(receipt.previousShortHash!==undefined&&!/^[a-f0-9]{64}$/.test(receipt.previousShortHash))die('V1_SHORT_PRIOR_RECEIPT_HASH_INVALID');
 if(!isVerifiedShortReceipt(receipt)||receipt.active!==true||receipt.sessionHash!==hash(source.sessionId)||
  receipt.sourceHeaderHash!==hash(source.header)||receipt.controlledEnrollment?.contractHash===undefined||
  receipt.controlledEnrollment?.nonceHash===undefined||!Number.isSafeInteger(receipt.committed?.cut)||
  receipt.committed.cut<0||receipt.committed.cut>=source.events.length||!Number.isSafeInteger(receipt.completed)||
  receipt.completed>200||receipt.completed<0)die('V1_SHORT_RECEIPT_IDENTITY_INVALID');
 const events=source.events.slice(0,receipt.committed.cut+1),scoped={...source,events};
 const exact=point(scoped,receipt.committed.cut);
 if(!isDeepStrictEqual(exact,receipt.committed.checkpoint)||completed(events)!==receipt.completed)die('V1_SHORT_RECEIPT_PREFIX_CHANGED');
 if(!isDeepStrictEqual(receipt.committed.toolsProof,receipt.toolProof)||receipt.toolProof.cut!==receipt.committed.cut||
    receipt.toolProof.prefixHash!==exact.digest)die('V1_SHORT_TOOL_PROOF_CHANGED');
 const native=sourceReplay({source:scoped,Session,appendPluginRecord,projectToolUpdates,events,mode:receipt.toolProof.projectionMode,config:receipt.config});
 const fromHeader=shape({...native.request,...native.h.data.header.config}).config;
 if(hash(fromHeader)!==hash(receipt.config))die('V1_SHORT_RESTORED_REQUEST_CONFIG_CHANGED');
 if(hash(native.h.data.header)!==receipt.toolProof.headerHash||native.h.seq!==receipt.toolProof.headerSeq||
    hash(native.request.tools)!==receipt.toolProof.toolsHash)die('V1_SHORT_TOOL_SOURCE_CHANGED');
 const actual=viewFor(native.request,scoped,events,Session,nativeLogged,appendPluginRecord);
 const body={...native.request,messages:actual.messages};
 if(hash(shape(body))!==receipt.committed.bodyHash)die('V1_SHORT_COMMITTED_BODY_UNREPRODUCIBLE');
 if(!isDeepStrictEqual(actual.native,receipt.nativeCheckpoints))die('V1_SHORT_NATIVE_CHECKPOINT_CHANGED');
 // Capacity binding is preserved for audit, but newly prepared requests must
 // obtain a fresh native modelCapacity before dispatch.
 capacity(receipt.committed.capacity,body);
 return true;
}
export function prepareShort(request,source,adapters){
 assertSource(source,request.sessionId);
 const q=currentRequest(request,source,adapters);
 const receipt={schemaVersion:1,scope:SHORT_SCOPE,sessionHash:hash(request.sessionId),active:true,
   sourceHeaderHash:q.sourceHeaderHash,completed:q.completed,config:q.config,toolProof:q.toolProof,nativeCheckpoints:q.nativeCheckpoints,
   controlledEnrollment:null, // assigned ONLY after fresh R6 proof is checked by caller
   committed:{cut:q.cut,checkpoint:q.checkpoint,bodyHash:q.bodyHash,toolsProof:q.toolProof,capacity:q.capacity}};
 return {request:q.request,receipt,commit(){},abort(){}};
}
