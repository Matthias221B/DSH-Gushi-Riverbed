import { recentTurnView } from './recent-window.mjs';

// Shadow registration only. The delegate remains responsible for capabilities,
// auth and encoding. No new model call, Session append, index push or archive.
export function createRequestControl(delegate, { getEvents, project = recentTurnView, prepareMessages, observe, projectionFailure = 'disable-and-fallback',isTargetRequest,protectedProvider,validateTargetRequest,onSuccessfulFinish,onRequestSettled } = {}) {
  if (typeof delegate?.prepareCall !== 'function' || typeof delegate?.stream !== 'function'
    || typeof getEvents !== 'function' || typeof project !== 'function') throw new TypeError('adapter and event source are required');
  if (prepareMessages !== undefined && typeof prepareMessages !== 'function') throw new TypeError('message preparation must be a function');
  if(validateTargetRequest!==undefined&&typeof validateTargetRequest!=='function')throw new TypeError('target admission check must be a function');
  if (!['disable-and-fallback', 'stop'].includes(projectionFailure)) throw new TypeError('invalid projection failure policy');
  let enabled = false; let lastFailure = null; let generation = 0;
  let beforeDispatch; let guardOwner;
  const captureState=()=>({generation,guard:beforeDispatch,owner:guardOwner,enabled});
  const stateReady=state=>enabled&&state.enabled&&generation===state.generation&&beforeDispatch===state.guard&&guardOwner===state.owner&&typeof beforeDispatch==='function';
  const counts = { prepared: 0, projected: 0, fallback: 0, bypass: 0, dispatches: 0, diagnostics: 0, checks: 0, checkFailures: 0 };
  const validateTarget=request=>{try{const result=validateTargetRequest?.(request);if(result&&typeof result.then==='function'){Promise.resolve(result).catch(()=>{});throw new Error('target admission must be synchronous');}return result;}catch(error){lastFailure='target-composition-invalid';throw error;}};
  async function* dispatchInner(request, next, bound, preparedState) {
    if(protectedProvider&&((request.provider===protectedProvider)!==Boolean(isTargetRequest?.(request)))){
      lastFailure='protected-route-session-mismatch';const error=new Error('V1专用路由与目标会话不匹配；未发送。');error.code='V1_ROUTE_SESSION_MISMATCH';throw error;
    }
    if(isTargetRequest&&!isTargetRequest(request)){counts.bypass++;counts.dispatches++;yield* next(request);return;}
    const strictTarget=projectionFailure==='stop'&&isTargetRequest?.(request),startedState=preparedState??captureState();
    if(strictTarget&&(!stateReady(startedState)||request.purpose==='compaction')){
      lastFailure=request.purpose==='compaction'?'target-summary-forbidden':'target-not-ready-stopped';
      const error=new Error(request.purpose==='compaction'?'目标会话禁止原生摘要请求；未发送。':'目标会话上下文保护尚未就绪或已停用；未发送。');
      error.code=request.purpose==='compaction'?'V1_NATIVE_SUMMARY_FORBIDDEN':'V1_REQUEST_NOT_READY';throw error;
    }
    const admittedComposition=strictTarget?validateTarget(request):undefined;
    let selected = request; let view = null; let eventCut;
    if (!enabled || request.purpose !== undefined) counts.bypass++;
    else {
      try {
        request.signal?.throwIfAborted();
        const events = getEvents(request);
        if (events && typeof events.then === 'function') {
          Promise.resolve(events).catch(() => {});
          throw new Error('event source must be a synchronous in-memory cut');
        }
        view = project(request.messages, events, { request });
        if (view.status !== 'shadow-candidate') throw new Error('unresolved request view: '+(view.unresolved??[]).map(item=>item.reason).join(', '));
        selected = Object.freeze({ ...request, messages: Object.freeze(view.messages) });
        eventCut = events;
        counts.projected++;
      } catch (error) {
        if (request.signal?.aborted) throw error;
        if (projectionFailure === 'stop') { lastFailure = 'view-failed-stopped'; throw error; }
        lastFailure = 'view-failed'; enabled = false; counts.fallback++;
      }
    }
    // Optional memory preparation is after the existing window and before its
    // pressure guard. It may replace only messages, never route/config/auth.
    if (enabled && view?.status === 'shadow-candidate' && prepareMessages) {
      const messages = await prepareMessages({ request: selected, view, events: eventCut });
      if (!Array.isArray(messages)) throw new TypeError('message preparation returned no message array');
      selected = Object.freeze({ ...selected, messages: Object.freeze(messages) });
      view = { ...view, messages: selected.messages };
    }
    // The pressure guard sees exactly the selected request, after the window.
    // A guard failure stops this dispatch; it cannot resend an uncut fallback.
    if (beforeDispatch) {
      counts.checks++;
      try { selected = await beforeDispatch(selected, {...bound,originalRequest:request}); }
      catch (error) { counts.checkFailures++; throw error; }
      if (view && selected.messages !== view.messages) view = { ...view, messages: selected.messages };
    }
    try { observe?.({ original: request, selected, view }); } catch { counts.diagnostics++; }
    request.signal?.throwIfAborted();
    if(strictTarget&&validateTarget(selected)!==admittedComposition){lastFailure='target-composition-changed';throw new Error('target preset protection changed before handoff');}
    if(strictTarget&&!stateReady(startedState)){
      lastFailure='target-protection-changed-stopped';const error=new Error('目标会话保护在请求准备期间发生变化；停止本次交接，未发送。');error.code='V1_REQUEST_NOT_READY';throw error;
    }
    counts.dispatches++;
    // After dispatch starts, never retry or submit the original as a second call.
    yield* next(selected);
  }
  async function* dispatch(request,next,bound,preparedState){
    const target=Boolean(isTargetRequest?.(request));let success=false;
    try{for await(const chunk of dispatchInner(request,next,bound,preparedState)){
      if(target&&chunk.type==='finish'&&['stop','tool-calls','max-tokens'].includes(chunk.reason?.kind)){
        success=true;
        // The provider already completed. A derived checkpoint failure stops
        // future dispatches but must not discard this original response.
        try{await onSuccessfulFinish?.(request,chunk.reason.kind);}catch{lastFailure='post-response-checkpoint-failed';if(enabled)generation++;enabled=false;}
      }
      yield chunk;
    }}finally{if(target)try{onRequestSettled?.(request,{success});}catch{lastFailure='request-settlement-failed';if(enabled)generation++;enabled=false;}}
  }
  const adapter = new Proxy(delegate, { get(target, key) {
    if (key === 'prepareCall') return async (...args) => {
      counts.prepared++;
      const startedState=captureState();
      const prepared = await target.prepareCall(...args);
      const {stream,...metadata}=prepared;if(typeof stream!=='function')throw new TypeError('provider stream is required');
      const send=stream.bind(prepared);
      const bound = { model: metadata.model, imagePricing: beforeDispatch ? target.imageRequestPricing?.(args[0], args[1]) : undefined };
      return { ...metadata, stream: request => dispatch(request, send, bound,startedState) };
    };
    if (key === 'stream') return request => {const startedState=captureState(),send=target.stream.bind(target);return dispatch(request,send,undefined,startedState);};
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { adapter, invalidate(){generation++;},enable() { if(!enabled)generation++;enabled = true; lastFailure = null; }, disable() { if(enabled)generation++;enabled = false; },
    setBeforeDispatch(check) {
      if (typeof check !== 'function' || beforeDispatch) throw new Error('one request pressure guard is allowed');
      const owner={};beforeDispatch = check;guardOwner=owner;generation++;
      return () => { if (guardOwner === owner) {beforeDispatch = undefined;guardOwner=undefined;generation++;} };
    },
    get status() { return Object.freeze({ enabled, lastFailure, ...counts }); } };
}
