// Native source CLASSIFICATION, not independent upstream identity attestation.
// The caller must already own the verified Session/index and source cut.
import crypto from 'node:crypto';import fs from 'node:fs';
const sha=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
export const nativeDialoguePolicyHash=sha(fs.readFileSync(new URL(import.meta.url),'utf8'));
// Deliberately equivalent to the existing two-tier HUMAN predicate.
export const isNativeHumanMessage=m=>m?.role==='user'&&(['user','plugin:dsh-onebot','plugin:dsh-adapter-qq'].includes(m.source?.kind)||m.source?.kind==='plugin'&&m.source.plugin==='dsh-adapter-qq');
const controls=new Set(['schedule','runtime-context','compact-checkpoint','v05-derived-historical-digest','tool','tool-registry','system-prompt','goal']);
const label=k=>['user','model','assistant','plugin:dsh-onebot','plugin:dsh-adapter-qq','plugin',...controls].includes(k)?k:'unclassified:'+sha(String(k)).slice(0,16);
export function extractNativeDialogue(events,{firstOrdinal}={}){
 const ends=events.filter(e=>e.type==='turn/end');
 if(!Number.isSafeInteger(firstOrdinal)||firstOrdinal<1||firstOrdinal>ends.length)throw new Error('NATIVE_DIALOGUE_CUT_INVALID');
 const endSeq=ends[firstOrdinal-1].seq,ordinals=new Map(ends.map((e,i)=>[e.data.turn,i])),sources=[],bySource={};
 const audit={version:1,classification:'existing-V1-native-source-convention-not-identity-attestation',policyHash:nativeDialoguePolicyHash,firstOrdinal,endSeq,userEvents:0,userDialogueMessages:0,assistantDialogueMessages:0,userTextBlocks:0,assistantTextBlocks:0,dialogueMessagesWithoutText:0,knownControlUserEvents:0,unclassifiedUserEvents:0,toolEventsExcluded:0,systemEventsExcluded:0,reasoningBlocksNotSummarized:0,bySource};let turn=null;
 for(let i=0;i<events.length;i++){
  const e=events[i];if(e.seq!==i)throw new Error('NATIVE_DIALOGUE_PREFIX_GAP');if(e.seq>endSeq)break;
  if(e.type==='turn/start'){if(turn!==null)throw new Error('NATIVE_DIALOGUE_TURN_OVERLAP');turn=e.data.turn;}
  if(e.type==='tool/call'||e.type==='tool/result')audit.toolEventsExcluded++;
  if(e.type==='system/message'||e.type==='developer/message')audit.systemEventsExcluded++;
  const m=e.type==='user/message'?e.data:e.type==='assistant/message'?e.data.message:null;
  if(m){
   const role=e.type==='user/message'?'user':'assistant',kind=m.source?.kind,k=label(kind),r=bySource[k]??={messageEvents:0,selectedMessages:0,textBlocks:0,excludedMessages:0};r.messageEvents++;
   if(m.role!==role||typeof m.id!=='string'||!Array.isArray(m.content))throw new Error('NATIVE_DIALOGUE_ROLE_OR_MESSAGE_INVALID');
   if(role==='user')audit.userEvents++;
   const admitted=role==='user'?isNativeHumanMessage(m):['model','assistant'].includes(kind);
   if(!admitted){r.excludedMessages++;if(role==='user'){if(controls.has(kind))audit.knownControlUserEvents++;else audit.unclassifiedUserEvents++;}}
   else{
    const ordinal=ordinals.get(turn);if(turn===null||ordinal===undefined||ordinal>=firstOrdinal||e.data.turn!==undefined&&e.data.turn!==turn)throw new Error('NATIVE_DIALOGUE_TURN_SOURCE_UNAVAILABLE');
    r.selectedMessages++;if(role==='user')audit.userDialogueMessages++;else audit.assistantDialogueMessages++;
    let n=0;m.content.forEach((b,blockIndex)=>{if(b.type==='reasoning')audit.reasoningBlocksNotSummarized++;if(b.type==='text'&&typeof b.text==='string'&&b.text){n++;r.textBlocks++;audit[role==='user'?'userTextBlocks':'assistantTextBlocks']++;sources.push({id:`e${e.seq}b${blockIndex}`,role,text:b.text,textSha256:sha(b.text),ordinal,eventSeq:e.seq});}});if(!n)audit.dialogueMessagesWithoutText++;
   }
  }
  if(e.type==='turn/end'){if(e.data.turn!==turn)throw new Error('NATIVE_DIALOGUE_TURN_END_CONFLICT');turn=null;}
 }
 audit.selectedTextBlocks=sources.length;audit.sourceSetSha256=sha(sources.map(({id,role,textSha256,ordinal,eventSeq})=>({id,role,textSha256,ordinal,eventSeq})));
 return {sources,audit};
}
