import {createHash,createPublicKey,verify} from 'node:crypto';
const proofs=new WeakMap(),h=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
export function chooseReferenceLength(candidates,{low,high}){
 if(!Array.isArray(candidates)||candidates.length<1||!Number.isFinite(low)||!Number.isFinite(high)||low>high)throw Error('V2_LENGTH_CHOICE_INVALID');
 const rows=candidates.filter(c=>Number.isSafeInteger(c.characters)&&c.characters>=0);
 if(rows.length!==candidates.length)throw Error('V2_LENGTH_CHOICE_INVALID');
 const inside=rows.filter(c=>c.characters>=low&&c.characters<=high);
 if(inside.length)return inside[0];
 if(rows.length<2)return null;
 if(rows.every(c=>c.characters<low))return rows.reduce((a,b)=>a.characters>=b.characters?a:b);
 if(rows.every(c=>c.characters>high))return rows.reduce((a,b)=>a.characters<=b.characters?a:b);
 const distance=c=>c.characters<low?low-c.characters:c.characters-high;
 return rows.reduce((a,b)=>distance(a)<=distance(b)?a:b);
}
export function issueReferenceLengthChoice(job,candidates,chosen,decisionHash){
 if(candidates.length<2||!candidates.includes(chosen))throw Error('V2_LENGTH_TWO_SETTLED_OUTPUTS_REQUIRED');
 for(const row of candidates)if(row.requestHash!==job.requestHash||row.status!=='settled'||row.heldAtSettlement!==0||
  row.output?.finished!==true||row.output.finishReason!=='stop'||h(row.output.text)!==row.output.textHash)throw Error('V2_LENGTH_SETTLED_PROOF_INVALID');
 const proof=Object.freeze({}),receipt={version:1,policy:'one-retry-length-selection-v1',sourceJobRequestHash:job.requestHash,decisionHash,
  selectedOrdinal:chosen.ordinal,selectedTextSha256:chosen.output.textHash,candidates:candidates.map(c=>({ordinal:c.ordinal,textSha256:c.output.textHash,characters:c.characters}))};
 proofs.set(proof,receipt);return {proof,receipt};
}
export function issueFirstCompleteOverviewChoice(job,row,decisionHash){
 if(job.kind!=='V2_OVERVIEW_SOURCE_PLAN'||row.requestHash!==job.requestHash||row.kind!=='overview'||
    row.status!=='settled'||row.heldAtSettlement!==0||!Number.isSafeInteger(row.characters)||
    row.characters<15000||row.characters>25000||row.output?.finished!==true||
    row.output.finishReason!=='stop'||h(row.output.text)!==row.output.textHash)
  throw Error('V2_FIRST_COMPLETE_OVERVIEW_PROOF_INVALID');
 const proof=Object.freeze({}),receipt={version:1,policy:'first-complete-overview-length-v1',
  sourceJobRequestHash:job.requestHash,decisionHash,selectedOrdinal:row.ordinal,
  selectedTextSha256:row.output.textHash,candidates:[{ordinal:row.ordinal,textSha256:row.output.textHash,characters:row.characters}]};
 proofs.set(proof,receipt);return {proof,receipt};
}
export function readReferenceLengthChoice(proof,job,text){
 const record=proofs.get(proof);
 if(!record||record.sourceJobRequestHash!==job.requestHash||record.selectedTextSha256!==h(text))return null;
 return structuredClone(record);
}

/** A separately signed, explicit choice of ONE actually complete output.
 * It is never represented as a second completed provider attempt. */
export function authorizeExplicitCompletedOverview({decision,approval,trust,sessionId,job,output}){
 if(decision?.scope!=='v2-explicit-completed-overview-adoption-v1'||!decision.decisionId||
    decision.sessionId!==sessionId||decision.candidateSha256!==trust?.candidateSha256||
    decision.sourceJobRequestHash!==job.requestHash||decision.completedTextSha256!==h(output.text)||
    output.finished!==true||output.finishReason!=='stop'||!Number.isSafeInteger(decision.completedOrdinal))
  throw Error('V2_COMPLETED_OVERVIEW_EXPLICIT_DECISION_REQUIRED');
 const key=createPublicKey(trust.publicKey);
 if(key.asymmetricKeyType!=='ed25519'||!verify(null,Buffer.from(JSON.stringify(decision)),key,Buffer.from(approval??'','base64')))
  throw Error('V2_COMPLETED_OVERVIEW_SIGNATURE_INVALID');
 const proof=Object.freeze({});proofs.set(proof,{version:1,policy:'explicit-user-complete-output-adoption-v1',
  sourceJobRequestHash:job.requestHash,selectedOrdinal:decision.completedOrdinal,selectedTextSha256:h(output.text),
  decisionHash:h(decision),approval,candidateSha256:decision.candidateSha256,secondCompleteAttemptClaimed:false});return proof;
}
