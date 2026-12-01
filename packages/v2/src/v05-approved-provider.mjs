/** Explicit independent approval, pinned to the EXACT summary and handoff scope. */
import crypto from 'node:crypto';
import {createPreparedV05Provider,validatePreparedSelector} from './v05-prepared-provider.mjs';
import {HISTORY_DIGEST_KIND} from './v05-frozen-digest.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const HEX=/^[a-f0-9]{64}$/;
const strict=(v,keys)=>!!v&&typeof v==='object'&&!Array.isArray(v)&&Object.keys(v).sort().join('|')===keys.slice().sort().join('|');
export const V05_REVIEW_KIND='v05-human-fact-review-decision';
export const V05_INITIAL_ACCEPTANCE_KIND='v05-explicit-initial-content-adoption-v1';
// This exact value is stored in the independent review ledger; same reviewId
// cannot be relabeled for another generation, source cut, or document.
export function approvalScopeSha256(selector,digest){
 validatePreparedSelector(selector,digest);
 return hash({version:2,selector,documentHash:digest.documentHash,
  textHash:digest.visibleTextSha256,evidenceHash:digest.evidenceManifestSha256,
  sourcePrefix:digest.sourcePrefix,processedThroughOrdinal:digest.processedThroughOrdinal});
}
function initialAcceptance(row){
 const {selector,digest,review}=row;
 return selector.generation===1&&strict(review,['version','kind','decision','acceptanceId','acceptedDocumentHash','approvedScopeSha256'])&&
  review.version===1&&review.kind===V05_INITIAL_ACCEPTANCE_KIND&&review.decision==='initial-content-adopted'&&
  typeof review.acceptanceId==='string'&&review.acceptanceId.length>0&&review.acceptedDocumentHash===digest.documentHash&&
  review.approvedScopeSha256===approvalScopeSha256(selector,digest);
}
export function validateReviewedRow(row,verifyApproval){
 if(!strict(row,['selector','digest','review']))fail('V05_APPROVED_ROW_SCHEMA');
 const {selector,digest,review}=row;
 if(typeof verifyApproval!=='function')fail('V05_INDEPENDENT_APPROVAL_VERIFIER_REQUIRED');
 validatePreparedSelector(selector,digest);
 if(!digest||digest.kind!==HISTORY_DIGEST_KIND||!HEX.test(digest.documentHash))fail('V05_REVIEW_DIGEST_INVALID');
 // V2 history is never authorized by the legacy one-shot flow or initial
 // acceptance shortcut: require the EXISTING independent human fact review.
 if(digest.schemaVersion===2&&![V05_REVIEW_KIND,'v2-authorized-personal-flow-result-v1'].includes(review?.kind))fail('V2_INDEPENDENT_FACT_REVIEW_REQUIRED');
 if(review?.kind==='v2-authorized-personal-flow-result-v1'){
  if(digest.schemaVersion!==2||!strict(review,['version','kind','flowGrantHash','policyHash','resultHash','approvedScopeSha256'])||
     review.version!==1||!HEX.test(review.flowGrantHash)||!HEX.test(review.policyHash)||review.resultHash!==digest.documentHash||
     review.approvedScopeSha256!==approvalScopeSha256(selector,digest))fail('V2_FLOW_RESULT_BINDING_CONFLICT');
  const authority=verifyApproval(structuredClone({review,selector,digest}));
  if(authority?.decision!=='flow-authorized'||authority.flowGrantHash!==review.flowGrantHash||
     authority.policyHash!==review.policyHash||authority.approvedScopeSha256!==review.approvedScopeSha256)
   fail('V2_FLOW_NOT_AUTHORIZED');
  return {selector:structuredClone(selector),digest:structuredClone(digest)};
 }
 if(review?.kind===V05_INITIAL_ACCEPTANCE_KIND){
  if(!initialAcceptance(row))fail('V05_INITIAL_ACCEPTANCE_SCOPE_CONFLICT');
  let authority;try{authority=verifyApproval(structuredClone({review,selector,digest}));}catch{fail('V05_INITIAL_ACCEPTANCE_AUTHORITY_UNAVAILABLE');}
  if(!strict(authority,Object.keys(review))||Object.keys(review).some(key=>authority[key]!==review[key]))
    fail('V05_INITIAL_ACCEPTANCE_NOT_VERIFIED');
  return {selector:structuredClone(selector),digest:structuredClone(digest)};
 }
 if(review?.kind==='v05-authorized-flash-flow-result-v1'){
  if(!strict(review,['version','kind','flowGrantHash','policyHash','resultHash','approvedScopeSha256'])||review.version!==1||!HEX.test(review.flowGrantHash)||!HEX.test(review.policyHash)||review.resultHash!==digest.documentHash||review.approvedScopeSha256!==approvalScopeSha256(selector,digest))fail('V05_FLOW_RESULT_BINDING_CONFLICT');
  let authority;try{authority=verifyApproval(structuredClone({review,selector,digest}));}catch{fail('V05_FLOW_AUTHORITY_UNAVAILABLE');}
  if(!strict(authority,['kind','flowGrantHash','policyHash','approvedScopeSha256','decision'])||authority.kind!==review.kind||authority.flowGrantHash!==review.flowGrantHash||authority.policyHash!==review.policyHash||authority.approvedScopeSha256!==review.approvedScopeSha256||authority.decision!=='flow-authorized')fail('V05_FLOW_NOT_AUTHORIZED');
  return {selector:structuredClone(selector),digest:structuredClone(digest)};
 }
 if(!strict(review,['version','kind','decision','reviewer','reviewId','approvedScopeSha256'])||
  review.version!==2||review.kind!==V05_REVIEW_KIND||review.decision!=='approved'||
  typeof review.reviewer!=='string'||!review.reviewer.trim()||typeof review.reviewId!=='string'||!review.reviewId.trim()||
  !HEX.test(review.approvedScopeSha256)||review.approvedScopeSha256!==approvalScopeSha256(selector,digest))fail('V05_REVIEW_BINDING_CONFLICT');
 // The independent verifier must return its independently held authoritative
 // decision, not just a caller-controlled boolean or matching reviewId.
 let independent;
 try{independent=verifyApproval(structuredClone({review,selector,digest}));}
 catch{fail('V05_INDEPENDENT_APPROVAL_UNAVAILABLE');}
 if(!strict(independent,['reviewId','approvedScopeSha256','decision'])||
    independent.decision!=='approved'||independent.reviewId!==review.reviewId||
    independent.approvedScopeSha256!==review.approvedScopeSha256)
  fail('V05_EXPLICIT_APPROVAL_NOT_VERIFIED');
 return {selector:structuredClone(selector),digest:structuredClone(digest)};
}
export function createApprovedV05Provider(rows,{verifyApproval}={}){
 if(typeof verifyApproval!=='function')fail('V05_INDEPENDENT_APPROVAL_VERIFIER_REQUIRED');
 if(!Array.isArray(rows)||rows.length===0||rows.length>10000)fail('V05_APPROVED_SET_INVALID');
 return createPreparedV05Provider(rows.map(row=>validateReviewedRow(row,verifyApproval)));
}

/** Runtime mode: one-shot approval is for first adoption, NOT frozen restoration. */
export function resolveV05StartupMode({configuredEnabled=false,hasCommittedDigest=false,permitPresent=false}={}){
 if(typeof configuredEnabled!=='boolean'||typeof hasCommittedDigest!=='boolean'||typeof permitPresent!=='boolean')fail('V05_STARTUP_STATE_INVALID');
 const adoptingNow=configuredEnabled&&permitPresent;
 if(configuredEnabled&&!adoptingNow&&!hasCommittedDigest)fail('V05_CONTROLLED_JOINT_AUTHORIZATION_REQUIRED');
 return Object.freeze({adoptingNow,allowResearchHistoryDigest:adoptingNow||hasCommittedDigest,
  requireReviewedHistoryDigest:adoptingNow||hasCommittedDigest});
}


// One-shot bridge. Neither the original R6 capability nor the review verifier
// is put into serializable plugin configuration or persisted in Session state.
const jointAdoptionCapabilities=new WeakMap();
const SHA256=/^[a-f0-9]{64}$/;
export function issueControlledV05Adoption({r6Permit,decision,sessionId,contractHash,candidateSha256,preparedRows,verifyApproval,initialProcessedThroughOrdinal}){
 if(!r6Permit||typeof r6Permit!=='object'||!Object.isFrozen(r6Permit))fail('V05_R6_CAPABILITY_REQUIRED');
 let approvedRows;
 try{approvedRows=structuredClone(preparedRows);}catch{fail('V05_PREPARED_ROWS_NOT_CLONEABLE');}
 const a=decision?.v05InitialAdoption;
 if(!strict(a,['scope','sessionId','contractHash','candidateSha256','preparedRowsSha256'])||
  a.scope!=='v05-single-session-initial-adoption'||a.sessionId!==sessionId||
  a.contractHash!==contractHash||a.candidateSha256!==candidateSha256||
  !SHA256.test(a.contractHash)||!SHA256.test(a.candidateSha256)||
  !SHA256.test(a.preparedRowsSha256)||a.preparedRowsSha256!==hash(approvedRows))
  fail('V05_EXPLICIT_SCOPED_ADOPTION_DECISION_REQUIRED');
 const checkedProvider=createApprovedV05Provider(approvedRows,{verifyApproval});
 const snapshot={version:1,contractHash,candidateSha256,sessionHash:approvedRows[0]?.selector.sessionHash,rowsSha256:hash(approvedRows),rows:approvedRows};
 const provider=Object.freeze(Object.assign(scope=>checkedProvider(scope),{approvedSupplySnapshot:()=>structuredClone(snapshot)}));
 // The first protected reply must be able to commit an actual approved digest;
 // avoid a fresh R6 PENDING enrollment that can never reach ACTIVE.
 if(!Number.isSafeInteger(initialProcessedThroughOrdinal)||initialProcessedThroughOrdinal<0||
  !provider({sessionId,generation:1,processedThroughOrdinal:initialProcessedThroughOrdinal}))
  fail('V05_INITIAL_REVIEWED_DIGEST_NOT_READY');
 const capability=Object.freeze({});
 jointAdoptionCapabilities.set(capability,{r6Permit,provider,consumed:false});
 return capability;
}
export function consumeControlledV05Adoption({r6Permit,jointCapability}){
 const record=jointCapability&&typeof jointCapability==='object'?jointAdoptionCapabilities.get(jointCapability):null;
 if(!record||record.consumed||record.r6Permit!==r6Permit)
  fail('V05_JOINT_ADOPTION_CAPABILITY_INVALID_OR_REPLAY');
 record.consumed=true;
 return record.provider;
}

// Restore ONLY a previously committed approved set, never a config flag.
export function restoreCommittedApprovedSupply(snapshot,{sessionId,controlledEnrollment}={}){
 if(!controlledEnrollment?.contractHash||!controlledEnrollment?.nonceHash)fail('V05_SUPPLY_R6_BINDING_REQUIRED');
 if(!strict(snapshot,['version','sessionHash','contractHash','candidateSha256','rowsSha256','rows','r6Binding'])||snapshot.version!==1||snapshot.contractHash!==controlledEnrollment.contractHash||hash(snapshot.r6Binding)!==hash(controlledEnrollment)||!HEX.test(snapshot.candidateSha256)||snapshot.sessionHash!==hash(sessionId)||snapshot.rowsSha256!==hash(snapshot.rows)||!Array.isArray(snapshot.rows)||!snapshot.rows.length)fail('V05_SUPPLY_INTEGRITY_FAILED');
 for(const row of snapshot.rows){
  validatePreparedSelector(row.selector,row.digest);
  const human=row.review?.kind===V05_REVIEW_KIND&&row.review.decision==='approved';
  const flow=['v05-authorized-flash-flow-result-v1','v2-authorized-personal-flow-result-v1'].includes(row.review?.kind)&&row.review.version===1&&HEX.test(row.review.flowGrantHash)&&HEX.test(row.review.policyHash)&&row.review.resultHash===row.digest.documentHash;
  if(row.selector.sessionHash!==snapshot.sessionHash||(!human&&!flow&&!initialAcceptance(row))||row.review.approvedScopeSha256!==approvalScopeSha256(row.selector,row.digest))fail('V05_SUPPLY_SCOPE_FAILED');
 }
 return createPreparedV05Provider(snapshot.rows.map(({selector,digest})=>({selector,digest})));
}
