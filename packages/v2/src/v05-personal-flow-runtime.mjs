// Owned by one explicitly enrolled Session. No background task or Session writes.
import fs from 'node:fs';import crypto from 'node:crypto';
import {authorizePersonalFlow,produceAndAuthorize,verifyAuthorizedFlow,policyHash as producerPolicy} from './personal-flow.mjs';
import {publicFlashTransport,promptSha256,policyHash as draftPolicy} from './flash-draft-bridge.mjs';
import {createPreparedV05Provider} from './v05-prepared-provider.mjs';
import {createApprovedV05Provider} from './v05-approved-provider.mjs';
import {extractNativeDialogue} from './native-dialogue-source.mjs';
import {shadowPersonalFlowBudget} from './recall-state.mjs';
import {extendSourceCheckpoint} from './evidence-search.mjs';
import {createSourceEvidenceStore,verifySourceEvidence} from './source-alias.mjs';
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex'),fail=c=>{throw Object.assign(new Error(c),{code:c});};
export const runtimeFlowPolicyHash=hash({implementation:hash(fs.readFileSync(new URL(import.meta.url),'utf8')),producerPolicy});
const capabilities=new WeakMap(),HEX=/^[a-f0-9]{64}$/;
// A prepared direct LlmRuntime stream is one provider attempt. Agent retry policy
// is not a retry of the independent summary request; budget remains one-shot.
export function assertPreparedV05DirectFlash(prepared){
 const c=prepared?.config;
 if(c?.provider!=='deepseek-account'||c?.model!=='deepseek-flash'||
    !Number.isSafeInteger(c?.maxTokens)||c.maxTokens<1||c.maxTokens>32768)
   fail('V05_PERSONAL_FLOW_PREPARED_ROUTE_OR_RETRY_UNVERIFIED');
 return true;
}

function validateDecision(d,{sessionId,contractHash,profileDir,routeHash}){
 if(d?.scope!=='v05-personal-flash-flow-v1'||d.sessionId!==sessionId||d.contractHash!==contractHash||d.environmentId!==profileDir||d.routeHash!==routeHash||d.runtimePolicyHash!==runtimeFlowPolicyHash||d.policyHash!==producerPolicy||d.model!=='deepseek-flash'||d.mode!=='real'||d.allowAdopt!==true||!HEX.test(d.candidateSha256??'')||!Number.isSafeInteger(d.maxCalls)||d.maxCalls<1||!Number.isFinite(d.maxCost)||d.maxCost<=0||!d.decisionId)fail('V05_PERSONAL_FLOW_EXPLICIT_DECISION_REQUIRED');
 if(d.maxCalls>1000||d.maxCost>60)fail('V05_PERSONAL_FLOW_CUMULATIVE_BUDGET_CEILING_EXCEEDED');
 cnyPrices(d);

}
// Currency is part of the explicit decision/grant hash; never convert an old
// USD grant or reinterpret a CNY amount as USD. Existing ledger shape is kept.
function cnyPrices(d){
 if(d?.currency!=='CNY'||d.priceBasis!=='operator-confirmed-route-ceiling-CNY-per-million')fail('V05_PERSONAL_FLOW_CNY_DECISION_REQUIRED');
 const p=d.verifiedPeakPrices;
 if(!p||!['inputMiss','inputHit','output'].every(k=>Number.isFinite(p[k])&&p[k]>=0)||p.inputMiss<=0||p.output<=0||p.inputHit>p.inputMiss||d.inputContextLimit!==1048576)fail('V05_PERSONAL_FLOW_PRICE_BOUND_REQUIRED');
 return p;
}
export function maximumA1ChargeCNY(d){const p=cnyPrices(d);return (d.inputContextLimit*p.inputMiss+32768*p.output)/1e6;}
export function normalizedUsageChargeCNY(u,d){
 const p=cnyPrices(d);
 // DSH 0.2.1-rc.3 DeepSeek adapter maps input_tokens to UNCACHED inputTokens.
 // cacheReadTokens is disjoint; subtracting it here would undercharge.
 if(!u||!['inputTokens','outputTokens'].every(k=>Number.isSafeInteger(u[k])&&u[k]>=0)||!['cacheReadTokens','cacheWriteTokens'].every(k=>u[k]===undefined||Number.isSafeInteger(u[k])&&u[k]>=0)||(u.cacheWriteTokens??0)>0)fail('V05_PERSONAL_FLOW_USAGE_UNVERIFIED');
 const totalInput=u.inputTokens+(u.cacheReadTokens??0),total=totalInput+u.outputTokens;
 if(!Number.isSafeInteger(totalInput)||!Number.isSafeInteger(total)||totalInput>d.inputContextLimit||u.outputTokens>32768||u.totalTokens!==undefined&&(!Number.isSafeInteger(u.totalTokens)||u.totalTokens!==total))fail('V05_PERSONAL_FLOW_USAGE_CONTRACT_MISMATCH');
 return (u.inputTokens*p.inputMiss+(u.cacheReadTokens??0)*p.inputHit+u.outputTokens*p.output)/1e6;
}
// A new signed R6 continuation necessarily changes candidateSha256 and the
// personal-flow decision hash. A previously UNUSED budget must not make that
// continuation impossible. Transfer only with the former grant hash explicitly
// named inside the signed personalFlow decision; never clear spending or traces.
// This function is called solely after the R6-issued personal-flow permit was
// consumed by the controlled session mount. A changed or partially spent ledger
// requires a separate, audited authorization path rather than an automatic reset.
export function rebindUnusedPersonalFlowBudget({store,decision,restoring=false}){
 const previous=store.load(),currentGrantHash=hash(decision);
 if(!previous||previous.grantHash===currentGrantHash)return false;
 if(restoring||!HEX.test(decision?.previousGrantHash??'')||
    decision.previousGrantHash!==previous.grantHash||
    previous.calls!==0||previous.charged!==0||previous.held!==0||
    previous.stopped!==false||!Array.isArray(previous.requests)||previous.requests.length!==0||
    (previous.grantTransfers!==undefined&&!Array.isArray(previous.grantTransfers)))
   fail('V05_BUDGET_GRANT_CONFLICT');
 const entry={kind:'explicit-signed-r6-unused-grant-transfer-v1',
   fromGrantHash:previous.grantHash,toGrantHash:currentGrantHash,
   previousStateHash:hash(previous),previousState:structuredClone(previous),
   decisionId:decision.decisionId,
   candidateSha256:decision.candidateSha256};
 const next={...previous,grantHash:currentGrantHash,
   grantTransfers:[...(Array.isArray(previous.grantTransfers)?previous.grantTransfers:[]),entry]};
 store.save(next);if(hash(store.load())!==hash(next))fail('V05_BUDGET_TRANSFER_NOT_DURABLE');
 return true;
}
export function issueControlledPersonalFlow({r6Permit,decision,sessionId,contractHash,candidateSha256,profileDir,routeHash}){
 if(!r6Permit||typeof r6Permit!=='object'||!Object.isFrozen(r6Permit))fail('V05_PERSONAL_FLOW_R6_REQUIRED');
 validateDecision(decision,{sessionId,contractHash,profileDir,routeHash});if(decision.candidateSha256!==candidateSha256)fail('V05_PERSONAL_FLOW_CANDIDATE_CONFLICT');
 const permit=Object.freeze({});capabilities.set(permit,{r6Permit,decision:structuredClone(decision),used:false});return permit;
}
export function consumeControlledPersonalFlow(permit,r6Permit){
 const r=capabilities.get(permit);if(!r||r.used||r.r6Permit!==r6Permit)fail('V05_PERSONAL_FLOW_CAPABILITY_INVALID');r.used=true;return structuredClone(r.decision);
}
export function createPersonalFlowRuntime({ctx,Llm,sessionId,decision,committed,stateDir,index,planningMeter,seedSupply,currentRouteHash,controlledEnrollment}){
 const restoring=Boolean(committed),profileDir=ctx.get('profileContext').dir;
 if(restoring){
  if(committed.version!==1||committed.kind!=='v05-persisted-personal-flow-v1'||!controlledEnrollment||hash(committed.r6Binding)!==hash(controlledEnrollment)||committed.decisionHash!==hash(committed.decision))fail('V05_PERSONAL_FLOW_RESTORE_BINDING_CONFLICT');
  decision=committed.decision;
 }
 const contractHash=restoring?controlledEnrollment.contractHash:seedSupply?.contractHash;
 validateDecision(decision,{sessionId,contractHash,profileDir,routeHash:currentRouteHash()});
 if(!seedSupply||seedSupply.sessionHash!==hash(JSON.stringify(sessionId))||seedSupply.contractHash!==contractHash||seedSupply.rowsSha256!==hash(seedSupply.rows)||!Array.isArray(seedSupply.rows))fail('V05_PERSONAL_FLOW_APPROVED_SEED_REQUIRED');
 let lastInputCapacity=null;let attemptedSourceAudit=null,approvedSourceAudit=committed?.sourceAudit??null;
 let closed=false,busy=false,latestGeneration=0,supply=structuredClone(seedSupply),lookup=createPreparedV05Provider(supply.rows.map(({selector,digest})=>({selector,digest})));
 const sourceEvidenceStore=createSourceEvidenceStore(stateDir),verifiedEvidence=new Set();
 const assertSourceEvidence=()=>{
  for(const row of supply.rows){
   if(row.review?.kind!=='v05-authorized-flash-flow-result-v1')continue;
   if(row.review.policyHash!==producerPolicy)fail('SOURCE_ALIAS_OLD_FLOW_POLICY_REQUIRES_DECISION');
   const d=row.digest,packet=sourceEvidenceStore.loadAccepted(d.evidenceManifestSha256),scope={sessionId,generation:row.selector.generation,firstOrdinal:d.processedThroughOrdinal+1,sourcePrefix:d.sourcePrefix};
   if(packet.aliasMap?.scope?.generation!==scope.generation||index.checkpointAt(d.sourcePrefix.endSeq).digest!==d.sourcePrefix.hash)fail('SOURCE_ALIAS_RESTORE_SCOPE_CONFLICT');
   // Always reread/hash the evidence, even for cached committed generations.
   // Re-extract source text only once per immutable verified evidence hash.
   const key=hash(packet);
   if(!verifiedEvidence.has(key)){
    const {sources}=extractNativeDialogue(index.canonicalPrefix(),{firstOrdinal:scope.firstOrdinal});
    verifySourceEvidence(packet,{scope,sources,digest:d,promptSha256,policyHash:draftPolicy});verifiedEvidence.add(key);
   }else if(packet.evidenceHash!==d.evidenceManifestSha256||d.visibleText!=='【旧史摘要候选｜后期整理，非原话、非当前直接记忆】\n'+packet.resolvedText)fail('SOURCE_ALIAS_CACHED_EVIDENCE_CONFLICT');
  }
 };
 assertSourceEvidence();
 const raw=shadowPersonalFlowBudget(stateDir),old=raw.load();if(restoring&&!old)fail('V05_PERSONAL_FLOW_BUDGET_MISSING');
 let expected=hash(old);
 const store={load(){const v=raw.load();if(hash(v)!==expected)fail('V05_PERSONAL_FLOW_BUDGET_CHANGED');if(v&&(v.version!==1||v.checksum!==hash(v.state)||!Number.isSafeInteger(v.state?.calls)||v.state.calls<0||!Number.isFinite(v.state.charged)||v.state.charged<0||!Number.isFinite(v.state.held)||v.state.held<0||typeof v.state.stopped!=='boolean'))fail('V05_PERSONAL_FLOW_BUDGET_INVALID');return v?structuredClone(v.state):null;},save(v){const envelope={version:1,state:v,checksum:hash(v)};raw.save(envelope);const readback=raw.load();if(hash(readback)!==hash(envelope))fail('V05_PERSONAL_FLOW_BUDGET_WRITE_UNCONFIRMED');expected=hash(readback);}};
 const prior=store.load();if(restoring&&(!committed.minimumBudget||prior.calls<committed.minimumBudget.calls||prior.charged<committed.minimumBudget.charged))fail('V05_PERSONAL_FLOW_BUDGET_ROLLED_BACK');
 rebindUnusedPersonalFlowBudget({store,decision,restoring});
 const cap=authorizePersonalFlow(decision,{budgetStore:store});
 const assertLive=signal=>{if(closed)fail('V05_PERSONAL_FLOW_CLOSED');signal?.throwIfAborted();if(currentRouteHash()!==decision.routeHash)fail('V05_PERSONAL_FLOW_ROUTE_CHANGED');};
 return {assertSourceEvidence,peek:scope=>{assertSourceEvidence();return lookup(scope);},get sourceDiagnostics(){return structuredClone({lastAttempt:attemptedSourceAudit,lastApproved:approvedSourceAudit,promptSha256,lastInputCapacity});},
  snapshot(){assertSourceEvidence();const b=store.load();return {approvedSupply:structuredClone(supply),personalFlow:{version:1,kind:'v05-persisted-personal-flow-v1',decision:structuredClone(decision),decisionHash:hash(decision),minimumBudget:{calls:b.calls,charged:b.charged},...(approvedSourceAudit?{sourceAudit:structuredClone(approvedSourceAudit)}:{})}};},
  close(){closed=true;},
  async ensure(scope,{events,signal}){
   assertLive(signal);assertSourceEvidence();if(busy)fail('V05_PERSONAL_FLOW_ALREADY_PREPARING');
   const ends=events.filter(e=>e.type==='turn/end'),n=scope.firstOrdinal,last=ends[n-1];
   if(scope.sessionId!==sessionId||!Number.isSafeInteger(n)||n<1||n>ends.length-200||scope.processedThroughOrdinal!==n-1||last?.seq!==scope.sourcePrefix?.endSeq||index.checkpointAt(last.seq).digest!==scope.sourcePrefix.hash)fail('V05_PERSONAL_FLOW_SOURCE_SCOPE_CONFLICT');
   if(extendSourceCheckpoint({events:0,digest:'0'.repeat(64)},events.slice(0,last.seq+1)).digest!==scope.sourcePrefix.hash)fail('V05_PERSONAL_FLOW_SOURCE_BODY_CHANGED');
   const existing=lookup(scope);if(existing){if(existing.sourcePrefix.hash!==scope.sourcePrefix.hash)fail('V05_PERSONAL_FLOW_EXISTING_SOURCE_CONFLICT');return;}
   const b=store.load();if(b.stopped||b.held>0)fail('V05_PERSONAL_FLOW_PREVIOUS_FAILURE_REQUIRES_DECISION');
   busy=true;
   try{
    const {sources,audit}=extractNativeDialogue(events,{firstOrdinal:n});attemptedSourceAudit=audit;
    const requestPrice=req=>{const text=req.messages[1].content,q={provider:'deepseek-account',model:'deepseek-flash',messages:[Llm.createSystemMessage(req.messages[0].content),Llm.createUserMessage({source:{kind:'v05-draft-source'},content:[{type:'text',text}]})],tools:[]},tokens=planningMeter.measure(q).totalTokens;lastInputCapacity={planningTokens:tokens,warningTokens:680000,warningRemaining:680000-tokens,modelContext:decision.inputContextLimit,maximumOutputTokens:32768,additionalHeadroom:65536,serviceMeasured:false};return {allowed:tokens<680000&&tokens+32768+65536<decision.inputContextLimit,planningTokens:tokens,serviceMeasured:false};};
    const result=await produceAndAuthorize(cap,{...scope,sources,targetTokens:5000},{environmentId:profileDir,sourceEvidenceStore,measureRequest:requestPrice,
     reserveCharge:()=>({maximumCost:maximumA1ChargeCNY(decision),strictBudgetBound:true}),
     settleCharge:r=>normalizedUsageChargeCNY(r.usage,decision),
     callFlash:async(req,{kind,requestHash})=>{assertLive(signal);let usage;const send=publicFlashTransport(ctx,Llm,{provider:'deepseek-account',jobId:'v05-draft-job:'+requestHash,maxOutputTokens:32768,signal,onUsage:u=>{usage=u;},onPrepared:model=>{assertPreparedV05DirectFlash(model);const c=model?.context?.contextWindow;if(!Number.isSafeInteger(c)||c<1||c>decision.inputContextLimit||requestPrice(req).planningTokens+32768+65536>=c)fail('V05_PERSONAL_FLOW_MODEL_CAPACITY_UNVERIFIED');}});const text=await send(req);assertLive(signal);return {text,usage};}
    });
    assertLive(signal);createApprovedV05Provider([result.row],{verifyApproval:x=>verifyAuthorizedFlow(cap,x)});
    approvedSourceAudit=audit;
    const rows=[...supply.rows,result.row];latestGeneration=Math.max(latestGeneration,scope.generation);
    // Only the current/future prepared supply needs to accompany a committed
    // generation. Raw history stays in its original log, never in this metadata.
    supply={...supply,rows:rows.filter(r=>r.selector.generation>=latestGeneration)};supply.rowsSha256=hash(supply.rows);assertSourceEvidence();lookup=createPreparedV05Provider(rows.map(({selector,digest})=>({selector,digest})));
   }catch(error){store.save({...store.load(),stopped:true});throw error;}finally{busy=false;}
  }
 };
}
