// Mounted only inside the existing preset compaction isolate. It reuses the
// host's verified source and request guard; no second index or provider.
import {Service} from '@deepseek-ai/cordis';
import * as Llm from '@deepseek-ai/dsh-llm';
import * as Commands from '@deepseek-ai/dsh-commands';
import * as Estimate from '@deepseek-ai/dsh-token-meter/estimate';
import {createRequestPressure} from './request-pressure.mjs';

export const name='fish-memory-v1-preset-compaction';
export const inject=['fishMemoryV1','sessions','commands','tokenMeter','llm'];
export async function apply(ctx,config={}){
 const host=ctx.get('fishMemoryV1');
 if(!host?.facts||!host.sessionId)throw new Error('verified V1 host must be ready before preset compaction');
 // The public preset registry returns the first implementation in its subtree.
 // Publish ONLY the V1 seam here; re-use the host-owned native engine outside
 // that subtree, rather than publishing a second hidden compactor inside it.
 const nativeFallback=host.nativeFallback;
 if(nativeFallback?.targetSessionId!==host.sessionId)throw new Error('verified host fallback not ready');
 ctx.provide('toolResultPruner',nativeFallback.scopedPruner);
 const Compaction=createRequestPressure({Service,CommandDefinitionId:Commands.CommandDefinitionId,overflowCode:Llm.CONTEXT_WINDOW_EXCEEDED_CODE,LlmError:Llm.LlmError,targetSessionId:host.sessionId,nativeFallback,...Estimate});
 const fork=ctx.plugin(Compaction,{auto:false});await fork.await();
 ctx.get('compaction').v1TargetSessionId=host.sessionId;
 ctx.on('dispose',()=>fork.dispose());
}
