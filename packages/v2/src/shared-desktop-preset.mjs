// Single-session protection layered on the REAL native DSH compaction engine.
// Other sessions execute inherited DSH BasicCompactionEngine / ToolResultPruner
// methods without a facade, a second compaction service, or a fallback bridge.
import {randomUUID} from 'node:crypto';
import {Service} from '@deepseek-ai/cordis';
import Basic from '@deepseek-ai/dsh-compaction-basic';
import Pruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';
import * as NativeCommand from '@deepseek-ai/dsh-command-compact';
import * as Llm from '@deepseek-ai/dsh-llm';
import {ownerForV1} from './owner-bridge.mjs';

export const name='fish-memory-v1-shared-preset';
export const inject=['sessions','commands','tokenMeter','llm'];
const fail=code=>{throw Object.assign(new Error(code),{code});};

// Built using the original native classes, not a duplicate native-compaction
// emulation. This intentionally changes only behavior for the exact fish id.
export function nativeClassesForSingleSession({BasicClass,PrunerClass,managed,authorizedSession}){
 if(typeof BasicClass!=='function'||typeof PrunerClass!=='function'||
    typeof managed!=='function'||typeof authorizedSession!=='function')
   fail('V1_NATIVE_CLASS_CONTRACT_INVALID');
 class GuardedNativePruner extends PrunerClass{
   constructor(ctx,config){super(ctx,config);this.v1AllSessions=true;this.protectsSession=managed;}
   pruneSession(session){
     if(managed(session?.id)){
       authorizedSession(session.id);
       return {pruned:[],charsRemoved:0};
     }
     return super.pruneSession(session);
   }
 }
 class GuardedNativeCompaction extends BasicClass{
   constructor(ctx,config){
     super(ctx,config);
     this.v1AllSessions=true;
     this.v1ProtectionIdentity=randomUUID();
   }
   assertProtected(id){
     if(!managed(id))fail('V1_NATIVE_COMPACTION_TARGET_MISMATCH');
     authorizedSession(id);
     return this.v1ProtectionIdentity;
   }
   compactIfNeeded(agent,trigger,signal){
     if(managed(agent?.session?.id)){
       this.assertProtected(agent.session.id);
       signal?.throwIfAborted?.();
       // V1's logged, lossless 200+50 window manager owns fish pressure.
       // Never run the DSH summarization/compaction on fish.
       return Promise.resolve(null);
     }
     return super.compactIfNeeded(agent,trigger,signal);
   }
   compactNow(agent,signal,sourceCommandId){
     if(managed(agent?.session?.id)){
       this.assertProtected(agent.session.id);
       signal?.throwIfAborted?.();
       fail('V1_NATIVE_MANUAL_COMPACTION_FORBIDDEN');
     }
     return super.compactNow(agent,signal,sourceCommandId);
   }
   compactRegion(start,end,agent,signal){
     if(managed(agent?.session?.id)){
       this.assertProtected(agent.session.id);
       signal?.throwIfAborted?.();
       fail('V1_NATIVE_RANGE_COMPACTION_FORBIDDEN');
     }
     return super.compactRegion(start,end,agent,signal);
   }
 }
 return {GuardedNativeCompaction,GuardedNativePruner};
}

export default class SharedPresetOwner{
 static inject=inject;
 constructor(ctx,config={}){
   this.ctx=ctx;
   this.config=config;
   const ids=config.sessionIds;
   if(!Array.isArray(ids)||ids.length!==1||ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)
     fail('V1_SHARED_PRESET_EXPLICIT_SCOPE_REQUIRED');
   this.ids=new Set(ids);
 }
 async *[Service.init](){
   const ctx=this.ctx,managed=id=>this.ids.has(id);
   const authorizedSession=id=>{
     if(!managed(id))return false;
     const visible=ctx.get('fishMemoryV1Shared'),owner=ownerForV1(ctx,id);
     if(visible&&visible!==owner)fail('V1_SHARED_OWNER_SCOPE_CONFLICT');
     if(!owner)fail('V1_SHARED_OWNER_SERVICE_NOT_VISIBLE');
     if(typeof owner.authorizationForPreset!=='function'||typeof owner.phase!=='function')
       fail('V1_SHARED_OWNER_CONTRACT_INVALID');
     const proof=owner.authorizationForPreset(id);
     if(!proof)fail(owner.phase(id)==='PENDING'
       ?'V1_SHARED_PENDING_SIGNED_RESUME_REQUIRED':'V1_SHARED_SESSION_AUTHORITY_UNAVAILABLE');
     if(proof.sessionId!==id||proof.provider!=='deepseek-account'||proof.model!=='deepseek-flash'||
        !['PENDING','ACTIVE'].includes(proof.phase)||typeof proof.presetId!=='string'||
        !this.ids.has(id)||typeof proof.proofId!=='string'||!proof.proofId)
       fail('V1_SHARED_SESSION_AUTHORITY_INVALID');
     return true;
   };
   const {GuardedNativeCompaction,GuardedNativePruner}=nativeClassesForSingleSession({
     BasicClass:Basic,PrunerClass:Pruner,managed,authorizedSession,
   });
   ctx.on('llm/stream',(request,next)=>{
     if(!managed(request.sessionId)||Llm.isAgentLoopRequest?.(request)!==true)return next();
     authorizedSession(request.sessionId);
     if(request.provider!=='deepseek-account'||request.model!=='deepseek-flash')
       fail('V1_SHARED_TARGET_ROUTE_MISMATCH');
     return next();
   });
   // Exactly ONE pruner, ONE compaction engine and the OFFICIAL command.
   // Inherited methods and listeners are native for every other session.
   const pruner=ctx.plugin(GuardedNativePruner,this.config.nativePruner??{});
   await pruner.await();
   let compaction,command;
   try{
     compaction=ctx.plugin(GuardedNativeCompaction,this.config.nativeCompaction??{});
     await compaction.await();
     command=ctx.plugin(NativeCommand.apply);
     await command.await();
   }catch(error){
     await command?.dispose();
     await compaction?.dispose();
     await pruner.dispose();
     throw error;
   }
   yield async()=>{try{await command.dispose();}finally{try{await compaction.dispose();}finally{await pruner.dispose();}}};
 }
}
