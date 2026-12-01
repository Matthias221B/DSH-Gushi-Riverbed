import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {inspectIncrementalControlCycles,CONTROL_CYCLE_POLICY_SHA256} from './one-time-control-cycles.mjs';
const hash=s=>createHash('sha256').update(s).digest('hex');
const fail=(code,details={})=>{throw Object.assign(new Error(code),{code,details});};
// Pure isolated/offline preparation. No file I/O, writer access, model call or
// Session append. The existing controlled file transition remains the only
// later installation route, after all relevant writers have been released.
export function prepareOneTimeRevision({header,events,reviewedEvents,fixedManifest,incrementalAfterSeq,llm}){
 if(!isDeepStrictEqual(events.slice(0,reviewedEvents.length),reviewedEvents)||
    !events.every((e,i)=>e.seq===i)||fixedManifest.source.id!==header.id||
    fixedManifest.source.lastSeq!==(reviewedEvents.at(-1)?.seq??-1)||
    !Number.isSafeInteger(incrementalAfterSeq)||incrementalAfterSeq< -1||incrementalAfterSeq>fixedManifest.source.lastSeq)
  fail('V2_REVISION_PREPARATION_BASE_CHANGED');
 const discovered=inspectIncrementalControlCycles(events,{afterSeq:incrementalAfterSeq});
 if(discovered.uncertain.length)fail('V2_INCREMENTAL_CONTROL_RUN_UNRESOLVED',{blocks:discovered.uncertain.map(({event,block})=>({event,block}))});
 const entries=structuredClone(fixedManifest.entries),byBlock=new Map(entries.map(e=>[e.event+':'+e.block,e]));
 for(const entry of discovered.entries){
  const existing=byBlock.get(entry.event+':'+entry.block);
  if(existing){
   const coordinates=e=>e.ranges.map(({startUtf16,endUtf16,sliceSha256})=>({startUtf16,endUtf16,sliceSha256}));
   if(!isDeepStrictEqual(coordinates(existing),coordinates(entry)))fail('V2_INCREMENTAL_FIXED_RANGE_CONFLICT',{event:entry.event,block:entry.block});
  }else{entries.push(entry);byBlock.set(entry.event+':'+entry.block,entry);}
 }
 const revised=structuredClone(events),grouped=new Map();
 for(const entry of entries){
  const event=revised[entry.event],content=event?.data?.message?.content?.[entry.block];
  if(event?.type!=='assistant/message'||event.data.message.id!==entry.messageId||
     content?.type!==(entry.blockType??'reasoning')||hash(content.text)!==entry.beforeSha256)fail('V2_REVISION_PREPARATION_BLOCK_CHANGED');
  let text=content.text,end=0;
  for(const cut of entry.ranges){
   if(!Number.isSafeInteger(cut.startUtf16)||!Number.isSafeInteger(cut.endUtf16)||cut.startUtf16<end||cut.endUtf16<=cut.startUtf16||cut.endUtf16>text.length||hash(text.slice(cut.startUtf16,cut.endUtf16))!==cut.sliceSha256)
    fail('V2_REVISION_PREPARATION_RANGE_CHANGED');
   end=cut.endUtf16;
  }
  for(const cut of [...entry.ranges].reverse())text=text.slice(0,cut.startUtf16)+text.slice(cut.endUtf16);
  if(hash(text)!==entry.afterSha256)fail('V2_REVISION_PREPARATION_RESULT_CHANGED');
  content.text=text;
  const group=grouped.get(entry.event)??[];group.push(entry);grouped.set(entry.event,group);
 }
 for(const [seq,changes] of grouped){
  const stream=structuredClone(llm.expandAssistantStream(events[seq].data.stream));
  const indexes=[...new Set(stream.map(r=>r.chunk.index).filter(Number.isInteger))];
  for(const entry of changes){
   let offset=0;
   for(const {chunk} of stream){
    if(chunk.index!==indexes[entry.block])continue;
    if(chunk.type===`${entry.blockType??'reasoning'}-delta`){
     const from=offset,to=offset+chunk.text.length;offset=to;
     for(const cut of [...entry.ranges].reverse()){
      const a=Math.max(from,cut.startUtf16),b=Math.min(to,cut.endUtf16);
      if(a<b)chunk.text=chunk.text.slice(0,a-from)+chunk.text.slice(b-from);
     }
    }
    if(chunk.type==='block-end'&&chunk.block.type===(entry.blockType??'reasoning'))chunk.block.text=revised[seq].data.message.content[entry.block].text;
   }
   if(offset!==events[seq].data.message.content[entry.block].text.length)fail('V2_REVISION_PREPARATION_STREAM_LENGTH_CONFLICT');
  }
  revised[seq].data.stream=stream.map(({time,chunk})=>({type:'chunk',time,chunk}));
 }
 return {events:revised,manifest:{source:{id:header.id,lastSeq:events.at(-1).seq,
  reviewedThroughSeq:reviewedEvents.at(-1)?.seq??-1,reviewedEventsSha256:hash(JSON.stringify(reviewedEvents)),
  incrementalAfterSeq,incrementalPolicySha256:CONTROL_CYCLE_POLICY_SHA256},entries},
  incrementalReport:{...discovered,entries:discovered.entries.map(({event,block,blockType,ranges})=>({event,block,blockType,ranges}))}};
}
