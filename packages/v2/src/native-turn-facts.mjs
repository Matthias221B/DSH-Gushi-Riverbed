// Read-only turn classification. DSH turn/end can mean blocked, aborted,
// error or completed. Only a completed turn with an actual assistant/message
// contributes to the 200-turn human/assistant exchange guarantee.
// Keep ALL turn/end ordinals elsewhere for existing S2.3 signed source scopes.
export function completedNativeExchangeCount(events) {
  const answered=new Set();
  for(const e of events)if(e?.type==='assistant/message' &&
    Array.isArray(e.data?.message?.content) && e.data.message.content.length>0)
    answered.add(e.data.turn);
  let count=0;
  for(const e of events)if(e?.type==='turn/end'&&e.data?.reason?.kind==='completed'&&
    answered.has(e.data.turn))count++;
  return count;
}
