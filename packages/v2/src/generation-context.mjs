import {consumeOneTimeHistoryRevision} from './one-time-history-revision.mjs';
import {createEvidenceSearch} from './evidence-search.mjs';
import {completedNativeExchangeCount} from './native-turn-facts.mjs';
import crypto from 'node:crypto';import {isDeepStrictEqual} from 'node:util';
import {createGenerations} from './generation-core.mjs';import {twoTierContextView} from './two-tier-context.mjs';import {extendSourceCheckpoint} from './evidence-search.mjs';
import {createNativeCheckpointPolicy,NATIVE_CHECKPOINT_POLICY} from './native-checkpoints.mjs';
import {verifyFrozenDigest,attachHistoryDigest,toHistoryMessage} from './v05-frozen-digest.mjs';
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'),canonical=p=>p==='fish-memory-v1-protected'?'deepseek-account':p,scope='v1-public-request-generation-v2-tools';
const word=b=>b.type==='text'||b.type==='reasoning';
const words=m=>m.content.flatMap((b,i)=>word(b)?[{type:b.type,text:b.text,replay:m.source?.replayState?.blocks?.[i]??null}]:[]);
// Hash public request data, not private adapter state or the server's template.
const shape=q=>({config:{provider:canonical(q.provider),model:q.model,maxTokens:q.maxTokens??null,reasoningEffort:q.reasoningEffort??null},tools:q.tools??[],messages:q.messages.map(m=>({role:m.role,content:m.content,replay:m.source?.replayState??null,model:m.source?.model??null}))});
const capacityFor=(budget,request)=>{
 const c=budget.capacity??{version:1,threshold:budget.threshold,contextWindow:budget.contextWindow,reservedOutput:budget.reservedOutput,headroomTokens:65536,model:{provider:request.provider,id:request.model}};
 if(c.version!==1||canonical(c.model?.provider)!==canonical(request.provider)||c.model?.id!==request.model||request.maxTokens!=null&&(!Number.isSafeInteger(request.maxTokens)||request.maxTokens<1||c.reservedOutput<Math.max(256000,request.maxTokens)))throw new Error('generation prepared-model capacity binding conflict');
 return {version:1,threshold:c.threshold,contextWindow:c.contextWindow,reservedOutput:c.reservedOutput,headroomTokens:c.headroomTokens,model:{provider:canonical(c.model.provider),id:c.model.id}};
};

// Only a small recipe is durable. The original Session log is the sole body
// source. Every pending selection is committed after a successful SDK finish.
export function createGenerationContext({sessionId,sourceHeader,index,Session,appendPluginRecord,projectToolUpdates,stateStore,extraMode='continuous',warningTokens=582860,preserveNativeCheckpoints=false,flush=async()=>{},onGenerationCommitted=()=>{},approvedSupply=null,personalFlow=null,historyDigestProvider=null,allowResearchHistoryDigest=false,requireReviewedHistoryDigest=false,nativeLogged=false,oneTimeRevision=null}){
 if(![582860,680000].includes(warningTokens)||typeof preserveNativeCheckpoints!=='boolean'||(warningTokens!==582860||preserveNativeCheckpoints)&&extraMode!=='minimum')throw new Error('unsupported generation policy configuration');
 if(sourceHeader?.id!==sessionId||typeof Session!=='function'||typeof projectToolUpdates!=='function'||typeof index?.checkpointAt!=='function')throw new Error('generation public source dependencies missing');
 if(historyDigestProvider!==null&&typeof historyDigestProvider!=='function')throw new Error('V05_PROVIDER_INVALID');
 if(historyDigestProvider&&!allowResearchHistoryDigest)throw new Error('V05_REQUIRES_EXPLICIT_RESEARCH_OPT_IN');
 if(requireReviewedHistoryDigest&&!allowResearchHistoryDigest)throw new Error('V05_UNIFIED_HISTORICAL_DIGEST_PROVIDER_REQUIRED'); // Cold recovery never needs a fresh adoption permit/provider.
 let revisionProof=null;
 let frame,core,loaded=false,record=null,active=null,epoch=0,forceNew=false,failure=null,lastFacts=null,closed=false;
 const pending=new WeakMap(),store=typeof stateStore==='function'?stateStore():stateStore;
 const prefixAt=(seq,events)=>{const point=index.checkpoint();return seq<point.events?index.checkpointAt(seq):extendSourceCheckpoint(point,events.slice(point.events,seq+1));};
 const sessionHash=digest(sessionId);
 const nativeCheckpoints=preserveNativeCheckpoints?createNativeCheckpointPolicy({Session,appendPluginRecord,sourceHeader,prefixAt,originOf:id=>frame.origins.get(id)}):null;
 const project=(messages,events,options)=>{
  const view=twoTierContextView(messages,events,options),native=nativeCheckpoints?nativeCheckpoints.project(view,messages,events):view;
  if(!nativeLogged)return attachHistoryDigest(native,frame?.activeHistoryDigest);
  if(native.status!=='shadow-candidate')return native;
  // Model history must come from DSH's actual immutable Session Surface.
  // Never synthesize a replacement request after AgentLoop has frozen it.
  const digest=frame?.activeHistoryDigest;
  if(digest){
   const expected=toHistoryMessage(digest),present=messages.filter(m=>m.source?.kind===expected.source.kind);
   if(present.length!==1||!isDeepStrictEqual(present[0],expected))throw new Error('V05_NATIVE_LOGGED_DIGEST_MISSING_OR_CHANGED');
  }else if(messages.some(m=>m.source?.kind==='v05-derived-historical-digest')){
   // The initial probe runs BEFORE choosing the next generation digest.
   // It may read an already log-published digest only when that exact body
   // came from the R6-bound approved supply (or an existing frozen receipt).
   // An arbitrary model-visible user message is never an approval proof.
   const present=messages.filter(m=>m.source?.kind==='v05-derived-historical-digest');
   const supply=typeof approvedSupply==='function'?approvedSupply():approvedSupply;
   const approved=supply?.rows?.some(row=>{
     try{return isDeepStrictEqual(toHistoryMessage(row.digest),present[0]);}
     catch{return false;}
   });
   if(present.length!==1||(!approved&&(!record?.historyDigest||
       !isDeepStrictEqual(toHistoryMessage(record.historyDigest),present[0]))))
    throw new Error('V05_NATIVE_LOGGED_UNAPPROVED_DIGEST');
  }
  return {...native,messages,requiredNativeMessages:native.messages,sourceMode:'native-session-surface-with-protected-source-proof'};
 };
 function at(events,config,proof=frame?.restoreToolsProofs?.get(events.at(-1)?.seq)){
  const replayHeader=sourceHeader?.isSeeded?{...sourceHeader,isSeeded:false}:sourceHeader,replay=typeof Session.create==='function'?Session.create(sessionId,undefined,replayHeader):new Session(sessionId,undefined,replayHeader);for(const e of events){if(e.ignorable===true){if(typeof appendPluginRecord!=='function')throw new Error('GENERATION_PLUGIN_RECORD_REPLAY_UNAVAILABLE');appendPluginRecord(replay,e.type,e.data);}else replay.append(e.type,e.data,{surfaceOp:e.surfaceOp,...e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{}});}
  const header=replay.requestHeader();if(!header)throw new Error('generation base header unavailable');const mode=proof?proof.projectionMode:(frame?.toolUpdateMode??null);
  if(![null,'addition-only','in-history'].includes(mode))throw new Error('GENERATION_TOOL_PROJECTION_MODE_UNSUPPORTED');
  // AgentLoop freezes the native Surface before the adapter projects tool
  // updates. Restore and validate the receipt at that same request boundary.
  const messages=replay.deriveMessages();
  const projection=nativeLogged?{messages,tools:header.tools}:projectToolUpdates(messages,header.tools,mode??undefined,replay.toolHistory());
  if(proof)validateToolProof(proof,events,projection.tools);
  return {...header.config,...config,sessionId,messages:projection.messages,tools:projection.tools};
 }
 function validateToolProof(proof,events,tools){
  const h=events.findLast(e=>e.type==='request/header');
  if(proof?.version!==1||!h||proof.headerSeq!==h.seq||proof.headerHash!==digest(h.data.header)||proof.cut!==events.at(-1)?.seq||proof.prefixHash!==prefixAt(proof.cut,events).digest||proof.toolsHash!==digest(tools??[]))throw new Error('GENERATION_TOOL_DECLARATION_SOURCE_CONFLICT');
 }
 function captureToolProof(request,events){
  const h=events.findLast(e=>e.type==='request/header'),mode=frame.toolUpdateMode??null;
  if(!h||![null,'addition-only','in-history'].includes(mode))throw new Error('GENERATION_TOOL_DECLARATION_SOURCE_UNAVAILABLE');
  const config={...h.data.header.config};if(digest(shape({...request,...config}).config)!==digest(shape(request).config))throw new Error('GENERATION_REQUEST_CONFIG_SOURCE_CONFLICT');
  // The common no-update route needs no full replay. Advanced public update
  // modes are verified by the actual Session tool-history fold, never guessed.
  const expected=nativeLogged?h.data.header.tools:mode===null?projectToolUpdates([],h.data.header.tools,undefined).tools:at(events,undefined,null).tools;
  if(!isDeepStrictEqual(expected??[],request.tools??[]))throw new Error('GENERATION_CURRENT_TOOLS_SOURCE_CONFLICT');
  return {version:1,projectionMode:mode,headerSeq:h.seq,headerHash:digest(h.data.header),cut:events.at(-1).seq,prefixHash:prefixAt(events.at(-1).seq,events).digest,toolsHash:digest(request.tools??[])};
 }
 const historyIdentity=(q,mode)=>digest({config:shape(q).config,toolProjectionMode:mode??null});
 const messageFingerprint=messages=>digest(messages.map(m=>({id:m.id,role:m.role,content:m.content,replay:m.source?.replayState??null,model:m.source?.model??null})));
 function projectionSegments(candidate,events,toolsProof){
  if(candidate.facts.newGeneration)return [];
  if(!Array.isArray(record.projectionSegments))throw new Error('GENERATION_FROZEN_PROJECTION_PROOF_REQUIRED');
  const after=record.committed.cut,through=events.at(-1).seq,origin=m=>frame.origins.get(m.id),tail=q=>q.messages.filter(m=>origin(m)>after);
  if(messageFingerprint(tail(candidate.request))!==messageFingerprint(tail(frame.originalRequest)))throw new Error('GENERATION_APPEND_PROJECTION_CONFLICT');
  if(through===after)return structuredClone(record.projectionSegments);
  const list=structuredClone(record.projectionSegments),last=list.at(-1);
  let start=after;
  // Coalesce only when the CURRENT public projection reproduces every
  // previously frozen block in the merged range exactly. A hash of tool names
  // alone would not prove this (removal can rewrite old developer projection).
  if(last){const frozen=candidate.request.messages.filter(m=>origin(m)>last.afterSeq),current=frame.originalRequest.messages.filter(m=>origin(m)>last.afterSeq);if(messageFingerprint(frozen)===messageFingerprint(current)){start=last.afterSeq;list.pop();}}
  const messages=candidate.request.messages.filter(m=>origin(m)>start);
  list.push({version:1,afterSeq:start,throughSeq:through,toolsProof,tailHash:messageFingerprint(messages)});
  if(list.length>10000)throw new Error('GENERATION_PROJECTION_SEGMENT_LIMIT');
  return list;
 }
 const verify=(q,events,{firstOrdinal,completedIds,taskFirstOrdinal})=>{
  const completed=completedIds.length,n=completed-firstOrdinal,taskN=completed-taskFirstOrdinal,original=events===frame.events?frame.originalRequest:at(events),required=project(original.messages,events,{dialogueTurns:n,taskTurns:taskN,throughSeq:events.at(-1)?.seq});
  if(n<200||taskN<50||required.status!=='shadow-candidate'||q.sessionId!==sessionId)throw new Error('generation minimum/source structure unresolved');
  const selected=new Map(q.messages.map(m=>[m.id,m]));if(selected.size!==q.messages.length)throw new Error('generation duplicate message identity');
  // For a native-logged request, extra original tool history is permitted when
  // it fits in the real budget. Missing protected original blocks are not.
  for(const m of nativeLogged?required.requiredNativeMessages:required.messages){
   const actual=selected.get(m.id);if(!actual)throw new Error('generation protected source message missing');
   if(m.role==='tool'||m.source?.kind==='compact-checkpoint'||!nativeLogged&&m.content.some(b=>b.type==='tool-call')){if(!isDeepStrictEqual(actual,m))throw new Error('generation retained task or checkpoint message changed');}
   else if(m.role==='assistant'||m.role==='user'){
     // In logged mode the original assistant can retain MORE tool-call blocks
     // than the 50-turn minimum. Protected words/reasoning remain byte-exact.
     if(!isDeepStrictEqual(words(actual),words(m)))throw new Error('generation original words or reasoning changed');
   }
  }
  const calls=q.messages.flatMap(m=>m.content.filter(b=>b.type==='tool-call').map(b=>b.id)).sort(),results=q.messages.filter(m=>m.role==='tool').map(m=>m.toolCallId??m.source.callId).sort();if(!isDeepStrictEqual(calls,results))throw new Error('generation tool relationship invalid');
 };
 let validatingLegacyReceipt=false;
 const makeCore=(initialGeneration=0)=>createGenerations({initialGeneration,warning:warningTokens,supplementPolicy:preserveNativeCheckpoints?NATIVE_CHECKPOINT_POLICY:undefined,project,measure:q=>{const oldPrice=validatingLegacyReceipt;const p=(oldPrice?frame.measureLegacy:frame.measureConservative)(q).totalTokens,s=oldPrice?p:frame.measure?frame.measure(q).totalTokens:p;if(!Number.isSafeInteger(p)||p<0||!Number.isSafeInteger(s)||s<0)throw new Error('generation invalid effective measurement');return Math.max(p,s);},encode:shape,verify,originOf:id=>frame.origins.get(id),prefixHash:seq=>prefixAt(seq,frame.events).digest,extraMode});
 function load(){
  if(loaded)return;core=makeCore();const saved=store?.load();if(!saved){if(oneTimeRevision)throw new Error('V2_REVISION_PREVIOUS_RECEIPT_REQUIRED');loaded=true;return;}
  if(oneTimeRevision){
   const revision=consumeOneTimeHistoryRevision(oneTimeRevision,sessionId,frame.events,saved);
   const source=revision.archived;
   const previousIndex=createEvidenceSearch({events:source.events,sourceId:'dsh-native:'+sessionId,sourceSha256:source.receipt.fileSha256});
   const previousSession=Session.fromRestore(sessionId,source.events,source.header,source.inheritedEventCount,'detached');
   const previousRequest={...saved.committed.config,sessionId,messages:previousSession.deriveMessages(),tools:previousSession.requestHeader()?.tools??[]};
   const verifier=createGenerationContext({sessionId,sourceHeader:source.header,index:previousIndex,Session,appendPluginRecord,projectToolUpdates,
    extraMode,warningTokens,preserveNativeCheckpoints,nativeLogged,
    allowResearchHistoryDigest,requireReviewedHistoryDigest,
    approvedSupply:saved.approvedSupply??null,
    stateStore:{load:()=>structuredClone(saved),save(){throw new Error('V2_REVISION_OLD_PROOF_READ_ONLY');}}});
   try{
    const old=verifier.validateCommitted(previousRequest,{...frame,events:source.events,throughSeq:source.events.at(-1).seq,
     originalRequest:previousRequest,capacity:saved.committed.capacity});
    if(old.generation!==revision.proof.previousGeneration)throw new Error('V2_REVISION_PREDECESSOR_NOT_VERIFIED');
   }finally{verifier.close();}
   revisionProof=revision.proof;core=makeCore(revisionProof.previousGeneration);record=saved;forceNew=true;loaded=true;return;
  }
  if(saved.schemaVersion===2)throw new Error('GENERATION_SCHEMA_2_REQUIRES_EXPLICIT_VERIFIED_MIGRATION');
  if(saved.schemaVersion!==3||saved.scope!==scope||saved.sessionHash!==sessionHash||saved.recipe?.schemaVersion!==3||typeof saved.active!=='boolean')throw new Error('generation stored identity/version conflict');
  if(nativeCheckpoints&&saved.nativeCheckpoints?.version!==1)throw new Error('generation native checkpoint state version missing or unsupported');
  const cut=saved.recipe.baseCut;if(!Number.isSafeInteger(cut)||cut<0||cut>=frame.events.length||saved.checkpoint?.events!==cut+1||saved.checkpoint?.digest!==prefixAt(cut,frame.events).digest)throw new Error('generation stored source prefix conflict');
  if(!saved.baseToolsProof||!saved.committed?.toolsProof)throw new Error('GENERATION_STORED_TOOL_PROOF_REQUIRED');
  frame.restoreToolsProofs=new Map([[cut,saved.baseToolsProof],[saved.committed.cut,saved.committed.toolsProof]]);
  const es=frame.events.slice(0,cut+1),base=at(es,saved.baseConfig,saved.baseToolsProof);
  if(saved.historyDigest){
   if(!allowResearchHistoryDigest)throw new Error('V05_FROZEN_DIGEST_MODULE_REQUIRED');
   frame.activeHistoryDigest=verifyFrozenDigest(saved.historyDigest,{sessionId,index,events:frame.events,completedIds:frame.events.filter(e=>e.type==='turn/end').map(e=>e.data.turn),prefixAt,firstOrdinal:saved.recipe.firstOrdinal});
  }if(!saved.recipe.baseCapacity)throw new Error('generation base capacity proof missing');capacityFor({capacity:saved.recipe.baseCapacity},base);if(nativeCheckpoints)nativeCheckpoints.restore(saved.nativeCheckpoints?.base,es);
  // An ACTIVE generation's historical quote is part of its durable proof.
  // Validate old receipts using the original meter, new receipts using v2.
  validatingLegacyReceipt=saved.recipe.meterRevision!==2;
  try{if(validatingLegacyReceipt&&typeof frame.measureLegacy!=='function')throw new Error('GENERATION_LEGACY_METER_REQUIRED');core.restore(saved.recipe,base,es);}
  finally{validatingLegacyReceipt=false;}
  const committed=saved.committed;
  if(!committed||!Number.isSafeInteger(committed.cut)||committed.cut<cut||committed.cut>=frame.events.length||typeof committed.bodyHash!=='string'||committed.checkpoint?.events!==committed.cut+1||committed.checkpoint.digest!==prefixAt(committed.cut,frame.events).digest)throw new Error('generation committed-prefix proof missing or invalid');
  const committedEvents=frame.events.slice(0,committed.cut+1),envelope=at(committedEvents,committed.config,committed.toolsProof),completedIds=committedEvents.filter(e=>e.type==='turn/end').map(e=>e.data.turn);
  if(!Array.isArray(saved.projectionSegments)||saved.projectionSegments.length>10000)throw new Error('GENERATION_FROZEN_PROJECTION_PROOF_REQUIRED');
  let projected=[...core.state.messages],previous=cut;
  for(const segment of saved.projectionSegments){
   if(segment.version!==1||segment.afterSeq!==previous||!Number.isSafeInteger(segment.throughSeq)||segment.throughSeq<=previous||segment.throughSeq>committed.cut||segment.toolsProof?.cut!==segment.throughSeq)throw new Error('GENERATION_PROJECTION_SEGMENT_SOURCE_CONFLICT');
   const es=frame.events.slice(0,segment.throughSeq+1),q=at(es,committed.config,segment.toolsProof),tail=q.messages.filter(m=>frame.origins.get(m.id)>previous);
   if(messageFingerprint(tail)!==segment.tailHash)throw new Error('GENERATION_PROJECTION_SEGMENT_FINGERPRINT_CONFLICT');
   projected.push(...tail);previous=segment.throughSeq;
  }
  if(previous!==committed.cut)throw new Error('GENERATION_PROJECTION_SEGMENT_GAP');
  const committedRequest={...envelope,messages:projected.filter(m=>frame.origins.get(m.id)>cut)};
  if(!committed.capacity)throw new Error('generation committed capacity proof missing');
  if(nativeCheckpoints)nativeCheckpoints.restore(saved.nativeCheckpoints?.committed,committedEvents);
  const restored=core.preview(committedRequest,committedEvents,{completed:completedIds.length,completedIds,capacity:capacityFor({capacity:committed.capacity},committedRequest),historyConfigHash:historyIdentity(committedRequest,committed.toolsProof.projectionMode),toolDefinitionsHash:digest(committedRequest.tools??[]),restoringCommitted:true});
  if(restored.facts.newGeneration||restored.facts.generation!==saved.recipe.generation||digest(shape(restored.request))!==committed.bodyHash){restored.abort();throw new Error('generation committed-prefix cannot be reproduced; refusing silent history change');}
  restored.commit();record=saved;forceNew=!saved.active;loaded=true;
 }
 function initializeFrame(request,{events,throughSeq,originalRequest,...budget}){
  const started=performance.now();let pricingMs=0;
  if(closed||failure)throw new Error('generation protection unavailable');
  if(active)throw new Error('generation target request already pending');
  if(!originalRequest||originalRequest.sessionId!==sessionId||events.at(-1)?.seq!==throughSeq)throw new Error('generation requires the complete original request and source cut');
  const origins=new Map();for(const e of events){const m=e.type==='user/message'?e.data:e.data?.message;if(m&&typeof m.id==='string'&&!origins.has(m.id))origins.set(m.id,e.seq);}
  const price=budget.measureConservative;frame={...budget,capacity:capacityFor(budget,originalRequest),measureConservative:q=>{const t=performance.now();try{return price(q);}finally{pricingMs+=performance.now()-t;}},events,origins,originalRequest};try{load();}catch(error){failure='generation-state-load-failed';throw error;}
  return {started,pricingMs:()=>pricingMs};
 }
 // Exact committed-state validation only. Every actual request still runs
 // prepare and current-model/source/capacity checks before provider handoff.
 function validateCommitted(request,budget){
  initializeFrame(request,budget);if(!record?.active)throw new Error('generation committed state unavailable');
  return Object.freeze({committedCut:record.committed.cut,bodyHash:record.committed.bodyHash,generation:record.recipe.generation});
 }
 function prepare(request,{events,throughSeq,originalRequest,...budget}){
  const timing=initializeFrame(request,{events,throughSeq,originalRequest,...budget}),toolsProof=captureToolProof(originalRequest,events);
  const cut=core.state?.cut??-1,structuralChanged=forceNew||events.slice(cut+1).some(e=>e.surfaceOp!==undefined&&e.surfaceOp!=='append'),completedIds=events.filter(e=>e.type==='turn/end').map(e=>e.data.turn);
  let candidate,checkpointSnapshot,historyDigestStatus='not-enabled';
  const choices={assessWarning:budget.assessWarning,completed:completedIds.length,completedIds,structuralChanged,capacity:frame.capacity,historyConfigHash:historyIdentity(originalRequest,toolsProof.projectionMode),toolDefinitionsHash:toolsProof.toolsHash};
  try{
   let initialApprovedOrdinal;
   if(!core.state&&!revisionProof&&extraMode==='minimum'&&requireReviewedHistoryDigest&&approvedSupply){
    const supply=typeof approvedSupply==='function'?approvedSupply():approvedSupply;
    const initialRows=supply?.rows?.filter(row=>row?.selector?.sessionHash===sessionHash&&row.selector.generation===1);
    if(initialRows?.length!==1)throw new Error('V05_INITIAL_REVIEWED_DIGEST_NOT_UNIQUE');
    initialApprovedOrdinal=initialRows[0].selector.processedThroughOrdinal;
    if(!Number.isSafeInteger(initialApprovedOrdinal)||initialApprovedOrdinal<0||initialApprovedOrdinal>completedIds.length-201)
     throw new Error('V05_INITIAL_REVIEWED_DIGEST_OVERLAPS_PROTECTED_HISTORY');
    choices.initialDialogueTurns=completedIds.length-initialApprovedOrdinal-1;
   }
   if((core.state||revisionProof)&&structuralChanged&&nativeLogged&&extraMode==='minimum'&&approvedSupply){
    const supply=typeof approvedSupply==='function'?approvedSupply():approvedSupply;
    const nextGeneration=(core.state?.generation??revisionProof.previousGeneration)+1;
    const nextRows=supply?.rows?.filter(row=>row.selector.sessionHash===sessionHash&&row.selector.generation===nextGeneration&&row.digest.schemaVersion===2)??[];
    if(nextRows.length>1)throw new Error('V2_NEXT_DIGEST_NOT_UNIQUE');
    if(nextRows.length===1){
     const row=nextRows[0],first=row.selector.processedThroughOrdinal+1;
     const checked=verifyFrozenDigest(row.digest,{sessionId,index,events,prefixAt,firstOrdinal:first});
     const end=events.filter(e=>e.type==='turn/end')[first-1];
     if(end?.seq!==checked.sourcePrefix.endSeq||completedNativeExchangeCount(events.slice(end.seq+1))<200)
      throw new Error('V2_PROTECTED_200_TURN_BOUNDARY');
     if(!originalRequest.messages.some(m=>isDeepStrictEqual(m,toHistoryMessage(checked))))
      throw new Error('V05_NATIVE_LOGGED_DIGEST_MISSING_OR_CHANGED');
     if(core.state)choices.verifiedV2DialogueTurns=completedIds.length-first;
     else choices.initialDialogueTurns=completedIds.length-first;
    }
   }
   // Probe without the new summary: no state mutation or provider dispatch.
   // The previous generation's pinned digest remains in core.state.messages.
   const pinnedDigest=record?.historyDigest??null;
   frame.activeHistoryDigest=null;
   const probe=core.preview(originalRequest,events,choices),isNew=probe.facts.newGeneration;
   probe.abort();
   if(isNew){
    let supplied=null;
    if(historyDigestProvider&&allowResearchHistoryDigest){
     try{supplied=historyDigestProvider(Object.freeze({sessionId,generation:(core.state?.generation??revisionProof?.previousGeneration??0)+1,
      completed:completedIds.length,processedThroughOrdinal:probe.facts.firstOrdinal-1}));}
     catch{throw new Error('V05_PREPARED_PROVIDER_UNAVAILABLE');}
    }
    if(initialApprovedOrdinal!==undefined&&!supplied)throw new Error('V05_INITIAL_REVIEWED_DIGEST_NOT_READY');
    if((supplied===null||supplied===undefined)&&requireReviewedHistoryDigest&&probe.facts.firstOrdinal>0){
     const firstOrdinal=probe.facts.firstOrdinal,endSeq=events.filter(e=>e.type==='turn/end')[firstOrdinal-1].seq;
     throw Object.assign(new Error('V05_UNIFIED_DELIVERY_REQUIRES_REVIEWED_DIGEST'),{requiredHistoryScope:Object.freeze({sessionId,generation:(core.state?.generation??revisionProof?.previousGeneration??0)+1,completed:completedIds.length,firstOrdinal,processedThroughOrdinal:firstOrdinal-1,sourcePrefix:Object.freeze({endSeq,hash:prefixAt(endSeq,events).digest})})});
    }
    if((supplied===null||supplied===undefined)&&pinnedDigest){
     throw new Error('V05_CONTINUITY_HANDOFF_REQUIRED');
    }
    if(supplied!==null&&supplied!==undefined){
     const checked=verifyFrozenDigest(supplied,{sessionId,index,events,completedIds,prefixAt,firstOrdinal:probe.facts.firstOrdinal});
     frame.activeHistoryDigest=checked;
     historyDigestStatus='proposed';
    } else if(historyDigestStatus!=='provider-unavailable')historyDigestStatus='not-provided';
   }else{
    frame.activeHistoryDigest=pinnedDigest;
    historyDigestStatus=pinnedDigest?'reused-frozen':'not-frozen';
   }
   candidate=core.preview(originalRequest,events,choices);
   if(candidate.facts.newGeneration!==isNew){candidate.abort();throw new Error('V05_GENERATION_IDENTITY_CHANGED');}
   if(frame.activeHistoryDigest){
    // Selected dialogue can extend past the minimum 200 turns. Avoid double
    // presenting a summarized event that is directly visible in this generation.
    verifyFrozenDigest(frame.activeHistoryDigest,{sessionId,index,events,completedIds,prefixAt,firstOrdinal:candidate.facts.firstOrdinal});
    historyDigestStatus=isNew?'included-in-new-generation':'reused-frozen';
   }
   checkpointSnapshot=nativeCheckpoints?.snapshot(events);
  }catch(error){candidate?.abort();if(error.code==='V1_NATIVE_CHECKPOINT_INVALID')failure='native-checkpoint-source-validation-failed';throw error;}
  const owner={candidate,checkpointSnapshot,toolsProof,projectionSegments:projectionSegments(candidate,events,toolsProof),historyDigest:frame.activeHistoryDigest??null,historyDigestStatus,epoch,key:originalRequest,events,capacity:frame.capacity,config:shape(originalRequest).config,facts:{...candidate.facts,historyDigestStatus,historyDigestSha256:frame.activeHistoryDigest?.visibleTextSha256??null,...(nativeCheckpoints?{nativeCheckpointCount:checkpointSnapshot.active.length,nativeCheckpointPolicy:NATIVE_CHECKPOINT_POLICY}:{}),localPrepareMs:performance.now()-timing.started,localPricingMs:timing.pricingMs()}};active=owner;pending.set(originalRequest,owner);
  return {request:candidate.request,facts:{...owner.facts,retainedCompletedTurns:candidate.facts.selectedTurns,taskCompletedTurns:50,phaseTaskSpan:candidate.facts.taskSpan,selectionMode:'generation-frozen',pendingCommit:true}};
 }
 async function successful(original){
  const owner=pending.get(original);if(!owner||active!==owner||owner.epoch!==epoch||closed)return;
  try{
   // Both the generation base and the last accepted request must be durable.
   // Store hashes/coordinates only; never store another copy of the dialogue.
   await flush();if(active!==owner||owner.epoch!==epoch||closed){owner.candidate.abort();return;}
   const cut=owner.candidate.recipe.baseCut,committedCut=owner.events.at(-1).seq,checkpoint=prefixAt(cut,owner.events),next={schemaVersion:3,scope,sessionHash,active:true,...((revisionProof??record?.oneTimeRevision)?{oneTimeRevision:structuredClone(revisionProof??record.oneTimeRevision)}:{}),baseToolsProof:owner.candidate.facts.newGeneration?owner.toolsProof:record.baseToolsProof,projectionSegments:owner.projectionSegments,
    ...(owner.historyDigest?{historyDigest:owner.historyDigest}:{}),...(approvedSupply?{approvedSupply:structuredClone(typeof approvedSupply==='function'?approvedSupply():approvedSupply)}:record?.approvedSupply?{approvedSupply:record.approvedSupply}:{}),...(personalFlow?{personalFlow:structuredClone(personalFlow())}:{}),recipe:{...owner.candidate.recipe,...(owner.candidate.facts.newGeneration?{meterRevision:2}:record?.recipe?.meterRevision===2?{meterRevision:2}:{})},checkpoint,baseConfig:owner.candidate.facts.newGeneration?owner.config:record.baseConfig,committed:{cut:committedCut,checkpoint:prefixAt(committedCut,owner.events),bodyHash:digest(shape(owner.candidate.request)),toolsProof:owner.toolsProof,config:owner.config,capacity:owner.capacity}};
   if(nativeCheckpoints)next.nativeCheckpoints={version:1,base:owner.candidate.facts.newGeneration?owner.checkpointSnapshot:record.nativeCheckpoints.base,committed:owner.checkpointSnapshot};
   store?.save(next);record=next;
   owner.candidate.commit();if(nativeCheckpoints)nativeCheckpoints.accept(owner.checkpointSnapshot);lastFacts={...owner.facts,pendingCommit:false};forceNew=false;
   if(owner.candidate.facts.newGeneration)onGenerationCommitted();
  }catch(error){owner.candidate.abort();failure='generation-checkpoint-commit-failed';throw error;}
  finally{pending.delete(original);if(active===owner)active=null;}
 }
 const settled=original=>{const owner=pending.get(original);if(owner){owner.candidate.abort();pending.delete(original);if(active===owner)active=null;}};
 // P0 B read-only request quote. IMPORTANT: a quote is NOT a tool-result commit
 // permission. In particular, the DSH tools/result observer -> Session append
 // boundary is owned by the host, not this V1 module.
 function quoteCandidate(originalRequest,{events,throughSeq,measure,measureConservative,...budget}){
  if(closed||failure||active||!loaded||!record?.active)throw new Error('P0_V1_QUOTE_STATE_NOT_TRUSTED');
  if(!Array.isArray(events)||!events.length||events.at(-1)?.type!=='tool/result'||events.at(-1)?.seq!==throughSeq)
   throw new Error('P0_V1_QUOTE_FINAL_RESULT_REQUIRED');
  if(typeof measure!=='function'||typeof measureConservative!=='function')throw new Error('P0_V1_QUOTE_METER_REQUIRED');
  // Fresh generation context: never reuse the live checkpoint-policy replay,
  // pending selection, or mutable frame. The shadow has a read-only state store.
  const readonlyState=structuredClone(record);
  const shadow=createGenerationContext({sessionId,sourceHeader,index,Session,appendPluginRecord,projectToolUpdates,
   stateStore:{load:()=>structuredClone(readonlyState),save:()=>{throw new Error('P0_V1_QUOTE_WRITE_FORBIDDEN');}},
   extraMode,warningTokens,preserveNativeCheckpoints,
   flush:async()=>{throw new Error('P0_V1_QUOTE_FLUSH_FORBIDDEN');},
   allowResearchHistoryDigest:Boolean(readonlyState.historyDigest),historyDigestProvider:null,requireReviewedHistoryDigest:false,nativeLogged});
  try{
   const prepared=shadow.prepare(originalRequest,{events,throughSeq,originalRequest,measureConservative,...budget});
   const q=prepared.request,official=measure(q)?.totalTokens,planning=measureConservative(q)?.totalTokens;
   if(!Number.isSafeInteger(official)||official<0||!Number.isSafeInteger(planning)||planning<0)
    throw new Error('P0_V1_QUOTE_INVALID_PRICE');
   const price=Math.max(official,planning);
   // The same warning and effective model budget as actual dispatch; never
   // extend hard line or release a result based on a guessed capacity.
   const capacity=capacityFor(budget,originalRequest);
   if(!Number.isSafeInteger(capacity.threshold)||capacity.threshold>727040||capacity.threshold<1)
    throw new Error('P0_V1_QUOTE_BUDGET_UNVERIFIED');
   const limit=Math.min(warningTokens,capacity.threshold);
   return Object.freeze({kind:'P0_V1_QUOTE_ONLY_NOT_ADMISSION',allowedByBudget:price<limit,
    price,limit,sourceCut:throughSeq,generation:prepared.facts.generation,
    requestHash:digest(shape(q)),resultHash:digest(events.at(-1)),
    reason:'HOST_POST_FINALIZE_COMMIT_NOT_CERTIFIED'});
  }catch(error){
   // Unpriceable or oversized candidates always reject; never convert an
   // error into a positive permit or poison the live generation.
   return Object.freeze({kind:'P0_V1_QUOTE_ONLY_NOT_ADMISSION',allowedByBudget:false,
    reason:String(error?.message??'P0_V1_QUOTE_FAILED'),sourceCut:throughSeq});
  }finally{shadow.close();}
 }
 return {prepare,validateCommitted,successful,settled,quoteCandidate,suspend(){if(nativeCheckpoints)throw new Error('native checkpoint policy cannot silently fall back to fixed mode');epoch++;if(active){active.candidate.abort();pending.delete(active.key);active=null;}if(record){store?.save({...record,active:false});record={...record,active:false};}forceNew=true;},close(){closed=true;epoch++;nativeCheckpoints?.close();if(active){active.candidate.abort();pending.delete(active.key);active=null;}},get status(){return {loaded,closed,pending:Boolean(active),failure,lastFacts,recipeVersion:3,bodyStore:false,historyDigestStored:Boolean(record?.historyDigest),historyDigestSha256:record?.historyDigest?.visibleTextSha256??null,...(nativeCheckpoints?{nativeCheckpoints:nativeCheckpoints.status}:{}),warningTokens,preserveNativeCheckpoints};}};
}
