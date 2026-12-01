import crypto from 'node:crypto';
import fs from 'node:fs';
import {createV2PersonalFlowRuntime} from './v2-personal-flow.mjs';
import {createPersonalFlowRuntime,runtimeFlowPolicyHash} from './v05-personal-flow-runtime.mjs';
import {policyHash} from './personal-flow.mjs';
import {shadowPersonalFlowBudget} from './recall-state.mjs';
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const permits=new WeakMap();
export const V2_ROLLBACK_POLICY_HASH=hash({version:2,runtimeFlowPolicyHash,policyHash,implementation:hash(fs.readFileSync(new URL(import.meta.url)))});

function verifyControlledRollback({decision:d,approval,committed,controlledEnrollment,sessionId,environmentId,trust,assertAuthority}){
 if(typeof assertAuthority!=='function')fail('V2_ACTIVE_R6_REQUIRED');
 assertAuthority();
 const old=committed?.legacyFlow,legacy=d?.legacyDecision;
 if(d?.scope!=='v2-controlled-rollback-v1'||d.previousFlowHash!==hash(committed)||
    d.policyHash!==V2_ROLLBACK_POLICY_HASH||d.sessionId!==sessionId||d.environmentId!==environmentId||
    d.candidateSha256!==trust?.candidateSha256||!d.decisionId||
    committed?.kind!=='v2-persisted-personal-flow-v1'||committed.decision?.mode!=='real'||
    hash(committed.r6Binding)!==hash(controlledEnrollment)||old?.kind!=='v05-persisted-personal-flow-v1'||
    old.decisionHash!==hash(old.decision)||committed.decision.previousFlowHash!==hash(old)||
    legacy?.sessionId!==sessionId||legacy.environmentId!==environmentId||
    legacy.runtimePolicyHash!==runtimeFlowPolicyHash||legacy.policyHash!==policyHash||
    !Number.isSafeInteger(d.totalMaxCalls)||d.totalMaxCalls<1||d.totalMaxCalls>committed.decision.maxCalls||
    !Number.isFinite(d.totalMaxCost)||d.totalMaxCost<=0||d.totalMaxCost>committed.decision.maxCost||
    !Number.isSafeInteger(legacy.maxCalls)||legacy.maxCalls<1||legacy.maxCalls<committed.previousBudget?.calls||
    !Number.isFinite(legacy.maxCost)||legacy.maxCost<=0||legacy.maxCost<committed.previousBudget?.charged||!legacy.decisionId||
    hash(legacy)!==hash({...old.decision,candidateSha256:d.candidateSha256,decisionId:legacy.decisionId,
      maxCalls:legacy.maxCalls,maxCost:legacy.maxCost}))
  fail('V2_ROLLBACK_EXPLICIT_SCOPE_REQUIRED');
 const key=crypto.createPublicKey(trust.publicKey);
 if(key.asymmetricKeyType!=='ed25519'||typeof approval!=='string'||
    !crypto.verify(null,Buffer.from(JSON.stringify(d)),key,Buffer.from(approval,'base64')))
  fail('V2_ROLLBACK_SIGNATURE_INVALID');
}

export function issueControlledV2Rollback(args){
 verifyControlledRollback(args);
 const permit=Object.freeze({});
 permits.set(permit,{decision:structuredClone(args.decision),approval:args.approval,used:false});
 return permit;
}

// This explicit transition is limited to a no-network synthetic host.
// Existing real account budgets are never migrated or reset by this path.
export function issueIsolatedV2Rollback({decision,committed,controlledEnrollment,sessionId,environmentId}){
 const d=decision?.legacyDecision;
 if(!sessionId?.startsWith('SYNTHETIC_')||decision?.scope!=='v2-isolated-rollback-v1'||
    decision.previousFlowHash!==hash(committed)||decision.policyHash!==V2_ROLLBACK_POLICY_HASH||
    !decision.decisionId||committed?.kind!=='v2-persisted-personal-flow-v1'||
    hash(committed.r6Binding)!==hash(controlledEnrollment)||d?.sessionId!==sessionId||
    d.environmentId!==environmentId||d.contractHash!==controlledEnrollment.contractHash||
    d.runtimePolicyHash!==runtimeFlowPolicyHash||d.policyHash!==policyHash||
    d.mode!=='real'||d.allowAdopt!==true||d.currency!=='CNY'||
    !Number.isSafeInteger(decision.totalMaxCalls)||decision.totalMaxCalls<1||decision.totalMaxCalls>1000||
    !Number.isFinite(decision.totalMaxCost)||decision.totalMaxCost<=0||decision.totalMaxCost>60)
  fail('V2_ROLLBACK_EXPLICIT_SCOPE_REQUIRED');
 const permit=Object.freeze({});
 permits.set(permit,{decision:structuredClone(decision),used:false});
 return permit;
}
export function createV2RollbackRuntime({
 permit,committed,priorFlow,ctx,Llm,sessionId,environmentId,stateDir,index,
 currentRouteHash,controlledEnrollment,assertAuthority,mockTransport,seedSupply,planningMeter,trust,
}){
 const grant=permits.get(permit),real=(grant?.decision??committed?.decision)?.scope==='v2-controlled-rollback-v1';
 if(typeof assertAuthority!=='function'||(real?mockTransport!==undefined:
    !sessionId?.startsWith('SYNTHETIC_')||typeof mockTransport!=='function'))
  fail('V2_ROLLBACK_REAL_AUTHORITY_NOT_CONNECTED');
 assertAuthority();
 let decision,legacyCommitted,approval;
 if(committed){
  if(permit||committed.kind!=='v2-compatibility-rollback-v1'||
     committed.decisionHash!==hash(committed.decision)||
     hash(committed.r6Binding)!==hash(controlledEnrollment))
   fail('V2_ROLLBACK_RESTORE_CONFLICT');
  decision=committed.decision;priorFlow=committed.priorFlow;legacyCommitted=committed.legacy;approval=committed.approval;
 }else{
  const p=permits.get(permit);
  if(!p||p.used||p.decision.previousFlowHash!==hash(priorFlow))fail('V2_ROLLBACK_PERMIT_INVALID');
  p.used=true;decision=p.decision;approval=p.approval;
 }
 if(decision.previousFlowHash!==hash(priorFlow)||decision.policyHash!==V2_ROLLBACK_POLICY_HASH||
    decision.legacyDecision.sessionId!==sessionId||decision.legacyDecision.environmentId!==environmentId)
  fail('V2_ROLLBACK_DECISION_CHANGED');
 if(real)verifyControlledRollback({decision,approval,committed:priorFlow,controlledEnrollment,sessionId,environmentId,trust,assertAuthority});
 const reader=createV2PersonalFlowRuntime({ctx,Llm,sessionId,stateDir,environmentId,index,currentRouteHash,
  controlledEnrollment,assertAuthority,mockTransport,committed:priorFlow,paused:true,trust});
 const readerSnapshot=reader.snapshot();
 if(readerSnapshot.personalFlow.pendingChargeReservation?.held>0)fail('V2_ROLLBACK_UNCONFIRMED_CHARGE_REQUIRES_REVIEW');
 const v2Budget=readerSnapshot.personalFlow.minimumBudget;
 if(decision.legacyDecision.maxCalls+v2Budget.calls>decision.totalMaxCalls||
    decision.legacyDecision.maxCost+v2Budget.charged>decision.totalMaxCost)
  fail('V2_ROLLBACK_CUMULATIVE_BUDGET_EXCEEDED');
 if(real){
  const store=shadowPersonalFlowBudget(stateDir),record=store.load(),nextHash=hash(decision.legacyDecision);
  if(!record||record.version!==1||record.checksum!==hash(record.state))fail('V2_ROLLBACK_PRIOR_BUDGET_INVALID');
  if(record.state.grantHash!==nextHash){
   if(committed||hash(record.state)!==hash(priorFlow.previousBudget))fail('V2_ROLLBACK_PRIOR_BUDGET_CHANGED');
   const transfer={kind:'explicit-signed-v2-rollback-transfer-v1',decisionHash:hash(decision),
    beforeHash:hash(record.state),beforeState:structuredClone(record.state)};
   const state={...record.state,grantHash:nextHash,grantTransfers:[...(record.state.grantTransfers??[]),transfer]};
   const next={version:1,state,checksum:hash(state)};
   store.save(next);if(hash(store.load())!==hash(next))fail('V2_ROLLBACK_TRANSFER_NOT_DURABLE');
  }else if(record.state.grantTransfers?.at(-1)?.decisionHash!==hash(decision))fail('V2_ROLLBACK_TRANSFER_MISSING');
 }
 // No ambient DSH model service is reachable from this isolated entry.
 // The existing public V1 transport still handles the synthetic stream.
 const legacyContext=real?ctx:{get:name=>name==='profileContext'?{dir:environmentId}:ctx.get(name),llm:{
  async prepareCall(config){
   return {config,context:{contextWindow:decision.legacyDecision.inputContextLimit},
    stream:async function*(request){
     const raw={model:request.model,messages:request.messages.map(m=>({role:m.role,content:m.content.map(b=>b.text??'').join('')}))};
     const result=await mockTransport(raw,{signal:request.signal,maxOutputTokens:config.maxTokens});
     if(typeof result.text==='string')yield {type:'text-delta',text:result.text};
     if(result.usage)yield {type:'usage',usage:result.usage};
     if(result.finished)yield {type:'finish',reason:{kind:result.finishReason}};
    }};
  },
 }};
 const legacy=createPersonalFlowRuntime({ctx:legacyContext,Llm,sessionId,stateDir,index,currentRouteHash,controlledEnrollment,
  planningMeter,seedSupply,decision:decision.legacyDecision,committed:legacyCommitted});
 let closed=false;
 const assert=()=>{assertAuthority();if(closed)fail('V2_ROLLBACK_CLOSED');reader.assertSourceEvidence();legacy.assertSourceEvidence();};
 return {
  isV1ReturnRuntime:true,
  close(){closed=true;reader.close();legacy.close();},
  assertSourceEvidence:assert,
  peek(scope){assert();return legacy.peek(scope);},
  async ensure(scope,options){assert();await legacy.ensure(scope,options);assert();},
  snapshot(){
   assert();
   const current=legacy.snapshot();
   const min=current.personalFlow.minimumBudget;
   if(min.calls+v2Budget.calls>decision.totalMaxCalls||min.charged+v2Budget.charged>decision.totalMaxCost)
    fail('V2_ROLLBACK_CUMULATIVE_BUDGET_EXCEEDED');
   // Only the generation controller persists this snapshot on success.
   // Once its supply has only schema 1 rows, original R573 can cold-read it.
   if(current.approvedSupply.rows.length&&current.approvedSupply.rows.every(r=>r.digest.schemaVersion===1))
    return current;
   return {approvedSupply:current.approvedSupply,personalFlow:{
    version:1,kind:'v2-compatibility-rollback-v1',decision,decisionHash:hash(decision),...(real?{approval}:{}),
    priorFlow,legacy:{...current.personalFlow,r6Binding:controlledEnrollment},
    r6Binding:controlledEnrollment,
    combinedMinimumBudget:{calls:min.calls+v2Budget.calls,charged:min.charged+v2Budget.charged},
   }};
  },
 };
}
