// Host-only facts through the public SDK projection API. No Session append,
// file, account, archive, tree slot or model call. The caller supplies its SDK
// schema and explicitly reviewed producer bindings; no tool-name discovery.
export function registerRequestFacts(ctx, stateSchema, bindings = new Map(), { captureResults = false } = {}) {
  const key = 'shadowApprovedRequestFacts';
  const unregister = ctx.sessionProjections.register({ key, stateVersion: captureResults ? 3 : 2, stateSchema,
    init: () => ({ events: [], pending: {}, plans: {}, asOfSeq: -1, bindingFailures: 0, ...captureResults ? { results: {} } : {} }),
    apply(state, event) {
      let pending = state.pending; let plans = state.plans; let thin = null; let failures = state.bindingFailures;
      let results = state.results;
      const data = event.data;
      if (event.type === 'turn/start' || event.type === 'turn/end') thin = { seq: event.seq, type: event.type, data: { turn: data.turn } };
      else if (event.type === 'user/message') thin = { seq: event.seq, type: event.type, data: { id: data.id }, ...event.surfaceOp ? { surfaceOp: event.surfaceOp } : {} };
      else if (['assistant/message', 'tool/result', 'system/message', 'developer/message'].includes(event.type)) {
        thin = { seq: event.seq, type: event.type, data: { turn: data.turn, message: { id: data.message.id } } };
      }
      if (event.type === 'tool/call' && bindings.has(data.name)) {
        try {
          pending = { ...pending, [data.callId]: { seq: event.seq, name: data.name,
            arguments: JSON.parse(data.arguments), turn: data.turn } };
        } catch { failures++; }
      }
      if (event.type === 'tool/result') {
        if (captureResults) {
          const { message, ...fields } = data;
          results = { ...results, [message.id]: { seq: event.seq, fields } };
        }
        const id = data.message.source.callId; const call = pending[id];
        if (call) {
          pending = { ...pending }; delete pending[id];
          if (!data.message.isError && !data.error && event.sourceEventSeqs?.includes(call.seq) && data.turn === call.turn) {
            try {
              const plan = bindings.get(call.name)(call, event);
              if (plan) plans = { ...plans, [data.message.id]: { seq: event.seq, turn: data.turn, plan } };
            } catch { failures++; }
          }
        }
      }
      // Trusted event time supports 72h replay without synchronous Session
      // event reads, wall-clock guesses or another copy of dialogue text.
      if (thin) thin = { ...thin, time: event.time };
      return { events: thin ? [...state.events, thin] : state.events, pending, plans, asOfSeq: event.seq, bindingFailures: failures,
        ...captureResults ? { results } : {} };
    },
  });
  return { unregister, read(session) {
    const facts = ctx.sessionProjections.stateOf(session, key);
    if (!facts || facts.asOfSeq !== session.seq - 1) throw new Error('request facts do not cover the live Session cut');
    return facts;
  } };
}
