// Replacement seam for a shared preset, NOT a complete deployable DSH plugin.
// No native Session compression, mutation, or summarisation occurs on protected sessions.
import {randomUUID} from 'node:crypto';
const deny = (code,LlmError,overflowCode) => {
  if(typeof LlmError==='function')throw new LlmError(code,overflowCode);
  throw Object.assign(new Error(code),{code});
};
export function createSharedPresetCompaction({Service,CommandDefinitionId,LlmError,overflowCode,authorizedSession,managed,nativeFallback}) {
 if(typeof Service!=='function'||typeof CommandDefinitionId!=='function'||typeof authorizedSession!=='function')throw new TypeError('shared compaction contracts required');
 const isManaged=typeof managed==='function'?managed:null;
 const resolveFallback=()=>typeof nativeFallback==='function'?nativeFallback():nativeFallback;
 const outsideTarget=id=>typeof id==='string'&&id.length>0&&isManaged!==null&&!isManaged(id);
 const delegatesToNative=id=>outsideTarget(id)&&Boolean(resolveFallback());
 return class SharedV1Compaction extends Service {
   static inject=['sessions','commands','tokenMeter','llm'];
   constructor(ctx,config={}) {
     if(ctx.get('compaction')!==undefined)throw new Error('V1 refuses to replace an existing compactor');
     super(ctx,'compaction');
     this.ctx=ctx;this.v1AllSessions=true;this.v1ProtectionIdentity=randomUUID();
     ctx.effect(()=>ctx.commands.register({definitionId:CommandDefinitionId('v1-shared-pressure'),name:'compact',description:'V1 protects original Session history',handler:async invocation=>{
       const id=invocation?.agent?.session?.id;
       if(delegatesToNative(id))return resolveFallback().command(invocation);
       this.assertProtected(id);
       return {kind:'error',text:'V1保留原话及reasoning，不执行原生压缩。'};
     }}));
     ctx.on('agent/request-error',({agent,failure,signal},next)=>{
       if(failure.code!==overflowCode)return next();
       const id=agent?.session?.id;
       // Non-target recovery is never V1's to veto. Native fallback (when
       // mounted) owns the ordinary compaction/retry listener.
       if(outsideTarget(id))return next();
       this.assertProtected(id);signal?.throwIfAborted();
       deny('V1_HARD_CONTEXT_OVERFLOW_STOPPED',LlmError,overflowCode);
     });
   }
   assertProtected(id){
     if(typeof id!=='string'||!id)throw Object.assign(new Error('V1_SESSION_ID_MISSING'),{code:'V1_SESSION_ID_MISSING'});
     if(authorizedSession(id)!==true)throw Object.assign(new Error('V1_SESSION_NOT_ENROLLED'),{code:'V1_SESSION_NOT_ENROLLED'});
     return this.v1ProtectionIdentity;
   }
   compactIfNeeded(agent,trigger,signal){
     const id=agent?.session?.id;
     if(outsideTarget(id))return resolveFallback()?.engine.compactIfNeeded(agent,trigger,signal)??null;
     this.assertProtected(id);signal?.throwIfAborted();
     if(trigger==='pressure')return null;
     return deny('V1_NATIVE_COMPACTION_FORBIDDEN',LlmError,overflowCode);
   }
   compactNow(agent,signal,sourceCommandId){
     const id=agent?.session?.id;
     if(outsideTarget(id))return resolveFallback()?.engine.compactNow(agent,signal,sourceCommandId)??null;
     this.assertProtected(id);signal?.throwIfAborted();throw new Error('V1_NATIVE_COMPACTION_FORBIDDEN');
   }
   compactRegion(start,end,agent,signal=new AbortController().signal){
     const id=agent?.session?.id;
     if(outsideTarget(id))return resolveFallback()?.engine.compactRegion(start,end,agent,signal)??null;
     this.assertProtected(id);signal?.throwIfAborted();throw new Error('V1_NATIVE_COMPACTION_FORBIDDEN');
   }
 };
}
export function sharedPruner(authorizedSession,{managed,nativeFallback}={}){
 const isManaged=typeof managed==='function'?managed:null;
 const resolveFallback=()=>typeof nativeFallback==='function'?nativeFallback():nativeFallback;
 return {
  v1AllSessions:true,
  pruneSession(session){
    const id=session?.id;
    if(typeof id==='string'&&id.length>0&&isManaged!==null&&!isManaged(id)){
      const fb=resolveFallback();
      return fb?.scopedPruner.pruneSession(session)??{pruned:[],charsRemoved:0};
    }
    if(!id||authorizedSession(id)!==true)throw Object.assign(new Error('V1_PRUNER_SESSION_NOT_ENROLLED'),{code:'V1_PRUNER_SESSION_NOT_ENROLLED'});
    return {pruned:[],charsRemoved:0};
  }
 };
}
