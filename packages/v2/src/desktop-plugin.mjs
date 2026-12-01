// Standard Cordis entry: serializable config, actual host SDK dependencies.
import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import {createRequire} from 'node:module';
import {Service} from '@deepseek-ai/cordis';
import {Session} from '@deepseek-ai/dsh-session';
import * as Llm from '@deepseek-ai/dsh-llm';import * as Tools from '@deepseek-ai/dsh-tools';import * as Commands from '@deepseek-ai/dsh-commands';import * as Estimate from '@deepseek-ai/dsh-token-meter/estimate';
import * as NativeAccount from '@deepseek-ai/dsh-llm-deepseek-account';import Basic from '@deepseek-ai/dsh-compaction-basic';import Pruner from '@deepseek-ai/dsh-compaction-tool-result-pruner';import * as NativeCommand from '@deepseek-ai/dsh-command-compact';
import {sessionFormatCatalog} from '@deepseek-ai/dsh-session-format-catalog';import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';
import {resolveSessionSource} from './session-source-binding.mjs';
import {readNativeSource} from './native-source.mjs';import {createEvidenceSearch} from './evidence-search.mjs';import {registerRequestFacts} from './request-facts.mjs';import {shadowRecallState,shadowSourceState,shadowQueryAudit,shadowGenerationState,shadowEnrollmentState} from './recall-state.mjs';import {providerRegistrationFacade} from './provider-registration.mjs';import {mountV1} from './v1-entry.mjs';import {resolveV05StartupMode,consumeControlledV05Adoption,restoreCommittedApprovedSupply} from './v05-approved-provider.mjs';import {installNativeFallback} from './native-fallback.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
import {consumeControlledPersonalFlow,createPersonalFlowRuntime} from './v05-personal-flow-runtime.mjs';
import {measureEffectiveRequest} from './effective-pressure.mjs';
import {isVolatile} from '@deepseek-ai/cosmokit';
import {PROTECTED_PROVIDER,bindProtectedMeter} from './protected-route.mjs';
import {assertTargetPreset} from './preset-admission.mjs';
export const name='fish-memory-v1';export const inject=['agents','sessions','sessionPersistence','sessionProjections','llm','tools','commands','tokenMeter','attachments'];
export async function apply(ctx,config){if(typeof config?.sessionId==='string'&&config.archiveFile===undefined){const found=await resolveSessionSource(ctx,config.sessionId,{checkPresetDeclaration:false});config={...config,archiveFile:found.file,sourceCwd:found.source.header.cwd,bootstrapSha256:found.metadata.rawSha256};}return applyWithEnrollment(ctx,config);}
// No serializable config can authorize enrollment. Operator test capability only.
export async function applyControlledEnrollment(ctx,config,permit,jointCapability,personalFlowPermit){return applyWithEnrollment(ctx,config,permit,jointCapability,personalFlowPermit);}
async function applyWithEnrollment(ctx,config,permit,jointCapability=null,personalFlowPermit=null){
 if(typeof config.sessionId!=='string'||!config.sessionId.length||typeof config.archiveFile!=='string')throw new Error('explicit session and native source file required');
 const home=fs.realpathSync(resolveDshHome()),sessionRoot=path.resolve(home,'sessions'),file=path.resolve(config.archiveFile);
 if(!file.startsWith(sessionRoot+path.sep)||path.basename(file)!=='session.v4.jsonl.zstd'||file.includes('大肥鱼的温馨小家'))throw new Error('native source outside explicit session storage');
 const actual=fs.realpathSync(file);if(!actual.startsWith(sessionRoot+path.sep))throw new Error('native source link escaped storage');
 const stateDir=path.join(home,'plugins','fish-memory-v1',crypto.createHash('sha256').update(config.sessionId).digest('hex').slice(0,24));
 let owned=home;for(const part of path.relative(home,stateDir).split(path.sep)){const next=path.join(owned,part);if(fs.existsSync(next)){const actualDir=fs.realpathSync(next);if(!actualDir.startsWith(home+path.sep))throw new Error('derived state parent link escaped home');}else fs.mkdirSync(next);owned=next;}
 const sourceStore=shadowSourceState(stateDir),previous=sourceStore.load(),captured=[];const stop=ctx.on('session/event',(session,event)=>{if(session.id===config.sessionId)captured.push(event);});
 let facts,runtime,flowRuntime,quoteFrame=null;const sourceFiles=fs.readdirSync(new URL('.',import.meta.url)).filter(n=>n.endsWith('.mjs')).sort(),sourceDigest=crypto.createHash('sha256').update(JSON.stringify(sourceFiles.map(n=>[n,crypto.createHash('sha256').update(fs.readFileSync(new URL(n,import.meta.url))).digest('hex')]))).digest('hex');const quoteIdentity=crypto.randomUUID(),hash=value=>crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
 const nativePlain=()=>Object.fromEntries(Object.entries(config.nativeProvider??{}).map(([k,v])=>[k,isVolatile(v)?v.get():v]));
 const quoteScope=()=>{const native=nativePlain(),review=structuredClone(native);let contextBoundsOk=true;for(const item of Object.values(review.modelOverrides??{}))if(item.contextWindow!==undefined){contextBoundsOk&&=Number.isSafeInteger(item.contextWindow)&&item.contextWindow>0&&item.contextWindow<=1048576;item.contextWindow='reviewed-capacity-tightening';}return {settingsHash:hash({native,policy:config.generationContext}),reviewedScopeHash:hash({native:review,policy:config.generationContext}),contextBoundsOk};};
 const quoteBinding=()=>{try{const scope=quoteScope();return {version:1,identity:quoteIdentity,sourceDigest,...scope,ready:!!quoteFrame&&scope.settingsHash===quoteFrame.settingsHash&&!!runtime?.control.status.enabled,frame:quoteFrame?structuredClone(quoteFrame):null};}catch{return {version:1,identity:quoteIdentity,ready:false,contextBoundsOk:false};}};
 try{
  if(!previous&&!/^[a-f0-9]{64}$/.test(config.bootstrapSha256??''))throw new Error('first installation requires a verified bootstrap checksum');
  const source=readNativeSource(actual,{expectedSessionId:config.sessionId,expectedCwd:config.sourceCwd,expectedSha256:previous?undefined:config.bootstrapSha256},sessionFormatCatalog);
  const index=createEvidenceSearch({events:source.events,sourceId:'dsh-native:'+config.sessionId,sourceSha256:source.receipt.fileSha256});
  const late=captured.filter(e=>e.seq>=source.events.length);if(late.length)index.appendVerified({events:late,sourceId:'startup-accepted-events',sourceSha256:crypto.createHash('sha256').update(JSON.stringify(late)).digest('hex')});
  const live=ctx.sessions.get(config.sessionId);if(live&&live.seq!==index.coverage().events)throw new Error('live session/source bootstrap gap; refusing publication');
  const require=createRequire(ctx.get('profileContext').installAnchor),{z}=await import('node:url').then(({pathToFileURL})=>import(pathToFileURL(require.resolve('zod')).href));
  const schema=z.object({events:z.array(z.unknown()),pending:z.record(z.string(),z.unknown()),plans:z.record(z.string(),z.unknown()),results:z.record(z.string(),z.unknown()),asOfSeq:z.number().int(),bindingFailures:z.number().int()});
  facts=registerRequestFacts(ctx,schema,new Map(),{captureResults:true});
  const extra=captured.filter(e=>e.seq>=index.coverage().events);if(extra.length)index.appendVerified({events:extra,sourceId:'startup-import-tail',sourceSha256:crypto.createHash('sha256').update(JSON.stringify(extra)).digest('hex')});
  const nativeFallback=installNativeFallback(ctx,config.sessionId,{Basic,Pruner,Command:NativeCommand,basicConfig:config.nativeCompaction??{},prunerConfig:config.nativePruner??{}}),audit=shadowQueryAudit(stateDir);let providerStop;
  const rawPlanningMeter=createModelTokenMeter(),planningMeter=bindProtectedMeter(rawPlanningMeter);
  // Config is NOT authority. Only the separately provided controlled operator
  // permit may supply a review verifier; ordinary apply() never enables v0.5.
  const requestedV05=config.v05Integration?.enabled===true;
  // Cold restart of an ALREADY COMMITTED digest must not demand a new one-shot
  // adoption permit, but it must fail closed if its frozen body cannot restore.
  const generationStore=shadowGenerationState(stateDir);
  const persistedGeneration=generationStore.load();
  const hasCommittedV05=Boolean(persistedGeneration?.historyDigest);
  // A retained enabled config is not a second one-shot adoption authorization.
  if(jointCapability&&!requestedV05)throw new Error('V05_JOINT_ADOPTION_CONFIG_NOT_ENABLED');
  const jointProvider=jointCapability?consumeControlledV05Adoption({r6Permit:permit,jointCapability}):null;
  const startupV05=resolveV05StartupMode({configuredEnabled:requestedV05,hasCommittedDigest:hasCommittedV05,permitPresent:Boolean(jointProvider)});
  const adoptingNow=startupV05.adoptingNow;
  const approvedSupply=adoptingNow?jointProvider.approvedSupplySnapshot():persistedGeneration?.approvedSupply??null;
  const cachedHistoryDigestProvider=adoptingNow?jointProvider:hasCommittedV05&&approvedSupply?restoreCommittedApprovedSupply(approvedSupply,{sessionId:config.sessionId,controlledEnrollment:persistedGeneration.controlledEnrollment}):null;
  if(personalFlowPermit&&!jointProvider)throw new Error('V05_PERSONAL_FLOW_INITIAL_ADOPTION_REQUIRED');
  const personalDecision=personalFlowPermit?consumeControlledPersonalFlow(personalFlowPermit,permit):null;
  if(personalDecision||persistedGeneration?.personalFlow){
   flowRuntime=createPersonalFlowRuntime({ctx,Llm,sessionId:config.sessionId,decision:personalDecision,committed:personalDecision?null:persistedGeneration.personalFlow,stateDir,index,planningMeter,seedSupply:approvedSupply,currentRouteHash:()=>hash(nativePlain()),controlledEnrollment:persistedGeneration?.controlledEnrollment});
  }
  const historyDigestProvider=flowRuntime?(scope=>flowRuntime.peek(scope)):cachedHistoryDigestProvider;
  runtime=await mountV1(ctx,{sessionId:config.sessionId,provider:PROTECTED_PROVIDER,protectedProvider:PROTECTED_PROVIDER,validateTargetRequest:r=>{flowRuntime?.assertSourceEvidence();return assertTargetPreset(ctx,ctx.agents.get(r.sessionId),config.sessionId);},index,facts,sourceStore,stateStore:shadowRecallState(stateDir),nativeFallback,planningMeter,semanticEnabled:config.semanticEnabled===true,approvedSupply:flowRuntime?()=>flowRuntime.snapshot().approvedSupply:approvedSupply,personalFlowSnapshot:flowRuntime?()=>flowRuntime.snapshot().personalFlow:null,historyPreparation:flowRuntime,historyDigestProvider,allowResearchHistoryDigest:startupV05.allowResearchHistoryDigest,requireReviewedHistoryDigest:startupV05.requireReviewedHistoryDigest,dynamicContext:config.dynamicContext,generationContext:config.generationContext,sourceHeader:source.header,Session,projectToolUpdates:Llm.projectToolUpdates,generationStateStore:()=>generationStore,enrollmentStore:shadowEnrollmentState(stateDir),controlledEnrollmentPermit:permit,enrollmentPresetId:source.header.agentPreset,flushGeneration:()=>ctx.sessionPersistence.flush(),presentation:{mode:'quotes',group:'recent',pageTokens:1024},Service,Tools,Commands,Llm,Estimate,
   registerProvider:async decorate=>{NativeAccount.apply(providerRegistrationFacade(ctx,'deepseek-account',decorate,stop=>{providerStop=stop;},[PROTECTED_PROVIDER],['nativeProvider']),config.nativeProvider??{});return()=>providerStop?.();},onAudit:value=>audit.append(value),observe:detail=>{try{quoteFrame={settingsHash:quoteScope().settingsHash,config:{provider:detail.original.provider,model:detail.original.model,maxTokens:detail.original.maxTokens??null,reasoningEffort:detail.original.reasoningEffort??null},capacity:structuredClone(ctx.get('compaction').lastPressure.capacity)};}catch{quoteFrame=null;}config.onObserve?.(detail);}});
  ctx.on('agent/created',async({agent})=>{if(agent.session.id!==config.sessionId)return;assertTargetPreset(ctx,agent,config.sessionId);await ctx.sessionPersistence.flush();const current=readNativeSource(actual,{expectedSessionId:config.sessionId,expectedCwd:config.sourceCwd},sessionFormatCatalog);runtime.synchronizeSource({events:current.events,sourceId:'native-resume-boundary',sourceSha256:current.receipt.fileSha256});if(index.coverage().events!==agent.session.seq)throw new Error('resume source catch-up did not reach actual session cut');});
  ctx.provide('fishMemoryV1',{runtime,index,facts,planningMeter,nativeFallback,sessionId:config.sessionId,sourceReceipt:source.receipt,quoteBinding,countTextTokens:text=>rawPlanningMeter.count(text),measureQuote:q=>measureEffectiveRequest(q,{estimateMessage:m=>ctx.tokenMeter.estimateMessage(m),estimateContent:Estimate.estimateContent,estimateToolsTokens:Estimate.estimateToolsTokens,imagePricing:ctx.llm.imageRequestPricing(q.provider,q.model),fileText:ref=>ctx.llm.fileRequestText(ref)})});ctx.on('dispose',async()=>{await runtime?.dispose();facts?.unregister();});
 }catch(error){flowRuntime?.close();await runtime?.dispose();facts?.unregister();throw error;}finally{stop();}
}
