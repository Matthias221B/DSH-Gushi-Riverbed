import {invokeV52Day,V52_DAYBOOK_POLICY} from './v52-daybook.mjs';
import {callBailianOverview,V2_BAILIAN_OVERVIEW_POLICY} from './v2-bailian-overview.mjs';
import {prepareTieredOverviewBundle,V2_TIERED_ARCHIVE_POLICY} from './v2-tiered-archive.mjs';
/** Opt-in V2 summary candidate execution, reusing V1's source, transport,
 * tokenizer, charge formulas, evidence and approval contracts.
 * Does NOT auto-start, modify a live Session, or grant fact review.
 */
import crypto from 'node:crypto';import fs from 'node:fs';import path from 'node:path';
import {selectVerifiedV2Days,verifiedV1SummaryHost} from './v2-history-days.mjs';
import {planV2Daybook,inspectV2Daybook,planV2Overview,inspectV2Overview,stageV2OverviewForExistingV1,V2_SUMMARY_PROMPT_HASHES} from './v2-summary-plan.mjs';
import {verifyFrozenDigest} from './v05-frozen-digest.mjs';
import {resolveHistoryCheckpointLineage} from './one-time-history-revision.mjs';
import {adoptedDaybookFor} from './legacy-daybook-adoption.mjs';
import {prepareSummaryFormatRetry} from './summary-format-retry.mjs';
import {chooseReferenceLength,issueReferenceLengthChoice,issueFirstCompleteOverviewChoice} from './summary-length-choice.mjs';
import {createApprovedV05Provider} from './v05-approved-provider.mjs';
import {maximumA1ChargeCNY,normalizedUsageChargeCNY} from './v05-personal-flow-runtime.mjs';
import {publicFlashTransport} from './flash-draft-bridge.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
import {shadowV2SummaryBudget} from './recall-state.mjs';
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const fail=(code,details={},cause)=>{throw Object.assign(new Error(code,cause?{cause}:undefined),{code,details});};

/** Keep the V1 bridge and its signed policy unchanged. Only new V2 summary
 * dispatches request low, and never dispatch under a different resolved tier. */
export function prepareV2LowSummaryTransport(ctx,Llm,options){
 const context={sessions:ctx.sessions,llm:{prepareCall(config,signal){
  return ctx.llm.prepareCall({...config,reasoningEffort:'low'},signal);
 }}};
 return publicFlashTransport(context,Llm,{...options,onPrepared(prepared){
  if(prepared.config?.reasoningEffort!=='low')fail('V2_PREPARED_REASONING_EFFORT_MISMATCH');
  options.onPrepared?.(prepared);
 }});
}

const HEX=/^[a-f0-9]{64}$/;
export const V2_EXECUTION_POLICY_HASH=sha({version:2,prompts:V2_SUMMARY_PROMPT_HASHES,v52Daybook:V52_DAYBOOK_POLICY,bailianOverview:V2_BAILIAN_OVERVIEW_POLICY,tieredArchive:V2_TIERED_ARCHIVE_POLICY,
 implementation:sha(fs.readFileSync(new URL(import.meta.url))),
 planner:sha(fs.readFileSync(new URL('./v2-summary-plan.mjs',import.meta.url))),
 daySource:sha(fs.readFileSync(new URL('./v2-history-days.mjs',import.meta.url))),
 formatRetry:sha(fs.readFileSync(new URL('./summary-format-retry.mjs',import.meta.url))),
 citationPresentation:sha(fs.readFileSync(new URL('./v2-citation-presentation.mjs',import.meta.url))),
 referenceLengthChoice:sha(fs.readFileSync(new URL('./summary-length-choice.mjs',import.meta.url)))});
// Reuse V1's verified CNY pricing schema and 32,768-token computation.
// Extend only the V2 high-reasoning route: both ceilings and usage must be
// explicitly authorized and fully accounted, never assume 32,768 is enough.
export function maximumV2ChargeCNY(decision){
 maximumA1ChargeCNY(decision); // strict price basis / route validation
 return (decision.inputContextLimit*decision.verifiedPeakPrices.inputMiss+decision.maxOutputTokens*decision.verifiedPeakPrices.output)/1e6;
}
export function settledV2ChargeCNY(usage,decision){
 maximumA1ChargeCNY(decision);
 if(!usage||!Number.isSafeInteger(usage.inputTokens)||usage.inputTokens<0||!Number.isSafeInteger(usage.outputTokens)||usage.outputTokens<0||
  !['cacheReadTokens','cacheWriteTokens'].every(k=>usage[k]===undefined||Number.isSafeInteger(usage[k])&&usage[k]>=0)||
  (usage.cacheWriteTokens??0)>0||usage.outputTokens>decision.maxOutputTokens)fail('V2_USAGE_INVALID_OR_ABOVE_OUTPUT_LIMIT');
 const input=usage.inputTokens+(usage.cacheReadTokens??0),total=input+usage.outputTokens;
 if(!Number.isSafeInteger(input)||input>decision.inputContextLimit||usage.totalTokens!==undefined&&usage.totalTokens!==total)fail('V2_USAGE_INVALID_OR_ABOVE_INPUT_LIMIT');
 if(usage.outputTokens<=32768)return normalizedUsageChargeCNY(usage,decision);
 const p=decision.verifiedPeakPrices;return (usage.inputTokens*p.inputMiss+(usage.cacheReadTokens??0)*p.inputHit+usage.outputTokens*p.output)/1e6;
}
const isolatedFlowCapabilities=new WeakMap();
const controlledExecutionCapabilities=new WeakMap();
// The desktop caller must supply the existing R6 admission and the operator's
// signed V2 continuation. Only a verified decision can reach the native route.
export function authorizeControlledV2Execution({decision,approval,publicKey,profileDir,sessionId,candidateSha256,routeHash,stateDir,
 controlledEnrollment,previousBudget,assertAuthority}){
 if(typeof assertAuthority!=='function')fail('V2_ACTIVE_R6_REQUIRED');
 assertAuthority();
 const d=decision,b=previousBudget;
 if(!b||b.held!==0||b.stopped!==false||!HEX.test(b.grantHash??'')||!Number.isSafeInteger(b.calls)||b.calls<0||
    !Number.isFinite(b.charged)||b.charged<0||d?.previousBudgetHash!==sha(b)||
    d.scope!=='v2-controlled-continuation-v1'||d.mode!=='real'||d.policyHash!==V2_EXECUTION_POLICY_HASH||d.allowAdopt!==true||
    d.environmentId!==profileDir||d.sessionId!==sessionId||!sessionId||
    !HEX.test(controlledEnrollment?.nonceHash??'')||d.r6BindingHash!==sha(controlledEnrollment)||
    !HEX.test(candidateSha256??'')||d.candidateSha256!==candidateSha256||!HEX.test(routeHash??'')||d.routeHash!==routeHash||
    d.provider!=='deepseek-account'||d.model!=='deepseek-flash'||!d.decisionId||
    !Number.isSafeInteger(d.maxCalls)||d.maxCalls<=b.calls||d.maxCalls>1000||
    !Number.isFinite(d.maxCost)||d.maxCost<=b.charged||d.maxCost>60||
    !Number.isSafeInteger(d.maxOutputTokens)||d.maxOutputTokens<1||d.maxOutputTokens>EXECUTION_MAX_OUTPUT||
    ![0,1].includes(d.maxFormatRetries))
  fail('V2_EXPLICIT_SCOPED_AUTHORIZATION_REQUIRED');
 const key=crypto.createPublicKey(publicKey);
 if(key.asymmetricKeyType!=='ed25519'||typeof approval!=='string'||!crypto.verify(null,Buffer.from(JSON.stringify(d)),key,Buffer.from(approval,'base64')))
  fail('V2_CONTINUATION_SIGNATURE_INVALID');
 maximumV2ChargeCNY(d);
 const cap=Object.freeze({});
 controlledExecutionCapabilities.set(cap,{decisionHash:sha(d),assertAuthority,stateDir:fs.realpathSync(stateDir),calls:b.calls,charged:b.charged});
 return cap;
}
export function authorizeIsolatedV2Execution(decision){
 if(!decision?.sessionId?.startsWith('SYNTHETIC_')||decision.scope!=='v2-personal-flow-isolated-v1'||
    decision.mode!=='mock'||decision.maxCost!==0||decision.allowAdopt!==true)
  fail('V2_EXPLICIT_ISOLATED_FLOW_REQUIRED');
 const cap=Object.freeze({});
 isolatedFlowCapabilities.set(cap,sha(decision));
 return cap;
}
const EXECUTION_MAX_OUTPUT=256000; // DSH target request setting; provider support remains a live gate
function validateFixtureDecision(d,{sessionId,generation,sourcePrefixHash,flowDecision}){
 if(d?.scope!==(flowDecision?'v2-personal-flow-isolated-v1':'v2-history-summary-candidate-v1')||d.policyHash!==V2_EXECUTION_POLICY_HASH||d.sessionId!==sessionId||(!flowDecision&&(d.generation!==generation||d.sourcePrefixHash!==sourcePrefixHash))||
 d.model!=='deepseek-flash'||d.provider!=='deepseek-account'||d.mode!=='mock'||d.currency!=='CNY'||
 !Number.isSafeInteger(d.maxCalls)||d.maxCalls<1||d.maxCalls>1000||d.maxCost!==0||
 !Number.isSafeInteger(d.maxOutputTokens)||d.maxOutputTokens<1||d.maxOutputTokens>EXECUTION_MAX_OUTPUT||
 !d.decisionId||!HEX.test(sourcePrefixHash))fail('V2_EXPLICIT_SCOPED_AUTHORIZATION_REQUIRED');
 // Reuse the actual V1 USD/CNY usage parser and strict CNY price ceiling.
 maximumA1ChargeCNY(d);
 return sha(d);
}
function readLedger(store,decisionHash){
 const record=store.load();
 if(record===null)return null;
 const {checksum,...data}=record;
 if(record.version!==1||record.kind!=='v2-summary-budget-v1'||record.decisionHash!==decisionHash||sha(data)!==checksum||
 !Number.isSafeInteger(record.calls)||record.calls<0||!Number.isFinite(record.held)||record.held<0||!Number.isFinite(record.charged)||record.charged<0||typeof record.stopped!=='boolean'||!Array.isArray(record.requests)||record.requests.length!==record.calls||!record.outputs||typeof record.outputs!=='object')fail('V2_BUDGET_LEDGER_INVALID');
 return record;
}
function writeLedger(store,record){
 const {checksum,...body}=record;const value={...body,checksum:sha(body)};store.save(value);
 if(sha(store.load())!==sha(value))fail('V2_BUDGET_NOT_DURABLE');return value;
}
export function inspectV2ExecutionLock(stateDir){
 const target=path.join(fs.realpathSync(stateDir),'v2-summary-execution.lock');
 let text;
 try{text=fs.readFileSync(target,'utf8').trim();}
 catch(error){if(error.code==='ENOENT')return {status:'absent'};return {status:'unreadable',filesystemCode:error.code??'UNKNOWN'};}
 const pid=Number(text);
 if(!Number.isSafeInteger(pid)||pid<1)return {status:'invalid',pid:null};
 try{process.kill(pid,0);return {status:'process-present',pid};}
 catch(error){return {status:error.code==='ESRCH'?'process-missing':'process-unknown',pid,filesystemCode:error.code};}
}
function processLock(stateDir){
 if(typeof stateDir!=='string')fail('V2_STATE_DIRECTORY_REQUIRED');
 const root=fs.realpathSync(stateDir),target=path.join(root,'v2-summary-execution.lock');
 let fd;
 try{fd=fs.openSync(target,'wx',0o600);}
 catch(error){
  if(error.code==='EEXIST')fail('V2_EXECUTION_LOCK_PRESENT',{stage:'acquire-execution-lock',...inspectV2ExecutionLock(root)},error);
  fail('V2_EXECUTION_LOCK_CREATE_FAILED',{stage:'acquire-execution-lock',filesystemCode:error.code??'UNKNOWN'},error);
 }
 try{fs.writeSync(fd,String(process.pid)+'\n');fs.fsyncSync(fd);}
 catch(error){
  fs.closeSync(fd);
  try{fs.unlinkSync(target);}catch{}
  fail('V2_EXECUTION_LOCK_WRITE_FAILED',{stage:'persist-execution-lock',filesystemCode:error.code??'UNKNOWN'},error);
 }
 return ()=>{try{fs.closeSync(fd);}finally{fs.unlinkSync(target);}};
}
const retryPermits=new WeakMap();
const retryableFormat=new Set(['V2_RESULT_REFERENCE_INVALID','V2_RESULT_PARAGRAPH_MISSING_CITATION','ISOLATED_V52_UNEXPECTED_HEADER','SOURCE_ALIAS_CITATION_FORMAT','V2_OVERVIEW_LENGTH_OUTSIDE_RANGE','V2_DAYBOOK_LENGTH_OUTSIDE_RANGE','V2_RESULT_SOURCE_NOT_TRACEABLE','V2_RESULT_EXPLICIT_SOURCES_REQUIRED']);
export function issueIsolatedV2FormatRetry({decision,receipt}){
 if(decision?.mode!=='mock'||decision.maxCost!==0||!receipt||receipt.decisionHash!==sha(decision)||
    !HEX.test(receipt.requestHash??'')||!HEX.test(receipt.sourceHash??'')||
    !Number.isSafeInteger(receipt.ordinal)||receipt.ordinal<1)fail('V2_RETRY_RECEIPT_REQUIRED');
 const permit=Object.freeze({});
 retryPermits.set(permit,{...receipt,used:false});
 return permit;
}
export function readIsolatedV2RetryReceipt(stateDir,decision,controlledExecution){
 if(decision?.mode!=='mock'||decision.maxCost!==0){
  const grant=controlledExecutionCapabilities.get(controlledExecution);
  if(!grant||grant.decisionHash!==sha(decision)||grant.stateDir!==fs.realpathSync(stateDir))fail('V2_REAL_AUTHORITY_NOT_CONNECTED');
  grant.assertAuthority();
 }
 const decisionHash=sha(decision),ledger=readLedger(shadowV2SummaryBudget(stateDir),decisionHash);
 if(!ledger||ledger.stopped||ledger.held!==0||ledger.requests.some(r=>r.status!=='settled'||r.validation==='pending'))return null;
 const last=ledger.requests.at(-1);
 if(last?.validation!=='rejected-format'||!retryableFormat.has(last.rejection)||last.heldAtSettlement!==0||
    typeof last.rawOutput?.text!=='string'||sha(last.rawOutput.text)!==last.rawOutput.textHash)return null;
 return {decisionHash,requestHash:last.requestHash,sourceHash:last.sourceHash,ordinal:last.ordinal,kind:last.kind};
}
function safePreviousOutput(row,requestHash){
 if(row?.requestHash!==requestHash||typeof row?.text!=='string'||sha(row.text)!==row.textHash||!row.finished||row.finishReason!=='stop')fail('V2_CACHED_RESULT_INTEGRITY_FAILED');
 return {text:row.text,finished:true,finishReason:'stop'};
}
/**
 * Only the exact V1 historical prefix enters the model. The boundary day
 * is explicitly marked partial if later turns of that date stay in V1.
 * The result is a CANDIDATE requiring an independently held factual review.
 */
export async function runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir,approvedDaybooks=[],verifyDaybookReview,signal,onProgress,flowCapability,retryPermit,controlledExecution,existingDaybookAdoption}={}){
 const real=decision?.mode==='real',grant=real?controlledExecutionCapabilities.get(controlledExecution):null;
 if(real){
  if(!grant||grant.decisionHash!==sha(decision)||decision.sessionId!==sessionId||mockTransport!==undefined||
     typeof stateDir!=='string'||fs.realpathSync(stateDir)!==grant.stateDir)
   fail('V2_REAL_AUTHORITY_NOT_CONNECTED');
  grant.assertAuthority();
 }else if(typeof mockTransport!=='function')fail('V2_ISOLATED_TRANSPORT_REQUIRED');
 const flowDecision=real||isolatedFlowCapabilities.get(flowCapability)===sha(decision);
 const history=selectVerifiedV2Days({ctx,sessionId,firstOrdinal});
 const decisionHash=real?grant.decisionHash:validateFixtureDecision(decision,{sessionId,generation,sourcePrefixHash:history.scope.sourcePrefix.hash,flowDecision});
 if(history.emptyDays.length)fail('V2_NATIVE_DAY_HAS_NO_VERIFIED_TEXT');
 if(!history.ready.length)fail('V2_NO_COMPLETE_HISTORY_DAYS');
 const release=processLock(stateDir);
 try{
  const store=shadowV2SummaryBudget(stateDir);
  let ledger=readLedger(store,decisionHash);
  if(!ledger)ledger=writeLedger(store,{version:1,kind:'v2-summary-budget-v1',decisionHash,calls:0,held:0,charged:0,stopped:false,requests:[],outputs:{}});
  if(ledger.stopped||ledger.held>0||ledger.requests.some(r=>r.status!=='settled'||r.validation==='pending'))fail('V2_BUDGET_PREVIOUS_UNCERTAIN_CALL',{stage:'read-summary-budget',stopped:ledger.stopped,held:ledger.held,lastOrdinal:ledger.requests.at(-1)?.ordinal??null,lastStatus:ledger.requests.at(-1)?.status??null});
  const meter=createModelTokenMeter();
  const invoke=async(job,kind,inspect,partWire)=>{
   signal?.throwIfAborted();
   const initialWire=partWire??job.request,requestHash=sha(initialWire),old=ledger.outputs[requestHash];
   const selectSettledLength=()=>{
    if(partWire)return null;
    const candidates=[];
    for(const trace of ledger.requests.filter(r=>r.requestHash===requestHash&&r.kind===kind&&r.status==='settled'&&r.heldAtSettlement===0)){
     const output=trace.rawOutput??(old?.textHash===trace.rawOutputRef?.textHash?old:null);
     if(!output||output.finished!==true||output.finishReason!=='stop'||sha(output.text)!==output.textHash)continue;
     let checked;try{checked=job.kind==='V2_OVERVIEW_SOURCE_PLAN'?inspectV2Overview(job,output):inspectV2Daybook(job,output);}catch{continue;}
     candidates.push({...trace,output,characters:checked.effectiveCharacters});
    }
    if(!candidates.length)return null;
    const target=job.kind==='V2_OVERVIEW_SOURCE_PLAN'?{low:15000,high:25000}:job.target;
    const firstAttempt=ledger.requests.find(r=>r.requestHash===requestHash&&r.kind===kind);
    const firstComplete=job.kind==='V2_OVERVIEW_SOURCE_PLAN'
     ?candidates.find(r=>r.ordinal===firstAttempt?.ordinal&&r.characters>=15000&&r.characters<=25000)
     :undefined;
    const chosen=firstComplete??chooseReferenceLength(candidates,target);if(!chosen)return null;
    let selection=null;
    if(chosen.characters<target.low||chosen.characters>target.high){
     // This is a reference-range fallback only; all candidates passed source,
     // completion, and hard-capacity inspection immediately above.
     selection=chosen===firstComplete
      ?issueFirstCompleteOverviewChoice(job,chosen,decisionHash)
      :issueReferenceLengthChoice(job,candidates,chosen,decisionHash);
    }
    if(chosen.validation==='accepted'&&old?.textHash===chosen.output.textHash&&
       (!selection||sha(old.referenceLengthChoice)===sha(selection.receipt)))
     return {...chosen.output,...(selection?{referenceLengthProof:selection.proof,referenceLengthChoice:selection.receipt}:{})};
    const ordinalSet=new Set(candidates.map(c=>c.ordinal));
    const requests=ledger.requests.map(trace=>ordinalSet.has(trace.ordinal)?{
     ...trace,rawOutput:candidates.find(c=>c.ordinal===trace.ordinal).output,
     ...(trace.ordinal===chosen.ordinal?{validationHistory:[...(trace.validationHistory??[]),{validation:trace.validation,rejection:trace.rejection??null}],validation:'accepted',selectedByLengthPolicy:true}:{}),
    }:trace);
    const cached={...chosen.output,validation:'accepted',selectedTraceOrdinal:chosen.ordinal,...(selection?{referenceLengthChoice:selection.receipt}:{})};
    ledger=writeLedger(store,{...ledger,requests,outputs:{...ledger.outputs,[requestHash]:cached}});
    return {...chosen.output,...(selection?{referenceLengthProof:selection.proof,referenceLengthChoice:selection.receipt}:{})};
   };
   const existingSelection=selectSettledLength();if(existingSelection)return existingSelection;
   const previous=ledger.requests.findLast(r=>r.requestHash===requestHash&&r.kind===kind);
   if(old?.validation==='accepted'&&previous?.validation==='accepted'){
    const cachedOutput=safePreviousOutput(old,requestHash);
    try{inspect(cachedOutput);return cachedOutput;}
    catch(error){
     if(!retryableFormat.has(error.code))throw error;
     const traceIndex=ledger.requests.lastIndexOf(previous),requests=[...ledger.requests];
     requests[traceIndex]={...previous,validationHistory:[...(previous.validationHistory??[]),{validation:previous.validation,policyHash:previous.validationPolicyHash??'prior-release',reason:'explicit-user-admission-rule-change'}],validation:'rejected-format',rejection:error.code,rawOutput:old};
     const outputs={...ledger.outputs};delete outputs[requestHash];
     ledger=writeLedger(store,{...ledger,requests,outputs});
     throw Object.assign(new Error('V2_FORMAT_RETRY_REQUIRED'),{code:'V2_FORMAT_RETRY_REQUIRED',
      retryReceipt:{decisionHash,requestHash,sourceHash:history.scope.sourcePrefix.hash,ordinal:previous.ordinal,kind}});
    }
   }
   if(old)fail('V2_CACHED_RESULT_ACCEPTANCE_UNVERIFIED');
   const sourceHash=history.scope.sourcePrefix.hash;
   if(previous){
    const receipt={decisionHash,requestHash,sourceHash,ordinal:previous.ordinal,kind};
    if(previous.validation!=='rejected-format'||previous.sourceHash!==sourceHash||
       !retryableFormat.has(previous.rejection)||previous.heldAtSettlement!==0||
       !Number.isFinite(previous.chargedCost)||typeof previous.rawOutput?.text!=='string'||
       sha(previous.rawOutput.text)!==previous.rawOutput.textHash)fail('V2_PREVIOUS_RESULT_UNCERTAIN');
    const granted=retryPermits.get(retryPermit);
    const mayRetry=real
     ? ledger.requests.filter(r=>r.requestHash===requestHash&&r.validationPolicyHash===V2_EXECUTION_POLICY_HASH).length<=decision.maxFormatRetries
     : granted&&!granted.used&&Object.entries(receipt).every(([k,v])=>granted[k]===v);
    if(!mayRetry)
     throw Object.assign(new Error('V2_FORMAT_RETRY_REQUIRED'),{code:'V2_FORMAT_RETRY_REQUIRED',retryReceipt:receipt,details:{stage:'retry-format',kind,generation,requestHash,attempts:ledger.requests.filter(r=>r.requestHash===requestHash).length,maximumRetries:real?decision.maxFormatRetries:null,exhausted:real}});
   }
   if(ledger.calls+(grant?.calls??0)>=decision.maxCalls)fail('V2_AUTHORIZED_CALL_LIMIT',{stage:'reserve-summary-call',kind,generation,requestHash,calls:ledger.calls,previousCalls:grant?.calls??0,maximumCalls:decision.maxCalls});
   const repair=previous&&!partWire&&kind!=='overview'?prepareSummaryFormatRetry(job,previous):null,wireRequest=repair?.request??initialWire;
   const messages=[Llm.createSystemMessage(wireRequest.messages[0].content),Llm.createUserMessage({source:{kind:'v2-draft-source',form:'snapshot',sections:[{name:'historical-evidence',text:wireRequest.messages[1].content}]},content:[{type:'text',text:wireRequest.messages[1].content}]})];
   const input=meter.measure({provider:'deepseek-account',model:'deepseek-flash',messages,tools:[]}).totalTokens;
   if(input>=680000||input+decision.maxOutputTokens+65536>=decision.inputContextLimit)fail('V2_REQUEST_CONTEXT_CAPACITY_BLOCKED');
   const ceiling=real?maximumV2ChargeCNY(decision):0;
   if((grant?.charged??0)+ledger.charged+ledger.held+ceiling>decision.maxCost)fail('V2_EXPLICIT_COST_LIMIT',{stage:'reserve-summary-cost',kind,generation,requestHash,charged:ledger.charged,previousCharged:grant?.charged??0,held:ledger.held,requiredReservation:ceiling,maximumCost:decision.maxCost});
   if(real)grant.assertAuthority();
   if(previous&&!real)retryPermits.get(retryPermit).used=true;
   const trace={ordinal:ledger.calls+1,requestHash,sourceHash,kind,planningTokens:input,maximumOutputTokens:decision.maxOutputTokens,reservedCost:ceiling,status:'reserved',validationPolicyHash:V2_EXECUTION_POLICY_HASH,
    wireRequestHash:sha(wireRequest),...(real?{requestedReasoningEffort:'low'}:{}),...(repair?{formatRetry:repair.feedback}:{})};
   ledger=writeLedger(store,{...ledger,calls:ledger.calls+1,held:ledger.held+ceiling,requests:[...ledger.requests,trace]});
   try{
    signal?.throwIfAborted();
    let result;
    if(real){
     if(kind==='overview'){
      const expectedRecentDTags=(job.scope?.dates??[]).slice(-3).map(d=>'D'+d.replaceAll('-',''));
      result=await callBailianOverview({stateDir,wireRequest,signal,expectedRecentDTags});
     }else{
      let usage;
      const send=prepareV2LowSummaryTransport(ctx,Llm,{provider:decision.provider,jobId:'v05-draft-job:'+requestHash,
       maxOutputTokens:decision.maxOutputTokens,signal,onUsage:value=>{usage=value;},onPrepared:prepared=>{
        const {config,context}=prepared;
        if(config.provider!==decision.provider||config.model!==decision.model||config.maxTokens!==decision.maxOutputTokens||
           !Number.isSafeInteger(context?.contextWindow)||input+decision.maxOutputTokens+65536>=context.contextWindow)
         fail('V2_PREPARED_ROUTE_OR_CAPACITY_UNVERIFIED');
        grant.assertAuthority();
       }});
      result={text:await send(wireRequest),finished:true,finishReason:'stop',usage};
     }
    }else result=await mockTransport(wireRequest,{signal,maxOutputTokens:decision.maxOutputTokens});
    const {text,finished,finishReason,usage}=result;
    signal?.throwIfAborted();
    if(finished!==true||finishReason!=='stop'||typeof text!=='string'||!text.trim())fail('FLASH_DRAFT_INCOMPLETE');
    const charge=real?(kind==='overview'&&Number.isFinite(result.chargeCNY)?result.chargeCNY:settledV2ChargeCNY(usage,decision)):0;
    if(charge>ceiling)fail('V2_USAGE_ABOVE_RESERVED_COST');
    const row={requestHash,text,textHash:sha(text),finished,finishReason,usage:usage??null};
    ledger=writeLedger(store,{...ledger,held:ledger.held-ceiling,charged:ledger.charged+charge,
     requests:[...ledger.requests.slice(0,-1),{...trace,status:'settled',validation:'pending',chargedCost:charge,
      heldAtSettlement:ledger.held-ceiling,usage:usage??null,rawOutput:row}]});
    try{
     signal?.throwIfAborted();
     inspect({text,finished,finishReason});
    }catch(error){
     if(!retryableFormat.has(error?.code))throw error;
     const last=ledger.requests.at(-1);
     ledger=writeLedger(store,{...ledger,requests:[...ledger.requests.slice(0,-1),
      {...last,validation:'rejected-format',rejection:error.code,rejectionDetails:{stage:kind,requestHash,generation,...error.details}}]});
     if(['V2_DAYBOOK_LENGTH_OUTSIDE_RANGE','V2_OVERVIEW_LENGTH_OUTSIDE_RANGE'].includes(error.code)){
      const selected=selectSettledLength();if(selected)return selected;
     }
     throw Object.assign(new Error('V2_FORMAT_RETRY_REQUIRED'),{code:'V2_FORMAT_RETRY_REQUIRED',
      retryReceipt:{decisionHash,requestHash,sourceHash,ordinal:trace.ordinal,kind},details:{stage:'validate-summary',kind,generation,requestHash,rejection:error.code,...error.details}});
    }
    const last=ledger.requests.at(-1),{rawOutput,...acceptedTrace}=last;
    ledger=writeLedger(store,{...ledger,requests:[...ledger.requests.slice(0,-1),{...acceptedTrace,validation:'accepted',rawOutputRef:{requestHash,textHash:row.textHash}}],
      outputs:{...ledger.outputs,[requestHash]:{...row,validation:'accepted'}}});
    onProgress?.({kind,status:'candidate-generated',chargedCNY:ledger.charged});return {text,finished:true,finishReason:'stop'};
   }catch(e){
    if(e&&typeof e==='object')e.details={stage:'summary-call',kind,generation,requestHash,...e.details};
    if(e.code!=='V2_FORMAT_RETRY_REQUIRED'||ledger.requests.at(-1)?.validation!=='rejected-format')
     ledger=writeLedger(store,{...ledger,stopped:true});
    throw e;
   }
  };
  const selected=[],daybookReports=[],pendingDaybooks=[],cached=new Map(),priorPartialDays=new Set();
  const dayVersion=(date,point)=>JSON.stringify([date,point?.endingSeq??null,point?.completeDay??null]);
  for(const x of approvedDaybooks){
   const key=dayVersion(x?.date,x?.reviewScope);
   if(!x||cached.has(key))fail('V2_APPROVED_DAYBOOK_DUPLICATE');cached.set(key,x);
   if(x.reviewScope?.completeDay===false)priorPartialDays.add(x.date);
  }
  for(const day of history.ready){
   let material;
   const adopted=adoptedDaybookFor(existingDaybookAdoption,{day,sessionId,index:verifiedV1SummaryHost(ctx,sessionId).index});
   if(adopted){
    selected.push(adopted);daybookReports.push({date:day.date,kind:'explicitly-adopted-existing-daybook',modelCalled:false,
     sourceDateVerified:true,newPromptReviewInvented:false});continue;
   }
   // Bind both the exact day cut and partial/complete status. Older versions
   // can stay in the caller's archive; only the current version may be adopted.
   const point=day.sourceAttestation;
   const old=cached.get(dayVersion(day.date,point))??cached.get(dayVersion(day.date));
   let reviewCheckpoint=point.checkpointHash,reviewSourceLineage=null;
   if(old?.reviewScope?.nativeCheckpointHash&&old.reviewScope.nativeCheckpointHash!==point.checkpointHash){
    const priorHash=old.reviewScope.nativeCheckpointHash;
    if(!resolveHistoryCheckpointLineage(verifiedV1SummaryHost(ctx,sessionId).index.historyLineage,{endSeq:point.endingSeq,hash:priorHash},point.checkpointHash))
     fail('V2_DAYBOOK_REVIEW_SCOPE_CHANGED');
    reviewCheckpoint=priorHash;
    reviewSourceLineage={kind:'verified-reasoning-only-revision-v1',archivedCheckpointHash:priorHash,workingCheckpointHash:point.checkpointHash};
   }
   const dayScope={sessionId,generation:1,firstOrdinal:point.endingOrdinal+1,
     sourcePrefix:{endSeq:point.endingSeq,hash:reviewCheckpoint}};
   const planDay=()=>planV2Daybook({date:day.date,scope:dayScope,sources:day.sources,partialDay:!point.completeDay,
    ...(old?{promptSha256:old.reviewScope?.promptSha256??old.promptSha256}: {})});
   const reviewScopeFor=(job,inspected,composition)=>({sessionId,date:day.date,sourceSha256:day.sha256,
      nativeCheckpointHash:reviewCheckpoint,endingSeq:point.endingSeq,completeDay:point.completeDay,
      daybookSha256:inspected.outputHash,promptSha256:job.promptSha256,sourceEvidenceHash:inspected.evidenceHash,...(composition?{composition}: {})});
   if(day.mode==='complete-native-day'&&!priorPartialDays.has(day.date)&&!old){
    material={date:day.date,kind:'complete-native-day',sourceLabel:'original',text:day.text,sha256:day.sha256};
    daybookReports.push({date:day.date,kind:'direct-native',modelCalled:false,sourceDateVerified:true});
   }else if(old){
    const job=planDay();
    if(old.nativeSourceSha256!==day.sha256||old.date!==day.date||old.kind!=='selected-daybook'||typeof old.text!=='string'||sha(old.text)!==old.sha256||
       old.review?.decision!==(flowDecision?'flow-authorized':'approved')||typeof old.review.reviewId!=='string'||!old.review.reviewId||typeof verifyDaybookReview!=='function')
      fail('V2_REUSABLE_DAYBOOK_NOT_REVIEWED_OR_CHANGED');
    const inspected=inspectV2Daybook(job,{text:old.text,finished:true,finishReason:'stop'});
    let composition;
    if(old.reviewScope?.composition){
     const replay=await invokeV52Day(job,async(_job,_kind,inspect,request)=>{
      const requestHash=sha(request), row=ledger.outputs[requestHash];
      if(row?.validation!=='accepted'||!ledger.requests.some(r=>r.requestHash===requestHash&&r.status==='settled'&&r.validation==='accepted'))fail('V2_V52_PART_RECEIPT_MISSING');
      const output=safePreviousOutput(row,requestHash);
      inspect(output);return output;
     });
     if(replay.text!==old.text||sha(replay.composition)!==sha(old.reviewScope.composition))fail('V2_V52_DAYBOOK_REPLAY_CHANGED');
     composition=replay.composition;
    }
    const scope=reviewScopeFor(job,inspected,composition);
    const scopeHash=sha(scope);
    if(old.review.scopeHash!==scopeHash)fail('V2_DAYBOOK_REVIEW_SCOPE_CHANGED');
    let independent;try{independent=verifyDaybookReview(structuredClone(scope),scopeHash);}catch{fail('V2_DAYBOOK_REVIEW_AUTHORITY_UNAVAILABLE');}
    if(independent?.decision!==(flowDecision?'flow-authorized':'approved')||independent.scopeHash!==scopeHash||independent.reviewId!==old.review.reviewId)
      fail('V2_REUSABLE_DAYBOOK_NOT_INDEPENDENTLY_APPROVED');
    material={date:day.date,kind:'selected-daybook',sourceLabel:flowDecision?'flow-authorized-S2.3':'reviewed-S2.3',text:old.text,sha256:old.sha256,reviewScopeHash:scopeHash};
    daybookReports.push({date:day.date,kind:'approved-cached-daybook',modelCalled:false,sourceDateVerified:true});
   }else{
    const job=planDay();
    const output=await invokeV52Day(job,invoke);
    const inspected=inspectV2Daybook(job,output);
    const reviewScope=reviewScopeFor(job,inspected,output.composition);
    pendingDaybooks.push({date:day.date,text:output.text,sha256:inspected.outputHash,nativeSourceSha256:day.sha256,reviewScope,reviewScopeHash:sha(reviewScope)});
    daybookReports.push({date:day.date,kind:'unreviewed-daybook-candidate',structureChecked:inspected.status,factFidelityVerified:false});
    continue;
   }
   material.sourceAttestation={kind:'v2-verified-source-receipt-v1',contentSha256:material.sha256,date:day.date,completeDay:point.completeDay,endingSeq:point.endingSeq,endingOrdinal:point.endingOrdinal,checkpointHash:point.checkpointHash,nativeSourceSha256:day.sha256,
    ...(material.kind==='selected-daybook'?{...(flowDecision?{flowAuthorized:true}:{reviewed:true}),reviewScopeHash:material.reviewScopeHash,
      ...(reviewSourceLineage?{reviewSourceLineage}:{})}:{})};
   selected.push(material);
  }
  if(pendingDaybooks.length)return {status:'DAYBOOK_REVIEW_REQUIRED',generation,pendingDaybooks,daybooks:daybookReports,
    budget:{calls:ledger.calls,chargedCNY:ledger.charged,heldCNY:ledger.held}};
  const verifySource=()=>{
   const latest=selectVerifiedV2Days({ctx,sessionId,firstOrdinal});
   if(latest.scope.sourcePrefix.hash!==history.scope.sourcePrefix.hash||sha(latest.ready.map(d=>d.sourceAttestation))!==sha(history.ready.map(d=>d.sourceAttestation))||sha(latest.controlOnlyDays)!==sha(history.controlOnlyDays))
     fail('V2_SOURCE_CHANGED_DURING_PREPARATION');
  };
  verifySource();
  if(selected.at(-1).sourceAttestation.endingOrdinal!==firstOrdinal-1)fail('V2_OVERVIEW_SOURCE_CUT_MISMATCH');
  const tiered=await prepareTieredOverviewBundle({days:selected,controlOnlyDays:history.controlOnlyDays,mode:'production-review-only',stateDir,signal});
  const overviewJob=planV2Overview({days:selected,mode:'production-review-only',controlOnlyDays:history.controlOnlyDays,tieredBundle:tiered.userBundle});
  const overviewResult=await invoke(overviewJob,'overview',result=>{
   verifySource();const checked=inspectV2Overview(overviewJob,result);
   if(!checked.withinReferenceRange)fail('V2_OVERVIEW_LENGTH_OUTSIDE_RANGE',{
    stage:'validate-overview',generation,effectiveCharacters:checked.effectiveCharacters,
    minimum:checked.target.low,maximum:checked.target.high});
  });
  verifySource();
  const inspected=inspectV2Overview(overviewJob,overviewResult);
  const staged=inspected.withinReferenceRange||overviewResult.referenceLengthProof?stageV2OverviewForExistingV1(overviewJob,overviewResult,{ctx,sessionId,generation,firstOrdinal}):null;
  return {status:'REVIEW_REQUIRED',generation,sourceCutFirstOrdinal:firstOrdinal,unfinishedDay:history.unfinishedDate,
   partialDayCoveredTurns:history.unfinishedOrdinals,sourceDateVerified:true,personIdentityIndependentlyVerified:false,
   factFidelityVerified:false,overviewStructure:inspected,staged,daybooks:daybookReports,budget:{calls:ledger.calls,chargedCNY:ledger.charged,heldCNY:ledger.held},
   explicitNextGate:'INDEPENDENT_FACT_REVIEW_AND_V1_CAPACITY_ADMISSION_REQUIRED'};
 }finally{release();}
}

/** Feed a separately reviewed V2 candidate back to the EXISTING V1
 * approved-provider contract. No change to R6 enrollment, Session or disk.
 * This returns a provider for a future explicitly authorized V1 handoff;
 * it does NOT install or publish that provider into a running Session.
 */
export function prepareReviewedV2Handoff({staged,review,verifyApproval,ctx,sessionId,existingRows=[]}={}){
 if(staged?.status!=='REVIEW_REQUIRED'||staged.review!==null||staged.factFidelityVerified!==false||
  staged.digest?.schemaVersion!==2||review?.kind!=='v05-human-fact-review-decision'||typeof verifyApproval!=='function')fail('V2_INDEPENDENT_FACT_REVIEW_REQUIRED');
 const host=verifiedV1SummaryHost(ctx,sessionId),events=host?.index?.canonicalPrefix?.();
 if(!Array.isArray(events)||host.sessionId!==sessionId)fail('V2_NATIVE_HANDOFF_SOURCE_REQUIRED');
 const firstOrdinal=staged.digest.processedThroughOrdinal+1;
 verifyFrozenDigest(staged.digest,{sessionId,events,firstOrdinal,prefixAt:seq=>host.index.checkpointAt(seq)});
 if(!Array.isArray(existingRows)||existingRows.some(r=>r?.selector?.generation===staged.selector.generation))fail('V2_HANDOFF_EXISTING_GENERATION_CONFLICT');
 const row={selector:structuredClone(staged.selector),digest:structuredClone(staged.digest),review:structuredClone(review)};
 const rows=[...structuredClone(existingRows),row];
 const provider=createApprovedV05Provider(rows,{verifyApproval});
 if(provider({sessionId,generation:row.selector.generation,processedThroughOrdinal:row.selector.processedThroughOrdinal})?.documentHash!==row.digest.documentHash)fail('V2_HANDOFF_PROVIDER_UNAVAILABLE');
 return Object.freeze({status:'REVIEW_VERIFIED_NOT_INSTALLED',preparedRows:structuredClone(rows),provider});
}


