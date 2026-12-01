/** V2 read-only natural-day selection on top of V1's VERIFIED native index.
 * No DSH Session mutation, source reclassification, or model calls.
 * The supplied V1 cut is exact. The boundary day is partial unless the
 * next native turn starts on a later local date.
 */
import crypto from 'node:crypto';
import {extractNativeDialogue} from './native-dialogue-source.mjs';
import {completedNativeExchangeCount} from './native-turn-facts.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
const sha=v=>crypto.createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const fail=(code,details={})=>{throw Object.assign(new Error(code),{code,details});};
const formatterCache=new Map();
function localDay(time,timeZone){
 let f=formatterCache.get(timeZone);
 if(!f){try{f=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit'});f.format(new Date(0));}catch{fail('V2_TIMEZONE_UNSUPPORTED');}formatterCache.set(timeZone,f);}
 const p=Object.fromEntries(f.formatToParts(new Date(time)).map(x=>[x.type,x.value]));
 return `${p.year}-${p.month}-${p.day}`;
}
export function verifiedV1SummaryHost(ctx,sessionId){
 let direct=null,shared=null;
 try{direct=ctx?.get?.('fishMemoryV1');}catch{}
 try{shared=ctx?.get?.('fishMemoryV1Shared');}catch{}
 if(shared)return shared.verifiedSummarySourceFor?.(sessionId)??null;
 return direct?.sessionId===sessionId?direct:null;
}
// An interrupted or unanswered turn cannot displace a protected exchange.
export function latestV2SafeCut(events){
 const answered=new Set(events.filter(e=>e.type==='assistant/message'&&e.data?.message?.content?.length).map(e=>e.data.turn));
 const ends=events.filter(e=>e.type==='turn/end');
 let remaining=200;
 for(let i=ends.length-1;i>=0;i--){
  if(ends[i].data?.reason?.kind==='completed'&&answered.has(ends[i].data.turn)&&--remaining===0)return i;
 }
 return 0;
}
export function selectVerifiedV2Days({ctx,sessionId,firstOrdinal,timeZone='Asia/Shanghai',directThresholdTokens=6000}={}){
 if(!sessionId||!Number.isSafeInteger(firstOrdinal)||firstOrdinal<1||!Number.isSafeInteger(directThresholdTokens)||directThresholdTokens<1||directThresholdTokens>30000)fail('V2_DAY_SCOPE_INVALID');
 const host=verifiedV1SummaryHost(ctx,sessionId);
 if(!host||host.sessionId!==sessionId||host.runtime?.control?.status?.enabled!==true||typeof host.index?.canonicalPrefix!=='function'||typeof host.index?.checkpointAt!=='function')fail('V2_VERIFIED_V1_INDEX_REQUIRED');
 const events=host.index.canonicalPrefix();
 if(!Array.isArray(events)||events.some((e,i)=>e.seq!==i))fail('V2_NATIVE_EVENT_PREFIX_GAP');
 const ends=events.filter(e=>e.type==='turn/end');
 if(firstOrdinal>ends.length-200)fail('V2_PROTECTED_200_TURN_BOUNDARY');
 const last=ends[firstOrdinal-1],cut=host.index.checkpointAt(last.seq);
 if(completedNativeExchangeCount(events.slice(last.seq+1))<200)fail('V2_PROTECTED_200_TURN_BOUNDARY');
 if(!/^[a-f0-9]{64}$/.test(cut?.digest??''))fail('V2_NATIVE_PREFIX_HASH_REQUIRED');
 // Only a properly completed turn can be described as a completed exchange.
 const dates=[],nonCompletedTurns=[];
 for(let i=0;i<firstOrdinal;i++){
  const e=ends[i];
  if(!Number.isSafeInteger(e?.time)||e.time<0||typeof e?.data?.reason?.kind!=='string')fail('V2_DAY_UNTIMED_OR_UNCLASSIFIED_TURN');
  if(e.data.reason.kind!=='completed')nonCompletedTurns.push({ordinal:i,reason:e.data.reason.kind});
  dates.push(localDay(e.time,timeZone));
  // Tiny timestamp jitter is tolerated, but day regression is not.
  if(i&&dates[i]<dates[i-1])fail('V2_DAY_TIMESTAMP_DAY_REGRESSION');
 }
 const {sources,audit}=extractNativeDialogue(events,{firstOrdinal});
 const lastObservedDate=dates.at(-1);
 // Use only the next turn's start coordinate to determine closure. Never
 // extract or pass any of its protected text to a summary request.
 const nextStart=events.slice(last.seq+1,ends[firstOrdinal].seq)
   .find(e=>e.type==='turn/start'&&e.data?.turn===ends[firstOrdinal].data?.turn);
 if(!Number.isSafeInteger(nextStart?.time)||nextStart.time<last.time)fail('V2_NEXT_TURN_DAY_UNVERIFIED');
 const nextDate=localDay(nextStart.time,timeZone);
 if(nextDate<lastObservedDate)fail('V2_DAY_TIMESTAMP_DAY_REGRESSION');
 const boundaryComplete=nextDate>lastObservedDate;
 const ordinalByTurn=new Map(ends.slice(0,firstOrdinal).map((e,i)=>[e.data.turn,i]));
 const starts=new Map();
 for(const event of events.slice(0,last.seq+1)){
  if(event.type!=='turn/start')continue;
  const ordinal=ordinalByTurn.get(event.data.turn),endDate=dates[ordinal];
  if(!endDate||!Number.isSafeInteger(event.time)||event.time>ends[ordinal].time)
   fail('V2_INCLUDED_TURN_TIME_UNVERIFIED');
  starts.set(ordinal,event.time);
 }
 const byDay=new Map(),timestampJitter=[];
 let previousDate=null;
 for(const source of sources){
  const time=events[source.eventSeq]?.time,start=starts.get(source.ordinal),end=ends[source.ordinal]?.time;
  if(!Number.isSafeInteger(start)||!Number.isSafeInteger(time)||time<start||time>end){
   // Native append order is authoritative for turn membership. Accept only
   // the observed 1 ms clock inversion within the SAME local calendar day.
   // Never rewrite timestamps, shift dates, or accept a larger discrepancy.
   if(!Number.isSafeInteger(start)||!Number.isSafeInteger(time)||time<start||time!==end+1||localDay(time,timeZone)!==localDay(end,timeZone))
    fail('V2_INCLUDED_MESSAGE_DATE_MISMATCH',{eventSeq:source.eventSeq,turnOrdinal:source.ordinal,time,end});
   timestampJitter.push({eventSeq:source.eventSeq,turnOrdinal:source.ordinal,milliseconds:1,sourceTime:time,turnEndTime:end});
  }
  const date=localDay(time,timeZone);
  if(previousDate!==null&&date<previousDate)fail('V2_DAY_TIMESTAMP_DAY_REGRESSION');
  previousDate=date;
  const bucket=byDay.get(date)??[];
  bucket.push(date===dates[source.ordinal]?source:{...source,nativeDate:date,turnEndDate:dates[source.ordinal]});
  byDay.set(date,bucket);
 }
 const scope={sessionId,generation:1,firstOrdinal,sourcePrefix:{endSeq:last.seq,hash:cut.digest}};
 const uniqueDates=[...new Set([...dates,...byDay.keys()])].sort();
 const meter=createModelTokenMeter(),ready=[],emptyDays=[],controlOnlyDays=[];
 for(const date of uniqueDates){
  const related=byDay.get(date)??[];
  const completeDay=date!==lastObservedDate||boundaryComplete;
  if(!related.length){
   const group=events.slice(0,last.seq+1).filter(e=>Number.isSafeInteger(e.time)&&localDay(e.time,timeZone)===date);
   const messages=group.filter(e=>e.type==='user/message'||e.type==='assistant/message');
   const controls=new Set(['schedule','runtime-context','time-context']);
   const lastEnd=group.findLast(e=>e.type==='turn/end');
   if(date!==lastObservedDate&&lastEnd&&messages.every(e=>e.type==='user/message'&&controls.has(e.data?.source?.kind)))
    controlOnlyDays.push({date,endingSeq:lastEnd.seq,checkpointHash:host.index.checkpointAt(lastEnd.seq).digest});
   else emptyDays.push(date);
   continue;
  }
  const nonCompletedSet=new Set(nonCompletedTurns.map(x=>x.ordinal));
  const content=related.map(s=>`[${s.id}] ${s.role==='user'?'白粥':'鱼鱼'}｜原话${s.nativeDate?`（发言 ${s.nativeDate}，所属回合结束 ${s.turnEndDate}）`:''}${nonCompletedSet.has(s.ordinal)?'｜所属回合异常终止，不能视为完成的答复':''}\n${s.text}`).join('\n\n');
  const tokenCount=meter.count(content),ordinals=ends.slice(0,firstOrdinal).flatMap((e,i)=>dates[i]===date?[i]:[]);
  const lastOrdinal=Math.max(ordinals.at(-1)??-1,related.at(-1).ordinal),dayCut=host.index.checkpointAt(ends[lastOrdinal].seq);
  if(!/^[a-f0-9]{64}$/.test(dayCut?.digest??''))fail('V2_DAY_NATIVE_CHECKPOINT_MISSING');
  ready.push(Object.freeze({date,sources:related.map(x=>structuredClone(x)),text:content,sha256:sha(content),modelTokens:tokenCount,mode:completeDay&&tokenCount<directThresholdTokens?'complete-native-day':'daybook-required',
   sourceAttestation:{kind:'v2-verified-native-day-v1',date,completeDay,sourceSha256:sha(content),checkpointHash:dayCut.digest,endingOrdinal:lastOrdinal,endingSeq:ends[lastOrdinal].seq,timeZone,nonCompletedTurns:nonCompletedTurns.filter(x=>dates[x.ordinal]===date)}}));
 }
 if(ready.length>366)fail('V2_OVERVIEW_HISTORY_DAY_LIMIT',{stage:'select-summary-days',days:ready.length,maximum:366});
 return {status:'SOURCE_DATE_BOUNDARY_VERIFIED_NOT_PERSON_IDENTITY',scope,ready,emptyDays,controlOnlyDays,unfinishedDate:boundaryComplete?null:lastObservedDate,unfinishedOrdinals:boundaryComplete?0:dates.filter(d=>d===lastObservedDate).length,sourceAudit:audit,nonCompletedTurns,sourcePrefixHash:cut.digest,timestampJitter};
}
