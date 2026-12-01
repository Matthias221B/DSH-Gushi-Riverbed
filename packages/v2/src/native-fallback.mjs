// Caller-owned official engines for OTHER sessions. Only public Cordis scopes
// and child metadata are used; no reflection publication or SDK state is patched.
export function installNativeFallback(ctx,target,{Basic,Pruner,Command,basicConfig={},prunerConfig={}}){
 const isTarget=typeof target==='function'?target:typeof target==='string'&&target?id=>id===target:null;
 if(!isTarget)throw new TypeError('explicit target session required');
 const scope=ctx.isolate('compaction').isolate('toolResultPruner'),owned={};
 let pruner,engine;
 const commands=new Proxy(ctx.commands,{get(t,k){if(k==='register')return definition=>{owned.command=definition.handler;return()=>{};};const v=Reflect.get(t,k,t);return typeof v==='function'?v.bind(t):v;}});
 const facade=scope.extend({commands,get(name,...args){if(name==='compaction'&&engine)return engine;if(name==='toolResultPruner'&&pruner)return pruner;return scope.get(name,...args);},on(event,listener,...rest){
  return scope.on(event,(...args)=>{const session=event==='session/event'?args[0]:args[0]?.agent?.session;if(session?.id&&isTarget(session.id)){const next=args.at(-1);return typeof next==='function'?next():undefined;}return listener(...args);},...rest);
 }});
 // Capture public constructor results. During an async Loader apply, public
 // service lookup/effects may not become available until its fiber settles.
 pruner=new Pruner(facade,prunerConfig);engine=new Basic(facade,{...basicConfig,auto:true});Command.apply(facade.extend({compaction:engine,toolResultPruner:pruner}));
 const scopedPruner={...(typeof target==='string'?{v1TargetSessionId:target}:{protectsSession:isTarget}),pruneSession:session=>isTarget(session?.id)?{pruned:[],charsRemoved:0}:pruner.pruneSession(session)};
 if(typeof target==='string')ctx.provide('toolResultPruner',scopedPruner);
 const denyTarget=agent=>{if(isTarget(agent?.session?.id))throw new Error('native fallback cannot operate on V1 target');};
 const delegated={compactIfNeeded(agent,...args){denyTarget(agent);return engine.compactIfNeeded(agent,...args);},compactNow(agent,...args){denyTarget(agent);return engine.compactNow(agent,...args);},compactRegion(start,end,agent,...args){denyTarget(agent);return engine.compactRegion(start,end,agent,...args);}};
 return {engine:delegated,command:invocation=>{denyTarget(invocation?.agent);if(typeof owned.command!=='function')throw new Error('native fallback command not ready');return owned.command(invocation);},...(typeof target==='string'?{targetSessionId:target}:{}),protectsSession:isTarget,scopedPruner};
}
