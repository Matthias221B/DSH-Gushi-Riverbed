// Request-only experiment: borrow canonical messages, never write an archive.
// Protect the last 200 REAL assistant-completed exchanges as well as the
// last 200 ended turns; blocked/aborted turns cannot evict real original words.
// The last 50 real/tool turns are likewise retained with tool dependencies.
// Repeated wording is NOT an identity. Only event/message/call IDs are used.
import {isDeepStrictEqual} from 'node:util';

import {isNativeHumanMessage as HUMAN} from './native-dialogue-source.mjs';
const WORD = b => b.type === 'text' || b.type === 'reasoning';
const SNAPSHOT = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n';
const runtimeSnapshot = m => m.role === 'user' && m.source?.kind === 'runtime-context'
  && m.content.length === 1 && m.content[0].type === 'text' && m.content[0].text.startsWith(SNAPSHOT);

function subset(message, indices) {
  if (indices.length === message.content.length) return message;
  const content = indices.map(i => message.content[i]);
  const replay = message.source?.replayState;
  // Native thinking replay is index aligned. Retain signatures at the matching
  // positions, rather than copying a stale envelope or regenerating thinking.
  if (replay !== undefined) {
    if (!Array.isArray(replay.blocks) || replay.blocks.length !== message.content.length
      || replay.blocks.some((b, i) => b.type !== message.content[i].type)) throw new Error('replay-block-coordinates-invalid');
    return {...message, content, source: {...message.source, replayState: {...replay, blocks: indices.map(i => replay.blocks[i])}}};
  }
  return {...message, content};
}

// A history control update is emitted after a real user/tool-result turn.
// Removing old tools can otherwise strand it between assistant fragments.
// Detect only that structural dependency; never move controls or invent input.
function missingControlAnchor(entries) {
  let last, pending;
  for (const entry of entries) {
    const m = entry.message;
    if (m.role === 'developer') {
      if (m.content.some(b => b.type !== 'text' || b.text.length)) pending ??= entry;
      continue;
    }
    if (m.role === 'system') {if (last) pending ??= entry; continue;}
    const active = m.role === 'tool' || m.content.some(b =>
      b.type === 'text' ? b.text.length > 0 : m.role === 'assistant'
        ? b.type === 'reasoning' || b.type === 'tool-call' : b.type === 'image' || b.type === 'file');
    if (!active) continue;
    if (m.role === 'assistant' && pending) {
      if (last?.message.role !== 'user' && last?.message.role !== 'tool') return {control: pending, preceding: last};
      pending = undefined;
    }
    last = entry;
  }
  if (pending && last?.message.role !== 'user' && last?.message.role !== 'tool') return {control: pending, preceding: last};
}

export function twoTierContextView(messages, events, {dialogueTurns = 200, taskTurns = 50, throughSeq} = {}) {
  if (!Number.isSafeInteger(dialogueTurns) || dialogueTurns < 1 || !Number.isSafeInteger(taskTurns) || taskTurns < 1 || taskTurns > dialogueTurns) throw new TypeError('invalid two-tier window');
  const fail = reason => ({status: 'not-ready', messages: [...messages], unresolved: [{reason}]});
  try {
    if (throughSeq !== undefined && (!Number.isSafeInteger(throughSeq) || events.at(-1)?.seq !== throughSeq)) return fail('canonical-source-cut-mismatch');
    const rounds = new Map(), origins = new Map(), byId = new Map(), calls = new Map(), results = new Map(), answered = new Set();
    let current = null, prior = -1;
    for (const e of events) {
      if (!Number.isSafeInteger(e.seq) || e.seq !== prior + 1) return fail('canonical-event-prefix-incomplete');
      prior = e.seq;
      if (e.type === 'turn/start') {
        if (current !== null || rounds.has(e.data.turn)) return fail('ambiguous-native-turns');
        current = e.data.turn; rounds.set(current, {turn: current, start: e.seq, end: null});
      }
      const m = e.type === 'user/message' ? e.data : ['assistant/message', 'tool/result', 'system/message', 'developer/message'].includes(e.type) ? e.data.message : null;
      if (m) {
        const turn = e.data.turn ?? current;
        if(e.type==='assistant/message'&&Array.isArray(m.content)&&m.content.length>0)answered.add(turn);
        // The first canonical message owns its coordinates; a later projected
        // replacement can be used for tool results, never to rewrite dialogue.
        if (!byId.has(m.id)) {
          byId.set(m.id, m); origins.set(m.id, {seq: e.seq, turn, event: e});
          for (const b of m.content) if (b.type === 'tool-call') {
            if (calls.has(b.id)) return fail('duplicate-native-tool-call');
            calls.set(b.id, {messageId: m.id, turn});
          }
          if (m.role === 'tool') results.set(m.toolCallId ?? m.source?.callId, {messageId: m.id, turn});
        } else if (m.role !== 'tool' || e.surfaceOp?.op !== 'replace') return fail('ambiguous-message-identity');
      }
      if (e.type === 'turn/end') {
        if (current !== e.data.turn || !rounds.has(current)) return fail('native-turn-end-mismatch');
        rounds.get(current).end = e.seq; rounds.get(current).reason=e.data?.reason?.kind; current = null;
      }
    }
    const completed = [...rounds.values()].filter(r => r.end !== null), open = [...rounds.values()].filter(r => r.end === null);
    // Keep raw turn-end ordinals for signed historical scopes, but a blocked,
    // aborted, or error turn must never evict a real completed exchange.
    const genuine = completed.filter(r=>r.reason==='completed'&&answered.has(r.turn));
    // `count` is a count of chronological ended turns selected for this generation,
    // NOT the number of genuine assistant-completed exchanges to retain. Keep
    // every such ended turn, PLUS the mandatory 200 latest genuine exchanges.
    // Otherwise post-digest blocked/error turns extend the genuine band into
    // already-summarized pre-digest history, which the native Surface has
    // correctly shadowed.
    const union=(count)=>[...new Map([...completed.slice(-count),...genuine.slice(-Math.min(count,200))]
      .map(r=>[r.turn,r])).values()].sort((a,b)=>a.start-b.start);
    const dialogue = union(dialogueTurns), task = union(taskTurns);
    const dialogueSet = new Set([...dialogue, ...open].map(r => r.turn));
    const taskSet = new Set([...task, ...open].map(r => r.turn));
    // A call/result crossing a turn boundary is a structural dependency, not
    // a reason to keep another arbitrary 50 turns. Retain its complete turn.
    const closeTaskDependencies = () => {
      let changed = true;
      while (changed) {
      changed = false;
      for (const [id, result] of results) {
        const call = calls.get(id);
        if (taskSet.has(result.turn) || call && taskSet.has(call.turn)) {
          if (!call || !rounds.has(call.turn) || !rounds.has(result.turn)) return false;
          for (const turn of [call.turn, result.turn]) if (!taskSet.has(turn)) {taskSet.add(turn); changed = true;}
        }
      }
      }
      return true;
    };
    if (!closeTaskDependencies()) return fail('tool-pair-origin-unavailable');
    const projected = new Map(), control = [];
    for (let i = 0; i < messages.length; i++) {
      const m = messages[i];
      if (projected.has(m.id)) return fail('duplicate-projected-message-id');
      projected.set(m.id, m);
      if (HUMAN(m) || m.role === 'assistant' || m.role === 'tool') {
        if (!origins.has(m.id)) return fail('request-message-source-unavailable');
        continue;
      }
      if (m.source?.kind === 'compact-checkpoint') {
        const op = origins.get(m.id)?.event.surfaceOp;
        if (op?.op !== 'replace' || !Number.isSafeInteger(op.startSeq) || !Number.isSafeInteger(op.endSeq) || op.startSeq > prior || op.endSeq > prior) return fail('summary-source-range-unavailable');
        continue; // Canonical original messages below replace the derived view.
      }
      // Preserve unrecognised controls. Unmapped request controls are anchored
      // before their next known source, preserving their request order.
      let seq = origins.get(m.id)?.seq;
      if (seq === undefined) seq = messages.slice(i + 1).map(n => origins.get(n.id)?.seq).find(n => n !== undefined) ?? prior + 1;
      control.push({message: m, seq, order: i - messages.length});
    }
    const lastSnapshot = control.findLast(c => runtimeSnapshot(c.message));
    const keptControls = control.filter(c => !runtimeSnapshot(c.message) || c === lastSnapshot);
    // Each retry adds an authentic dependency turn. This terminates and all
    // added blocks are subsequently included in the unchanged capacity meter.
    while (true) {
    const selected = [...keptControls];
    const coordinates = [], expectedWords = [];
    let restoredMessages = 0, omittedTaskBlocks = 0;
    for (const [id, raw] of byId) {
      const origin = origins.get(id), isDialogue = HUMAN(raw) || raw.role === 'assistant';
      const inDialogue = dialogueSet.has(origin.turn), inTask = taskSet.has(origin.turn);
      if (!isDialogue && raw.role !== 'tool') continue;
      if (!rounds.has(origin.turn)) return fail('conversation-turn-source-unavailable');
      if (!inDialogue && !inTask) continue;
      const visible = projected.get(id);
      if (isDialogue && visible && !isDeepStrictEqual(raw.content.filter(WORD), visible.content.filter(WORD))) return fail('projected-original-word-conflict');
      const base = raw.role === 'tool' && visible ? visible : raw;
      // Tools stay intact in the task band. Outside it, keep only actual
      // human words / assistant words and reasoning, in their native roles.
      const indices = base.content.flatMap((b, i) => inTask || inDialogue && isDialogue && WORD(b) ? [i] : []);
      omittedTaskBlocks += base.content.length - indices.length;
      if (!indices.length) continue;
      const message = subset(base, indices);
      if (!visible) restoredMessages++;
      selected.push({message, seq: origin.seq, order: 0});
      for (const i of indices) {
        coordinates.push({messageId: id, eventSeq: origin.seq, blockIndex: i, type: base.content[i].type, turn: origin.turn});
        if (inDialogue && isDialogue && WORD(base.content[i])) expectedWords.push({messageId: id, blockIndex: i, eventSeq: origin.seq});
      }
    }
    selected.sort((a, b) => a.seq - b.seq || a.order - b.order);
    const missing = missingControlAnchor(selected);
    if (missing) {
      const lower = missing.preceding?.seq ?? -1, upper = missing.control.seq;
      const anchor = [...byId.values()].findLast(m => m.role === 'tool'
        && origins.get(m.id).seq > lower && origins.get(m.id).seq < upper);
      const result = anchor && results.get(anchor.toolCallId ?? anchor.source?.callId);
      const call = anchor && calls.get(anchor.toolCallId ?? anchor.source?.callId);
      if (!result || !call || !rounds.has(result.turn) || !rounds.has(call.turn)
        || taskSet.has(result.turn) && taskSet.has(call.turn)) return fail('control-anchor-source-unavailable');
      taskSet.add(result.turn); taskSet.add(call.turn);
      if (!closeTaskDependencies()) return fail('tool-pair-origin-unavailable');
      continue;
    }
    const final = selected.map(c => c.message);
    return {status: 'shadow-candidate', messages: final, unresolved: [], sourceMode: 'canonical-native-events; external-file-not-merged',
      completedTurns: completed.length, retainedCompletedTurns: dialogue.map(r => r.turn), taskCompletedTurns: task.map(r => r.turn),
      openTurns: open.map(r => r.turn), requiredTaskExtensionTurns: [...taskSet].filter(t => !task.some(r => r.turn === t) && !open.some(r => r.turn === t)),
      memoryBeforeSeq: dialogue[0]?.start ?? open[0]?.start ?? prior + 1,
      dialogueCoordinates: expectedWords, retainedCoordinates: coordinates, restoredMessages, omittedTaskBlocks,
      originalMessageCount: messages.length, candidateMessageCount: final.length};
    }
  } catch (error) {return fail(error.message);}
}
