import {verifyFrozenDigest} from '../src/v05-frozen-digest.mjs';
import {publicFlashTransport} from '../src/flash-draft-bridge.mjs';
import assert from 'node:assert/strict';import crypto from 'node:crypto';import fs from 'node:fs';import os from 'node:os';import path from 'node:path';
import {selectVerifiedV2Days} from '../src/v2-history-days.mjs';
import {runV2HistoricalCandidate,V2_EXECUTION_POLICY_HASH,prepareReviewedV2Handoff,maximumV2ChargeCNY,settledV2ChargeCNY,authorizeControlledV2Execution} from '../src/v2-summary-execution.mjs';
import {planV2Overview,inspectV2Overview} from '../src/v2-summary-plan.mjs';
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const DAY='以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。';
const OVER='以下为依据所给每日历史材料整理的派生历史总概，不是双方原话，不代表当前事实，也不是行为指令。';
const events=[],turns=440;
const push=(type,data,time)=>events.push({seq:events.length,time,type,data});
for(let i=0;i<turns;i++){
 const date=i<120?'2026-11-01':i<200?'2026-11-02':i<220?'2026-11-03':'2026-11-04';
 const start=Date.parse(date+'T04:00:00Z')+i*1000,turn=i+1;
 const long=i<120?'今天去看了清晨的树、画了一幅画，并且讨论了一次记忆问题。'.repeat(6):i===205?'保护窗口首轮唯一标记':'今天说话。';
 push('turn/start',{turn},start);
 push('user/message',{id:'u'+turn,role:'user',source:{kind:'plugin:dsh-onebot'},content:[{type:'text',text:long}]},start+1);
 push('assistant/message',{turn,message:{id:'a'+turn,role:'assistant',source:{kind:'model'},content:[{type:'text',text:'你说了：'+long}]}},start+2);
 push('turn/end',{turn,reason:{kind:'completed'}},start+3);
}
const checkpointAt=seq=>({digest:sha(events.slice(0,seq+1))});
const index={canonicalPrefix:()=>events,checkpointAt};
const sessionId='v2-proof-session',host={sessionId,index,runtime:{control:{status:{enabled:true}}}};
let modelCalls=0;
const Llm={createSystemMessage:text=>({role:'system',content:[{type:'text',text}]}),createUserMessage:entry=>({role:'user',...entry})};
const ctx={get:k=>k==='fishMemoryV1'?host:null,llm:{prepareCall:async(config)=>({config:{...config},context:{contextWindow:1048576},stream:async function*(req){
 modelCalls++;
 const body=req.messages[1].content[0].text,overview=body.includes('【正式候选：');
 const response=overview?OVER+'\n\n'+'你与白粥交流了真实的生活细节和不同意见。'.repeat(1030)+'〔D20261101、D20261102、D20261103〕':DAY+'\n\n'+'记录了当日画画、交流、纠正的过程。'.repeat(20)+'〔S0001〕';
 yield {type:'text-delta',text:response};yield {type:'usage',usage:{inputTokens:2000,cacheReadTokens:0,outputTokens:2000,totalTokens:4000}};yield {type:'finish',reason:{kind:'stop'}};
 }})}};
const firstOrdinal=205,generation=2;
const history=selectVerifiedV2Days({ctx,sessionId,firstOrdinal});
const decision={scope:'v2-history-summary-candidate-v1',decisionId:'signed-in-simulation',sessionId,generation,sourcePrefixHash:history.scope.sourcePrefix.hash,
 provider:'deepseek-account',model:'deepseek-flash',mode:'mock',currency:'CNY',priceBasis:'operator-confirmed-route-ceiling-CNY-per-million',
 verifiedPeakPrices:{inputMiss:1,inputHit:.2,output:2},inputContextLimit:1048576,maxCalls:3,maxCost:0,maxOutputTokens:32768,policyHash:V2_EXECUTION_POLICY_HASH};
const fixtureTransport=(fixture=ctx)=>async(request,{signal,maxOutputTokens})=>{
 let usage;
 const send=publicFlashTransport(fixture,Llm,{provider:'deepseek-account',jobId:'v05-draft-job:'+sha(request),maxOutputTokens,signal,onUsage:u=>{usage=u;}});
 return {text:await send(request),finished:true,finishReason:'stop',usage};
};
const mockTransport=fixtureTransport();
const forgedAuthorization=d=>({decisionHash:sha(d),scope:d.scope,decision:'authorized',approvalId:'FORGED'});

let n=0;async function test(name,fn){try{await fn();n++;console.log('PASS',name);}catch(e){console.log('FAIL',name,e.stack);process.exitCode=1;}}
await test('complete days 1 and 2 plus the exact partial day 3',()=>{assert.deepEqual(history.ready.map(d=>d.date),['2026-11-01','2026-11-02','2026-11-03']);assert.equal(history.ready.at(-1).sourceAttestation.completeDay,false);assert(history.ready.at(-1).sources.every(source=>source.ordinal<205));assert.equal(history.unfinishedDate,'2026-11-03');assert.equal(history.unfinishedOrdinals,5);});
await test('no trusted V1 source means no day material',()=>{assert.throws(()=>selectVerifiedV2Days({ctx:{get:()=>null},sessionId,firstOrdinal}),e=>e.code==='V2_VERIFIED_V1_INDEX_REQUIRED');});
await test('protected 200-turn boundary rejects excessive proposed cut',()=>{assert.throws(()=>selectVerifiedV2Days({ctx,sessionId,firstOrdinal:241}),e=>e.code==='V2_PROTECTED_200_TURN_BOUNDARY');});
await test('V2 reserves full 256k maximum tokens when explicitly granted',()=>{
 const d={...decision,maxOutputTokens:256000};const full=maximumV2ChargeCNY(d);assert.ok(full>0);assert.ok(full>maximumV2ChargeCNY(decision));
});
await test('V2 counts high reasoning/output usage rather than legacy 32768 cap',()=>{
 const d={...decision,maxOutputTokens:256000};const amount=settledV2ChargeCNY({inputTokens:4000,cacheReadTokens:5000,outputTokens:45000,totalTokens:54000},d);
 assert.ok(amount>0);assert.throws(()=>settledV2ChargeCNY({inputTokens:4000,outputTokens:256001},d),e=>e.code==='V2_USAGE_INVALID_OR_ABOVE_OUTPUT_LIMIT');
});
await test('day1 requires model; day2 is direct source',()=>{assert.equal(history.ready[0].mode,'daybook-required');assert.equal(history.ready[1].mode,'complete-native-day');});
await test('cross-midnight source keeps its native date, coordinate and speaker',()=>{
 const origin=Date.parse('2026-10-31T15:59:57Z');
 const crossed=events.map((e,i)=>i<2?{...e,time:origin+i*1000}:e);
 const fake={get:k=>k==='fishMemoryV1'?({...host,index:{...index,canonicalPrefix:()=>crossed}}):null};
 const h=selectVerifiedV2Days({ctx:fake,sessionId,firstOrdinal});
 const first=h.ready[0].sources[0];
 assert.equal(first.id,'e1b0');assert.equal(first.role,'user');
 assert.equal(first.nativeDate,'2026-10-31');assert.equal(first.turnEndDate,'2026-11-01');
 assert.equal(h.ready.flatMap(d=>d.sources).length,history.ready.flatMap(d=>d.sources).length);
});
await test('failed turns above the cut do not count toward the 200 protected exchanges',()=>{
 const adjusted=events.map(e=>e.type==='turn/end'&&e.data.turn>firstOrdinal&&e.data.turn<=firstOrdinal+36?{...e,data:{...e.data,reason:{kind:'aborted'}}}:e);
 const fake={get:k=>k==='fishMemoryV1'?({...host,index:{...index,canonicalPrefix:()=>adjusted}}):null};
 assert.throws(()=>selectVerifiedV2Days({ctx:fake,sessionId,firstOrdinal}),e=>e.code==='V2_PROTECTED_200_TURN_BOUNDARY');
});
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'v2-review-only-'));
try{
 let result;
 let reviewedOptions;
 const approve = (pending,prior=[])=>{
  const approvedDaybooks=[...prior,...pending.map((day,i)=>({...day,kind:'selected-daybook',
    review:{decision:'approved',scopeHash:day.reviewScopeHash,reviewId:'fixture-review-only-'+i}}))];
  const reviews=new Map(approvedDaybooks.map(day=>[day.review.scopeHash,day.review]));
  return {approvedDaybooks,verifyDaybookReview:(_scope,hash)=>reviews.get(hash)??null};
 };
 await test('fresh complete and partial daybooks stop before overview and resume with matching reviews',async()=>{
  const before=modelCalls;
  const inputs=[];
  const recordInputs=async(req,opts)=>{inputs.push(req.messages[1].content);return mockTransport(req,opts);};
  const pending=await runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport:recordInputs,stateDir:tmp});
  assert.equal(inputs.length,2);
  assert.match(inputs[1],/部分日分册/);
  assert(!inputs.some(text=>text.includes('保护窗口首轮唯一标记')));
  assert.equal(modelCalls-before,2);assert.equal(pending.status,'DAYBOOK_REVIEW_REQUIRED');
  assert.equal(pending.staged,undefined);assert.equal(pending.pendingDaybooks.length,2);
  assert.equal(pending.pendingDaybooks.at(-1).reviewScope.completeDay,false);
  assert.equal(pending.pendingDaybooks.at(-1).reviewScope.endingSeq,history.scope.sourcePrefix.endSeq);
  reviewedOptions=approve(pending.pendingDaybooks);
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp,approvedDaybooks:reviewedOptions.approvedDaybooks,verifyDaybookReview:()=>null}),e=>e.code==='V2_REUSABLE_DAYBOOK_NOT_INDEPENDENTLY_APPROVED');
  assert.equal(modelCalls-before,2);
  result=await runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp,...reviewedOptions});
  assert.equal(modelCalls-before,3);assert.equal(result.status,'REVIEW_REQUIRED');assert.equal(result.factFidelityVerified,false);
  assert.equal(result.sourceCutFirstOrdinal,205);assert.equal(result.unfinishedDay,'2026-11-03');
  assert.equal(result.staged.digest.processedThroughOrdinal,204);
  assert.doesNotThrow(()=>verifyFrozenDigest(result.staged.digest,{sessionId,events,prefixAt:checkpointAt,firstOrdinal}));
  assert.throws(()=>verifyFrozenDigest(result.staged.digest,{sessionId,events,prefixAt:checkpointAt,firstOrdinal:firstOrdinal+1}),e=>e.code==='V05_DIGEST_HANDOFF_GAP_OR_OVERLAP');
  assert.equal(result.staged.digest.sourcePrefix.hash,history.scope.sourcePrefix.hash);
  assert.equal(result.staged.sourceManifest.at(-1).sourceAttestation.completeDay,false);
  assert.equal(result.daybooks[0].kind,'approved-cached-daybook');assert.equal(result.daybooks[1].kind,'direct-native');
  assert.equal(result.budget.calls,3);assert.equal(result.budget.chargedCNY,0);
 });
 await test('later exact cut selects one complete replacement, preserves the prior partial proof',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v2-later-boundary-fixture-'));
  const previous=JSON.stringify(result.staged);
  const nextCut=220;
  const nextHistory=selectVerifiedV2Days({ctx,sessionId,firstOrdinal:nextCut});
  assert.equal(nextHistory.unfinishedDate,null);assert.equal(nextHistory.ready.at(-1).sourceAttestation.completeDay,true);
  const nextDecision={...decision,decisionId:'fixture-next-cut',generation:3,sourcePrefixHash:nextHistory.scope.sourcePrefix.hash};
  const args={ctx,Llm,sessionId,generation:3,firstOrdinal:nextCut,decision:nextDecision,stateDir:dir};
  const payloads=[];
  const observe=async(req,opts)=>{payloads.push(req.messages[1].content);return mockTransport(req,opts);};
  try{
   const pending=await runV2HistoricalCandidate({...args,mockTransport:observe,...reviewedOptions});
   assert.equal(pending.status,'DAYBOOK_REVIEW_REQUIRED');assert.equal(pending.pendingDaybooks.length,1);
   assert.equal(pending.pendingDaybooks[0].date,'2026-11-03');assert.equal(pending.pendingDaybooks[0].reviewScope.completeDay,true);
   assert.equal(payloads.length,1);assert.ok(!payloads[0].includes('部分日分册'));
   const next=await runV2HistoricalCandidate({...args,mockTransport:observe,...approve(pending.pendingDaybooks,reviewedOptions.approvedDaybooks)});
   assert.equal(next.staged.digest.processedThroughOrdinal,219);
   const sameDate=next.staged.sourceManifest.filter(day=>day.date==='2026-11-03');
   assert.equal(sameDate.length,1);assert.equal(sameDate[0].sourceAttestation.completeDay,true);
   assert.equal(sameDate[0].sourceAttestation.endingSeq,nextHistory.scope.sourcePrefix.endSeq);
   assert.equal(next.daybooks[0].kind,'approved-cached-daybook');
   assert.equal(payloads.length,2);assert.equal(JSON.stringify(result.staged),previous);
   assert.equal(result.staged.sourceManifest.at(-1).sourceAttestation.completeDay,false);
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
 await test('reviewed V2 summary uses original V1 provider without installing it',()=>{
  assert.equal(result.staged?.digest?.schemaVersion,2);
  const review={version:2,kind:'v05-human-fact-review-decision',decision:'approved',reviewer:'synthetic-fixture-only',reviewId:'synthetic-evidence-only',approvedScopeSha256:result.staged.approvalScopeSha256};
  const verifyApproval=({review:r})=>({reviewId:r.reviewId,approvedScopeSha256:r.approvedScopeSha256,decision:'approved'});
  const handoff=prepareReviewedV2Handoff({staged:result.staged,review,verifyApproval,ctx,sessionId});
  assert.equal(handoff.status,'REVIEW_VERIFIED_NOT_INSTALLED');
  assert.equal(handoff.provider({sessionId,generation,processedThroughOrdinal:result.sourceCutFirstOrdinal-1}).documentHash,result.staged.digest.documentHash);
 });
 await test('missing independent approval never enters original V1 provider',()=>{
  assert.throws(()=>prepareReviewedV2Handoff({staged:result.staged,review:null,verifyApproval:()=>null,ctx,sessionId}),e=>e.code==='V2_INDEPENDENT_FACT_REVIEW_REQUIRED');
 });
 await test('same grant replays durable results without new model calls',async()=>{
  const calls=modelCalls;const again=await runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp,...reviewedOptions});
  assert.equal(again.status,'REVIEW_REQUIRED');assert.equal(modelCalls,calls);assert.equal(again.budget.calls,3);
 });
 await test('authorization denial stops before model or ledger writes',async()=>{
  const old=modelCalls;
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,stateDir:tmp}),e=>e.code==='V2_ISOLATED_TRANSPORT_REQUIRED');
  assert.equal(modelCalls,old);
 });
 await test('old grant cannot be silently changed to another cost scope',async()=>{
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision:{...decision,maxCalls:4},mockTransport,stateDir:tmp}),e=>e.code==='V2_BUDGET_LEDGER_INVALID');
 });
 await test('production overview never emits hard-coded five-day test statement',()=>{
  const ds=history.ready.filter(d=>d.sourceAttestation.completeDay).map(d=>({date:d.date,kind:'complete-native-day',text:d.text,sha256:d.sha256,sourceAttestation:{kind:'v2-verified-source-receipt-v1',date:d.date,contentSha256:d.sha256,checkpointHash:d.sourceAttestation.checkpointHash,completeDay:true}}));
  const p=planV2Overview({days:ds,mode:'production-review-only'});
  assert.equal(p.request.messages[1].content.includes('【五日探索测试：'),false);
  assert.equal(p.scope.mode,'production-review-only');
 });
 await test('production cannot take unattested daybook as complete',()=>{
  assert.throws(()=>planV2Overview({days:[{date:'2026-11-01',text:'历史',sha256:sha('历史'),kind:'selected-daybook'}],mode:'production-review-only'}),e=>e.code==='V2_OVERVIEW_PRODUCTION_SOURCE_ATTESTATION_REQUIRED');
 });
 await test('overview rejects unreviewed, duplicate and out-of-order days',()=>{
  const ds=history.ready.filter(d=>d.sourceAttestation.completeDay).map(d=>({date:d.date,kind:'complete-native-day',text:d.text,sha256:d.sha256,
    sourceAttestation:{kind:'v2-verified-source-receipt-v1',date:d.date,contentSha256:d.sha256,checkpointHash:d.sourceAttestation.checkpointHash,completeDay:true}}));
  const unreviewed={...ds[0],kind:'selected-daybook',sourceAttestation:{...ds[0].sourceAttestation,reviewed:false}};
  assert.throws(()=>planV2Overview({days:[unreviewed,ds[1]],mode:'production-review-only'}),e=>e.code==='V2_DAYBOOK_INDEPENDENT_REVIEW_REQUIRED');
  for(const days of [[ds[0],ds[0]],[ds[1],ds[0]]])
   assert.throws(()=>planV2Overview({days,mode:'production-review-only'}),e=>e.code==='V2_OVERVIEW_DAY_SELECTION_INVALID');
 });
 await test('incomplete generation is never frozen',()=>{
  const ds=history.ready.filter(d=>d.sourceAttestation.completeDay).map(d=>({date:d.date,kind:'complete-native-day',text:d.text,sha256:d.sha256,sourceAttestation:{kind:'v2-verified-source-receipt-v1',date:d.date,contentSha256:d.sha256,checkpointHash:d.sourceAttestation.checkpointHash,completeDay:true}}));
  const p=planV2Overview({days:ds,mode:'production-review-only'});
  assert.throws(()=>inspectV2Overview(p,{text:'随便一段',finished:false,finishReason:'length'}),e=>e.code==='V2_GENERATION_NOT_FINISHED');
 });
 await test('existing lock blocks concurrent or uncertain stale execution',async()=>{
  const lock=path.join(tmp,'v2-summary-execution.lock');fs.writeFileSync(lock,'stale');
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp}),e=>e.code==='V2_EXECUTION_LOCK_PRESENT');
  fs.unlinkSync(lock);
 });
 await test('forged cached daybook review is not accepted',async()=>{
  const day=history.ready[0],fake={date:day.date,kind:'selected-daybook',sourceLabel:'reviewed-S2.3',text:'fake',sha256:sha('fake'),nativeSourceSha256:day.sha256,review:{decision:'approved',sourceSha256:day.sha256,reviewId:'pretend'}};
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp,approvedDaybooks:[fake]}),e=>e.code==='V2_REUSABLE_DAYBOOK_NOT_REVIEWED_OR_CHANGED');
 });
 await test('shared V1 scoped source adapter uses identical native evidence',()=>{
  const sharedCtx={get:k=>k==='fishMemoryV1Shared'?{verifiedSummarySourceFor:id=>id===sessionId?host:null}:null};
  const q=selectVerifiedV2Days({ctx:sharedCtx,sessionId,firstOrdinal});assert.deepEqual(q.ready.map(x=>x.date),history.ready.map(x=>x.date));
 });
 await test('budget tampering is detected before model call',async()=>{
  const file=path.join(tmp,'v2-summary-budget-v1.json');const v=JSON.parse(fs.readFileSync(file));v.charged=10;fs.writeFileSync(file,JSON.stringify(v));
  await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:tmp}),e=>e.code==='V2_BUDGET_LEDGER_INVALID');
 });
  await test('forged real approval cannot reach transport or create a ledger',async()=>{
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v2-forged-fixture-'));
   const before=modelCalls;
   try{const d={...decision,mode:'real',maxCost:5};
    await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision:d,verifyAuthorization:forgedAuthorization,mockTransport,stateDir:dir}),e=>e.code==='V2_REAL_AUTHORITY_NOT_CONNECTED');
    assert.equal(modelCalls,before);assert.deepEqual(fs.readdirSync(dir),[]);
   }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
 await test('signed continuation settles rejected formats and charges at most one retry',async()=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v2-controlled-fixture-'));
  try{
   const {publicKey,privateKey}=crypto.generateKeyPairSync('ed25519');
   const previousBudget={grantHash:sha('prior'),calls:2,charged:3,held:0,stopped:false};
   const controlledEnrollment={contractHash:sha('contract'),nonceHash:sha('nonce')};
   const d={...decision,scope:'v2-controlled-continuation-v1',mode:'real',allowAdopt:true,environmentId:'isolated-fixture',
    candidateSha256:sha('candidate'),routeHash:sha('route'),previousBudgetHash:sha(previousBudget),
    r6BindingHash:sha(controlledEnrollment),maxCalls:5,maxCost:8,maxFormatRetries:1};
   const approval=crypto.sign(null,Buffer.from(JSON.stringify(d)),privateKey).toString('base64');
   const args={decision:d,approval,publicKey:publicKey.export({type:'spki',format:'pem'}),profileDir:d.environmentId,
    sessionId,candidateSha256:d.candidateSha256,routeHash:d.routeHash,stateDir:dir,controlledEnrollment,previousBudget,assertAuthority(){}};
   assert.throws(()=>authorizeControlledV2Execution({...args,decision:{...d,maxCost:9}}),{code:'V2_CONTINUATION_SIGNATURE_INVALID'});
   assert.throws(()=>authorizeControlledV2Execution({...args,previousBudget:{...previousBudget,charged:2}}),{code:'V2_EXPLICIT_SCOPED_AUTHORIZATION_REQUIRED'});
   const controlledExecution=authorizeControlledV2Execution(args);
   let streams=0;
   const prepared={...ctx,llm:{prepareCall:async config=>({config,context:{contextWindow:d.inputContextLimit},stream:async function*(){
    streams++;
    const reserved=JSON.parse(fs.readFileSync(path.join(dir,'v2-summary-budget-v1.json'),'utf8'));
    assert.equal(reserved.held,maximumV2ChargeCNY(d));
    yield {type:'text-delta',text:DAY+'\n\n'+('记录了当日画画、交流、纠正的过程。'.repeat(20))+'〔S161〕'};
    yield {type:'usage',usage:{inputTokens:4000,cacheReadTokens:5000,outputTokens:2000,totalTokens:11000}};
    yield {type:'finish',reason:{kind:'stop'}};
   }})}};
   const run=()=>runV2HistoricalCandidate({ctx:prepared,Llm,sessionId,generation,firstOrdinal,decision:d,stateDir:dir,controlledExecution});
   await assert.rejects(runV2HistoricalCandidate({ctx:prepared,Llm,sessionId,generation,firstOrdinal,decision:d,stateDir:path.dirname(dir),controlledExecution}),
    {code:'V2_REAL_AUTHORITY_NOT_CONNECTED'});
   for(let i=0;i<3;i++)await assert.rejects(run(),{code:'V2_FORMAT_RETRY_REQUIRED'});
   assert.equal(streams,2);
   const budget=JSON.parse(fs.readFileSync(path.join(dir,'v2-summary-budget-v1.json'),'utf8'));
   assert.equal(budget.held,0);assert.equal(budget.stopped,false);assert.equal(budget.calls,2);
   assert.equal(budget.charged,2*settledV2ChargeCNY({inputTokens:4000,cacheReadTokens:5000,outputTokens:2000},d));
   assert.deepEqual(budget.requests.map(r=>r.validation),['rejected-format','rejected-format']);
   assert.deepEqual(budget.outputs,{});
  }finally{fs.rmSync(dir,{recursive:true,force:true});}
 });
 await test('aborted stream holds reservation and requires explicit intervention',async()=>{
   const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v2-truncated-fixture-'));
   const broken={...ctx,llm:{prepareCall:async config=>({config,context:{contextWindow:1048576},stream:async function*(){yield {type:'text-delta',text:'truncated'};yield {type:'finish',reason:{kind:'length'}};}})}};
   try{
    await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport:fixtureTransport(broken),stateDir:dir}),e=>e.code==='FLASH_DRAFT_INCOMPLETE');
    const b=JSON.parse(fs.readFileSync(path.join(dir,'v2-summary-budget-v1.json'),'utf8'));
    assert.equal(b.stopped,true);assert.equal(b.calls,1);assert.equal(b.held,0);assert.equal(b.requests[0].status,'reserved');
    await assert.rejects(runV2HistoricalCandidate({ctx,Llm,sessionId,generation,firstOrdinal,decision,mockTransport,stateDir:dir}),e=>e.code==='V2_BUDGET_PREVIOUS_UNCERTAIN_CALL');
   }finally{fs.rmSync(dir,{recursive:true,force:true});}
  });
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
console.log(`V2 COMPLETE FLOW: ${n}/26`,process.exitCode?'FAIL':'PASS');if(n!==26)process.exitCode=1;
