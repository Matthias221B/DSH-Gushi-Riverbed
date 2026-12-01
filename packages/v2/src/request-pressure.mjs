import {measureEffectiveRequest,measureConservativeRequest} from './effective-pressure.mjs';
import {randomUUID} from 'node:crypto';
const reservedOutputFor=(request,model)=>{
 const output=request.maxTokens??model?.defaultMaxTokens;
 if(output!==undefined&&(!Number.isSafeInteger(output)||output<1))throw new Error('invalid prepared output reservation');
 return Math.max(256000,output??0);
};
const capacityBudgetFor=(request,model,config)=>{
 const contextWindow=model?.context?.contextWindow;if(!Number.isSafeInteger(contextWindow)||contextWindow<1)throw new Error('prepared model capacity unavailable');
 const reservedOutput=reservedOutputFor(request,model),headroomTokens=Math.max(65536,config.headroomTokens);
 const threshold=Math.floor(Math.min(config.thresholdTokens??727040,contextWindow*config.thresholdRatio,contextWindow-reservedOutput-headroomTokens));
 if(!Number.isSafeInteger(threshold)||threshold<1)throw new Error('prepared model has no safe input capacity');
 return Object.freeze({version:1,threshold,contextWindow,reservedOutput,headroomTokens,model:Object.freeze({provider:model?.provider??request.provider??null,id:model?.id??request.model??null})});
};

// Request-only V1 capacity seam. No C import, Session append, tool replacement,
// summary, reset, or retry. Historical cleanup implementation is kept separately.
export function createRequestPressure({Service,CommandDefinitionId,overflowCode,LlmError,requestControl,estimateContent,estimateToolsTokens,targetSessionId,nativeFallback,expandRequest,planningMeter}){
 return class RequestPressure extends Service{
  static inject=['sessions','commands','tokenMeter','llm'];
  constructor(ctx,config={}){
   if(ctx.get('compaction')!==undefined||ctx.get('toolResultPruner')!==undefined&&ctx.get('toolResultPruner').v1TargetSessionId!==targetSessionId)throw new Error('conflicting native compactor/pruner');
   if(config.auto!==false&&(!requestControl?.setBeforeDispatch||typeof estimateContent!=='function'||typeof estimateToolsTokens!=='function'||typeof LlmError!=='function'))throw new Error('effective-request pressure dependencies missing');
   super(ctx,'compaction');this.ctx=ctx;this.config={auto:true,thresholdRatio:.8,headroomTokens:65536,...config};
   if(this.config.requireExplicitSelection!==undefined&&typeof this.config.requireExplicitSelection!=='boolean')throw new TypeError('invalid explicit-selection policy');
   if(!(this.config.thresholdRatio>0&&this.config.thresholdRatio<=1)||!Number.isSafeInteger(this.config.headroomTokens)||this.config.headroomTokens<0||this.config.thresholdTokens!==undefined&&(!Number.isSafeInteger(this.config.thresholdTokens)||this.config.thresholdTokens<1||this.config.thresholdTokens>727040))throw new TypeError('invalid pressure policy');
   this.v1TargetSessionId=targetSessionId;this.v1ProtectionIdentity=randomUUID();
   ctx.effect(()=>ctx.commands.register({definitionId:CommandDefinitionId('v1-request-pressure'),name:'compact',description:'V1上下文容量保护',handler:async invocation=>{
    if(nativeFallback&&invocation.agent.session.id!==targetSessionId)return nativeFallback.command(invocation);
    return {kind:'error',text:'此会话由V1管理请求容量；未执行摘要、历史改写或工具清理。'};
   }}));
   if(this.config.auto){
    ctx.effect(()=>requestControl.setBeforeDispatch((request,bound)=>this.prepareRequest(request,bound)));
    ctx.on('agent/request-error',({agent,failure,signal},next)=>{
     if(agent.session.id!==targetSessionId||failure.code!==overflowCode)return next();
     signal.throwIfAborted();throw new LlmError('模型报告容量不足；保留原文并停止，不摘要、不重试。',overflowCode);
    });
   }
  }
  threshold(request,model){
   return capacityBudgetFor(request,model,this.config).threshold;
  }
  async prepareRequest(request,bound={}){
   if(request.sessionId!==targetSessionId)return request;
   request.signal?.throwIfAborted();if(request.purpose!==undefined)throw new Error('target auxiliary requests require separate authorization');
   const options={imagePricing:bound.imagePricing,fileText:ref=>this.ctx.llm.fileRequestText(ref)};
   const measure=selected=>measureEffectiveRequest(selected,{estimateMessage:m=>this.ctx.tokenMeter.estimateMessage(m),estimateContent,estimateToolsTokens,...options});
   const plan=selected=>planningMeter?planningMeter.measure(selected,options):measureConservativeRequest(selected,options);
   const capacity=capacityBudgetFor(request,bound.model,this.config),{threshold}=capacity;
   const expanded=await expandRequest?.(request,{measure,measureConservative:plan,threshold,capacity,toolUpdateMode:bound.model?.toolUpdate??null,contextWindow:capacity.contextWindow,reservedOutput:capacity.reservedOutput,originalRequest:bound.originalRequest??request});
   if(this.config.requireExplicitSelection===true&&(!expanded||!expanded.request||!Array.isArray(expanded.request.messages))){const error=new Error('P0_R_EXPLICIT_SELECTION_REQUIRED');error.code='P0_R_EXPLICIT_SELECTION_REQUIRED';throw error;}
   const selected=expanded?.request??request,after=measure(selected),planningAfter=plan(selected);
   if(!Number.isSafeInteger(after.totalTokens)||after.totalTokens<0||!Number.isSafeInteger(planningAfter.totalTokens)||planningAfter.totalTokens<0)throw new Error('invalid effective-request measurement');
   this.lastPressure=Object.freeze({before:after,after,planningAfter,threshold,capacity,dynamic:expanded?.facts??null,exceeded:Math.max(after.totalTokens,planningAfter.totalTokens)>=threshold,changedToolResults:0,messageIds:Object.freeze(selected.messages.map(m=>m.id))});
   if(this.lastPressure.exceeded)throw new LlmError('有效输入超过安全容量；原话和思考保持完整，停止本次发送。',overflowCode);
   return selected;
  }
  compactIfNeeded(agent,trigger,signal){
   if(nativeFallback&&agent.session.id!==targetSessionId)return nativeFallback.engine.compactIfNeeded(agent,trigger,signal);
   signal.throwIfAborted();if(trigger==='pressure')return null;
   throw new LlmError('V1禁止原生摘要及溢出重试；保留历史，停止危险请求。',overflowCode);
  }
  compactNow(agent,signal){
   if(nativeFallback&&agent.session.id!==targetSessionId)return nativeFallback.engine.compactNow(agent,signal);
   signal.throwIfAborted();throw new Error('V1 does not summarize or rewrite target history');
  }
  compactRegion(start,end,agent,signal=new AbortController().signal){
   if(nativeFallback&&agent.session.id!==targetSessionId)return nativeFallback.engine.compactRegion(start,end,agent,signal);
   signal.throwIfAborted();throw new Error('V1 does not replace target history regions');
  }
 };
}
