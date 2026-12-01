import crypto from 'node:crypto';
import { createGenerationContext } from './generation-context.mjs';
import { createRequestControl } from './request-control.mjs';
import { assertGenuinePendingAdmission } from './controlled-enrollment.mjs';
import { createApprovedV05Provider } from './v05-approved-provider.mjs';
import {prepareShort,validateShortReceipt,isVerifiedShortReceipt} from './short-verified-generation.mjs';
import {completedNativeExchangeCount} from './native-turn-facts.mjs';

const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};

// Bridge only. Each Session owns the original V1 generation controller, which
// writes and reconstructs the complete native commit proof before a cold send.
export function createSharedVerifiedGeneration(delegate, {
  snapshot, authorizeSession, loadReceipt, saveReceipt, measure, measureLegacy, modelCapacity, warningTokensFor,
  Session, appendPluginRecord, projectToolUpdates, requiresReviewedHistory, readReviewedRows, verifyApproval, flush,
  approvedSupplyFor, approvedDigestFor, personalFlowFor, oneTimeRevisionFor, ensureHistoryDigest, validateComposition,liveSessionFor,isManagedSession=()=>true,
}){
  if([snapshot,authorizeSession,loadReceipt,saveReceipt,measure,measureLegacy,modelCapacity,
      Session,projectToolUpdates,requiresReviewedHistory,readReviewedRows,verifyApproval,flush].some(x=>typeof x!=='function'))
    fail('V1_SHARED_VERIFIED_GENERATION_DEPENDENCIES_REQUIRED');
  const owners=new Map(), slots=new WeakMap(), blocked=new Set(), pendingFirst=new Map();
  let closed=false;
  function sourceOf(request){
    const s=snapshot(request.sessionId);
    if(closed||s?.verified!==true||s.sessionId!==request.sessionId||s.header?.id!==request.sessionId||
       !Array.isArray(s.events)||!s.events.length||(!s.validatedSeq&&s.events.some((event,i)=>event.seq!==i))||typeof s.index?.checkpointAt!=='function')
      fail('V1_SESSION_SOURCE_UNVERIFIED');
    return s;
  }
  function permissionOf(request){
    const id=request.sessionId;
    if(closed||request.provider!=='deepseek-account'||request.model!=='deepseek-flash')fail('V1_UNREVIEWED_MODEL_ROUTE');
    if(blocked.has(id))fail('V1_R6_FIRST_CONTACT_FAILED_NEEDS_REVIEW');
    if(pendingFirst.has(id))fail('V1_R6_NATIVE_REPLY_COMMIT_PENDING');
    const permission=authorizeSession(id);
    if(permission?.sessionId!==id||typeof permission.proofId!=='string'||!permission.proofId)fail('V1_R6_SESSION_NOT_ENROLLED');
    if(permission.active===false){
      return {...permission,stamp:assertGenuinePendingAdmission(permission.pendingAdmission,id)};
    }
    if(permission.active!==true||!permission.stamp?.contractHash||!permission.stamp?.nonceHash)fail('V1_R6_ACTIVE_STAMP_REQUIRED');
    return permission;
  }
  function assertCommitAuthority(slot){
    const current=sourceOf(slot.request),permission=permissionOf(slot.request);
    if((current.prefixHashAt?.(slot.eventCount)??hash(current.events.slice(0,slot.eventCount)))!==slot.sourceHash||permission.proofId!==slot.owner.proofId||
       hash(permission.stamp)!==slot.owner.stampHash)fail('V1_SOURCE_OR_AUTHORITY_CHANGED_BEFORE_COMMIT');
  }
  function authorityFor(id,source,permission){
    let owner=owners.get(id);
    if(owner){
      if(owner.proofId!==permission.proofId||owner.stampHash!==hash(permission.stamp)||owner.index!==source.index)
        fail('V1_SHARED_SESSION_AUTHORITY_CHANGED');
      return owner;
    }
    const reviewed=requiresReviewedHistory(id);
    if(typeof reviewed!=='boolean')fail('V05_SESSION_POLICY_UNVERIFIED');
    const rows=()=>readReviewedRows(id);
    const approved=scope=>approvedDigestFor?approvedDigestFor(id,scope):createApprovedV05Provider(rows(),{verifyApproval})(scope);
    const read=()=>loadReceipt(id)??null;
    const initial=read();
    if(permission.active&&initial===null)fail('V1_SHARED_COMMITTED_RECEIPT_REQUIRED');
    if(initial!==null){
      if(hash(initial.controlledEnrollment)!==hash(permission.stamp))fail('V1_SHARED_R6_RECEIPT_STAMP_CHANGED');
      if(isVerifiedShortReceipt(initial))validateShortReceipt(initial,source,{Session,appendPluginRecord,projectToolUpdates,nativeLogged:true});
      else if(initial.schemaVersion!==3||initial.active!==true||!initial.committed?.toolsProof)
        fail('V1_SHARED_ORIGINAL_COMMIT_PROOF_REQUIRED');
    }
    owner={id,index:source.index,proofId:permission.proofId,stamp:permission.stamp,stampHash:hash(permission.stamp),
      receiptHash:hash(initial), reviewed, busy:false};
    const load=()=>{
      const saved=read();
      if(hash(saved)!==owner.receiptHash)fail('V1_SHARED_COMMITTED_RECEIPT_CHANGED');
      if(isVerifiedShortReceipt(saved))validateShortReceipt(saved,sourceOf({sessionId:id}),{Session,appendPluginRecord,projectToolUpdates,nativeLogged:true});
      if(saved?.historyDigest){
        if(!reviewed)fail('V05_REVIEWED_POLICY_DISABLED');
        const allowed=approved({sessionId:id,generation:saved.recipe.generation,processedThroughOrdinal:saved.historyDigest.processedThroughOrdinal});
        if(!allowed||hash(allowed)!==hash(saved.historyDigest))fail('V05_RESTORED_DIGEST_NOT_APPROVED');
      }
      return saved;
    };
    owner.load=load;
    owner.engine=null;
    owner.getLongEngine=()=>{
      if(owner.engine)return owner.engine;
      // On the 200->201 boundary the old short-source proof is checked by
      // load(), but is NOT passed off as a fabricated 200-turn recipe.
      owner.engine=createGenerationContext({
      sessionId:id,sourceHeader:source.header,index:source.index,Session,appendPluginRecord,projectToolUpdates,
      extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true,
      allowResearchHistoryDigest:reviewed,requireReviewedHistoryDigest:reviewed,
      historyDigestProvider:reviewed?approved:null,
      approvedSupply:reviewed?()=>approvedSupplyFor?approvedSupplyFor(id):({rows:rows()}):null,
      nativeLogged:true,oneTimeRevision:oneTimeRevisionFor?.(id)??null,
      personalFlow:reviewed&&personalFlowFor?()=>personalFlowFor(id):null,
      flush:()=>flush(id),
      stateStore:{load:()=>{const saved=load();return isVerifiedShortReceipt(saved)?null:saved;},save(next){
        const slot=owner.committing;
        if(!slot)fail('V1_SHARED_COMMIT_OWNER_REQUIRED');
        assertCommitAuthority(slot);
        const current=load();
        const saved={...next,controlledEnrollment:permission.stamp,
          ...(approvedSupplyFor&&next.approvedSupply?{approvedSupply:{...next.approvedSupply,r6Binding:permission.stamp}}:{}),
          ...(personalFlowFor&&next.personalFlow?{personalFlow:{...next.personalFlow,r6Binding:permission.stamp}}:{}),
          ...(isVerifiedShortReceipt(current)?{shortTransitionHash:hash(current)}:
              current?.shortTransitionHash?{shortTransitionHash:current.shortTransitionHash}:{})};
        const result=saveReceipt(id,saved);
        if(result&&typeof result.then==='function')fail('V1_SHARED_RECEIPT_STORE_MUST_BE_SYNCHRONOUS');
        if(hash(read())!==hash(saved))fail('V1_GENERATION_RECEIPT_NOT_DURABLE');
        owner.receiptHash=hash(saved);
        slot.saved=true;
      }},
    });
      return owner.engine;
    };
    owners.set(id,owner);
    return owner;
  }
  const control=createRequestControl(delegate,{
    getEvents:r=>sourceOf(r).events,
    project:messages=>({status:'shadow-candidate',messages}),
    projectionFailure:'stop',isTargetRequest:r=>isManagedSession(r.sessionId),
    validateTargetRequest:r=>{
      const proof=permissionOf(r).proofId;
      return validateComposition?hash([proof,validateComposition(r.sessionId)]):proof;
    },
    async onSuccessfulFinish(request,finishKind){
      const slot=slots.get(request);
      if(!slot)fail('V1_GENERATION_COMMIT_MISSING');
      assertCommitAuthority(slot);
      slot.owner.committing=slot;
      try{
        if(slot.short){
          // The original Session's input is flushed before the proof is saved.
          await flush(request.sessionId);
          assertCommitAuthority(slot);
          const current=slot.owner.load();
          const saved={...slot.shortReceipt,controlledEnrollment:slot.owner.stamp,
            ...(isVerifiedShortReceipt(current)?{previousShortHash:hash(current)}:{})};
          const result=saveReceipt(request.sessionId,saved);
          if(result&&typeof result.then==='function')fail('V1_SHARED_RECEIPT_STORE_MUST_BE_SYNCHRONOUS');
          if(hash(loadReceipt(request.sessionId))!==hash(saved))fail('V1_GENERATION_RECEIPT_NOT_DURABLE');
          validateShortReceipt(saved,sourceOf(request),{Session,appendPluginRecord,projectToolUpdates,nativeLogged:true});
          slot.owner.receiptHash=hash(saved);slot.saved=true;
        }else await slot.owner.engine.successful(request);
      }finally{slot.owner.committing=null;}
      const saved=slot.owner.load();
      if(!slot.saved||!saved?.committed?.bodyHash||!saved.committed.toolsProof||
         !slot.short&&slot.owner.engine.status.failure)
        fail('V1_SHARED_ORIGINAL_COMMIT_PROOF_REQUIRED');
      // The provider finish precedes DSH's durable assistant/message append.
      // Preserve the generation proof, but NEVER mark R6 ACTIVE here.
      // Tool-call and token-limit steps are not a completed user reply.
      // They may continue within the same PENDING admission, without activation.
      if(slot.firstContact&&finishKind==='stop'){
        const source=sourceOf(request),step=source.events.findLast(e=>e.type==='step/start');
        if(!Number.isSafeInteger(step?.data?.turn)||!Number.isSafeInteger(step?.data?.step)||pendingFirst.has(request.sessionId))
          fail('V1_R6_REPLY_EVENT_IDENTITY_UNVERIFIED');
        pendingFirst.set(request.sessionId,{admission:slot.firstContact,receipt:saved,receiptHash:hash(saved),
          afterSeq:source.events.at(-1).seq,turn:step.data.turn,step:step.data.step,replySeq:null,acknowledging:false});
      }
      slot.done=true;
    },
    onRequestSettled(request){
      const slot=slots.get(request);
      if(!slot)return;
      if(slot.firstContact&&!slot.done)blocked.add(request.sessionId);
      if(!slot.short)slot.owner.engine.settled(request);
      slot.owner.busy=false;slots.delete(request);
    },
  });
  control.setBeforeDispatch(async(_,{originalRequest,...bound})=>{
    const source=sourceOf(originalRequest), permission=permissionOf(originalRequest);
    const isShort=completedNativeExchangeCount(source.events)<=200;
    const owner=authorityFor(originalRequest.sessionId,source,permission);
    if(owner.busy)fail('V1_CONCURRENT_SESSION_REQUEST');
    if(owner.reviewed!==requiresReviewedHistory(originalRequest.sessionId))fail('V05_REVIEWED_POLICY_CHANGED');
    owner.load();
    const capacity=modelCapacity(originalRequest,bound);
    if(!capacity||!bound.model)fail('V1_MODEL_CAPACITY_UNVERIFIED');
    const current=owner.load();
    if(isShort&&current!==null&&!isVerifiedShortReceipt(current))fail('V1_SHORT_CANNOT_REPLACE_LONG_PROOF');
    const runLong=()=>owner.getLongEngine().prepare(originalRequest,{
      events:source.events,throughSeq:source.events.at(-1).seq,originalRequest,capacity,
      toolUpdateMode:bound.model.toolUpdate??null,measureConservative:q=>({totalTokens:measure(q,bound)}),
      measureLegacy:q=>({totalTokens:measureLegacy(q,bound)}),
      assessWarning:warningTokensFor,
    });
    let prepared;
    if(isShort){
      prepared=prepareShort(originalRequest,source,{Session,appendPluginRecord,projectToolUpdates,measure,modelCapacity:()=>capacity,bound:{...bound,nativeLogged:true}});
    }else{
      try{prepared=runLong();}
      catch(error){
        if(error.message!=='V05_UNIFIED_DELIVERY_REQUIRES_REVIEWED_DIGEST'||!error.requiredHistoryScope||typeof ensureHistoryDigest!=='function')throw error;
        const assertCut=()=>{
          const latest=sourceOf(originalRequest),latestPerm=permissionOf(originalRequest);
          if(latest.revision!==source.revision||latestPerm.proofId!==permission.proofId||hash(latestPerm.stamp)!==owner.stampHash)
            fail('V05_SOURCE_OR_AUTHORITY_CHANGED_DURING_PREPARATION');
          owner.load();
          originalRequest.signal?.throwIfAborted();
        };
        assertCut();
        owner.busy=true;
        try{await ensureHistoryDigest(originalRequest.sessionId,error.requiredHistoryScope,{events:source.events,signal:originalRequest.signal});}
        finally{owner.busy=false;}
        assertCut();
        prepared=runLong();
      }
    }
    slots.set(originalRequest,{owner,request:originalRequest,firstContact:permission.active?null:permission.pendingAdmission,
      sourceHash:source.revision,eventCount:source.events.length,done:false,short:isShort,shortReceipt:isShort?prepared.receipt:null,saved:false});
    owner.busy=true;
    return prepared.request;
  });
  control.enable();
  const adapter=new Proxy(control.adapter,{get(target,key){
    if(key==='prepareCall')return async (...args)=>{
      const prepared=await target.prepareCall(...args);
      return {...prepared,stream:r=>prepared.stream({...r})};
    };
    if(key==='stream')return r=>target.stream({...r});
    return Reflect.get(target,key,target);
  }});
  // Never promote R6 on the stream finish or on an assistant/message alone.
  // DSH first appends the assistant event, then ends the step/turn; only a
  // completed native turn and a successful scoped flush authorize ACTIVE.
  function afterNativeEvent(session,event){
    const id=session?.id,state=pendingFirst.get(id);
    if(closed||!state||!event||event.seq<=state.afterSeq)return;
    // A foreign Session with the same id cannot complete a native receipt.
    if(typeof liveSessionFor==='function'&&liveSessionFor(id)!==session){
      pendingFirst.delete(id);blocked.add(id);return;
    }
    if(event.type==='assistant/message'){
      if(state.replySeq!==null||event.data?.turn!==state.turn||event.data?.step!==state.step)return;
      const message=event.data?.message;
      if(event.data?.interrupted===true||message?.source?.provider!=='deepseek-account'||
         message?.source?.model!=='deepseek-flash'||!Array.isArray(message?.content)||
         !message.content.some(block=>block?.type==='text'&&typeof block.text==='string'&&block.text.length>0)){
        pendingFirst.delete(id);blocked.add(id);return;
      }
      state.replySeq=event.seq;
      return;
    }
    if(event.type!=='turn/end'||event.data?.turn!==state.turn||state.acknowledging)return;
    if(state.replySeq===null||event.seq<=state.replySeq||event.data?.reason?.kind!=='completed'){
      pendingFirst.delete(id);blocked.add(id);return;
    }
    state.acknowledging=true;
    queueMicrotask(()=>{
      Promise.resolve().then(async()=>{
        if(closed||pendingFirst.get(id)!==state)fail('V1_R6_NATIVE_REPLY_COMMIT_INVALIDATED');
        await flush(id);
        if(hash(loadReceipt(id))!==state.receiptHash)fail('V1_R6_RECEIPT_CHANGED_DURING_NATIVE_FLUSH');
        await state.admission.complete(state.receipt);
        pendingFirst.delete(id);
      }).catch(()=>{pendingFirst.delete(id);blocked.add(id);});
    });
  }
  return {adapter,control,afterNativeEvent,dispose(){
    closed=true;control.disable();pendingFirst.clear();
    for(const owner of owners.values())owner.engine?.close();
    owners.clear();
  }};
}
