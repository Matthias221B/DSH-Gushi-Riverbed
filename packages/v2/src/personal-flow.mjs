// On-demand interface, not a service or second reviewer. No model/key lookup.
import crypto from 'node:crypto';import fs from 'node:fs';
import {prepareDraft,generateDraft,policyHash as draftPolicy,promptSha256} from './flash-draft-bridge.mjs';
import {makeFrozenDigest,digestTextHash,v1SessionHash} from './v05-frozen-digest.mjs';
import {approvalScopeSha256} from './v05-approved-provider.mjs';
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const deny=code=>{throw Object.assign(new Error(code),{code});};
export const FLOW_KIND='v05-authorized-flash-flow-result-v1';
export const policyHash=hash({draftPolicy,implementation:hash(fs.readFileSync(new URL(import.meta.url),'utf8'))});
const grants=new WeakMap();
export function authorizePersonalFlow(decision,{budgetStore}={}){
 if(decision?.scope!=='v05-personal-flash-flow-v1'||!decision.decisionId||!decision.sessionId||decision.policyHash!==policyHash||decision.model!=='deepseek-flash'||!Number.isSafeInteger(decision.maxCalls)||decision.maxCalls<1||!Number.isFinite(decision.maxCost)||decision.maxCost<0||!['mock','real'].includes(decision.mode)||decision.mode==='real'&&decision.maxCost<=0||decision.allowAdopt!==true)deny('V05_EXPLICIT_PERSONAL_FLOW_DECISION_REQUIRED');
 if(decision.maxCalls>1000||decision.maxCost>60)deny('V05_FLOW_CUMULATIVE_BUDGET_CEILING_EXCEEDED');
 if(!budgetStore||typeof budgetStore.load!=='function'||typeof budgetStore.save!=='function')deny('V05_DURABLE_BUDGET_STORE_REQUIRED');
 const grantHash=hash(decision),prior=budgetStore.load();if(prior&&prior.grantHash!==grantHash)deny('V05_BUDGET_GRANT_CONFLICT');
 if(prior&&(!Array.isArray(prior.requests)||prior.requests.length!==prior.calls))deny('V05_BUDGET_RECORDS_INCOMPATIBLE');
 if(!prior)budgetStore.save({grantHash,calls:0,charged:0,held:0,stopped:false,requests:[]});
 const cap=Object.freeze({});grants.set(cap,{decision:structuredClone(decision),grantHash,budgetStore,issued:new Map(),busy:false});return cap;
}
function stateOf(cap){const g=grants.get(cap);if(!g)deny('V05_FLOW_CAPABILITY_REQUIRED');return g;}
async function reserveAndCall(g,request,{callFlash,measureRequest,reserveCharge,settleCharge},kind){
 const quote=await measureRequest(request);if(quote?.allowed!==true)deny('V05_FLOW_INPUT_CAPACITY_BLOCKED');
 const s=g.budgetStore.load();if(s.stopped||s.calls>=g.decision.maxCalls)deny('V05_FLOW_CALL_LIMIT');
 const reservation=g.decision.mode==='mock'?{maximumCost:0}:await reserveCharge?.({request,kind,quote});
 if(!reservation||!Number.isFinite(reservation.maximumCost)||reservation.maximumCost<0||g.decision.mode==='real'&&reservation.strictBudgetBound!==true)deny('V05_FLOW_STRICT_COST_BOUND_REQUIRED');
 if(s.charged+s.held+reservation.maximumCost>g.decision.maxCost)deny('V05_FLOW_COST_LIMIT');
 const trace={ordinal:s.calls+1,kind,requestHash:hash(request),sourceScopeHash:g.currentScopeHash,promptSha256,planningTokens:quote.planningTokens??null,reservedCost:reservation.maximumCost,startedAt:new Date().toISOString(),status:'reserved'};
 const next={...s,calls:s.calls+1,held:s.held+reservation.maximumCost,requests:[...s.requests,trace]};g.budgetStore.save(next);if(hash(g.budgetStore.load())!==hash(next))deny('V05_FLOW_RESERVATION_NOT_DURABLE');
 try{
  const response=await callFlash(request,{kind,requestHash:hash(request)});if(typeof response?.text!=='string'||!response.text.trim())deny('V05_FLOW_EMPTY_RESPONSE');
  const cost=g.decision.mode==='mock'?0:await settleCharge?.(response,reservation);if(!Number.isFinite(cost)||cost<0||cost>reservation.maximumCost){g.budgetStore.save({...next,stopped:true});deny('V05_FLOW_COST_BOUND_VIOLATION');}
  const usage=response.usage?Object.fromEntries(['inputTokens','cacheReadTokens','cacheWriteTokens','outputTokens','totalTokens'].filter(k=>response.usage[k]!==undefined).map(k=>[k,response.usage[k]])):null;
  g.budgetStore.save({...next,held:next.held-reservation.maximumCost,charged:next.charged+cost,requests:[...next.requests.slice(0,-1),{...trace,status:'settled',finishedAt:new Date().toISOString(),usage,chargedCost:cost,adoptionValidation:'pending'}]});return response;
 }catch(e){const actual=g.budgetStore.load();g.budgetStore.save({...actual,stopped:true});throw e;}
}
export async function produceAndAuthorize(cap,scope,io){
 const g=stateOf(cap);if(g.busy)deny('V05_FLOW_ALREADY_PREPARING');if(scope.sessionId!==g.decision.sessionId)deny('V05_FLOW_SESSION_CONFLICT');g.busy=true;let startedCalls;
 try{
  if(g.decision.environmentId&&io.environmentId!==g.decision.environmentId)deny('V05_FLOW_ENVIRONMENT_CONFLICT');
  const state=g.budgetStore.load();startedCalls=state.calls;if(state.calls+1>g.decision.maxCalls)deny('V05_FLOW_A1_CALL_BUDGET');
  g.currentScopeHash=hash({sessionId:scope.sessionId,generation:scope.generation,firstOrdinal:scope.firstOrdinal,sourcePrefix:scope.sourcePrefix});
  const requestHashes=[],job=prepareDraft({...scope,targetTokens:5000});
  const result=await generateDraft(job,{grant:{scope:'v05-personal-flash-draft-only',policyHash:draftPolicy,requestHash:job.requestHash,sourceRowsHash:job.sourceRowsHash,sourceMapHash:job.sourceMapHash,maxCalls:1},sourceEvidenceStore:io.sourceEvidenceStore,measureRequest:io.measureRequest,callFlash:async request=>{const r=await reserveAndCall(g,request,io,'summary-A1');requestHashes.push(r.requestHash??hash(request));return r.text;}});
  const digest=makeFrozenDigest({...result.digest,reviewProofSha256:hash({kind:FLOW_KIND,grantHash:g.grantHash,policyHash,requestHashes,bodyHash:result.digest.visibleTextSha256})});
  const selector=result.selector,review={version:1,kind:FLOW_KIND,flowGrantHash:g.grantHash,policyHash,resultHash:digest.documentHash,approvedScopeSha256:approvalScopeSha256(selector,digest)};
  const settled=g.budgetStore.load();g.budgetStore.save({...settled,requests:settled.requests.map((r,i)=>i===settled.requests.length-1?{...r,adoptionValidation:'flow-authorized',resultHash:digest.documentHash}:r)});
  const row={selector,digest,review};g.issued.set(digest.documentHash,structuredClone(review));return {row,requestHashes,scopeHash:hash(scope),summaryLocalTokens:result.outputLocalTokens,proofKind:FLOW_KIND,independentHumanReview:false};
 }catch(error){const state=g.budgetStore.load();g.budgetStore.save({...state,stopped:true,requests:state.requests.map((r,i)=>startedCalls!==undefined&&state.calls>startedCalls&&i===state.requests.length-1?{...r,adoptionValidation:'rejected-or-not-issued'}:r)});throw error;}finally{g.busy=false;}
}
export function verifyAuthorizedFlow(cap,{review,digest}){
 const g=stateOf(cap),saved=g.issued.get(digest.documentHash);if(!saved||hash(saved)!==hash(review))return null;
 return {kind:FLOW_KIND,flowGrantHash:g.grantHash,policyHash,approvedScopeSha256:saved.approvedScopeSha256,decision:'flow-authorized'};
}
