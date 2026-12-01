import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
const hash=x=>createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const msg=e=>e?.type==='user/message'?e.data:e?.data?.message;

function plannedMessages(events,visible,plan){
 const messages=new Map(visible.map(m=>[m.id,m]));
 const insert=new Map(plan.operations.map(op=>[op.startSeq,op.replacement]));
 const hidden=new Set(plan.operations.flatMap(op=>op.shadowedSeqs));
 return plan.sourceNodes.flatMap(seq=>{
  if(insert.has(seq))return [insert.get(seq)];
  if(hidden.has(seq))return [];
  const original=msg(events[seq]),actual=messages.get(original?.id);
  if(!actual)fail('V2_RETURN_NATIVE_MESSAGE_SOURCE_GAP');
  return [actual];
 });
}

/** Only after the ordinary 200+50/window preflight has passed. A separate,
 * exact SDK projection contract permits only redundant tool-declaration
 * metadata to change. No conversation, reasoning or tool execution is cut. */
export function planV1ReturnToolContext({events,visibleMessages,plan,tools,toolHistory,mode,projectToolUpdates,createMarker}){
 if(!Array.isArray(events)||!Array.isArray(visibleMessages)||!Array.isArray(plan?.sourceNodes)||
    !Array.isArray(plan.operations)||!Array.isArray(tools)||typeof projectToolUpdates!=='function'||typeof createMarker!=='function')
  fail('V2_RETURN_TOOL_HANDOFF_INPUT_INVALID');
 const before=plannedMessages(events,visibleMessages,plan);
 const projected=projectToolUpdates(before,tools,mode??undefined,toolHistory);
 if(!isDeepStrictEqual(projected.tools,tools))fail('V2_RETURN_TOOL_DECLARATION_CHANGED');
 if(isDeepStrictEqual(projected.messages,before))return {...plan,v1ReturnToolContext:null};
 const surviving=new Map(projected.messages.map(m=>[m.id,m])),removed=[];
 for(const m of before){
  if(surviving.has(m.id)){
   if(!isDeepStrictEqual(surviving.get(m.id),m))fail('V2_RETURN_PARTIAL_TOOL_PROJECTION_UNSUPPORTED');
   continue;
  }
  if(m.role!=='developer'||m.source?.kind!=='tool-registry'||!m.content?.length||
     m.content.some(b=>!['tool-addition','tool-removal'].includes(b.type)))
   fail('V2_RETURN_NON_TOOL_METADATA_PROJECTION');
  removed.push(m);
 }
 if(projected.messages.length!==before.length-removed.length)fail('V2_RETURN_TOOL_PROJECTION_IDENTITY_CHANGED');
 const operations=[...plan.operations];
 for(const m of removed){
  const nodes=plan.sourceNodes.filter(seq=>msg(events[seq])?.id===m.id);
  if(nodes.length!==1||!isDeepStrictEqual(msg(events[nodes[0]]),m))fail('V2_RETURN_TOOL_METADATA_SOURCE_CHANGED');
  const seq=nodes[0],replacement=createMarker({sourceSeq:seq,sourceMessageId:m.id,sourceSha256:hash(m),toolsSha256:hash(tools),mode:mode??null});
  if(replacement?.role!=='user'||replacement.source?.kind!=='v2-v1-return-tool-context'||replacement.source.form!=='notice'||
     replacement.content?.length!==1||replacement.content[0].type!=='text'||!replacement.content[0].text.trim())
   fail('V2_RETURN_TOOL_HANDOFF_MARKER_INVALID');
  operations.push({startSeq:seq,endSeq:seq,shadowedSeqs:[seq],replacement});
 }
 operations.sort((a,b)=>a.startSeq-b.startSeq);
 const result={...plan,operations},after=plannedMessages(events,visibleMessages,result);
 const common=projectToolUpdates(after,tools,mode??undefined,toolHistory);
 if(!isDeepStrictEqual(common.messages,after)||!isDeepStrictEqual(common.tools,tools))
  fail('V2_RETURN_COMMON_NATIVE_PROJECTION_UNAVAILABLE');
 return {...result,v1ReturnToolContext:{version:1,toolsSha256:hash(tools),mode:mode??null,
  removedMetadataIds:removed.map(m=>m.id),messageHash:hash(after)}};
}

export function assertV1ReturnToolContext(session,proof,projectToolUpdates){
 if(!proof)return;
 const messages=session.deriveMessages(),tools=session.requestHeader().tools??[];
 const projected=projectToolUpdates(messages,tools,proof.mode??undefined,session.toolHistory());
 if(hash(tools)!==proof.toolsSha256||hash(messages)!==proof.messageHash||
    !isDeepStrictEqual(projected.messages,messages)||!isDeepStrictEqual(projected.tools,tools))
  fail('V2_RETURN_COMMON_NATIVE_PROJECTION_CHANGED');
}
