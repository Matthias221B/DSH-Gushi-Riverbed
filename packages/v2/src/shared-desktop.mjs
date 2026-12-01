import {isDeepStrictEqual} from 'node:util';
import {createRequestMeterAlignment} from './request-meter-alignment.mjs';
import {assertNoUnreviewedAssistantTail} from './history-review-boundary.mjs';
import {retireSupersededRuntimeSnapshots} from './runtime-snapshot-retirement.mjs';
import {planV1ReturnToolContext,assertV1ReturnToolContext} from './v1-return-tool-context.mjs';
import {authorizeExistingDaybooks} from './legacy-daybook-adoption.mjs';
import {readOneTimeHistoryRevisionProof,authorizeOneTimeHistoryRevision,revisionHistoryLineage,verifyPriorHistoryRevision,matchesHistoryRevisionPrefix,verifyCommittedRevisionChainFiles,exportRevisionLineageCache,restoreRevisionLineageCache} from './one-time-history-revision.mjs';
import {readNativeSource} from './native-source.mjs';
import {sessionFormatCatalog} from '@deepseek-ai/dsh-session-format-catalog';
import {latestV2SafeCut} from './v2-history-days.mjs';
import {createV2RollbackRuntime,issueControlledV2Rollback} from './v2-rollback-flow.mjs';
import {createV2PersonalFlowRuntime} from './v2-personal-flow.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {Session,appendPluginRecord} from '@deepseek-ai/dsh-session';
import {publishV1Owner} from './owner-bridge.mjs';
import * as Llm from '@deepseek-ai/dsh-llm';
import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';
import {isVolatile} from '@deepseek-ai/cosmokit';
import {createEvidenceSearch,extendSourceCheckpoint} from './evidence-search.mjs';
import {resolveSessionSource} from './session-source-binding.mjs';
import {createAppendOnlySourceProof} from './append-only-source-proof.mjs';
import {admissionForEnrollment} from './controlled-enrollment.mjs';
import {consumeControlledV05Adoption,restoreCommittedApprovedSupply} from './v05-approved-provider.mjs';
import {consumeControlledPersonalFlow,createPersonalFlowRuntime} from './v05-personal-flow-runtime.mjs';
import {shadowEnrollmentState,shadowGenerationState,shadowPersonalFlowBudget,shadowRevisionLineageCache} from './recall-state.mjs';
import {measureV2Warning} from './warning-meter.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
import {installScopedNativeStream} from './native-stream-bridge.mjs';
import {planNativeLoggedWindow,commitNativeLoggedWindow,assertNativeProtectedSurface,preflightNativeGenerationSource} from './native-logged-window.mjs';
import {toHistoryMessage,v1SessionHash} from './v05-frozen-digest.mjs';
import {createSharedVerifiedGeneration} from './shared-verified-generation.mjs';
import {completedNativeExchangeCount} from './native-turn-facts.mjs';
import {consumeDesktopPendingResume} from './desktop-pending-resume.mjs';

export const name='fish-memory-v1-shared';
export const inject=['agents','sessions','sessionPersistence','sessionProjections','agentPresets','llm','profileContext'];
const hash=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const policy=Object.freeze({enabled:true,extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true});
const provider='deepseek-account';

function stateDirectory(home,id){
 let current=home;
 for(const part of ['plugins','fish-memory-v1',crypto.createHash('sha256').update(id).digest('hex').slice(0,24)]){
  current=path.join(current,part);
  if(!fs.existsSync(current))fs.mkdirSync(current);
  const st=fs.lstatSync(current);
  if(!st.isDirectory()||st.isSymbolicLink()||fs.realpathSync(current)!==current)fail('V1_SHARED_STATE_DIRECTORY_UNSAFE');
 }
 return current;
}

export async function apply(ctx,config={}){
 if(!Array.isArray(config.sessions)||config.sessions.length!==1||
    config.sessions.some(x=>typeof x?.id!=='string'||!x.id||typeof x.preset!=='string'||!x.preset||typeof x.reviewedHistory!=='boolean')||
    new Set(config.sessions.map(x=>x.id)).size!==config.sessions.length)fail('V1_SHARED_EXPLICIT_SESSION_SCOPE_REQUIRED');
 // Preflight before creating any derived state directories. Never try to
 // remove or replace the account plugin just to obtain its provider name.
 if(Object.keys(config.nativeProvider??{}).length)fail('V1_NATIVE_ACCOUNT_CONFIG_NOT_OWNED');
 if(!ctx.llm?.listProviders?.().some(p=>p.id===provider))fail('V1_NATIVE_PROVIDER_MUST_REMAIN_REGISTERED');
 const home=fs.realpathSync(resolveDshHome()),slots=new Map(),meter=createModelTokenMeter();
 // Numeric diagnostics only: protection still uses the original meter below.
 const meterAlignment=createRequestMeterAlignment({inspectRequest(request){
  const session=ctx.sessions.get(request.sessionId);if(!session)return null;
  let step;
  for(let i=session.seq-1;i>=Math.max(0,session.seq-128);i--){
   const event=session.eventAt(i);
   if(event.type==='step/end')return null;
   if(event.type==='step/start'){step=event.data;break;}
  }
  if(!step)return null;
  const blocks=request.messages.flatMap(m=>m.content);
  if(blocks.some(b=>b.type==='file'))return null;
  const imagePricing=ctx.llm.imageRequestPricing?.(request.provider,request.model);
  const measured=meter.measure(request,{imagePricing,fileText:ref=>ctx.llm.fileRequestText(ref)});
  const images=blocks.filter(b=>b.type==='image');
  const imageRepresentation=imagePricing?imagePricing.priceImages(images):images.map(b=>({attachment:b.attachment,offloaded:b.offloaded??false}));
  const {messages,signal,toolHistory,sessionId,...header}=request;
  return {localTokens:measured.totalTokens,turn:step.turn,step:step.step,
   identity:hash({header,context:session.requestContext?.()??null,method:measured.method,imageRepresentation}),
   requestHash:hash({header,messages})};
 }});
 const routingMeter=(q,imagePricing)=>meter.measure(q,{imagePricing,fileText:ref=>ctx.llm.fileRequestText(ref)}).totalTokens;
 const warningTokensFor=(request,legacyTokens)=>{
  const measured=measureV2Warning({
   request,legacyTokens,session:ctx.sessions.get(request.sessionId),tokenMeter:ctx.get('tokenMeter'),llm:ctx.llm,
  });
  const slot=slots.get(request.sessionId);
  if(slot)slot.lastWarningMeasurement=measured;
  return measured.tokens;
 };
 const nativePlain=()=>Object.fromEntries(Object.entries(config.nativeProvider??{}).map(([k,v])=>[k,isVolatile(v)?v.get():v]));
 const currentRouteHash=()=>hash(nativePlain());
 let native=null;
 try{
  for(const item of config.sessions){
   const {source,metadata}=await resolveSessionSource(ctx,item.id,{checkPresetDeclaration:false});
   if(metadata.presetId!==item.preset||metadata.provider!==provider)fail('V1_SHARED_SESSION_PRESET_OR_ROUTE_CHANGED');
   const dir=stateDirectory(home,item.id),generation=shadowGenerationState(dir),enrollment=shadowEnrollmentState(dir);
   let historyLineage=null;
   const slot={item,dir,header:source.header,events:source.events,generation,enrollment,admission:null,supply:null,approved:null,flow:null,
    nativeSourceSha256:source.receipt.fileSha256,sourceProof:createAppendOnlySourceProof(source.events)};
   const prior=generation.load(),record=enrollment.load();
   slot.oneTimeRevision=null;
   if(config.oneTimeRevision){
    const revision=config.oneTimeRevision;
    const committedRevision=prior?.oneTimeRevision?.decisionSha256===hash(revision.decision);
    if(revision.decision.sameGeneration&&!committedRevision)fail('V2_SAME_GENERATION_RECEIPT_REQUIRED');
    if(committedRevision&&!revision.decision.sameGeneration){
     if(prior.recipe?.generation<=prior.oneTimeRevision.previousGeneration)
      fail('V2_REVISION_COMMIT_GENERATION_INVALID');
    }
    if(!committedRevision||prior.oneTimeRevision.summarySourceLineage||revision.decision.sameGeneration){
     const safeRead=file=>{
      if(typeof file!=='string'||!path.isAbsolute(file))fail('V2_REVISION_EXPLICIT_LOCAL_FILE_REQUIRED');
      const requested=path.resolve(file),real=fs.realpathSync(requested);
      const normalized=value=>process.platform==='win32'?value.toLowerCase():value;
      const relative=path.relative(home,real);
      if(normalized(real)!==normalized(requested)||!relative||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||fs.lstatSync(requested).isSymbolicLink())
       fail('V2_REVISION_ARCHIVE_PATH_OUTSIDE_HOME');
      return real;
     };
     const readSource=file=>readNativeSource(safeRead(file),{expectedSessionId:item.id},sessionFormatCatalog);
     const readJson=file=>JSON.parse(fs.readFileSync(safeRead(file),'utf8'));
     const originalReceipt=committedRevision?readJson(revision.previousReceiptPath):prior;
     const livePrefixAt=(()=>{
      const cache=[];let point={events:0,digest:'0'.repeat(64)};
      return seq=>{
       while(cache.length<=seq){
        point=extendSourceCheckpoint(point,[source.events[cache.length]]);
        cache.push(point.digest);
       }
       return {events:seq+1,digest:cache[seq]};
      };
     })();
     const lineageCacheStore=committedRevision?shadowRevisionLineageCache(dir):null;
     let cacheKey=null,permit=null;
     if(committedRevision){
      cacheKey=verifyCommittedRevisionChainFiles({revision,trust:config.desktopResumeTrust,sessionId:item.id,safeRead,readJson});
      let cached=null;
      try{cached=lineageCacheStore.load();}catch{cached=null;}
      if(cached){
       permit=restoreRevisionLineageCache({cached,cacheKey,priorProof:prior.oneTimeRevision,liveEvents:source.events,livePrefixAt});
      }
     }
     if(!permit){
      const priorPermit=revision.previousRevision?verifyPriorHistoryRevision(revision.previousRevision,{readSource,readJson,llm:Llm}):undefined;
      let revisedEventCount=0;
      permit=(()=>{
       const archived=readSource(revision.archivedSourcePath);
       const revised=readSource(revision.revisedSourcePath);
       if(!matchesHistoryRevisionPrefix(source.events,revised.events))
        fail('V2_REVISION_WORKING_SOURCE_NOT_INSTALLED');
       if(!committedRevision)assertNoUnreviewedAssistantTail(revised.events,source.events);
       revisedEventCount=revised.events.length;
       const manifest=readJson(revision.manifestPath);
       return authorizeOneTimeHistoryRevision({decision:revision.decision,approval:revision.approval,
        trust:config.desktopResumeTrust,manifest,archived,revised,oldReceipt:originalReceipt,llm:Llm,priorPermit,canConsume:!committedRevision});
      })();
      if(committedRevision&&cacheKey&&revisedEventCount>0){
       try{
        lineageCacheStore.save(exportRevisionLineageCache({
         cacheKey,permit,revisedEventCount,revisedPrefixDigest:livePrefixAt(revisedEventCount-1).digest,
        }));
       }catch{}
      }
     }


     if(revision.decision.sameGeneration){
      const proofOfSameGeneration=readOneTimeHistoryRevisionProof(permit);
      const rule=revision.decision.sameGeneration;
      const bound=JSON.parse(fs.readFileSync(safeRead(revision.sameGenerationReceiptPath),'utf8'));
      const baseFields=['recipe','checkpoint','baseConfig','baseToolsProof','historyDigest'];
      if(!committedRevision||!Number.isSafeInteger(rule.generation)||rule.generation!==originalReceipt.recipe.generation||
         bound.recipe.generation!==rule.generation||bound.recipe.baseCut!==rule.baseCut||hash(bound)!==rule.rebuiltReceiptSha256||
         !isDeepStrictEqual(prior.oneTimeRevision,proofOfSameGeneration)||prior.recipe.generation<rule.generation||
         (prior.recipe.generation===rule.generation&&
          (prior.committed.cut<bound.committed.cut||baseFields.some(k=>!isDeepStrictEqual(prior[k],bound[k]))||
           (prior.committed.cut===bound.committed.cut&&hash({...prior,oneTimeRevision:bound.oneTimeRevision})!==hash(bound)))))
       fail('V2_SAME_GENERATION_RECEIPT_BINDING_INVALID');
     }

     historyLineage=revisionHistoryLineage(permit);
     if(!committedRevision)slot.oneTimeRevision=permit;
    }
   }

   const index=createEvidenceSearch({events:source.events,sourceId:'dsh-native:'+item.id,sourceSha256:source.receipt.fileSha256,historyLineage});
   slot.index=index;
   slot.fields={sessionId:item.id,sourceHeader:source.header,index,presetId:item.preset,protectedProvider:provider,actualPolicy:policy,store:enrollment};
   slot.existingDaybookAdoption=null;
   if(config.existingDaybookAdoption){
    const input=config.existingDaybookAdoption;
    const read=file=>{
     if(typeof file!=='string'||!path.isAbsolute(file))fail('V2_LEGACY_ABSOLUTE_PATH_REQUIRED');
     const requested=path.resolve(file),real=fs.realpathSync(requested),relative=path.relative(home,real);
     if((process.platform==='win32'?real.toLowerCase()!==requested.toLowerCase():real!==requested)||
        !relative||relative==='..'||relative.startsWith('..'+path.sep)||path.isAbsolute(relative)||fs.lstatSync(real).isSymbolicLink())fail('V2_LEGACY_PATH_OUTSIDE_HOME');
     return fs.readFileSync(real,'utf8');
    };
    const manifest=JSON.parse(read(input.manifestPath)),materials={};
    for(const row of manifest.days??[]){
     if(!/^\d{4}-\d{2}-\d{2}$/.test(row.date??''))fail('V2_LEGACY_DATE_INVALID');
     materials[row.date]=read(input.materialPaths?.[row.date]);
    }
    slot.existingDaybookAdoption=authorizeExistingDaybooks({decision:input.decision,approval:input.approval,trust:config.desktopResumeTrust,manifest,materials,sessionId:item.id});
   }
   if(record?.phase==='ACTIVE'){
     slot.admission=admissionForEnrollment({...slot.fields,prior});
     if(item.reviewedHistory){
       slot.supply=prior?.approvedSupply;
       slot.approved=restoreCommittedApprovedSupply(slot.supply,{sessionId:item.id,controlledEnrollment:slot.admission.stamp});
       if(prior?.personalFlow){
         slot.flow=config.v2Continuation&&prior.personalFlow.kind==='v05-persisted-personal-flow-v1'
          ? makeV2Flow(slot,{continuation:config.v2Continuation})
          : prior.personalFlow.kind==='v2-compatibility-rollback-v1'
          ? makeV2Rollback(slot,{committed:prior.personalFlow})
          : config.v2Rollback&&prior.personalFlow.kind==='v2-persisted-personal-flow-v1'
          ? makeV2Rollback(slot,{rollback:config.v2Rollback,priorFlow:prior.personalFlow})
          : prior.personalFlow.kind==='v2-persisted-personal-flow-v1'
          ? makeV2Flow(slot,{committed:prior.personalFlow})
          : createPersonalFlowRuntime({ctx,Llm,sessionId:item.id,decision:null,committed:prior.personalFlow,stateDir:dir,index,planningMeter:meter,seedSupply:slot.supply,currentRouteHash,controlledEnrollment:slot.admission.stamp});
       }
     }
   }else if(record!==null||prior!==null){
     // Existing PENDING without its original capability remains denied.
     if(record?.phase!=='PENDING')fail('V1_SHARED_UNVERIFIED_EXISTING_STATE');
   }
   slots.set(item.id,slot);
  }
  // Test-only transport remains outside serializable production configuration.
  // A real Session cannot enter this path or inherit an isolated flow decision.
  function makeV2Flow(slot,options){
   const id=slot.item.id;
   const controlled=Boolean(options.continuation)||options.committed?.decision?.mode==='real';
   if(!controlled&&(!id.startsWith('SYNTHETIC_')||typeof config.isolatedV2Transport!=='function'))
    fail('V2_REAL_AUTHORITY_NOT_CONNECTED');
   const raw=controlled?shadowPersonalFlowBudget(slot.dir).load():null;
   if(controlled&&(!raw||raw.version!==1||raw.checksum!==hash(raw.state)))fail('V2_PRIOR_BUDGET_UNVERIFIED');
   const checkAuthority=()=>{
    slot.admission.assertSession(id);slot.admission.assert();if(slot.admission.fresh)fail('V2_ACTIVE_R6_REQUIRED');
    if(controlled&&hash(shadowPersonalFlowBudget(slot.dir).load())!==hash(raw))fail('V2_PRIOR_BUDGET_CHANGED');
   };
   return createV2PersonalFlowRuntime({
    ctx:{llm:ctx.llm,sessions:ctx.sessions,get:name=>name==='fishMemoryV1Shared'?{verifiedSummarySourceFor:sessionId=>{
     if(sessionId!==id)return null;
     slot.admission.assert();
     return {sessionId:id,index:slot.index,runtime:{control:{status:{enabled:true}}}};
    }}:ctx.get(name)},
    Llm,sessionId:id,stateDir:slot.dir,index:slot.index,environmentId:ctx.get('profileContext').dir,
    currentRouteHash,controlledEnrollment:slot.admission.stamp,
    assertAuthority:checkAuthority,
    mockTransport:controlled?undefined:config.isolatedV2Transport,
    trust:config.desktopResumeTrust,previousBudget:raw?.state,
    legacyFlow:slot.generation.load()?.personalFlow,seedSupply:slot.supply,existingDaybookAdoption:slot.existingDaybookAdoption,
    completedOverviewAdoption:config.completedOverviewAdoption,...options,
   });
  }
  function makeV2Rollback(slot,options){
   const id=slot.item.id;
   const controlled=Boolean(options.rollback)||options.committed?.decision?.scope==='v2-controlled-rollback-v1';
   const assertAuthority=()=>{slot.admission.assertSession(id);slot.admission.assert();if(slot.admission.fresh)fail('V2_ACTIVE_R6_REQUIRED');};
   if(!controlled&&(!id.startsWith('SYNTHETIC_')||typeof config.isolatedV2Transport!=='function'))
    fail('V2_ROLLBACK_REAL_AUTHORITY_NOT_CONNECTED');
   if(options.rollback){
    options={...options,permit:issueControlledV2Rollback({...options.rollback,
     committed:options.priorFlow,controlledEnrollment:slot.admission.stamp,sessionId:id,
     environmentId:ctx.get('profileContext').dir,trust:config.desktopResumeTrust,assertAuthority})};
   }
   return createV2RollbackRuntime({
    ctx:{llm:ctx.llm,sessions:ctx.sessions,get:name=>name==='fishMemoryV1Shared'?{verifiedSummarySourceFor:sessionId=>{
     if(sessionId!==id)return null;assertAuthority();return {sessionId:id,index:slot.index,runtime:{control:{status:{enabled:true}}}};
    }}:ctx.get(name)},Llm,sessionId:id,stateDir:slot.dir,index:slot.index,environmentId:ctx.get('profileContext').dir,
    currentRouteHash,controlledEnrollment:slot.admission.stamp,
    assertAuthority,trust:config.desktopResumeTrust,
    mockTransport:controlled?undefined:config.isolatedV2Transport,seedSupply:slot.supply,planningMeter:meter,...options,
   });
  }
  const permission=id=>{
    const slot=slots.get(id),a=slot?.admission;
    if(!a?.stamp)return null;
    a.assert();
    return {sessionId:id,active:!a.fresh,stamp:a.stamp,proofId:hash(a.stamp),...a.fresh?{pendingAdmission:a}:{}};
  };
  function snapshot(id){
    const slot=slots.get(id);
    if(!slot)return null;
    const live=ctx.sessions.get(id),events=live?.snapshotEvents()??slot.events;
    const sourceProof=slot.sourceProof.observe(live,events);
    const lastEnd=events.findLast(e=>e.type==='turn/end')?.seq??-1,extra=lastEnd>=slot.index.coverage().events?events.slice(slot.index.coverage().events,lastEnd+1):[];
    if(extra.length)slot.index.appendVerified({events:extra,sourceId:'shared-live-tail:'+id+':'+lastEnd,sourceSha256:hash(extra)});
    return {sessionId:id,header:slot.header,index:slot.index,verified:true,events,...sourceProof};
  }
  function validateComposition(id){
    const agent=ctx.agents.get(id),slot=slots.get(id),registry=ctx.get('agentPresets');
    slot?.flow?.assertSourceEvidence();
    if(agent?.session?.id!==id||registry.composedPreset(agent.ctx)!==slot.item.preset)
      fail('V1_SHARED_SESSION_COMPOSITION_UNVERIFIED');
    const service=registry.serviceFor(agent,'compaction'),pruner=registry.serviceFor(agent,'toolResultPruner');
    if(!service?.v1AllSessions||!pruner?.v1AllSessions||pruner.protectsSession?.(id)!==true||
       typeof service.v1ProtectionIdentity!=='string'||typeof service.assertProtected!=='function')
      fail('V1_SHARED_PROTECTION_SERVICE_NOT_READY');
    // A mounted-looking service is not an authorization proof. Exercise its
    // real per-session guard in the current Preset before each model send.
    if(service.assertProtected(id)!==service.v1ProtectionIdentity)
      fail('V1_SHARED_PROTECTION_AUTHORITY_NOT_BOUND');
    return service.v1ProtectionIdentity;
  }
  // Official AgentLoop executes this before request/header and before it
  // derives and deep-freezes messages from the Session Surface. No requests
  // are rewritten in the LLM waterfall, and no original event is removed.
  ctx.on('agent/pre-step',async(payload,next)=>{
    const agent=payload?.agent,id=agent?.session?.id;
    if(!slots.has(id))return next();
    // The stream guard may disable itself after a post-response receipt failure.
    // Never run a paid summary or append any Surface replacement while it is
    // disabled; otherwise the NEXT send fails after history was already edited.
    if(native?.guard?.control?.status?.enabled!==true)
      fail('V1_NATIVE_PRESTEP_GUARD_INACTIVE_BEFORE_MUTATION');
    const permit=permission(id);if(!permit?.stamp)fail('V1_NATIVE_PRESTEP_SIGNED_AUTHORITY_REQUIRED');
    validateComposition(id);
    const slot=slots.get(id),live=ctx.sessions.get(id);
    if(!live||live!==agent.session)fail('V1_NATIVE_PRESTEP_SESSION_IDENTITY_CHANGED');
    const source=snapshot(id),events=source.events,ended=events.filter(e=>e.type==='turn/end');
    const messages=live.deriveMessages();
    // Fail before any history-summary model call or persistent surface edit.
    // A prior native compaction may already have hidden a part of the 200-turn
    // original band. R4 incorrectly treated that partial view as protected.
    assertNativeProtectedSurface(events,live.surface.nodes,{visibleMessages:messages});
    // With 200 complete turns, no earlier turn lies outside the protected band.
    // Do not require a digest for an empty historical prefix.
    if(completedNativeExchangeCount(events)<=200)return next();
    // Old-history continuity is a required part of V1, never an optional
    // silent fallback to a placeholder when the current session has >200 turns.
    if(slot.item.reviewedHistory!==true)fail('V05_NATIVE_OLD_HISTORY_APPROVAL_REQUIRED');
    const record=slot.generation.load();
    // Already committed generations retain their frozen base until pressure.
    // A model/provider change is still checked later by the strict request
    // guard and may require a new generation, but never changes routing here.
    if(record?.active&&!slot.oneTimeRevision){
      const current=live.requestHeader()?.config??{provider,model:'deepseek-flash'};
      // The ACTIVE early-pressure check measures the same historical images and
      // file references as the final native request. Resolve the optional DSH
      // image-pricing seam here too; omitting it blocked ordinary text followups
      // whenever retained earlier messages contained images.
      const imagePricing=ctx.llm.imageRequestPricing?.(provider,'deepseek-flash');
      const request={...current,provider,model:'deepseek-flash',sessionId:id,messages,tools:live.requestHeader()?.tools??[]};
      const estimate=routingMeter(request,imagePricing);
      if(!Number.isSafeInteger(estimate)||estimate<0)fail('V1_NATIVE_PRESTEP_METER_INVALID');
      if(estimate<727040&&warningTokensFor(request,estimate)<675904)return next();
    }
    planNativeLoggedWindow(events,live.surface.nodes,{
      firstOrdinal:latestV2SafeCut(events),visibleMessages:messages,
      markerForSegment:()=>Llm.createUserMessage({source:{kind:'v1-history-preflight'},content:[{type:'text',text:'Read-only window preflight'}]})
    });
    const generation=(record?.recipe?.generation??0)+1;
    const v2=slot.flow?.isIsolatedV2===true;
    let firstOrdinal=v2?latestV2SafeCut(events):ended.length-200,digest=null;
    const supply=slot.flow?slot.flow.snapshot().approvedSupply:slot.supply;
    let row=supply?.rows?.find(x=>x.selector?.generation===generation);
    if(slot.item.reviewedHistory){
      if(!row&&slot.flow){
        const prior=ended[firstOrdinal-1];
        if(!prior)fail('V05_NATIVE_LOGGED_SCOPE_NOT_READY');
        const scope={sessionId:id,generation,completed:ended.length,firstOrdinal,
          processedThroughOrdinal:firstOrdinal-1,
          sourcePrefix:{endSeq:prior.seq,hash:source.index.checkpointAt(prior.seq).digest}};
        try{await slot.flow.ensure(scope,{events,signal:payload.signal});}
        catch(error){
         // No Surface edits have happened. Leave the current frozen window
         // in place and let the original dispatch gate measure the full request.
         if(v2&&record?.active&&error.code==='V2_FORMAT_RETRY_REQUIRED')return next();
         throw error;
        }
        row=slot.flow.snapshot().approvedSupply.rows.find(x=>x.selector?.generation===generation);
      }
      if(!row||row.selector?.sessionHash!==v1SessionHash(id)||
         row.selector.processedThroughOrdinal!==row.digest?.processedThroughOrdinal)
        fail('V05_NATIVE_LOGGED_APPROVED_DIGEST_REQUIRED');
      firstOrdinal=row.digest.processedThroughOrdinal+1;
      digest=row.digest;
    }
    // Preserve the already authenticated and persisted floor after an
    // interrupted PENDING attempt. Neither reset nor generate a second model
    // reply; R6 must still pass the same explicit signed resume protocol.
    const approvedDigestMessage=digest?toHistoryMessage(digest):null;
    const basePlan=planNativeLoggedWindow(events,live.surface.nodes,{
      firstOrdinal,visibleMessages:messages,approvedDigestMessage,
      markerForSegment(i,_segment,_total,{approvedDigestPresent}={}){
        if(i===0&&approvedDigestMessage&&!approvedDigestPresent)return approvedDigestMessage;
        return Llm.createUserMessage({source:{kind:'v1-history-floor',form:'notice',
          summary:'较早的历史保留在原始会话日志中，当前模型窗口仍保留受保护原话'},
          content:[{type:'text',text:i===(approvedDigestMessage&&!approvedDigestPresent?1:0)
           ?'【V1历史窗口边界｜不是用户发言】较早的原文仍在原会话日志中，本窗口保留近期原话与可保存的reasoning；可通过历史检索自主回看。'
           :'【同一原始历史归档】'}]});
      }});
    let prepared=retireSupersededRuntimeSnapshots(events,messages,basePlan,()=>Llm.createUserMessage({
      source:{kind:'v2-superseded-runtime-context',form:'notice'},
      content:[{type:'text',text:'[Earlier runtime snapshot superseded.]'}]
    }));
    // The long-generation controller needs every unsummarized source selected
    // by the approved S2.3 cut, which can extend beyond the 200-turn minimum.
    // Verify that its requested native messages will truly exist after this
    // planned Surface change, before the first irreversible Session.append.
    preflightNativeGenerationSource(events,live.surface.nodes,prepared,{
      retainedDialogueTurns:ended.length-firstOrdinal,visibleMessages:messages,
      expectedDigest:approvedDigestMessage,
    });
    if(slot.flow?.isV1ReturnRuntime===true&&digest?.schemaVersion===1){
      prepared=planV1ReturnToolContext({events,visibleMessages:messages,plan:prepared,
        tools:live.requestHeader()?.tools??[],toolHistory:live.toolHistory(),
        mode:record?.committed?.toolsProof?.projectionMode??null,projectToolUpdates:Llm.projectToolUpdates,
        createMarker:proof=>Llm.createUserMessage({source:{kind:'v2-v1-return-tool-context',form:'notice',handoff:proof},
          content:[{type:'text',text:'【工具上下文交接记录｜非用户发言】当前工具由原生工具声明提供；被SDK折叠的注册快照完整保留在原始日志中。'}]})});
    }
    if(prepared.operations.length){
      const oldIds=new Map(messages.map(m=>[m.id,m]));
      await commitNativeLoggedWindow(live,prepared,{
        flush:()=>ctx.sessions.flush(live),
        validateAfter(){
          const after=live.deriveMessages(),ids=new Map(after.map(m=>[m.id,m]));
          // Re-check ALL protected originals, including any that vanished
          // from the surface. Merely iterating surviving nodes misses losses.
          // The original canonical prefix remains immutable. Validate those
          // original events against the post-replacement native projection;
          // no new deprecated Session.snapshotEvents() call is introduced.
          assertNativeProtectedSurface(events,live.surface.nodes,{visibleMessages:after});
          assertV1ReturnToolContext(live,prepared.v1ReturnToolContext,Llm.projectToolUpdates);
          // Every source message inside the protected band remains byte-exact.
          for(const seq of live.surface.nodes){
            const e=events[seq];if(!e||seq<prepared.floorSeq)continue;
            const m=e.type==='user/message'?e.data:e.data?.message;
            if(m&&oldIds.has(m.id)&&hash(oldIds.get(m.id))!==hash(ids.get(m.id)))
              fail('V1_NATIVE_PRESTEP_PROTECTED_ORIGINAL_CHANGED');
          }
        },
      });
    }
    return next();
  },{global:true,prepend:true});
  ctx.on('llm/stream',(request,next)=>{
    // An independently installed tool/plugin may use the same Session id for
    // an auxiliary LLM request. Only DSH's marked AgentLoop request belongs to
    // V1's context/summary scope; never police the plugin's own route.
    if(Llm.isAgentLoopRequest?.(request)!==true)return next();
    if(slots.has(request.sessionId)&&(request.provider!==provider||request.model!=='deepseek-flash'))
      fail('V1_SHARED_TARGET_ROUTE_MISMATCH');
    return next();
  });
  // Never take ownership of the already-installed DeepSeek account plugin.
  // Account options remain under the native account plugin's own settings.
  native=installScopedNativeStream(ctx,{provider,isManagedSession:id=>slots.has(id),
    isNativeAgentRequest:Llm.isAgentLoopRequest,
    observeRequest:request=>meterAlignment.dispatched(request),
    observeStreamSettled:(request,result)=>meterAlignment.streamSettled(request,result),
    validateLogRequest(request){
      // Only the immutable request assembled by the native AgentLoop may
      // carry a protected Session identity into provider dispatch.
      if(Llm.isAgentLoopRequest?.(request)!==true)
        fail('V1_FINAL_REQUEST_NOT_FROM_NATIVE_AGENT_LOOP');
      const session=ctx.sessions.get(request.sessionId);
      if(!session||session.id!==request.sessionId||
         !isDeepStrictEqual(session.deriveMessages(),request.messages))
        fail('V1_FINAL_REQUEST_NOT_NATIVE_LOG_RECONSTRUCTABLE');
    },
    createVerified:delegate=>createSharedVerifiedGeneration(delegate,{
      Session,appendPluginRecord,projectToolUpdates:Llm.projectToolUpdates,snapshot,authorizeSession:permission,isManagedSession:id=>slots.has(id),
      oneTimeRevisionFor:id=>slots.get(id).oneTimeRevision,
      loadReceipt:id=>slots.get(id).generation.load(),saveReceipt:(id,value)=>{const slot=slots.get(id);slot.generation.save(value);if(value.oneTimeRevision)slot.oneTimeRevision=null;},
      measure:(q,bound)=>routingMeter(q,bound.imagePricing),warningTokensFor,
      measureLegacy:(q,bound)=>meter.measureLegacy(q,{imagePricing:bound.imagePricing,fileText:ref=>ctx.llm.fileRequestText(ref)}).totalTokens,
      modelCapacity:(r,bound)=>{
        const contextWindow=bound.model?.context?.contextWindow,reservedOutput=Math.max(256000,r.maxTokens??0),headroomTokens=65536;
        if(!Number.isSafeInteger(contextWindow)||contextWindow<=reservedOutput+headroomTokens)return null;
        return {version:1,contextWindow,reservedOutput,headroomTokens,threshold:Math.min(727040,contextWindow-reservedOutput-headroomTokens),
          model:{provider:r.provider,id:r.model}};
      },
      requiresReviewedHistory:id=>slots.get(id)?.item.reviewedHistory??false,
      readReviewedRows:id=>(slots.get(id)?.flow?slots.get(id).flow.snapshot().approvedSupply?.rows:slots.get(id)?.supply?.rows)??[],
      verifyApproval:()=>null,
      approvedDigestFor:(id,scope)=>{const s=slots.get(id);return s?.flow?s.flow.peek(scope):s?.approved?.(scope)??null;},
      approvedSupplyFor:id=>{const s=slots.get(id);return s?.flow?s.flow.snapshot().approvedSupply:s?.supply;},
      personalFlowFor:id=>{const s=slots.get(id);return s?.flow?s.flow.snapshot().personalFlow:null;},
      ensureHistoryDigest:async(id,scope,options)=>{
       const s=slots.get(id);
       if(!s?.flow)fail('V05_UNIFIED_DELIVERY_REQUIRES_REVIEWED_DIGEST');
       // A frozen AgentLoop request cannot receive a newly installed Surface.
       // V2 work and retries belong to pre-step; do not charge or alter state
       // while handling a late capacity rejection of the previous window.
       if(s.flow.isIsolatedV2===true)
        fail(s.flow.pendingFormatRetry()?'V2_OLD_WINDOW_CANNOT_SEND_RETRY_REQUIRED':'V2_NATIVE_PRESTEP_REQUIRED');
       await s.flow.ensure(scope,options);s.supply=s.flow.snapshot().approvedSupply;
      },
      validateComposition,liveSessionFor:id=>ctx.sessions.get(id),
      flush:async id=>{if(!slots.has(id))fail('V1_SHARED_FLUSH_SESSION_OUTSIDE_SCOPE');const live=ctx.sessions.get(id);if(!live||live.id!==id)fail('V1_SHARED_FLUSH_SESSION_NOT_LIVE');if(await ctx.sessions.flush(live)!==true)fail('V1_SHARED_FLUSH_NOT_PERSISTED');},
    })});
  // Session event producers are agent-scoped. Global here means only that
  // we can observe the native completion for our explicit target ids; it
  // never writes to or controls any other Session.
  ctx.on('session/event',(session,event)=>{
    if(slots.has(session?.id)){meterAlignment.event(session,event);native?.guard?.afterNativeEvent?.(session,event);}
  },{global:true});
  ctx.effect(()=>()=>{for(const s of slots.values())s.flow?.close();native.dispose();});
  const host=Object.freeze({
    meterAlignmentStatus(id){
      if(!slots.has(id))return null;
      const session=ctx.sessions.get(id);
      let uiContextTokens=null;
      try{
        const pressure=session&&ctx.get('sessionProjections')?.snapshot(session,['contextPressure'])
          ?.values?.contextPressure;
        const tokens=pressure?.projectedTokens??pressure?.pressureTokens;
        if(Number.isSafeInteger(tokens)&&tokens>=0)uiContextTokens=tokens;
      }catch{}
      return {...meterAlignment.status(id),uiContextTokens,lastWarningMeasurement:slots.get(id).lastWarningMeasurement??null};
    },
    isAuthorized:id=>Boolean(permission(id)),
    // Publish only a session/route-bound proof from a live R6 capability or
    // validated ACTIVE state. A persisted PENDING file does not authorize.
    authorizationForPreset(id){
      if(ctx.get('fishMemoryV1Shared')!==host)return null;
      const slot=slots.get(id),authorized=slot&&permission(id);
      if(!authorized)return null;
      return Object.freeze({sessionId:id,presetId:slot.item.preset,provider,
        model:'deepseek-flash',proofId:authorized.proofId,
        phase:authorized.active?'ACTIVE':'PENDING'});
    },
    phase:id=>slots.get(id)?.enrollment.load()?.phase??null,
    isolatedV2FormatRetryStatus(id){
     const slot=slots.get(id);
     if(!permission(id)?.active||slot.flow?.isIsolatedV2!==true)return null;
     return slot.flow.pendingFormatRetry();
    },
    confirmIsolatedV2FormatRetry(id,receipt){
     const slot=slots.get(id);
     if(!slot||!permission(id)?.active||slot.flow?.isIsolatedV2!==true)fail('V2_ACTIVE_ISOLATED_FLOW_REQUIRED');
     slot.flow.armFormatRetry(receipt);
    },
    confirmIsolatedV2Rollback(id,permit){
     const slot=slots.get(id);
     if(!slot||!permission(id)?.active||!slot.flow)fail('V2_ACTIVE_R6_REQUIRED');
     const prior=slot.flow.snapshot();
     if(prior.personalFlow.kind!=='v2-persisted-personal-flow-v1')fail('V2_ROLLBACK_SOURCE_FLOW_REQUIRED');
     const next=makeV2Rollback(slot,{permit,priorFlow:prior.personalFlow,seedSupply:prior.approvedSupply});
     slot.flow.close();slot.flow=next;slot.supply=next.snapshot().approvedSupply;
     return 'ISOLATED_V2_STOPPED_LEGACY_CONTINUATION_READY';
    },
    confirmIsolatedV2Flow(id,permit){
     const slot=slots.get(id);
     if(!slot||!permission(id)?.active)fail('V2_ACTIVE_R6_REQUIRED');
     const next=makeV2Flow(slot,{permit});
     slot.flow?.close();slot.flow=next;slot.supply=next.snapshot().approvedSupply;
     return 'ISOLATED_FLOW_READY';
    },
    confirm(id,{permit,jointCapability,personalFlowPermit}={}){
      const slot=slots.get(id);
      if(!slot||slot.admission||!permit)fail('V1_SHARED_CONTROLLED_SESSION_AUTHORITY_REQUIRED');
      if(slot.item.reviewedHistory!==Boolean(jointCapability))fail('V1_SHARED_SUMMARY_ADOPTION_REQUIRED');
      if(personalFlowPermit&&!jointCapability)fail('V05_PERSONAL_FLOW_INITIAL_ADOPTION_REQUIRED');
      const approved=jointCapability?consumeControlledV05Adoption({r6Permit:permit,jointCapability}):null;
      const personalDecision=personalFlowPermit?consumeControlledPersonalFlow(personalFlowPermit,permit):null;
      const a=admissionForEnrollment({...slot.fields,permit,prior:slot.generation.load()});
      if(!a.fresh||!a.stamp)fail('V1_SHARED_PENDING_AUTHORITY_REQUIRED');
      slot.approved=approved;
      slot.supply=approved?.approvedSupplySnapshot();
      if(personalDecision){
        slot.flow=createPersonalFlowRuntime({ctx,Llm,sessionId:id,decision:personalDecision,committed:null,stateDir:slot.dir,index:slot.index,planningMeter:meter,seedSupply:slot.supply,currentRouteHash,controlledEnrollment:a.stamp});
      }
      slot.admission=a;
      return 'PENDING';
    },
  });
  consumeDesktopPendingResume({envelopeFile:process.env.V1_STARTUP_OPERATOR_ENVELOPE,
    trust:config.desktopResumeTrust,slots,host,profileDir:ctx.get('profileContext').dir,routeHash:currentRouteHash()});
  // V1-only scoped identity bridge; a sibling preset cannot borrow another
  // owner or another Session's authorization if Cordis visibility differs.
  const revoke=publishV1Owner(ctx,host,slots.keys());
  try{
    ctx.effect(()=>()=>revoke());
    ctx.provide('fishMemoryV1Shared',host);
  }catch(error){revoke();throw error;}
 }catch(error){
  for(const s of slots.values())s.flow?.close();
  native?.dispose();
  throw error;
 }
}



