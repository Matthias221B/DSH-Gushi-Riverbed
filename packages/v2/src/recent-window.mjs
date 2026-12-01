// Pure shadow view only: no file access, dispatch, archive, content rewriting,
// tree insertion or tool cleanup. Unknown control inputs remain unchanged.
const FULL_CONTEXT_HEADER = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n';
function declaredContext(message) {
  return message.role === 'user' && message.source?.kind === 'runtime-context'
    && message.content.length === 1 && message.content[0].type === 'text'
    && message.content[0].text.startsWith(FULL_CONTEXT_HEADER);
}
export function recentTurnView(messages, events, { minRecentTurns = 50, refreshTurns = 10 } = {}) {
  for (const value of [minRecentTurns, refreshTurns]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('invalid window configuration');
  const rounds = new Map(); const origins = new Map(); let current = null;
  for (const event of events) {
    if (event.type === 'turn/start') { current = event.data.turn; rounds.set(current, { turn: current, start: event.seq, end: null }); }
    let message; let turn;
    if (event.type === 'user/message') { message = event.data; turn = current; }
    else if (['assistant/message', 'tool/result', 'system/message', 'developer/message'].includes(event.type)) {
      message = event.data.message; turn = event.data.turn ?? current;
    }
    if (message?.id) origins.set(message.id, { event, turn });
    if (event.type === 'turn/end') { const round = rounds.get(event.data.turn); if (round) round.end = event.seq; current = null; }
  }
  const completed = [...rounds.values()].filter(round => round.end !== null);
  const dropped = Math.floor(Math.max(0, completed.length - minRecentTurns) / refreshTurns) * refreshTurns;
  const selected = completed.slice(dropped); const open = [...rounds.values()].filter(round => round.end === null);
  const retained = new Set([...selected, ...open].map(round => round.turn));
  const firstKeptSeq = selected[0]?.start ?? open[0]?.start ?? Number.POSITIVE_INFINITY;
  const unresolved = []; let oldCheckpointsRemoved = 0;
  const candidate = messages.filter(message => {
    const source = message.source?.kind;
    const origin = origins.get(message.id);
    if (source === 'compact-checkpoint' && dropped > 0) {
      const replacement = origin?.event.surfaceOp;
      if (replacement?.op === 'replace' && Number.isSafeInteger(replacement.startSeq) && Number.isSafeInteger(replacement.endSeq)
        && replacement.startSeq <= replacement.endSeq && replacement.endSeq < firstKeptSeq) { oldCheckpointsRemoved++; return false; }
      unresolved.push({ id: message.id, reason: 'checkpoint-needs-source-replay' }); return true;
    }
    const human = message.role === 'user' && (source === 'user' || source === 'plugin:dsh-onebot'
      || (source === 'plugin' && message.source.plugin === 'dsh-adapter-qq'));
    if (!human && message.role !== 'assistant' && message.role !== 'tool') return true;
    if (!origin || !rounds.has(origin.turn)) { unresolved.push({ id: message.id, reason: 'message-turn-unknown' }); return true; }
    return retained.has(origin.turn);
  });
  const lastContext = candidate.findLastIndex(declaredContext);
  const compacted = candidate.filter((message, index) => index === lastContext || !declaredContext(message));
  return { status: unresolved.length ? 'not-ready' : 'shadow-candidate',
    messages: unresolved.length ? [...messages] : compacted, unresolved,
    completedTurns: completed.length, droppedTurns: dropped,
    retainedCompletedTurns: selected.map(round => round.turn), openTurns: open.map(round => round.turn),
    oldCheckpointsRemoved, supersededRuntimeSnapshotsRemoved: candidate.length - compacted.length,
    originalMessageCount: messages.length, candidateMessageCount: compacted.length };
}
