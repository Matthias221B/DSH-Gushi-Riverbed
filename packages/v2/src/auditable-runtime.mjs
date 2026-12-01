import {createRequestControl} from './request-control.mjs';
import {createRequestPressure} from './request-pressure.mjs';
import {createAuditableRecall,registerEvidenceTools} from './auditable-recall.mjs';
import crypto from 'node:crypto';

// Explicit, caller-owned isolated Context only. No profile installation,
// provider discovery, credentials, gateway or original-archive I/O.
export async function mountAuditableShadow(ctx,{provider,sessionId,index,hookCatalogue,facts,delegate,registerProvider,queryAuxiliary,producer,mode,group,pageTokens=1024,queryTimeoutMs=1000,onAudit,observe,Service,Tools,Commands,Llm,Estimate,pressure={},ingestAcceptedEvents=true,stateStore,projectContext,projectionFailure,allowDerivedStateFallback=false,onSourceCheckpoint,nativeFallback,expandRequest,planningMeter,protectedProvider,validateTargetRequest,onSuccessfulFinish,onRequestSettled}){
 if(ctx.get('compaction')!==undefined||ctx.get('toolResultPruner')!==undefined&&!(nativeFallback&&ctx.get('toolResultPruner').v1TargetSessionId===sessionId))throw new Error('existing compactor/pruner must be explicitly removed before shadow assembly');
 const estimateText=text=>Estimate.estimateContent([{type:'text',text}]);
 const recallOptions={index,hookCatalogue,sessionId,queryAuxiliary,producer,mode,group,pageTokens,timeoutMs:queryTimeoutMs,onAudit,stateStore,createUserMessage:Llm.createUserMessage,estimateText};
 let recall=createAuditableRecall(recallOptions),derivedStateFallback=false;
 if(!recall.status.enabled){if(!allowDerivedStateFallback)throw new Error('derived delivery metadata failed validation; assembly not published');recall=createAuditableRecall({...recallOptions,stateStore:undefined});recall.disable();derivedStateFallback=true;}
 let control;const decorate=owned=>{if(control)throw new Error('only one adapter may be decorated');control=createRequestControl(recall.wrapAdapter(owned),{getEvents:request=>{
  const session=ctx.sessions.get(request.sessionId);if(!session)throw new Error('isolated session unavailable');return facts.read(session).events;
 },protectedProvider,validateTargetRequest,onSuccessfulFinish,onRequestSettled,isTargetRequest:request=>request.sessionId===sessionId,...(projectContext?{project:(messages,events,{request})=>{
  const session=ctx.sessions.get(request.sessionId);if(!session)throw new Error('isolated source cut unavailable');
  return projectContext(messages,events,{throughSeq:facts.read(session).asOfSeq,pendingAcceptedEvents:accepted});
 }}:{}),...(projectionFailure?{projectionFailure}:{}),prepareMessages:recall.prepareMessages,observe});return control.adapter;};
 const stops=[];let disposed=false,disposal;const accepted=[];let ingestionFailure=null;let ingestionReason=null;let sourceCheckpointFailure=null;let indexedThrough=index.coverage().events-1;
 const dispose=()=>{
  if(disposal)return disposal;
  disposed=true;control?.disable();recall.disable();
  const owned=stops.splice(0).reverse();
  return disposal=Promise.resolve().then(async()=>{const errors=[];for(const stop of owned)try{await stop();}catch(error){errors.push(error);}if(errors.length)throw new AggregateError(errors,'V1 runtime resource release failed');});
 };
 try{
  // Cordis effects are released by the owning fiber; a listener named
  // 'dispose' alone is not a lifecycle finalizer in the installed SDK.
  ctx.effect(()=>dispose,'V1 runtime cleanup');
  if(ingestAcceptedEvents)stops.push(ctx.on('session/event',(session,event)=>{
   if(session.id!==sessionId||ingestionFailure)return;accepted.push(event);if(event.type!=='turn/end')return;
   try{
    const digest=crypto.createHash('sha256').update(JSON.stringify(accepted)).digest('hex');
    const receipt=index.appendVerified({events:accepted,sourceId:'accepted-event-json:'+sessionId+':'+accepted[0].seq,sourceSha256:digest});indexedThrough=receipt.throughSeq;accepted.length=0;
    try{onSourceCheckpoint?.(index.checkpoint());}catch{sourceCheckpointFailure='source-checkpoint-save-failed';recall.disable();control?.disable();}
   }catch(error){ingestionFailure='accepted-event-index-update-failed';ingestionReason=error.message;recall.disable();control?.disable();}
  }));
  const toolStops=new Set(),toolOwners=new WeakSet();const installTools=agent=>{if(agent.session.id!==sessionId||toolOwners.has(agent))return;const stop=registerEvidenceTools({tools:agent.ctx.get('tools')},{Tools,recall,estimateText,sessionId,contextOf:session=>{const state=facts.read(session),last=state.events.findLast(e=>e.type==='user/message');if(!last)throw new Error('trusted search time unavailable');return {now:last.time,beforeSeq:state.asOfSeq+1,triggerId:last.data.id};},turnOf:session=>{
   const turn=facts.read(session).events.findLast(e=>e.type==='turn/start')?.data.turn;if(turn===undefined)throw new Error('turn unavailable');return turn;
  }});
  let released=false,detach;
  const release=()=>{if(released)return;released=true;try{stop();}finally{toolStops.delete(release);detach?.();}};
  toolOwners.add(agent);toolStops.add(release);
  try{detach=agent.ctx.effect(()=>release,'V1 history tools cleanup');}catch(error){release();throw error;}
  };
  stops.push(()=>{for(const release of [...toolStops])release();});stops.push(ctx.on('agent/created',({agent})=>installTools(agent)));const attached=ctx.get('agents')?.get(sessionId);if(attached)installTools(attached);
  if(registerProvider){if(delegate)throw new Error('choose provider factory or detached delegate');const stop=await registerProvider(decorate);if(typeof stop!=='function')throw new Error('provider factory must return its owned disposer');stops.push(stop);if(!control)throw new Error('provider factory did not register its adapter');}
  else stops.push(ctx.llm.registerAdapter([provider],decorate(delegate)));
  const Compaction=createRequestPressure({Service,CommandDefinitionId:Commands.CommandDefinitionId,overflowCode:Llm.CONTEXT_WINDOW_EXCEEDED_CODE,LlmError:Llm.LlmError,requestControl:control,targetSessionId:sessionId,nativeFallback,planningMeter,expandRequest:expandRequest?((request,options)=>{
   const events=[...index.canonicalPrefix(),...accepted],throughSeq=facts.read(ctx.sessions.get(sessionId)).asOfSeq;let cutHash;
   const assertSourceCut=()=>{cutHash??=crypto.createHash('sha256').update(JSON.stringify(events)).digest('hex');const current=[...index.canonicalPrefix(),...accepted];if(disposed||facts.read(ctx.sessions.get(sessionId)).asOfSeq!==throughSeq||crypto.createHash('sha256').update(JSON.stringify(current)).digest('hex')!==cutHash)throw new Error('V05_SOURCE_CHANGED_DURING_PREPARATION');};
   return expandRequest(request,{...options,events,throughSeq,assertSourceCut});
  }):undefined,...Estimate});
  const fork=ctx.plugin(Compaction,{auto:true,...pressure});stops.push(()=>fork.dispose());await fork.await();await new Promise(r=>setImmediate(r));
  control.enable();
  return {control,recall,synchronizeSource(snapshot){try{const result=index.appendSnapshot(snapshot);const tail=accepted.filter(e=>e.seq>result.throughSeq);accepted.length=0;accepted.push(...tail);indexedThrough=result.throughSeq;onSourceCheckpoint?.(index.checkpoint());return result;}catch(error){control.disable();recall.disable();sourceCheckpointFailure='source-resynchronization-failed';throw error;}},get status(){return {disposed,indexedThrough,bufferedAcceptedEvents:accepted.length,ingestionFailure,ingestionReason,derivedStateFallback,sourceCheckpointFailure};},dispose};
 }catch(error){await dispose();throw error;}
}
