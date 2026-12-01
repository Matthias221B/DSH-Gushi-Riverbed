import crypto from 'node:crypto';
import fs from 'node:fs';
import {authorizeControlledV2Execution,authorizeIsolatedV2Execution,issueIsolatedV2FormatRetry,readIsolatedV2RetryReceipt,runV2HistoricalCandidate,V2_EXECUTION_POLICY_HASH} from './v2-summary-execution.mjs';
import {shadowV2FlowState,shadowV2SummaryBudget} from './recall-state.mjs';
import {createPreparedV05Provider} from './v05-prepared-provider.mjs';
import {approvalScopeSha256} from './v05-approved-provider.mjs';
import {verifyFrozenDigest,v1SessionHash} from './v05-frozen-digest.mjs';

const hash=v=>crypto.createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const fail=(code,details={})=>{throw Object.assign(new Error(code),{code,details});};
export const V2_FLOW_KIND='v2-authorized-personal-flow-result-v1';
export const V2_RUNTIME_POLICY_HASH=hash({execution:V2_EXECUTION_POLICY_HASH,implementation:hash(fs.readFileSync(new URL(import.meta.url)))});
const capabilities=new WeakMap();

// Operator-only, synthetic Session entry. No ordinary configuration or
// self-supplied review callback can authorize the automatic adoption branch.
// Production activation needs a separately scoped R6 continuation.
export function issueIsolatedV2Flow({decision,sessionId,environmentId,controlledEnrollment}){
 if(!sessionId?.startsWith('SYNTHETIC_')||decision?.sessionId!==sessionId||
    decision.scope!=='v2-personal-flow-isolated-v1'||decision.mode!=='mock'||
    decision.maxCost!==0||decision.allowAdopt!==true||!decision.decisionId||
    decision.policyHash!==V2_EXECUTION_POLICY_HASH||decision.runtimePolicyHash!==V2_RUNTIME_POLICY_HASH||
    decision.environmentId!==environmentId||decision.contractHash!==controlledEnrollment?.contractHash||
    typeof controlledEnrollment?.nonceHash!=='string'||controlledEnrollment.nonceHash.length!==64)
  fail('V2_CONTROLLED_ISOLATED_FLOW_REQUIRED');
 const permit=Object.freeze({});
 capabilities.set(permit,{decision:structuredClone(decision),stamp:hash(controlledEnrollment),used:false});
 return permit;
}
export function createV2PersonalFlowRuntime({
 ctx,Llm,sessionId,stateDir,environmentId,index,currentRouteHash,controlledEnrollment,
 assertAuthority,permit,committed,mockTransport,seedSupply,paused=false,continuation,trust,previousBudget,legacyFlow,existingDaybookAdoption,completedOverviewAdoption,
}){
 const real=Boolean(continuation)||committed?.decision?.mode==='real';
 completedOverviewAdoption??=committed?.completedOverviewAdoption;
 if(typeof paused!=='boolean'||typeof assertAuthority!=='function'||
    (real?mockTransport!==undefined:!sessionId?.startsWith('SYNTHETIC_')||typeof mockTransport!=='function'))
  fail('V2_REAL_AUTHORITY_NOT_CONNECTED');
 assertAuthority();
 const store=shadowV2FlowState(stateDir),budgetStore=shadowV2SummaryBudget(stateDir);
 const grant=permit&&capabilities.get(permit);
 let envelope=store.load(),decision;
 if(real){
  decision=committed?.decision??continuation?.decision;
  legacyFlow=committed?.legacyFlow??legacyFlow;
  previousBudget=committed?.previousBudget??previousBudget;
  if(permit||!decision||decision.contractHash!==controlledEnrollment?.contractHash||
     decision.runtimePolicyHash!==V2_RUNTIME_POLICY_HASH||
     legacyFlow?.kind!=='v05-persisted-personal-flow-v1'||decision.previousFlowHash!==hash(legacyFlow)||
     legacyFlow.decisionHash!==hash(legacyFlow.decision)||previousBudget?.grantHash!==legacyFlow.decisionHash||
     committed&&(committed.kind!=='v2-persisted-personal-flow-v1'||committed.decisionHash!==hash(decision)||
       hash(committed.r6Binding)!==hash(controlledEnrollment)||!envelope))fail('V2_FLOW_RESTORE_BINDING_CONFLICT');
 }else if(committed){
  decision=committed.decision;
  if(permit||committed.kind!=='v2-persisted-personal-flow-v1'||committed.decisionHash!==hash(decision)||
     hash(committed.r6Binding)!==hash(controlledEnrollment)||!envelope)
   fail('V2_FLOW_RESTORE_BINDING_CONFLICT');
 }else{
  if(!grant||grant.used||grant.stamp!==hash(controlledEnrollment)||envelope!==null)
   fail('V2_FLOW_CAPABILITY_REQUIRED_OR_REPLAY');
  grant.used=true;decision=grant.decision;
 }
 if(decision.policyHash!==V2_EXECUTION_POLICY_HASH||decision.runtimePolicyHash!==V2_RUNTIME_POLICY_HASH||
    decision.environmentId!==environmentId||decision.sessionId!==sessionId||decision.routeHash!==currentRouteHash()||
    decision.contractHash!==controlledEnrollment.contractHash||
    (real?decision.mode!=='real':decision.mode!=='mock'||decision.maxCost!==0))
  fail('V2_FLOW_DECISION_SCOPE_CHANGED');
 const approval=real?(committed?.approval??continuation?.approval):undefined;
 const controlledExecution=real?authorizeControlledV2Execution({decision,approval,publicKey:trust?.publicKey,
  profileDir:environmentId,sessionId,candidateSha256:trust?.candidateSha256,routeHash:currentRouteHash(),
  stateDir,controlledEnrollment,previousBudget,assertAuthority}):undefined;
 const flowCapability=real?undefined:authorizeIsolatedV2Execution(decision),decisionHash=hash(decision);
 function persist(state){
  const value={version:1,decisionHash,r6Binding:controlledEnrollment,state,checksum:hash(state)};
  store.save(value);
  if(hash(store.load())!==hash(value))fail('V2_FLOW_WRITE_UNCONFIRMED');
  envelope=value;
 }
 function read(){
  const saved=store.load(),details={stage:'read-summary-flow'};
  if(!saved||saved.version!==1)fail('V2_FLOW_STATE_INVALID_OR_STOPPED',{...details,reason:'missing-or-unsupported-state'});
  if(saved.decisionHash!==decisionHash||hash(saved.r6Binding)!==hash(controlledEnrollment))
   fail('V2_FLOW_STATE_INVALID_OR_STOPPED',{...details,reason:'authority-binding-changed'});
  if(saved.checksum!==hash(saved.state))fail('V2_FLOW_STATE_INVALID_OR_STOPPED',{...details,reason:'checksum-mismatch'});
  if(!Array.isArray(saved.state.daybooks)||!Array.isArray(saved.state.rows))
   fail('V2_FLOW_STATE_INVALID_OR_STOPPED',{...details,reason:'invalid-state-shape'});
  if(saved.state.stopped!==false)fail('V2_FLOW_STATE_INVALID_OR_STOPPED',{
   ...details,reason:'stopped-after-failure',lastFailure:saved.state.lastFailure??null});
  return saved.state;
 }
 if(!envelope){
  if(seedSupply&&(seedSupply.sessionHash!==v1SessionHash(sessionId)||seedSupply.rowsSha256!==hash(seedSupply.rows)||
     hash(seedSupply.r6Binding)!==hash(controlledEnrollment)))fail('V2_FLOW_SEED_BINDING_CONFLICT');
  persist({daybooks:[],rows:structuredClone(seedSupply?.rows??[]),stopped:false});
 }
 let state=read(),busy=false,closed=false,queuedRetry=null;
 const verifiedDigests=new Map();
 function allowReadonlyUnconfirmedBudget(b){
  const receipt=completedOverviewAdoption,d=receipt?.decision;
  if(d?.scope!=='v2-readonly-completed-overview-with-unconfirmed-charge-v1'||!d.decisionId||
     d.sessionId!==sessionId||d.candidateSha256!==trust?.candidateSha256||d.flowDecisionHash!==decisionHash||
     d.budgetRecordSha256!==hash(b)||d.reservationCny!==b.held||b.held<=0||b.stopped!==true||
     !state.rows.some(row=>row.digest.documentHash===d.adoptedDigestDocumentHash))return false;
  const unknown=b.requests.filter(r=>r.status!=='settled'||r.validation==='pending');
  if(unknown.length!==1||unknown[0].ordinal!==d.interruptedOrdinal||unknown[0].kind!=='overview'||
     unknown[0].status!=='reserved'||unknown[0].usage!=null||unknown[0].reservedCost!==b.held)return false;
  const key=crypto.createPublicKey(trust.publicKey);
  return key.asymmetricKeyType==='ed25519'&&crypto.verify(null,Buffer.from(JSON.stringify(d)),key,Buffer.from(receipt.approval??'','base64'));
 }
 function budget({readonly=false}={}){
  const b=budgetStore.load();
  if(!b)return {calls:0,charged:0};
  const {checksum,...rest}=b;
  if(checksum!==hash(rest)||b.decisionHash!==decisionHash)fail('V2_FLOW_BUDGET_UNCERTAIN');
  if((b.held!==0||b.stopped||b.requests.some(r=>r.status!=='settled'||r.validation==='pending'))&&
     !(readonly&&allowReadonlyUnconfirmedBudget(b)))fail('V2_FLOW_BUDGET_UNCERTAIN');
  return b;
 }
 if(committed){
  const b=budget({readonly:true});
  if(b.calls<committed.minimumBudget.calls||b.charged<committed.minimumBudget.charged||
     hash(committed.approvedRows)!==committed.approvedRowsHash||
     committed.approvedRows.some(row=>!state.rows.some(saved=>hash(saved)===hash(row))))
   fail('V2_FLOW_STATE_OR_BUDGET_ROLLED_BACK');
 }
 function live(){
  assertAuthority();
  if(closed||currentRouteHash()!==decision.routeHash)fail('V2_FLOW_CLOSED_OR_ROUTE_CHANGED');
  state=read();
  let events;
  for(const row of state.rows){
   const last=row.digest.processedThroughOrdinal,source=row.digest.sourcePrefix;
   const fingerprint=hash(row.digest),prefix=index.checkpointAt(source.endSeq).digest;
   if(verifiedDigests.get(fingerprint)===prefix)continue;
   events??=index.canonicalPrefix();
   verifyFrozenDigest(row.digest,{sessionId,index,events,firstOrdinal:last+1,prefixAt:seq=>index.checkpointAt(seq)});
   verifiedDigests.set(fingerprint,prefix);
  }
 }
 function peek(scope){
  live();
  return createPreparedV05Provider(state.rows.map(({selector,digest})=>({selector,digest})))(scope);
 }
 return {
  isIsolatedV2:true,
  isControlledV2:real,
  close(){closed=true;queuedRetry=null;},
  pendingFormatRetry(){live();return readIsolatedV2RetryReceipt(stateDir,decision,controlledExecution);},
  armFormatRetry(receipt){
   live();
   if(real||busy||paused||queuedRetry||!receipt||hash(receipt)!==hash(readIsolatedV2RetryReceipt(stateDir,decision)))fail('V2_FORMAT_RETRY_NOT_AVAILABLE');
   queuedRetry=issueIsolatedV2FormatRetry({decision,receipt});
  },
  verifyResult({review,digest}){
   live();
   const row=state.rows.find(r=>r.digest.documentHash===digest.documentHash);
   if(!row||hash(row.review)!==hash(review))return null;
   return {decision:'flow-authorized',flowGrantHash:decisionHash,policyHash:V2_RUNTIME_POLICY_HASH,
    approvedScopeSha256:row.review.approvedScopeSha256};
  },
  peek,
  assertSourceEvidence:live,
  snapshot(){
   live();const b=budget({readonly:true});
   const supply={version:1,contractHash:controlledEnrollment.contractHash,candidateSha256:decision.candidateSha256,
    sessionHash:v1SessionHash(sessionId),rows:structuredClone(state.rows),rowsSha256:hash(state.rows),r6Binding:controlledEnrollment};
   return {approvedSupply:supply,personalFlow:{version:1,kind:'v2-persisted-personal-flow-v1',decision:structuredClone(decision),
    decisionHash,...(real?{approval,legacyFlow:structuredClone(legacyFlow),previousBudget:structuredClone(previousBudget)}:{}),r6Binding:controlledEnrollment,minimumBudget:{calls:b.calls,charged:b.charged},
    ...(completedOverviewAdoption?{completedOverviewAdoption:structuredClone(completedOverviewAdoption)}:{}),
    ...(b.held>0?{pendingChargeReservation:{held:b.held,interruptedOrdinal:completedOverviewAdoption.decision.interruptedOrdinal,accountDebitConfirmed:false}}:{}),
    approvedRows:structuredClone(state.rows),approvedRowsHash:hash(state.rows)}};
  },
  async ensure(scope,{events,signal,retryPermit}){
   live();signal?.throwIfAborted();
   if(busy)fail('V2_FLOW_ALREADY_PREPARING');
   if(state.pendingScope){
    if(scope.sessionId!==state.pendingScope.sessionId||scope.generation!==state.pendingScope.generation)
     fail('V2_PENDING_GENERATION_SCOPE_CONFLICT');
    // Chat may append while a settled draft is rejected. Retry its original
    // immutable historical cut, rather than creating a new job on each turn.
    scope=state.pendingScope;
   }
   const prior=peek(scope);
   if(prior){if(prior.sourcePrefix.hash!==scope.sourcePrefix.hash)fail('V2_FLOW_EXISTING_SOURCE_CONFLICT');return;}
   const verifiedEvents=index.canonicalPrefix();
   if(scope.sessionId!==sessionId||scope.processedThroughOrdinal!==scope.firstOrdinal-1||
      events.length<verifiedEvents.length||hash(events.slice(0,verifiedEvents.length))!==hash(verifiedEvents)||
      index.checkpointAt(scope.sourcePrefix.endSeq).digest!==scope.sourcePrefix.hash)
    fail('V2_FLOW_SOURCE_SCOPE_CONFLICT');
   if(paused)fail('V2_FLOW_GENERATION_PAUSED');
   budget();busy=true;
   const oneRetry=retryPermit??queuedRetry;queuedRetry=null;
   try{
    const revision=typeof index.checkpoint==='function'?index.checkpoint():null;
     const proof=revision?hash(revision):hash(verifiedEvents),args={ctx,Llm,sessionId,generation:scope.generation,firstOrdinal:scope.firstOrdinal,
      decision,stateDir,mockTransport,signal,flowCapability,retryPermit:oneRetry,controlledExecution,existingDaybookAdoption};
    let result;
    // The first pass produces only scoped candidates. The second pass uses
    // machine-checked process evidence. No human factual review is invented.
    const formatRetriesByJob=new Map();
    for(let stage=0;stage<2;stage++){
     const reviews=new Map(state.daybooks.map(day=>[day.reviewScopeHash,day.review]));
     for(;;){
      try{
       result=await runV2HistoricalCandidate({...args,approvedDaybooks:state.daybooks,
        verifyDaybookReview:(_scope,scopeHash)=>reviews.get(scopeHash)??null});break;
      }catch(error){
       // One common path for ALL days and the overview. Re-enter only before
       // the native AgentLoop request is frozen. The ledger enforces the
       // already signed per-job retry, total call and monetary ceilings.
       const retryKey=error.retryReceipt?.requestHash+':'+error.retryReceipt?.kind;
       const retries=formatRetriesByJob.get(retryKey)??0;
       if(!real||error.code!=='V2_FORMAT_RETRY_REQUIRED'||error.details?.exhausted||
          !error.retryReceipt?.requestHash||retries>=decision.maxFormatRetries)throw error;
       const retry=readIsolatedV2RetryReceipt(stateDir,decision,controlledExecution);
       if(!retry)throw error;
       formatRetriesByJob.set(retryKey,retries+1);
      }
     }
     live();signal?.throwIfAborted();
     if(hash(revision?index.checkpoint():index.canonicalPrefix())!==proof)fail('V2_FLOW_SOURCE_CHANGED_DURING_GENERATION');
     if(result.status!=='DAYBOOK_REVIEW_REQUIRED')break;
     const accepted=result.pendingDaybooks.map(day=>({...day,kind:'selected-daybook',
      review:{decision:'flow-authorized',scopeHash:day.reviewScopeHash,reviewId:'process:'+decisionHash+':'+day.reviewScopeHash}}));
     state={...state,daybooks:[...state.daybooks,...accepted]};persist(state);
    }
    if(!result?.staged||result.status!=='REVIEW_REQUIRED')fail('V2_FLOW_OUTPUT_NOT_ADOPTABLE');
    const {selector,digest}=result.staged;
    verifyFrozenDigest(digest,{sessionId,events,index,firstOrdinal:scope.firstOrdinal,prefixAt:seq=>index.checkpointAt(seq)});
    if(digest.sourcePrefix.hash!==scope.sourcePrefix.hash||state.rows.some(row=>row.selector.generation===scope.generation))
     fail('V2_FLOW_GENERATION_OR_CUT_CONFLICT');
    const review={version:1,kind:V2_FLOW_KIND,flowGrantHash:decisionHash,policyHash:V2_RUNTIME_POLICY_HASH,
      resultHash:digest.documentHash,approvedScopeSha256:approvalScopeSha256(selector,digest)};
    state={...state,pendingScope:null,rows:[...state.rows,{selector,digest,review}]};persist(state);
   }catch(error){
    state=error.code==='V2_FORMAT_RETRY_REQUIRED'
     ?{...state,pendingScope:structuredClone(scope)}:{...state,stopped:true,lastFailure:{
       code:error.code??'UNKNOWN',generation:scope.generation,sourceEndSeq:scope.sourcePrefix.endSeq,
       stage:error.details?.stage??'prepare-summary',requestHash:error.details?.requestHash??null}};
    try{persist(state);}catch(saveError){
     fail('V2_FLOW_FAILURE_STATE_SAVE_FAILED',{stage:'save-failure-state',
      originalCode:error.code??'UNKNOWN',saveCode:saveError.code??'UNKNOWN',generation:scope.generation});
    }
    throw error;
   }finally{busy=false;}
  },
 };
}
