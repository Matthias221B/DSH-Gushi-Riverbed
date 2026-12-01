import {isDeepStrictEqual} from 'node:util';
import {isNativeHumanMessage} from './native-dialogue-source.mjs';
import {twoTierContextView} from './two-tier-context.mjs';
// Log-backed history-window transition using DSH's PUBLIC Session Surface.
// Never deletes or rewrites an original event; only appends explicitly sourced
// surface replacement events for history older than the direct protected band.
// This routine is deliberately independent of the LLM/provider waterfall.
const fail=code=>{throw Object.assign(new Error(code),{code});};
const msgOf=e=>e?.type==='user/message'?e.data:e?.data?.message;
const idOfCall=b=>b?.type==='tool-call'?(b.id??b.callId):undefined;
const replaceableDerived=m=>m?.role==='user'&&['v05-derived-historical-digest','v1-history-floor'].includes(m.source?.kind);
// A turn/end also closes rejected and aborted turns. Those must not displace
// the last 200 actual assistant-completed exchanges (or 50 tool turns).
// Preserve the raw turn-end coordinate system for already approved S2.3
// digest signatures; protection uses the union of both retention bands.
function protectedFloor(events,completed,count){
  const answered=new Set(events.filter(e=>e.type==='assistant/message'&&
    Array.isArray(e.data?.message?.content)&&e.data.message.content.length>0)
    .map(e=>e.data.turn));
  const actual=completed.filter(r=>r.reason==='completed'&&answered.has(r.turn));
  const rawStart=completed.slice(-count)[0]?.start??0;
  const realStart=actual.length>=count?actual.slice(-count)[0].start:(completed[0]?.start??0);
  return Math.min(rawStart,realStart);
}

// Pre-dispatch guarantee: hiding an older range must never be mistaken for
// making the required RECENT original dialogue visible. A legitimate pre-V1
// compaction can have already shadowed words inside that recent window.
// R5 deliberately fails before an external digest call or any Session write;
// it must not recreate model/assistant events or forge recovered history.
export function assertNativeProtectedSurface(events,surfaceNodes,{visibleMessages,preserveLastTools=50}={}){
  if(!Array.isArray(events)||events.some((e,i)=>e?.seq!==i)||
     !Array.isArray(surfaceNodes)||new Set(surfaceNodes).size!==surfaceNodes.length||
     !Number.isSafeInteger(preserveLastTools)||preserveLastTools<50)
    fail('V1_NATIVE_PROTECTED_SURFACE_INPUT_INVALID');
  const completed=[];let openTurn=null,startSeq=null;
  for(const e of events){
    if(e.type==='turn/start'){
      if(openTurn!==null)fail('V1_NATIVE_PROTECTED_TURN_NESTING_INVALID');
      openTurn=e.data?.turn;startSeq=e.seq;
    }else if(e.type==='turn/end'){
      if(openTurn===null||openTurn!==e.data?.turn)fail('V1_NATIVE_PROTECTED_TURN_END_INVALID');
      completed.push({turn:openTurn,start:startSeq,end:e.seq,reason:e.data?.reason?.kind});
      openTurn=null;startSeq=null;
    }
  }
  const floorSeq=protectedFloor(events,completed,200);
  const toolFloor=protectedFloor(events,completed,preserveLastTools);
  const liveNodes=new Set(surfaceNodes);
  let visible=null;
  if(visibleMessages!==undefined){
    if(!Array.isArray(visibleMessages))fail('V1_NATIVE_PROTECTED_VIEW_INVALID');
    visible=new Map();
    for(const m of visibleMessages){
      if(typeof m?.id!=='string'||visible.has(m.id))fail('V1_NATIVE_PROTECTED_VIEW_INVALID');
      visible.set(m.id,m);
    }
  }
  let protectedMessages=0;
  for(const e of events){
    if(e.seq<floorSeq)continue;
    const message=msgOf(e);
    const direct=(e.type==='user/message'&&isNativeHumanMessage(message))||
      (e.type==='assistant/message'&&Array.isArray(message?.content)&&message.content.length>0);
    const recentTool=e.seq>=toolFloor&&e.type==='tool/result';
    if(!direct&&!recentTool)continue;
    if(!liveNodes.has(e.seq)||typeof message?.id!=='string')
      fail('V1_NATIVE_PROTECTED_ORIGINAL_NOT_VISIBLE');
    if(visible){
      const actual=visible.get(message.id);
      if(!actual||actual.role!==message.role)
        fail('V1_NATIVE_PROTECTED_ORIGINAL_NOT_VISIBLE');
      // Exact source identity, complete content blocks, tools, reasoning,
      // attachment references, and replay metadata are all protected. Do not
      // accept a transformed native image/file offload without a separate
      // verified source-preserving projection contract.
      if(!isDeepStrictEqual(actual.content,message.content)||
         !isDeepStrictEqual(actual.source,message.source))
        fail('V1_NATIVE_PROTECTED_ORIGINAL_CONTENT_MISMATCH');
    }
    protectedMessages++;
  }
  return Object.freeze({floorSeq,protectedMessages,completedTurns:completed.length});
}

export function planNativeLoggedWindow(events,surfaceNodes,{firstOrdinal,markerForSegment,preserveLastTools=50,visibleMessages,approvedDigestMessage=null}={}){
  if(!Array.isArray(events)||events.some((e,i)=>e?.seq!==i)||
     !Array.isArray(surfaceNodes)||typeof markerForSegment!=='function')
    fail('V1_NATIVE_WINDOW_EVENTS_OR_SURFACE_INVALID');
  const turns=new Map(),completed=[];let active=null;
  for(const event of events){
    if(event.type==='turn/start'){
      if(active!==null||turns.has(event.data.turn))fail('V1_NATIVE_WINDOW_TURN_STRUCTURE_INVALID');
      active=event.data.turn;turns.set(active,{start:event.seq,end:null});
    }else if(event.type==='turn/end'){
      if(active!==event.data.turn)fail('V1_NATIVE_WINDOW_TURN_STRUCTURE_INVALID');
      const row=turns.get(active);row.end=event.seq;completed.push({turn:active,...row,reason:event.data?.reason?.kind});active=null;
    }
  }
  // Protection is checked even when no old prefix needs trimming.
  assertNativeProtectedSurface(events,surfaceNodes,{visibleMessages,preserveLastTools});
  if(completed.length<200)return {operations:[],reason:'not-enough-completed-turns'};
  const minOrdinal=completed.length-200;
  if(!Number.isSafeInteger(firstOrdinal)||firstOrdinal<0||firstOrdinal>minOrdinal)
    fail('V1_NATIVE_WINDOW_MINIMUM_PROTECTION_INVALID');
  if(!Number.isSafeInteger(preserveLastTools)||preserveLastTools<50)
    fail('V1_NATIVE_WINDOW_TOOL_PROTECTION_INVALID');
  let floor=Math.min(completed[firstOrdinal].start,protectedFloor(events,completed,200),
    protectedFloor(events,completed,preserveLastTools));
  // Only CURRENT Surface members are candidates for a new model-visible
  // pairing split. The append-only log also contains tool/call control events
  // and tool/result events already shadowed by native compaction. Those are
  // permanent evidence, not members of the request that this plan rewrites.
  // Assistant tool-call content (not log-only tool/call) is the visible call.
  const calls=new Map(),results=new Map();
  for(const seq of surfaceNodes){
    const e=events[seq],m=msgOf(e);
    if(e?.type==='assistant/message')for(const b of m?.content??[]){
      const id=idOfCall(b);if(id)calls.set(id,Math.min(calls.get(id)??Infinity,seq));
    }
    if(e?.type==='tool/result'){
      const id=e.data?.callId??m?.toolCallId??m?.source?.callId;
      if(id)results.set(id,Math.min(results.get(id)??Infinity,seq));
    }
  }
  let expanded=true;
  while(expanded){
    expanded=false;
    for(const [id,resultSeq] of results){
      const callSeq=calls.get(id);
      if(resultSeq>=floor&&callSeq!==undefined&&callSeq<floor){
        // Move to the start of that entire originating turn. Keeping only
        // an isolated tool/call event would lose the original assistant text.
        const round=completed.find(r=>r.start<=callSeq&&r.end>=callSeq);
        if(!round)fail('V1_NATIVE_WINDOW_TOOL_ORIGIN_TURN_UNAVAILABLE');
        if(round.start<floor){floor=round.start;expanded=true;}
      }
    }
  }
  // Preserved source messages retain their original event seq and block bytes.
  // System/developer/checkpoint messages remain mounted at their original
  // positions; only eligible older contiguous runs can be archived.
  const rows=surfaceNodes.map(seq=>{
    const e=events[seq],m=msgOf(e);
    if(!e||!m||typeof m.id!=='string')fail('V1_NATIVE_WINDOW_SURFACE_SOURCE_INVALID');
    return {seq,message:m};
  });
  // An interrupted R6 PENDING attempt may have ALREADY durably published the
  // exact approved S2.3 digest. Do not replace that node with another copy of
  // itself: the log would gain a duplicate non-tool message identity and the
  // subsequent native generation would reject it. Preserve only the EXACT
  // authenticated message, never an arbitrary history-looking control.
  if(approvedDigestMessage!==null&&(
      approvedDigestMessage?.role!=='user'||approvedDigestMessage?.source?.kind!=='v05-derived-historical-digest'||
      typeof approvedDigestMessage?.id!=='string'))fail('V1_NATIVE_APPROVED_DIGEST_IDENTITY_INVALID');
  const approvedRows=approvedDigestMessage===null?[]:rows.filter(r=>
    r.message?.source?.kind==='v05-derived-historical-digest'&&
    isDeepStrictEqual(r.message,approvedDigestMessage));
  if(approvedRows.length>1)fail('V1_NATIVE_APPROVED_DIGEST_DUPLICATE_VISIBLE');
  const existingApprovedSeq=approvedRows.length===1?approvedRows[0].seq:null;
  const preserved=r=>r.seq===existingApprovedSeq||r.message.role==='system'||r.message.role==='developer'||
    r.message.source?.kind==='compact-checkpoint'||r.seq>=floor&&!replaceableDerived(r.message);
  const segments=[];let group=[];
  const close=()=>{if(group.length){segments.push(group);group=[];}};
  for(const row of rows){if(preserved(row)){close();continue;}group.push(row);}
  close();
  const operations=segments.map((seg,i)=>{
    const replacement=markerForSegment(i,seg,segments.length,{approvedDigestPresent:existingApprovedSeq!==null});
    if(!replacement||replacement.role!=='user'||typeof replacement.id!=='string'||
       !Array.isArray(replacement.content)||replacement.content.length===0||
       replacement.source?.kind==='user')fail('V1_NATIVE_WINDOW_MARKER_INVALID');
    return {startSeq:seg[0].seq,endSeq:seg.at(-1).seq,replacement,
      shadowedSeqs:seg.map(row=>row.seq)};
  });
  // Do not introduce a new split of a pair still present on BOTH sides of the
  // current Surface. A log-only or already-shadowed tool/result is not newly
  // removed by this plan and cannot be used to veto an older call replacement.
  const discarded=new Set(operations.flatMap(op=>op.shadowedSeqs));
  for(const [id,seq] of calls){
    const result=results.get(id);
    if(result!==undefined&&discarded.has(seq)!==discarded.has(result))
      fail('V1_NATIVE_WINDOW_TOOL_PAIR_CROSSES_REPLACEMENT');
  }
  // A previous native compaction may already have hidden one side of an
  // older tool pair. An orphan in the REMAINING request cannot be repaired by
  // a valid old-history replacement. Check the planned post-window view BEFORE
  // writing even one durable Surface replacement; the downstream frozen
  // generation requires exactly balanced tool-call and tool-result identities.
  const survivingCalls=[],survivingResults=[];
  for(const seq of surfaceNodes){
    if(discarded.has(seq))continue;
    const e=events[seq],m=msgOf(e);
    if(e?.type==='assistant/message')for(const b of m?.content??[]){
      if(b?.type==='tool-call')survivingCalls.push(b.id??b.callId);
    }
    if(e?.type==='tool/result')survivingResults.push(m?.toolCallId??m?.source?.callId);
  }
  survivingCalls.sort();survivingResults.sort();
  if(!isDeepStrictEqual(survivingCalls,survivingResults))
    fail('V1_NATIVE_WINDOW_SURVIVING_TOOL_PAIR_INVALID');
  // Do not allow a replacement span to include any still protected original
  // dialogue, reasoning, or source control. All source bytes remain in events.
  for(const op of operations)for(const seq of op.shadowedSeqs){
    if(seq>=floor&&!replaceableDerived(msgOf(events[seq])))fail('V1_NATIVE_WINDOW_PROTECTED_EVENT_SHADOWED');
  }
  return {operations,floorSeq:floor,firstOrdinal,completed:completed.length,
    sourceNodes:[...surfaceNodes],
    reason:operations.length?'ready':'already-native-retained'};
}

/**
 * Check the EXACT proposed native Surface against the long-generation source
 * selection BEFORE emitting an irreversible append-only replacement event.
 * A frozen S2.3 digest can have an older cut than the last-200 protection band;
 * older source messages already shadowed by DSH cannot be recreated by V1.
 * Return only event coordinates, never content, on provenance failure.
 */
export function preflightNativeGenerationSource(events,surfaceNodes,plan,{
  retainedDialogueTurns,visibleMessages,expectedDigest=null,
}={}){
  if(!Array.isArray(events)||!Array.isArray(surfaceNodes)||
     !Array.isArray(plan?.sourceNodes)||!isDeepStrictEqual(plan.sourceNodes,surfaceNodes)||
     !Array.isArray(plan?.operations)||!Array.isArray(visibleMessages)||
     !Number.isSafeInteger(retainedDialogueTurns)||retainedDialogueTurns<200)
    fail('V1_NATIVE_HANDOFF_PREFLIGHT_INPUT_INVALID');
  const sourceById=new Map();
  for(const event of events){const message=msgOf(event);
    if(message?.id&&!sourceById.has(message.id))sourceById.set(message.id,{seq:event.seq,role:message.role});
  }
  const visibleById=new Map(visibleMessages.map(m=>[m.id,m]));
  if(visibleById.size!==visibleMessages.length)
    fail('V1_NATIVE_HANDOFF_PREFLIGHT_INPUT_INVALID');
  // DSH Surface nodes and derived messages are NOT one-to-one: empty
  // system/developer/assistant nodes stay on Surface but derive no message.
  // Resolve by stable event/message identity, never by array index.
  const derived=[];
  for(const seq of surfaceNodes){
    const event=events[seq],raw=msgOf(event),actual=visibleById.get(raw?.id);
    if(actual){derived.push({seq,message:actual});continue;}
    if(['system/message','developer/message','assistant/message'].includes(event?.type)
       &&Array.isArray(raw?.content)&&raw.content.length===0)continue;
    fail('V1_NATIVE_HANDOFF_PREFLIGHT_SOURCE_UNRESOLVED');
  }
  if(!isDeepStrictEqual(derived.map(row=>row.message),visibleMessages))
    fail('V1_NATIVE_HANDOFF_PREFLIGHT_SOURCE_ORDER_CHANGED');
  const discarded=new Set(plan.operations.flatMap(op=>op.shadowedSeqs));
  const inserts=new Map(plan.operations.map(op=>[op.startSeq,op.replacement]));
  const proposed=[];
  for(const seq of surfaceNodes){
    if(inserts.has(seq))proposed.push(inserts.get(seq));
    if(discarded.has(seq))continue;
    const visible=visibleById.get(msgOf(events[seq])?.id);
    if(visible)proposed.push(visible);
  }
  const candidate=twoTierContextView(proposed,events,{dialogueTurns:retainedDialogueTurns,
    taskTurns:50,throughSeq:events.at(-1)?.seq});
  if(candidate.status!=='shadow-candidate'){
    const error=Object.assign(new Error('V1_NATIVE_HANDOFF_SOURCE_UNRESOLVED'),{
      code:'V1_NATIVE_HANDOFF_SOURCE_UNRESOLVED',
      reasons:(candidate.unresolved??[]).map(x=>x.reason),
    });throw error;
  }
  const actualById=new Map(proposed.map(m=>[m.id,m]));
  if(actualById.size!==proposed.length)fail('V1_NATIVE_HANDOFF_DUPLICATE_ID');
  const missing=[];
  const words=m=>m.content.filter(b=>b.type==='text'||b.type==='reasoning');
  for(const needed of candidate.messages){
    const actual=actualById.get(needed.id);
    const origin=sourceById.get(needed.id);
    if(!actual){missing.push({eventSeq:origin?.seq??null,role:origin?.role??needed.role});continue;}
    // Mirror the downstream protected-source comparison. An older native
    // projection may keep an identity but alter its words or reasoning.
    if(needed.role==='tool'||needed.source?.kind==='compact-checkpoint'){
      if(!isDeepStrictEqual(actual,needed)){
        const error=Object.assign(new Error('V1_NATIVE_HANDOFF_SOURCE_CONTENT_MISMATCH'),{
          code:'V1_NATIVE_HANDOFF_SOURCE_CONTENT_MISMATCH',
          eventSeq:origin?.seq??null,role:needed.role,
        });throw error;
      }
    }else if(needed.role==='assistant'||needed.role==='user'){
      if(!isDeepStrictEqual(words(actual),words(needed))){
        const error=Object.assign(new Error('V1_NATIVE_HANDOFF_SOURCE_CONTENT_MISMATCH'),{
          code:'V1_NATIVE_HANDOFF_SOURCE_CONTENT_MISMATCH',
          eventSeq:origin?.seq??null,role:needed.role,
        });throw error;
      }
    }
  }
  if(missing.length){
    const error=Object.assign(new Error('V1_NATIVE_HANDOFF_SOURCE_GAP'),{
      code:'V1_NATIVE_HANDOFF_SOURCE_GAP',missingCount:missing.length,
      missingSources:missing.slice(0,32),
    });throw error;
  }
  if(expectedDigest!==null){
    const matches=proposed.filter(m=>m.source?.kind==='v05-derived-historical-digest');
    if(matches.length!==1||!isDeepStrictEqual(matches[0],expectedDigest))
      fail('V1_NATIVE_HANDOFF_APPROVED_DIGEST_NOT_VISIBLE');
  }
  return Object.freeze({requiredMessages:candidate.messages.length,visibleMessages:proposed.length,
    retainedDialogueTurns,sourceGapCount:0});
}

export async function commitNativeLoggedWindow(session,plan,{flush,validateAfter}={}){
  if(typeof session?.append!=='function'||typeof flush!=='function'||
     typeof validateAfter!=='function'||!Array.isArray(plan?.operations))
    fail('V1_NATIVE_WINDOW_COMMIT_DEPENDENCIES');
  if(!plan.operations.length)return [];
  // Preflight the entire batch against the LIVE native Surface before ANY
  // append. A later segment failing the official range/provenance contract
  // must not leave earlier segments committed merely because tests checked
  // the planner rather than the actual Session write boundary.
  const current=session.surface?.nodes;
  if(!Array.isArray(current)||!Array.isArray(plan.sourceNodes)||
     !isDeepStrictEqual(current,plan.sourceNodes))
    fail('V1_NATIVE_WINDOW_COMMIT_SURFACE_CHANGED');
  const hypothetical=[...current];
  for(const [i,op] of plan.operations.entries()){
    const start=hypothetical.indexOf(op?.startSeq),end=hypothetical.indexOf(op?.endSeq);
    if(start<0||end<start||!Array.isArray(op?.shadowedSeqs)||
       !op.shadowedSeqs.length||!isDeepStrictEqual(hypothetical.slice(start,end+1),op.shadowedSeqs)||
       op.replacement?.role!=='user'||!Array.isArray(op.replacement?.content)||
       !op.replacement.content.length)
      fail('V1_NATIVE_WINDOW_COMMIT_PLAN_INVALID');
    // A virtual placeholder is never a real Session seq; later operations
    // are valid only when they target disjoint ORIGINAL surface spans.
    hypothetical.splice(start,end-start+1,Symbol('v1-virtual-replacement-'+i));
  }
  const receipts=[];
  for(const op of plan.operations){
    // DSH Session Surface requires a complete provenance list for EVERY
    // model-visible node shadowed by an official replacement.  This is a
    // top-level Session.append surface intent, not part of the message data.
    const event=session.append('user/message',op.replacement,
      {surfaceOp:{op:'replace',startSeq:op.startSeq,endSeq:op.endSeq},
       sourceEventSeqs:op.shadowedSeqs});
    receipts.push(event.seq);
  }
  // A failed flush leaves the original log intact and does not authorize an
  // LLM call. The next startup must validate this logged transition.
  if(await flush()!==true)fail('V1_NATIVE_WINDOW_FLUSH_FAILED');
  await validateAfter(plan,receipts);
  return receipts;
}
