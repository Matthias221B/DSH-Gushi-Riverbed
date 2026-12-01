// Public DSH LLM waterfall, single-dispatch bridge.
// The AgentLoop request is immutable and log-derived. V1 may validate it,
// but cannot replace its messages after the native Session request freeze.
import {isDeepStrictEqual} from 'node:util';
const fail=code=>{throw Object.assign(new Error(code),{code});};

export function assertNativeRequestIdentity(original,verified){
  if(!original||!verified||original.sessionId!==verified.sessionId||
     !isDeepStrictEqual(original,verified))fail('V1_FINAL_REQUEST_NOT_NATIVE_LOG_RECONSTRUCTABLE');
  return original;
}

export function installScopedNativeStream(ctx,{provider='deepseek-account',isManagedSession,isNativeAgentRequest,createVerified,validateLogRequest,observeRequest,observeStreamSettled}={}){
  const llm=ctx?.get?.('llm')??ctx?.llm;
  if(typeof isManagedSession!=='function'||typeof isNativeAgentRequest!=='function'||
     typeof createVerified!=='function'||typeof validateLogRequest!=='function'||
     typeof llm?.resolveModelInfo!=='function'||
     typeof llm?.listProviders!=='function'||typeof ctx?.on!=='function')
    fail('V1_NATIVE_PUBLIC_STREAM_SEAM_REQUIRED');
  if(!llm.listProviders().some(x=>x.id===provider))fail('V1_NATIVE_PROVIDER_MUST_REMAIN_REGISTERED');

  // Unique frozen request identity prevents a later waterfall listener from
  // re-dispatching the same protected model request and double charging it.
  const tap=(fn,...args)=>{try{fn?.(...args);}catch{}};
  const seen=new WeakSet();
  const live=new Map();
  let closed=false;
  const forward=selected=>{
    const binding=live.get(selected?.sessionId);
    if(!binding)fail('V1_NATIVE_STREAM_DISPATCH_NOT_BOUND');
    if(binding.sent)fail('V1_NATIVE_STREAM_DUPLICATE_DISPATCH_BLOCKED');
    assertNativeRequestIdentity(binding.original,selected);
    binding.sent=true;
    tap(observeRequest,binding.original);
    // No llm.stream(...) here: the original prepared adapter, replay owner,
    // account plugin and all existing Cordis listeners are traversed ONCE.
    return binding.next();
  };
  const delegate={
    async prepareCall(route,model,signal){
      if(route!==provider)fail('V1_NATIVE_ROUTE_CHANGED');
      const info=await llm.resolveModelInfo(route,model,signal);
      if(info?.provider!==route||info.id!==model)fail('V1_NATIVE_MODEL_INFO_UNVERIFIED');
      return {model:info,stream:forward};
    },
    stream:forward,
    imageRequestPricing:(route,model)=>llm.imageRequestPricing?.(route,model),
  };
  const guard=createVerified(delegate);
  if(typeof guard?.adapter?.prepareCall!=='function'||typeof guard?.dispose!=='function')
    fail('V1_NATIVE_STREAM_GUARD_REQUIRED');

  ctx.on('llm/stream',(request,next)=>{
    // Non-AgentLoop requests belong to the calling tool/plugin, even if they
    // mention the managed Session id. No V1 guard, projection, route change,
    // budget accounting, or R6 receipt may run for them.
    if(!isManagedSession(request?.sessionId)||!isNativeAgentRequest(request))return next();
    if(closed||request.provider!==provider)fail('V1_NATIVE_TARGET_ROUTE_UNAVAILABLE');
    if(seen.has(request))fail('V1_NATIVE_STREAM_DUPLICATE_REQUEST_BLOCKED');
    seen.add(request);
    return (async function*(){
      if(closed)fail('V1_NATIVE_STREAM_BRIDGE_CLOSED');
      // The DSH Session itself must contain the exact model-visible history.
      // This verification precedes all provider I/O and any V1 receipt write.
      validateLogRequest(request);
      const binding={original:request,next,sent:false};
      if(live.has(request.sessionId))fail('V1_NATIVE_NESTED_STREAM_REENTRY_BLOCKED');
      live.set(request.sessionId,binding);
      let completed=false;
      try{
        const prepared=await guard.adapter.prepareCall(request.provider,request.model,request.signal);
        if(typeof prepared?.stream!=='function')fail('V1_NATIVE_PREPARED_STREAM_MISSING');
        yield* prepared.stream(request);
        if(!binding.sent)fail('V1_NATIVE_STREAM_NOT_DISPATCHED');
        completed=true;
      }finally{tap(observeStreamSettled,request,{completed});if(live.get(request.sessionId)===binding)live.delete(request.sessionId);}
    })();
  },{prepend:true});
  return Object.freeze({guard,dispose(){if(!closed){closed=true;guard.dispose();}}});
}
