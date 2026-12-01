import crypto from 'node:crypto';import {isDeepStrictEqual} from 'node:util';
export const NATIVE_CHECKPOINT_POLICY='preserve-active-native-v2';
const canonical=x=>Array.isArray(x)?x.map(canonical):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,canonical(x[k])])):x;
const digest=x=>crypto.createHash('sha256').update(JSON.stringify(canonical(x))).digest('hex');
const fail=reason=>{const error=new Error('native checkpoint '+reason);error.code='V1_NATIVE_CHECKPOINT_INVALID';throw error;};

// Request-only projection over the public Session Surface. No writer, summary
// generator, fabricated message, text truncation or private SDK access.
export function createNativeCheckpointPolicy({Session,appendPluginRecord,sourceHeader,prefixAt,originOf}){
 let replay=null,through=-1,sourceDigest=null,active=[],used=new Map(),surfacePositions=new Map();
 const messageOf=e=>e?.type==='user/message'?e.data:e?.data?.message;
 function receipt(events,seq){
  const event=events[seq],message=messageOf(event),source=message?.source;
  if(event?.seq!==seq||event.type!=='user/message'||message.role!=='user'||source?.kind!=='compact-checkpoint'||!source.compactionId)fail('source identity unavailable');
  const references=event.sourceEventSeqs;if(!Array.isArray(references)||!references.length||references.some(n=>!Number.isSafeInteger(n)||n<0||n>=seq))fail('source references unavailable');
  const matches=references.map(n=>events[n]).filter(e=>e?.type==='compaction/summary'&&e.data.compactionId===source.compactionId);
  if(matches.length!==1)fail('native summary transaction unavailable');
  const summary=matches[0],payload=summary.data.summary;
  if(!Array.isArray(payload)||!payload.length||payload.some(b=>b.type!=='text'||typeof b.text!=='string')||message.content.some(b=>b.type!=='text'||typeof b.text!=='string'))fail('unsupported native summary format');
  let occurrences=0;for(let i=0;i+payload.length<=message.content.length;i++)if(isDeepStrictEqual(message.content.slice(i,i+payload.length),payload))occurrences++;
  if(occurrences<1)fail('saved summary does not match checkpoint framing');
  return {eventSeq:seq,messageIdHash:digest(message.id),messageHash:digest(message),eventHash:digest(event),summarySeq:summary.seq,summaryEventHash:digest(summary),transactionHash:digest(source.compactionId)};
 }
 function validatePinned(pins,events){
  if(!Array.isArray(pins))fail('persisted source receipts missing');
  const seen=new Set();for(const pin of pins){if(seen.has(pin?.messageIdHash))fail('duplicate persisted source identity');seen.add(pin?.messageIdHash);if(!isDeepStrictEqual(receipt(events,pin?.eventSeq),pin))fail('persisted source receipt changed');}
 }
 function resolve(events){
  if(!events.length||events.at(-1).seq!==events.length-1)fail('complete source cut required');
  const cut=events.at(-1).seq;validatePinned([...used.values()],events);
  if(replay&&cut>=through&&prefixAt(through,events).digest!==sourceDigest)fail('source prefix changed');
  if(!replay||cut<through){const replayHeader=sourceHeader?.isSeeded?{...sourceHeader,isSeeded:false}:sourceHeader;replay=typeof Session.create==='function'?Session.create(sourceHeader.id,undefined,replayHeader):new Session(sourceHeader.id,undefined,replayHeader);through=-1;}
  for(let seq=through+1;seq<=cut;seq++){const e=events[seq];if(e?.seq!==seq)fail('source sequence gap');if(e.ignorable===true){if(typeof appendPluginRecord!=='function')fail('plugin record replay unavailable');appendPluginRecord(replay,e.type,e.data);}else replay.append(e.type,e.data,{surfaceOp:e.surfaceOp,...e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{}});}
  through=cut;sourceDigest=prefixAt(cut,events).digest;
  const surface=replay.deriveMessages();surfacePositions=new Map(surface.map((m,i)=>[m.id,i]));const messages=surface.filter(m=>m.source?.kind==='compact-checkpoint'),ids=new Set();active=[];
  for(const message of messages){if(ids.has(message.id))fail('duplicate active identity');ids.add(message.id);const seq=originOf(message.id),pin=receipt(events,seq);if(!isDeepStrictEqual(messageOf(events[seq]),message))fail('public Surface identity changed');active.push({message,pin});}
  if(used.size&&!active.length)fail('previously committed checkpoint disappeared');
  return active;
 }
 function project(view,messages,events){
  if(view.status!=='shadow-candidate')return view;
  const checkpoints=resolve(events),live=new Map(checkpoints.map(x=>[x.message.id,x]));
  for(const m of messages.filter(m=>m.source?.kind==='compact-checkpoint'))if(!live.has(m.id)||!isDeepStrictEqual(live.get(m.id).message,m))fail('request checkpoint is not the active source');
  const result=[...view.messages],ids=new Set(result.map(m=>m.id));
  // The native global prompt is logically first even if it was replaced
  // later in the event log. Restore that existing object to its public slot;
  // never synthesize instructions or reorder dialogue/reasoning/tool records.
  const nativeGlobal=replay.deriveMessages()[0];
  if(checkpoints.length&&nativeGlobal?.role==='system'&&nativeGlobal.source?.kind==='system-prompt'){
   const at=result.findIndex(m=>m.id===nativeGlobal.id);if(at<0||!isDeepStrictEqual(result[at],nativeGlobal))fail('native global prompt cannot be identified');
   if(at>0)result.unshift(result.splice(at,1)[0]);
  }
  for(const {message} of checkpoints){
   const nativePosition=surfacePositions.get(message.id);let lower=0,upper=result.length;
   for(let i=0;i<result.length;i++){const position=surfacePositions.get(result[i].id);if(position===undefined||result[i].id===message.id)continue;if(position<nativePosition)lower=Math.max(lower,i+1);else if(position>nativePosition)upper=Math.min(upper,i);}
   if(lower>upper)fail('native Surface position conflicts with protected order');
   if(ids.has(message.id)){const at=result.findIndex(m=>m.id===message.id);if(!isDeepStrictEqual(result[at],message)||at<lower||at>upper)fail('selected checkpoint position or content changed');continue;}
   // Use the logical public Surface position, never the later creation seq of
   // a replacement checkpoint. Existing protected messages are not reordered.
   result.splice(lower,0,message);ids.add(message.id);
  }
  return {...view,messages:result};
 }
 function snapshot(events){const current=resolve(events),all=new Map(used);for(const {pin} of current)all.set(pin.messageIdHash,pin);return {version:1,policy:NATIVE_CHECKPOINT_POLICY,throughSeq:events.at(-1).seq,prefixDigest:sourceDigest,active:current.map(x=>x.pin),used:[...all.values()]};}
 function restore(snapshot,events){
  if(snapshot?.version!==1||snapshot.policy!==NATIVE_CHECKPOINT_POLICY||snapshot.throughSeq!==events.at(-1)?.seq||snapshot.prefixDigest!==prefixAt(snapshot.throughSeq,events).digest)fail('persisted checkpoint policy or cut mismatch');
  validatePinned(snapshot.used,events);validatePinned(snapshot.active,events);
  const current=resolve(events).map(x=>x.pin);if(!isDeepStrictEqual(current,snapshot.active))fail('persisted active Surface cannot be reproduced');
  accept(snapshot);
 }
 function accept(snapshot){for(const pin of snapshot.used)used.set(pin.messageIdHash,structuredClone(pin));}
 return {project,snapshot,restore,accept,close(){replay=null;active=[];},get status(){return {policy:NATIVE_CHECKPOINT_POLICY,active:active.length,used:used.size,sourceThrough:through};}};
}
