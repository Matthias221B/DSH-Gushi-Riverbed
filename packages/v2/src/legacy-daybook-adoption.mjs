import crypto from 'node:crypto';
import {resolveHistoryCheckpointLineage} from './one-time-history-revision.mjs';
import {planV2Daybook,inspectV2Daybook} from './v2-summary-plan.mjs';
const caps=new WeakMap(),h=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
export const LEGACY_ADOPTION_SCOPE='v2-explicit-existing-daybook-adoption-v1';

/** An explicit adoption of named historical documents, NOT a fabricated
 * generation/review/finish receipt under the current daybook prompt. */
export function authorizeExistingDaybooks({decision,approval,trust,manifest,materials,sessionId}){
 if(decision?.scope!==LEGACY_ADOPTION_SCOPE||!decision.decisionId||decision.sessionId!==sessionId||
    decision.candidateSha256!==trust?.candidateSha256||!/^[a-f0-9]{64}$/.test(decision.candidateSha256??'')||
    decision.manifestSha256!==h(manifest)||manifest?.sessionId!==sessionId||!Array.isArray(manifest.days)||!manifest.days.length)
  fail('V2_LEGACY_EXPLICIT_ADOPTION_REQUIRED');
 const key=crypto.createPublicKey(trust.publicKey);
 if(key.asymmetricKeyType!=='ed25519'||!crypto.verify(null,Buffer.from(JSON.stringify(decision)),key,Buffer.from(approval??'','base64')))
  fail('V2_LEGACY_ADOPTION_SIGNATURE_INVALID');
 const days=new Map();
 for(const row of manifest.days){
  if(!/^\d{4}-\d{2}-\d{2}$/.test(row.date??'')||days.has(row.date)||!['legacy-S5','current-S4'].includes(row.citationProtocol)||
     !['textSha256','nativeSourceSha256','sourceRowsSha256'].every(k=>/^[a-f0-9]{64}$/.test(row[k]??''))||
     !Number.isSafeInteger(row.endingSeq)||row.endingSeq<0||row.completeDay!==true||
     typeof materials?.[row.date]!=='string'||h(materials[row.date])!==row.textSha256)
   fail('V2_LEGACY_ADOPTION_DOCUMENT_CHANGED');
  days.set(row.date,{row:structuredClone(row),text:materials[row.date]});
 }
 const cap=Object.freeze({});caps.set(cap,{sessionId,days,decisionHash:h(decision),manifestHash:h(manifest)});return cap;
}

export function adoptedDaybookFor(cap,{day,sessionId,index}){
 if(cap===undefined||cap===null)return null;
 const value=caps.get(cap);if(!value||value.sessionId!==sessionId)fail('V2_LEGACY_ADOPTION_CAPABILITY_INVALID');
 const selected=value.days.get(day.date);if(!selected)return null;
 const {row,text}=selected,point=day.sourceAttestation;
 // A future full-day artifact cannot be used to replace an earlier partial cut.
 if(!point.completeDay||point.endingSeq<row.endingSeq)return null;
 if(point.endingSeq!==row.endingSeq||day.sha256!==row.nativeSourceSha256||h(day.sources)!==row.sourceRowsSha256)
  fail('V2_LEGACY_ADOPTION_SOURCE_CHANGED');
 if(point.checkpointHash!==row.checkpointHash&&!resolveHistoryCheckpointLineage(index.historyLineage,{endSeq:row.endingSeq,hash:row.checkpointHash},point.checkpointHash))
  fail('V2_LEGACY_ADOPTION_PREFIX_CHANGED');
 const references=[];
 if(row.citationProtocol==='legacy-S5'){
  // The signed adoption states the historical ordinal convention. Preserve
  // five-digit labels and original paragraphs, including grandfathered counts.
  // Check reachability, never rewrite references or claim semantic fact review.
  const spans=[];
  for(const m of text.matchAll(/〔([^〔〕\r\n]*)〕|\[([^\[\]\r\n]*)\]/g)){
   const body=m[1]??m[2];if(!/S\d/.test(body))continue;
   if(!/^S\d{5}(?:\s*[,，、;；\s]\s*S\d{5})*$/.test(body.trim()))fail('V2_LEGACY_CITATION_FORMAT_CHANGED');
   for(const ref of body.match(/S\d{5}/g)){
    const ordinal=Number(ref.slice(1))-1,source=day.sources[ordinal];
    if(ordinal<0||!source)fail('V2_LEGACY_REFERENCE_OUTSIDE_DAY');
    references.push({alias:ref,nativeId:source.id,role:source.role,textSha256:source.textSha256});
   }
   spans.push([m.index,m.index+m[0].length]);
  }
  if(!references.length)fail('V2_LEGACY_REFERENCES_REQUIRED');
  for(const m of text.matchAll(/\bS\d+\b/g))if(!spans.some(([a,b])=>m.index>=a&&m.index<b))fail('V2_LEGACY_REFERENCE_OUTSIDE_CITATION');
 }else{
  const job=planV2Daybook({date:day.date,scope:{sessionId,generation:1,firstOrdinal:point.endingOrdinal+1,
   sourcePrefix:{endSeq:point.endingSeq,hash:point.checkpointHash}},sources:day.sources,promptSha256:row.promptSha256});
  inspectV2Daybook(job,{text,finished:true,finishReason:'stop'});
  // The finish status here verifies the imported declared receipt only; no
  // provider call is invented or charged by an adoption.
  if(row.generationFinishReason!=='stop'||!row.providerUsageSha256)fail('V2_ADOPTED_GENERATION_RECEIPT_REQUIRED');
 }
 const adoption={kind:'explicit-existing-historical-document-v1',decisionHash:value.decisionHash,
  manifestHash:value.manifestHash,originalDocumentSha256:row.textSha256,citationProtocol:row.citationProtocol,
  referenceMapHash:h(references),legacyOrdinalMapping:'signed-adoption-current-ordered-native-day-not-recovered-provider-map',factFidelityVerified:false};
 return {date:day.date,kind:'selected-daybook',sourceLabel:'explicitly-adopted-existing-daybook',text,sha256:row.textSha256,
  sourceAttestation:{kind:'v2-verified-source-receipt-v1',date:day.date,contentSha256:row.textSha256,completeDay:true,
   endingSeq:point.endingSeq,endingOrdinal:point.endingOrdinal,checkpointHash:point.checkpointHash,nativeSourceSha256:day.sha256,
   legacyAdopted:true,reviewScopeHash:h(adoption),adoption}};
}
