import fs from 'node:fs';
import path from 'node:path';
import {createHash,createPublicKey,verify} from 'node:crypto';
import {authorizePendingResume} from './controlled-enrollment.mjs';
import {issueControlledV05Adoption,approvalScopeSha256} from './v05-approved-provider.mjs';
import {issueControlledPersonalFlow} from './v05-personal-flow-runtime.mjs';
import {verifyFrozenDigest,v1SessionHash} from './v05-frozen-digest.mjs';

const hash=x=>createHash('sha256').update(Buffer.isBuffer(x)?x:JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const hex=x=>typeof x==='string'&&/^[a-f0-9]{64}$/.test(x);
function readOwned(file,max){
 if(typeof file!=='string'||!path.isAbsolute(file)||fs.realpathSync(file)!==path.normalize(file))fail('V1_DESKTOP_RESUME_FILE_UNSAFE');
 const fd=fs.openSync(file,'r');
 try{const st=fs.fstatSync(fd);if(!st.isFile()||st.size>max)fail('V1_DESKTOP_RESUME_FILE_SIZE');return fs.readFileSync(fd);}
 finally{fs.closeSync(fd);}
}

// The ordinary desktop process receives only an explicitly signed one-shot
// operator handoff. Routine profile config and PENDING JSON grant no authority.
export function consumeDesktopPendingResume({envelopeFile,trust,slots,host,profileDir,routeHash}){
 if(!envelopeFile)return false;
 if(!trust||!hex(trust.candidateSha256)||typeof trust.publicKey!=='string')
   fail('V1_DESKTOP_RESUME_TRUST_MISSING');
 const envelope=JSON.parse(readOwned(envelopeFile,65536));
 if(typeof envelope.payload!=='string'||typeof envelope.signature!=='string')fail('V1_DESKTOP_RESUME_ENVELOPE_INVALID');
 const publicKey=createPublicKey(trust.publicKey),bytes=Buffer.from(envelope.payload,'base64');
 if(publicKey.asymmetricKeyType!=='ed25519'||!verify(null,bytes,publicKey,Buffer.from(envelope.signature,'base64')))
   fail('V1_DESKTOP_RESUME_SIGNATURE_INVALID');
 const data=JSON.parse(bytes),id=data.sessionId;
 if(data.kind!=='v1-desktop-pending-resume-v1'||!hex(data.nonce)||data.candidateSha256!==trust.candidateSha256||
    data.profileDir!==profileDir||data.routeHash!==routeHash||!Number.isSafeInteger(data.expiresAt)||
    data.expiresAt<=Date.now()||data.expiresAt>Date.now()+86400000)
   fail('V1_DESKTOP_RESUME_SCOPE_INVALID');
 const slot=slots.get(id),record=slot?.enrollment.load();
 if(!slot||slot.admission||record?.phase!=='PENDING'||data.nativeSourceSha256!==slot.nativeSourceSha256)
   fail('V1_DESKTOP_RESUME_SOURCE_OR_PENDING_CHANGED');
 const contractHash=record.contractHash,candidateSha256=data.candidateSha256;
 const decision=data.adoptionDecision,flow=data.personalFlow;
 if(decision?.sessionId!==id||decision.contractHash!==contractHash||decision.candidateSha256!==candidateSha256)
   fail('V1_DESKTOP_RESUME_ADOPTION_DECISION_INVALID');
 const permit=authorizePendingResume({decision:data.resumeDecision,sessionId:id,record,index:slot.index,candidateSha256});
 let jointCapability,personalFlowPermit;
 if(slot.item.reviewedHistory){
  const draftBytes=readOwned(data.acceptedDraftFile,1048576);
  if(hash(draftBytes)!==data.acceptedDraftSha256)fail('V1_DESKTOP_RESUME_ACCEPTED_DRAFT_CHANGED');
  const {digest}=JSON.parse(draftBytes),review=data.initialAcceptance;
  const selector={sessionHash:v1SessionHash(id),generation:1,processedThroughOrdinal:digest.processedThroughOrdinal,sourcePrefixHash:digest.sourcePrefix.hash};
  const completedIds=slot.events.filter(e=>e.type==='turn/end').map(e=>e.data.turn);
  const firstOrdinal=digest.processedThroughOrdinal+1;
  if(completedIds.length-firstOrdinal<200||review?.acceptedDocumentHash!==digest.documentHash||
     review.approvedScopeSha256!==approvalScopeSha256(selector,digest))fail('V1_DESKTOP_RESUME_SUMMARY_SCOPE_INVALID');
  verifyFrozenDigest(digest,{sessionId:id,events:slot.events,completedIds,firstOrdinal,prefixAt:seq=>slot.index.checkpointAt(seq)});
  jointCapability=issueControlledV05Adoption({r6Permit:permit,decision,sessionId:id,contractHash,candidateSha256,
    preparedRows:[{selector,digest,review}],verifyApproval:({review:received})=>hash(received)===hash(review)?review:null,
    initialProcessedThroughOrdinal:digest.processedThroughOrdinal});
  if(!flow||decision.v05PersonalFlowSha256!==hash(flow))fail('V1_DESKTOP_RESUME_FLOW_BINDING_INVALID');
  personalFlowPermit=issueControlledPersonalFlow({r6Permit:permit,decision:flow,sessionId:id,contractHash,candidateSha256,profileDir,routeHash});
 }else if(flow||data.acceptedDraftFile)fail('V1_DESKTOP_RESUME_UNEXPECTED_SUMMARY_SCOPE');
 // Consume before publication. On failure, the original PENDING record and
 // history stay intact; a fresh explicit decision is required, never a retry.
 const marker=path.join(slot.dir,'desktop-resume-used-'+data.nonce+'.json');
 const fd=fs.openSync(marker,'wx',0o600);
 try{fs.writeFileSync(fd,JSON.stringify({scope:data.kind,source:data.nativeSourceSha256}));fs.fsyncSync(fd);}
 finally{fs.closeSync(fd);}
 if(host.confirm(id,{permit,jointCapability,personalFlowPermit})!=='PENDING')fail('V1_DESKTOP_RESUME_NOT_PENDING');
 return true;
}
