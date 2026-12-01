import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {createV2PersonalFlowRuntime,V2_RUNTIME_POLICY_HASH} from '../src/v2-personal-flow.mjs';
import {V2_EXECUTION_POLICY_HASH} from '../src/v2-summary-execution.mjs';
import {createV2RollbackRuntime,issueControlledV2Rollback,V2_ROLLBACK_POLICY_HASH} from '../src/v2-rollback-flow.mjs';
import {runtimeFlowPolicyHash} from '../src/v05-personal-flow-runtime.mjs';
import {policyHash} from '../src/personal-flow.mjs';
import {v1SessionHash} from '../src/v05-frozen-digest.mjs';
import {shadowPersonalFlowBudget,shadowV2SummaryBudget} from '../src/recall-state.mjs';

const hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'v2-rollback-budget-'));
const sessionId='ISOLATED_BUDGET_ONLY',environmentId='ISOLATED_BUDGET_PROFILE';
const controlledEnrollment={contractHash:hash('contract'),nonceHash:hash('nonce')};
const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
const trust={publicKey:publicKey.export({type:'spki',format:'pem'}),candidateSha256:hash('isolated-source')};
const approve=decision=>crypto.sign(null,Buffer.from(JSON.stringify(decision)),privateKey).toString('base64');
const legacyDecision={scope:'v05-personal-flash-flow-v1',sessionId,decisionId:'ISOLATED_OLD_GRANT',
 environmentId,contractHash:controlledEnrollment.contractHash,routeHash:hash({}),candidateSha256:trust.candidateSha256,
 runtimePolicyHash:runtimeFlowPolicyHash,policyHash,model:'deepseek-flash',mode:'real',allowAdopt:true,
 currency:'CNY',priceBasis:'operator-confirmed-route-ceiling-CNY-per-million',
 verifiedPeakPrices:{inputMiss:1,inputHit:.2,output:2},inputContextLimit:1048576,maxCalls:10,maxCost:10};
// This fixture covers budget migration only. It contains no dialogue and makes
// no claim about Session protection, native provider traffic or factual review.
const previousBudget={grantHash:hash(legacyDecision),calls:2,charged:3,held:0,stopped:false,
 requests:[{ordinal:1,status:'settled',chargedCost:1},{ordinal:2,status:'settled',chargedCost:2}]};
const legacyFlow={version:1,kind:'v05-persisted-personal-flow-v1',decision:legacyDecision,
 decisionHash:hash(legacyDecision),minimumBudget:{calls:2,charged:3},r6Binding:controlledEnrollment};
const decision={...legacyDecision,scope:'v2-controlled-continuation-v1',decisionId:'ISOLATED_V2_GRANT',
 provider:'deepseek-account',policyHash:V2_EXECUTION_POLICY_HASH,runtimePolicyHash:V2_RUNTIME_POLICY_HASH,
 previousBudgetHash:hash(previousBudget),previousFlowHash:hash(legacyFlow),r6BindingHash:hash(controlledEnrollment),
 maxOutputTokens:32768,maxFormatRetries:1};
const legacyStore=shadowPersonalFlowBudget(stateDir),v2Store=shadowV2SummaryBudget(stateDir);
const saveLegacy=state=>legacyStore.save({version:1,state,checksum:hash(state)});
saveLegacy(previousBudget);
let modelCalls=0;
const ctx={get:name=>name==='profileContext'?{dir:environmentId}:null,sessions:{get:()=>undefined},
 llm:{prepareCall(){modelCalls++;throw Error('NO_MODEL_CALL_ALLOWED');}}};
const common={ctx,Llm:{},sessionId,environmentId,stateDir,index:{canonicalPrefix:()=>[]},
 currentRouteHash:()=>hash({}),controlledEnrollment,assertAuthority(){},trust};
const seedSupply={version:1,contractHash:controlledEnrollment.contractHash,candidateSha256:trust.candidateSha256,
 sessionHash:v1SessionHash(sessionId),rows:[],rowsSha256:hash([]),r6Binding:controlledEnrollment};
const flow=createV2PersonalFlowRuntime({...common,continuation:{decision,approval:approve(decision)},
 previousBudget,legacyFlow,seedSupply});
const v2Budget={version:1,kind:'v2-summary-budget-v1',decisionHash:hash(decision),calls:1,held:0,charged:.1,
 stopped:false,requests:[{ordinal:1,status:'settled',validation:'accepted'}],outputs:{}};
v2Store.save({...v2Budget,checksum:hash(v2Budget)});
const priorFlow=flow.snapshot().personalFlow;
flow.close();
const rollback={scope:'v2-controlled-rollback-v1',decisionId:'ISOLATED_RETURN',sessionId,environmentId,
 candidateSha256:trust.candidateSha256,previousFlowHash:hash(priorFlow),policyHash:V2_ROLLBACK_POLICY_HASH,
 totalMaxCalls:10,totalMaxCost:10,legacyDecision:{...legacyDecision,decisionId:'ISOLATED_REBOUND',maxCalls:9,maxCost:9}};
const authorization=d=>({decision:d,approval:approve(d),committed:priorFlow,controlledEnrollment,sessionId,
 environmentId,trust,assertAuthority(){}});
const before=hash(legacyStore.load()),v2Before=hash(v2Store.load());
assert.throws(()=>issueControlledV2Rollback({...authorization(rollback),approval:approve({...rollback,totalMaxCost:9})}),
 {code:'V2_ROLLBACK_SIGNATURE_INVALID'});
assert.equal(hash(legacyStore.load()),before);
const excessive={...rollback,legacyDecision:{...rollback.legacyDecision,maxCalls:10}};
assert.throws(()=>createV2RollbackRuntime({...common,seedSupply,priorFlow,
 permit:issueControlledV2Rollback(authorization(excessive))}),{code:'V2_ROLLBACK_CUMULATIVE_BUDGET_EXCEEDED'});
assert.equal(hash(legacyStore.load()),before);
const permit=issueControlledV2Rollback(authorization(rollback));
const runtime=createV2RollbackRuntime({...common,seedSupply,priorFlow,permit});
const current=legacyStore.load().state;
assert.equal(current.calls,2);assert.equal(current.charged,3);assert.equal(current.held,0);
assert.deepEqual(current.requests,previousBudget.requests);
assert.deepEqual(current.grantTransfers[0].beforeState,previousBudget);
assert.equal(hash(v2Store.load()),v2Before);
const committed=runtime.snapshot().personalFlow;
assert.deepEqual(committed.combinedMinimumBudget,{calls:3,charged:3.1});
runtime.close();
assert.throws(()=>createV2RollbackRuntime({...common,seedSupply,priorFlow,permit}),{code:'V2_ROLLBACK_PERMIT_INVALID'});
const cold=createV2RollbackRuntime({...common,seedSupply,committed});
assert.deepEqual(cold.snapshot().personalFlow,committed);
assert.equal(legacyStore.load().state.grantTransfers.length,1);
cold.close();
saveLegacy({...legacyStore.load().state,charged:2});
assert.throws(()=>createV2RollbackRuntime({...common,seedSupply,committed}),{code:'V05_PERSONAL_FLOW_BUDGET_ROLLED_BACK'});
assert.equal(modelCalls,0);
console.log(JSON.stringify({status:'PASS',scope:'isolated budget fixture only',priorCalls:2,priorCharged:3,
 v2Calls:1,v2Charged:.1,originalTracesPreserved:true,combinedMinimumCalls:3,combinedMinimumCharged:3.1,
 forgedSignatureRejected:true,excessLimitRejected:true,coldReadPreservedTransfer:true,
 budgetRollbackRejected:true,modelCalls,stateDir}));
