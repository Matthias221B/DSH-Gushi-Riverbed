import {mountAuditableShadow} from './auditable-runtime.mjs';
import {twoTierContextView} from './two-tier-context.mjs';
import {createSemanticQuery} from './semantic-query.mjs';
import {expandContinuousHistory} from './dynamic-context.mjs';
import {createGenerationContext} from './generation-context.mjs';
import crypto from 'node:crypto';
import {PROTECTED_PROVIDER} from './protected-route.mjs';
import {admissionForEnrollment} from './controlled-enrollment.mjs';

// V1 assembly, caller-owned shadow Context only. No filesystem access,
// original configuration edits, provider discovery or account credentials.
export async function mountV1(ctx,options){
 const protectedTarget=options.provider===PROTECTED_PROVIDER||typeof options.protectedProvider==='string'&&options.provider===options.protectedProvider||options.generationStateStore!==undefined;
 let runtime,admissionReady=!protectedTarget,admissionFailure=null;
 const deny=code=>{admissionFailure=code;runtime?.control.disable();const error=new Error(code);error.code=code;throw error;};
 const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
 if(options.provider===PROTECTED_PROVIDER&&options.protectedProvider!==PROTECTED_PROVIDER)deny('P0_R_ROUTE_CONTRACT_REQUIRED');
 const explicitPolicy=()=>{
  const c=options.generationContext;
  if(!c||typeof c.enabled!=='boolean'||!['minimum','continuous'].includes(c.extraMode)||![582860,680000].includes(c.warningTokens)||typeof c.preserveNativeCheckpoints!=='boolean')deny('P0_R_EXPLICIT_MODE_REQUIRED');
  if((c.warningTokens!==582860||c.preserveNativeCheckpoints)&&(!c.enabled||c.extraMode!=='minimum'))deny('P0_R_POLICY_INVALID');
  if(options.dynamicContext?.enabled===true)deny('P0_R_AMBIGUOUS_MODE');
  return {enabled:c.enabled,extraMode:c.extraMode,warningTokens:c.warningTokens,preserveNativeCheckpoints:c.preserveNativeCheckpoints};
 };
 const policy=protectedTarget?Object.freeze(explicitPolicy()):Object.freeze({...options.generationContext});
 const generationStoreInput=options.generationStateStore;
 let generationStore,expectedStateHash,enrollment;
 const requireSynchronous=value=>{if(value&&typeof value.then==='function'){Promise.resolve(value).catch(()=>{});deny('P0_R_ASYNC_STATE_UNSUPPORTED');}return value;};
 const readAuthority=()=>{let value;try{value=requireSynchronous(generationStore.load());}catch(error){if(error.code?.startsWith('P0_R_'))throw error;deny('P0_R_STATE_READ_FAILED');}if(value===null&&enrollment?.fresh)return null;if(value===null)deny('P0_R_STATE_MISSING');if(!value||typeof value!=='object'||Array.isArray(value))deny('P0_R_STATE_INVALID');return value;};
 const assertAuthority=()=>{const value=readAuthority();let h;try{h=digest(value);}catch{deny('P0_R_STATE_INVALID');}if(h!==expectedStateHash)deny('P0_R_STATE_CHANGED');return value;};
 const assertAdmission=(ready=true)=>{
  if(!protectedTarget)return;
  if(admissionFailure)deny(admissionFailure);
  if(ready&&!admissionReady)deny('P0_R_NOT_READY');
  if(options.generationStateStore!==generationStoreInput||digest(explicitPolicy())!==digest(policy))deny('P0_R_MODE_CHANGED');
  try{enrollment?.assert();}catch(error){deny(error.code??'R6_ENROLLMENT_CHANGED');}
  assertAuthority();
 };
 let checkedStore=options.generationStateStore;
 if(protectedTarget){
  try{generationStore=requireSynchronous(typeof generationStoreInput==='function'?generationStoreInput():generationStoreInput);}catch(error){if(error.code?.startsWith('P0_R_'))throw error;deny('P0_R_STATE_READ_FAILED');}
  if(typeof generationStore?.load!=='function'||typeof generationStore?.save!=='function')deny('P0_R_STATE_STORE_REQUIRED');
  // Absence is not proof of first use. No new bootstrap protocol is invented.
  let prior;try{prior=requireSynchronous(generationStore.load());}catch(error){if(error.code?.startsWith('P0_R_'))throw error;deny('P0_R_STATE_READ_FAILED');}
  try{enrollment=admissionForEnrollment({permit:options.controlledEnrollmentPermit,store:options.enrollmentStore,prior,sessionId:options.sessionId,index:options.index,sourceHeader:options.sourceHeader,protectedProvider:options.protectedProvider,presetId:options.enrollmentPresetId,actualPolicy:policy});}catch(error){deny(error.code??'R6_ENROLLMENT_REJECTED');}
  if(prior===null&&!enrollment.fresh)deny('P0_R_BOOTSTRAP_OR_LOSS_UNPROVEN');
  if(prior!==null&&(!prior||typeof prior!=='object'||Array.isArray(prior)))deny('P0_R_STATE_INVALID');
  try{expectedStateHash=digest(prior);}catch{deny('P0_R_STATE_INVALID');}
  if(prior&&!policy.enabled&&(prior.active!==false||prior.nativeCheckpoints!==undefined))deny('P0_R_ACTIVE_GENERATION_REQUIRES_MODE');
  if(prior&&policy.preserveNativeCheckpoints&&prior.active!==true)deny('P0_R_CHECKPOINT_MODE_NOT_ACTIVE');
  checkedStore={load:()=>structuredClone(assertAuthority()),save(value){
   assertAdmission();if(enrollment?.stamp)value={...value,controlledEnrollment:enrollment.stamp,...(value.approvedSupply?{approvedSupply:{...value.approvedSupply,r6Binding:enrollment.stamp}}:{}),...(value.personalFlow?{personalFlow:{...value.personalFlow,r6Binding:enrollment.stamp}}:{})};try{generationStore.save(value);}catch{deny('P0_R_STATE_WRITE_FAILED');}
   const readback=readAuthority();if(digest(readback)!==digest(value))deny('P0_R_STATE_WRITE_UNCONFIRMED');expectedStateHash=digest(readback);
  }};
 }
 const {index,presentation,queryAuxiliary,...rest}=options;
 if(typeof index?.canonicalPrefix!=='function'||!presentation||!['quotes','directory'].includes(presentation.mode)||!['recent','older'].includes(presentation.group))throw new Error('verified source and explicit shadow presentation policy required');
 const queryTimeoutMs=options.queryTimeoutMs??18000;if(!Number.isFinite(queryTimeoutMs)||queryTimeoutMs<1||queryTimeoutMs>18000)throw new Error('local query timeout outside V1 bound');
 const sourceStore=options.sourceStore;let previousSource;try{previousSource=sourceStore?.load();if(protectedTarget)requireSynchronous(previousSource);}catch(error){if(protectedTarget)deny('P0_R_SOURCE_READ_FAILED');throw error;}
 if(previousSource&&(previousSource.version!==1||previousSource.sessionId!==options.sessionId||previousSource.indexId!==index.id||!index.verifiesCheckpoint(previousSource.checkpoint)))throw new Error('base source checkpoint mismatch; no provider published');
 const saveSource=point=>sourceStore?.save({version:1,sessionId:options.sessionId,indexId:index.id,checkpoint:point});
 let semanticEnabled=options.semanticEnabled===true;
 let dynamicEnabled=options.dynamicContext?.enabled===true;
 let generationEnabled=policy.enabled===true,generationPolicy;
 if(options.generationContext?.warningTokens!==undefined&&![582860,680000].includes(options.generationContext.warningTokens)||options.generationContext?.preserveNativeCheckpoints!==undefined&&typeof options.generationContext.preserveNativeCheckpoints!=='boolean')throw new Error('unsupported explicit generation policy configuration');
 if((options.generationContext?.preserveNativeCheckpoints===true||options.generationContext?.warningTokens!==undefined&&options.generationContext.warningTokens!==582860)&&!generationEnabled)throw new Error('explicit generation protection is required for the requested policy');
 if((options.generationContext?.preserveNativeCheckpoints===true||options.generationContext?.warningTokens!==undefined&&options.generationContext.warningTokens!==582860)&&options.generationContext?.extraMode!=='minimum')throw new Error('the requested candidate policy requires minimum mode');
 const ensureGeneration=()=>{const c=protectedTarget?policy:options.generationContext??{};return generationPolicy??=createGenerationContext({sessionId:options.sessionId,sourceHeader:options.sourceHeader,index,Session:options.Session,projectToolUpdates:options.projectToolUpdates,stateStore:checkedStore,extraMode:c.extraMode??'continuous',warningTokens:c.warningTokens??582860,preserveNativeCheckpoints:c.preserveNativeCheckpoints??false,flush:options.flushGeneration,onGenerationCommitted:()=>runtime?.control.invalidate(),approvedSupply:options.approvedSupply??null,personalFlow:options.personalFlowSnapshot??null,historyDigestProvider:options.historyDigestProvider??null,allowResearchHistoryDigest:options.allowResearchHistoryDigest===true,requireReviewedHistoryDigest:options.requireReviewedHistoryDigest===true});};
 // Reuse the existing full restore validator before adapter publication. The
 // stored capacity reconstructs the old proof only; dispatch remeasures using
 // the current prepared model. Probe candidates are always aborted.
 const preflight=delegate=>{
  if(!protectedTarget)return;assertAdmission(false);
  let request;try{
   const events=index.canonicalPrefix(),replayHeader=options.sourceHeader?.isSeeded?{...options.sourceHeader,isSeeded:false}:options.sourceHeader,session=typeof options.Session.create==='function'?options.Session.create(options.sessionId,undefined,replayHeader):new options.Session(options.sessionId,undefined,replayHeader);
   for(const e of events)session.append(e.type,e.data,{surfaceOp:e.surfaceOp,...e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{}});
   const header=session.requestHeader(),p=options.projectToolUpdates(session.deriveMessages(),header.tools,'addition-only',session.toolHistory());
   request={...header.config,provider:options.provider,sessionId:options.sessionId,messages:p.messages,tools:p.tools??[]};
   // Fresh authorization permits admission only; the first real request still
   // passes prepareCall, final current-model capacity and SDK encoding.
   if(enrollment?.fresh){assertAdmission(false);return;}
   const capacity=assertAuthority().committed?.capacity;
   if(!capacity||typeof options.planningMeter?.measure!=='function')deny('P0_R_STATE_VALIDATION_UNAVAILABLE');
   const pricing={imagePricing:delegate.imageRequestPricing?.(request.provider,request.model),fileText:ref=>ctx.llm.fileRequestText(ref)};
   ensureGeneration().validateCommitted(request,{events,throughSeq:events.at(-1)?.seq,originalRequest:request,capacity,threshold:capacity.threshold,contextWindow:capacity.contextWindow,reservedOutput:capacity.reservedOutput,measureConservative:r=>options.planningMeter.measure(r,pricing)});
  }catch(error){generationPolicy?.close();if(error.code?.startsWith('P0_R_'))throw error;deny('P0_R_STORED_PROOF_REJECTED');}
  finally{if(request)generationPolicy?.settled(request);}
  assertAdmission(false);
 };
 let registerProvider=rest.registerProvider;
 if(protectedTarget){
  if(registerProvider){const factory=registerProvider;registerProvider=decorate=>factory(delegate=>{preflight(delegate);return decorate(delegate);});}
  else preflight(rest.delegate);
 }
 const validateTargetRequest=request=>{assertAdmission();return options.validateTargetRequest?.(request);};
 const semantic=queryAuxiliary?null:createSemanticQuery({...options.semantic,index,model:'qwen3-1.7b',baseURL:'http://127.0.0.1:1234',verifyLoaded:true});
 runtime=await mountAuditableShadow(ctx,{...rest,...(registerProvider?{registerProvider}:{}),...(protectedTarget?{validateTargetRequest}:{}),index,stateStore:semanticEnabled?options.stateStore:undefined,allowDerivedStateFallback:true,onSourceCheckpoint:saveSource,queryAuxiliary:queryAuxiliary??semantic.run,producer:options.producer??'QWEN_LOCAL_ANCHORED_V1',mode:presentation.mode,group:presentation.group,pageTokens:presentation.pageTokens??1024,queryTimeoutMs,
  projectContext:(messages,_thin,{throughSeq,pendingAcceptedEvents})=>twoTierContextView(messages,[...index.canonicalPrefix(),...pendingAcceptedEvents],{dialogueTurns:200,taskTurns:50,throughSeq}),
  expandRequest:async(request,{events,assertSourceCut,...budget})=>{
   assertAdmission();let selected;
   if(generationEnabled){
    try{selected=ensureGeneration().prepare(request,{events,...budget});}
    catch(error){
     if(error.message!=='V05_UNIFIED_DELIVERY_REQUIRES_REVIEWED_DIGEST'||!error.requiredHistoryScope||!options.historyPreparation)throw error;
     if(typeof assertSourceCut!=='function')throw new Error('V05_CURRENT_SOURCE_CUT_CHECK_REQUIRED');
     assertSourceCut();assertAdmission();request.signal?.throwIfAborted();
     await options.historyPreparation.ensure(error.requiredHistoryScope,{events,signal:request.signal});
     assertSourceCut();assertAdmission();request.signal?.throwIfAborted();
     // One new preparation only; never a model retry or exception bypass.
     selected=ensureGeneration().prepare(request,{events,...budget});
    }
   }else selected=dynamicEnabled?expandContinuousHistory(request,events,{...budget,reserveRatio:options.dynamicContext?.reserveRatio??.2}):protectedTarget?{request,facts:{selectionMode:'explicit-fixed'}}:undefined;
   assertAdmission();return selected;
  },
  onSuccessfulFinish:async request=>{await generationPolicy?.successful(request);if(enrollment?.fresh&&generationPolicy?.status.lastFacts?.pendingCommit===false)await enrollment.complete(assertAuthority());},onRequestSettled:request=>{generationPolicy?.settled(request);if(enrollment?.fresh){admissionFailure='R6_ENROLLMENT_REQUEST_FAILED';runtime?.control.disable();}},
  projectionFailure:'stop',pressure:{...options.pressure,stopOnPressure:true,...(protectedTarget?{requireExplicitSelection:true}:{})}});
 if(!semanticEnabled||runtime.status.derivedStateFallback)runtime.recall.disable();
 try{saveSource(index.checkpoint());if(protectedTarget)assertAdmission(false);admissionReady=true;}catch(error){generationPolicy?.close();await runtime.dispose();if(protectedTarget)deny('P0_R_SOURCE_WRITE_FAILED');throw error;}
 return {...runtime,semantic,quoteCandidate:(request,budget)=>{assertAdmission();if(enrollment?.fresh)throw new Error('P0_V1_ENROLLMENT_NOT_ACTIVE');if(!generationEnabled)throw new Error('P0_V1_GENERATION_UNAVAILABLE');return ensureGeneration().quoteCandidate(request,budget);},async dispose(){options.historyPreparation?.close();generationPolicy?.close();await runtime.dispose();},setDynamicEnabled(value){if(typeof value!=='boolean')throw new TypeError('dynamic enabled must be boolean');if(protectedTarget){assertAdmission();if(value)throw Object.assign(new Error('P0_R_MODE_CHANGE_FORBIDDEN'),{code:'P0_R_MODE_CHANGE_FORBIDDEN'});}if(dynamicEnabled!==value)runtime.control.invalidate();dynamicEnabled=value;},setGenerationEnabled(value){if(typeof value!=='boolean')throw new TypeError('generation enabled must be boolean');if(protectedTarget)assertAdmission();if(value===generationEnabled)return;if(!value&&(protectedTarget?(policy.preserveNativeCheckpoints||policy.warningTokens!==582860):options.generationContext?.preserveNativeCheckpoints===true))throw new Error('native checkpoint policy requires explicit compatible reconfiguration');if(!value&&(!generationPolicy?.status.loaded||generationPolicy.status.failure))throw new Error('unverified or failed generation recovery cannot be bypassed by a mode toggle');runtime.control.invalidate();if(!value)try{generationPolicy?.suspend();}catch(error){runtime.control.disable();throw error;}generationEnabled=value;},setSemanticEnabled(value){if(typeof value!=='boolean')throw new TypeError('semantic enabled must be boolean');semanticEnabled=value;value?runtime.recall.enable():runtime.recall.disable();},get status(){return {...runtime.status,version:'1.0-shadow',dialogueTurns:200,taskTurns:50,dynamicEnabled,generationEnabled,generation:generationPolicy?.status??null,semanticEnabled:semanticEnabled&&runtime.recall.status.enabled,semantic:semantic?.status??null};}};
}

export function createV1Plugin(options){
 return {name:'memory-v1-shadow',inject:['sessions','sessionProjections','llm','tools','commands','tokenMeter'],async apply(ctx){
  const runtime=await mountV1(ctx,options);ctx.on('dispose',()=>runtime.dispose());options.onReady?.(runtime);
 }};
}
