import crypto from 'node:crypto';
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const permits=new WeakMap(),firstContactGates=new WeakSet(),scope='r6-controlled-shadow-enrollment-v1';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const policy={enabled:true,extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true};
export function enrollmentContract({sessionId,index,sourceHeader,protectedProvider,presetId}){
 return {version:1,sessionHash:hash(sessionId),indexId:index.id,checkpoint:index.checkpoint(),headerHash:hash(sourceHeader),provider:protectedProvider,presetId,policy,limits:{warning:680000,hardMaximum:727040,outputMinimum:256000,headroomMinimum:65536}};
}
// Deliberately shadow-only. This is an operator-injected capability, not a
// serializable config flag, automatic installer, or proof of no prior use.
export function authorizeSyntheticEnrollment({explicitOperatorApproval,sessionId,contract}){
 if(explicitOperatorApproval!=='THIS_ISOLATED_OPERATION_ONLY'||!sessionId.startsWith('SYNTHETIC_')||contract.sessionHash!==hash(sessionId))fail('R6_EXPLICIT_SHADOW_AUTHORITY_REQUIRED');
 const permit=Object.freeze({});permits.set(permit,{contractHash:hash(contract),nonce:crypto.randomUUID(),used:false});return permit;
}
// Explicit operator entry; ordinary apply/config still cannot mint a permit.
// The caller must have separately obtained the person's installation choice
// and verified this exact source/candidate before invoking it. This is not an
// automatic installer or a cryptographic identity/consent service.
export function authorizeSingleSessionEnrollment({decision,sessionId,contract,candidateSha256}){
 if(!decision||decision.scope!=='single-session-install'||typeof decision.decisionId!=='string'||!decision.decisionId.length||decision.sessionId!==sessionId||decision.contractHash!==hash(contract)||!/^[a-f0-9]{64}$/.test(candidateSha256??'')||decision.candidateSha256!==candidateSha256||contract?.sessionHash!==hash(sessionId)||typeof sessionId!=='string'||!sessionId.length)fail('R6_SINGLE_SESSION_DECISION_REQUIRED');
 const permit=Object.freeze({});permits.set(permit,{contractHash:hash(contract),nonce:crypto.randomUUID(),used:false});return permit;
}
export function admissionForEnrollment({permit,store,prior,sessionId,index,sourceHeader,protectedProvider,presetId,actualPolicy}){
 if(hash(actualPolicy)!==hash(policy)&&permit)fail('R6_ENROLLMENT_POLICY_MISMATCH');
 const read=()=>{let value;try{value=store?.load();}catch{fail('R6_ENROLLMENT_READ_FAILED');}if(value&&typeof value.then==='function')fail('R6_ASYNC_ENROLLMENT_STORE_UNSUPPORTED');return value??null;};
 const save=value=>{try{const result=store.save(value);if(result&&typeof result.then==='function')fail('R6_ASYNC_ENROLLMENT_STORE_UNSUPPORTED');}catch{fail('R6_ENROLLMENT_SAVE_FAILED');}if(hash(read())!==hash(value))fail('R6_ENROLLMENT_SAVE_UNCONFIRMED');};
 let record=read(),expected=hash(record),fresh=false;
 const contract=enrollmentContract({sessionId,index,sourceHeader,protectedProvider,presetId});
 const validate=value=>{
  if(value?.version!==1||value.scope!==scope||!['PENDING','ACTIVE'].includes(value.phase)||!value.contract||value.contract.sessionHash!==hash(sessionId)||value.contract.indexId!==index.id||value.contract.headerHash!==hash(sourceHeader)||value.contract.provider!==protectedProvider||value.contract.presetId!==presetId||hash(value.contract.policy)!==hash(actualPolicy)||!index.verifiesCheckpoint(value.contract.checkpoint)||value.contractHash!==hash(value.contract)||typeof value.nonceHash!=='string')fail('R6_ENROLLMENT_RECEIPT_INVALID');
 };
 if(permit){
  const auth=permits.get(permit);if(!auth||auth.used)fail('R6_AUTHORIZATION_REPLAY_OR_UNTRUSTED');auth.used=true;
  if(auth.mode==='resume'){
   if(!record||record.phase!=='PENDING'||hash(record)!==auth.recordHash||hash(index.checkpoint())!==auth.checkpointHash)fail('R6_PENDING_RESUME_STATE_CHANGED');
   validate(record);
   if(prior&&hash(prior.controlledEnrollment)!==hash({contractHash:record.contractHash,nonceHash:record.nonceHash}))fail('R6_PENDING_RESUME_GENERATION_CONFLICT');
   expected=hash(record);fresh=true;
  }else{
  if(prior!==null||record!==null)fail('R6_ENROLLMENT_ALREADY_STARTED');
  if(auth.contractHash!==hash(contract))fail('R6_AUTHORIZATION_SOURCE_MISMATCH');
  if(!store||typeof store.save!=='function')fail('R6_ENROLLMENT_STORE_REQUIRED');
  record={version:1,scope,phase:'PENDING',contract,contractHash:hash(contract),nonceHash:hash(auth.nonce)};
  save(record);expected=hash(record);fresh=true;
  }
 }else if(record){validate(record);if(record.phase!=='ACTIVE')fail('R6_PENDING_REQUIRES_MANUAL_REVIEW');if(!prior?.controlledEnrollment||hash(prior.controlledEnrollment)!==hash({contractHash:record.contractHash,nonceHash:record.nonceHash}))fail('R6_ACTIVE_GENERATION_MISSING_OR_MISMATCH');}
 else if(prior?.controlledEnrollment)fail('R6_ENROLLMENT_RECEIPT_MISSING');
 const stamp=record?{contractHash:record.contractHash,nonceHash:record.nonceHash}:null;
 const admission={get fresh(){return fresh;},stamp,
  assertSession(id){if(id!==sessionId||record?.contract?.sessionHash!==hash(id))fail('R6_PENDING_SESSION_MISMATCH');},
  assert(){if(hash(read())!==expected)fail('R6_ENROLLMENT_CHANGED');if(record)validate(record);},
  async complete(generation){
   if(!fresh)return;this.assert();if(!generation?.active||hash(generation.controlledEnrollment)!==hash(stamp)||!generation.committed?.bodyHash)fail('R6_GENERATION_COMMIT_UNCONFIRMED');
   const next={...record,phase:'ACTIVE'};save(next);record=next;expected=hash(next);fresh=false;
  },
 };
 // Non-serializable capability; it can only come from R6 itself with a
 // consumed, explicitly issued enrollment permit (including approved resume).
 if(fresh)firstContactGates.add(admission);
 return admission;
}

export function assertGenuinePendingAdmission(admission,sessionId){
 if(!admission||!firstContactGates.has(admission)||admission.fresh!==true||
    !admission.stamp?.contractHash||!admission.stamp?.nonceHash)
   fail('R6_PENDING_FIRST_CONTACT_CAPABILITY_REQUIRED');
 admission.assertSession(sessionId);
 admission.assert();
 return admission.stamp;
}

// Explicit same-Session continuation; never clears/replaces the PENDING record.
export function authorizePendingResume({decision,sessionId,record,index,candidateSha256}){
 if(record?.phase!=='PENDING'||decision?.scope!=='r6-single-session-pending-resume'||decision.sessionId!==sessionId||decision.recordHash!==hash(record)||decision.sourceCheckpointHash!==hash(index.checkpoint())||decision.candidateSha256!==candidateSha256||!/^[a-f0-9]{64}$/.test(candidateSha256??'')||!decision.decisionId||record.contract?.sessionHash!==hash(sessionId)||!index.verifiesCheckpoint(record.contract.checkpoint))fail('R6_PENDING_RESUME_DECISION_INVALID');
 const permit=Object.freeze({});permits.set(permit,{mode:'resume',recordHash:hash(record),checkpointHash:hash(index.checkpoint()),used:false});return permit;
}
