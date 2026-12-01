import crypto from 'node:crypto';import {createEvidenceSearch} from './evidence-search.mjs';
import {resolveSessionSource} from './session-source-binding.mjs';
import {enrollmentContract,authorizeSingleSessionEnrollment} from './controlled-enrollment.mjs';
import {apply as applyShared,inject as sharedInject} from './shared-desktop.mjs';
import {issueControlledPersonalFlow} from './v05-personal-flow-runtime.mjs';
import {issueControlledV05Adoption} from './v05-approved-provider.mjs';
import {verifyFrozenDigest,v1SessionHash} from './v05-frozen-digest.mjs';
const tickets=new WeakMap(),hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
export async function inspectConfirmedTarget(ctx,sessionId,{protectedProvider='deepseek-account',checkPresetDeclaration=true}={}){
 if(protectedProvider!=='deepseek-account')fail('V1_NATIVE_ACCOUNT_ONLY_ENROLLMENT');
 const located=await resolveSessionSource(ctx,sessionId,{checkPresetDeclaration}),index=createEvidenceSearch({events:located.source.events,sourceId:'dsh-native:'+sessionId,sourceSha256:located.source.receipt.fileSha256});
 const contract=enrollmentContract({sessionId,index,sourceHeader:located.source.header,protectedProvider,presetId:located.source.header.agentPreset}),ticket=Object.freeze({});
 const receipt=Object.freeze({...located.metadata,protectedProvider,contractHash:hash(contract),policy:{dialogueTurns:200,taskTurns:50,warning:680000,hardMaximum:727040,outputMinimum:256000,headroomMinimum:65536}});
 tickets.set(ticket,{ctx,located,index,contract,receipt,protectedProvider,checkPresetDeclaration,used:false});return {ticket,receipt};
}
// Called only by the explicitly authorized installation operation. Inspection
// alone, package loading and normal cold start never call this operation.
export async function connectConfirmedTarget(ctx,{ticket,decision,candidateSha256,nativeProvider,v05InitialAdoption,v05PersonalFlow}={}){
 const record=tickets.get(ticket);if(!record||record.ctx!==ctx||record.used)fail('V1_CONFIRMATION_TICKET_INVALID');record.used=true;
 const {sessionId}=record.receipt,{protectedProvider,checkPresetDeclaration}=record;
 if(decision?.sessionId!==sessionId||decision.contractHash!==record.receipt.contractHash)fail('V1_EXPLICIT_TARGET_DECISION_REQUIRED');
 const current=await resolveSessionSource(ctx,sessionId,{checkPresetDeclaration});
 if(current.metadata.rawSha256!==record.receipt.rawSha256||current.metadata.logicalSha256!==record.receipt.logicalSha256)fail('V1_CONFIRMATION_SOURCE_CHANGED');
 const requestedJoint=Boolean(v05InitialAdoption||decision?.v05InitialAdoption);
 if(requestedJoint&&(!v05InitialAdoption||!decision?.v05InitialAdoption))fail('V05_JOINT_ADOPTION_EVIDENCE_INCOMPLETE');
 // This release only admits first adoption when at least one completed turn
 // is outside the protected 200-turn window and an approved bridge exists.
 const completedIds=current.source.events.filter(e=>e.type==='turn/end').map(e=>e.data.turn);
 let initialProcessedThroughOrdinal;
 if(requestedJoint){
  if(completedIds.length<=200)fail('V05_FIRST_ADOPTION_REQUIRES_OUT_OF_WINDOW_HISTORY');
  const rows=v05InitialAdoption.preparedRows;
  const initialRows=Array.isArray(rows)?rows.filter(row=>row?.selector?.sessionHash===v1SessionHash(sessionId)&&row.selector.generation===1):[];
  if(initialRows.length!==1)fail('V05_INITIAL_REVIEWED_DIGEST_NOT_UNIQUE');
  const {selector,digest}=initialRows[0];
  initialProcessedThroughOrdinal=selector.processedThroughOrdinal;
  if(!Number.isSafeInteger(initialProcessedThroughOrdinal)||initialProcessedThroughOrdinal<0||initialProcessedThroughOrdinal>completedIds.length-201)
   fail('V05_INITIAL_REVIEWED_DIGEST_OVERLAPS_PROTECTED_HISTORY');
  verifyFrozenDigest(digest,{sessionId,events:current.source.events,completedIds,prefixAt:seq=>record.index.checkpointAt(seq),firstOrdinal:initialProcessedThroughOrdinal+1});
 }
 const permit=authorizeSingleSessionEnrollment({decision,sessionId,contract:record.contract,candidateSha256});
 const jointCapability=requestedJoint?issueControlledV05Adoption({r6Permit:permit,decision,sessionId,contractHash:record.receipt.contractHash,candidateSha256,preparedRows:v05InitialAdoption.preparedRows,verifyApproval:v05InitialAdoption.verifyApproval,initialProcessedThroughOrdinal}):null;
 const personalFlowPermit=v05PersonalFlow?issueControlledPersonalFlow({r6Permit:permit,decision:v05PersonalFlow,sessionId,contractHash:record.receipt.contractHash,candidateSha256,profileDir:ctx.get('profileContext').dir,routeHash:hash(nativeProvider??{})}):null;
 if(v05PersonalFlow&&(!requestedJoint||decision.v05PersonalFlowSha256!==hash(v05PersonalFlow)))fail('V05_PERSONAL_FLOW_OPERATION_DECISION_MISMATCH');
 if(ctx.sessions.get(sessionId)||ctx.agents.get(sessionId))fail('V1_BINDING_REQUIRES_IDLE_COLD_SESSION');
 let fork=null,shared=ctx.get('fishMemoryV1Shared');
  if(!shared){
   const sharedConfig={sessions:[{id:sessionId,preset:current.source.header.agentPreset,reviewedHistory:requestedJoint}],nativeProvider:nativeProvider??{}};
   fork=ctx.plugin({name:'fish-memory-v1-shared-controlled-operation',inject:sharedInject,apply:c=>applyShared(c,sharedConfig)});await fork.await();
   shared=ctx.get('fishMemoryV1Shared');
   if(!shared){await fork.dispose();fail('V1_CONTROLLED_MOUNT_FAILED');}
  }
  try{
   const phase=shared.confirm(sessionId,{permit,jointCapability,personalFlowPermit});
   return {sessionId,phase,jointInitialAdoptionRequested:requestedJoint,personalFlowConfigured:Boolean(personalFlowPermit),protectionMounted:true,modelReplyNotYetRequested:true,dispose:()=>fork?.dispose()};
  }catch(error){await fork?.dispose();throw error;}
}
