// Draft preparation only. Never creates an old human-review approval or writes Session.
import fs from 'node:fs';import crypto from 'node:crypto';
import {makeFrozenDigest,digestTextHash,v1SessionHash} from './v05-frozen-digest.mjs';
import {extractNativeDialogue,nativeDialoguePolicyHash} from './native-dialogue-source.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
import {makeSourceMap,verifySourceMap,makeSourceEvidence,aliasPolicyHash} from './source-alias.mjs';
const hash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
const fail=c=>{throw Object.assign(new Error(c),{code:c});};
export const originalPromptSha256='4dc5a210d80077c7c383390cc833de9ade0a280e1c5d916725962a207f7fc439';
if(hash(fs.readFileSync(new URL('../assets/flash-policy/V8.1.txt',import.meta.url)).toString('utf8'))!==originalPromptSha256)fail('FLASH_ORIGINAL_V81_CHANGED');
export const promptSha256='006f088f49da1ce95dafc91ec1d5a92f45e6faff1a2be66fececae318c63c743';
const promptBytes=fs.readFileSync(new URL('../assets/flash-policy/V8.1-S2.3.txt',import.meta.url));
if(crypto.createHash('sha256').update(promptBytes).digest('hex')!==promptSha256)fail('FLASH_V81_PROMPT_CHANGED');
const prompt=promptBytes.toString('utf8'),placeholder='（粘贴本次真实历史原话及其来源编号）';
if(prompt.split(placeholder).length!==2)fail('FLASH_V81_PLACEHOLDER_INVALID');
export const policyHash=hash({nativeDialoguePolicyHash,originalPromptSha256,promptSha256,aliasPolicyHash,bridgeImplementation:hash(fs.readFileSync(new URL(import.meta.url),'utf8')),strategy:'A1-full-native-dialogue',productionTarget:5000,maximum:6000});
const usedGrants=new WeakSet();let meter;
// Supported source entry: reuse the mounted V1's verified native index. Do
// not treat externally supplied text+SHA as proof of a native conversation.
export function prepareFromV1(ctx,{sessionId,generation,firstOrdinal,targetTokens=5000}={}){
 const host=ctx.get('fishMemoryV1');
 if(!host||host.sessionId!==sessionId||!host.runtime?.control?.status.enabled||typeof host.index?.canonicalPrefix!=='function')fail('FLASH_DRAFT_VERIFIED_V1_SOURCE_REQUIRED');
 const events=host.index.canonicalPrefix(),ends=events.filter(e=>e.type==='turn/end');
 if(!Number.isSafeInteger(firstOrdinal)||firstOrdinal<1||firstOrdinal>ends.length-200)fail('FLASH_DRAFT_PROTECTED_SOURCE_BOUNDARY');
 const endSeq=ends[firstOrdinal-1].seq,{sources,audit}=extractNativeDialogue(events,{firstOrdinal});
 const job=prepareDraft({sessionId,generation,firstOrdinal,sourcePrefix:{endSeq,hash:host.index.checkpointAt(endSeq).digest},sources,targetTokens});
 return {...job,sourceAudit:audit};
}
export function prepareDraft({sessionId,generation,firstOrdinal,sourcePrefix,sources,targetTokens=5000}){
 if(!sessionId||!Number.isSafeInteger(generation)||generation<1||!Number.isSafeInteger(firstOrdinal)||firstOrdinal<1||targetTokens!==5000||!Array.isArray(sources)||!sources.length)fail('FLASH_DRAFT_SCOPE_REQUIRED');
 if(!sourcePrefix||!Number.isSafeInteger(sourcePrefix.endSeq)||!/^[a-f0-9]{64}$/.test(sourcePrefix.hash))fail('FLASH_DRAFT_NATIVE_PREFIX_REQUIRED');
 const ids=new Set();let last=-1;for(const s of sources){if(!/^e\d+b\d+$/.test(s.id)||ids.has(s.id)||!['user','assistant'].includes(s.role)||typeof s.text!=='string'||hash(s.text)!==s.textSha256||!Number.isSafeInteger(s.ordinal)||s.ordinal<last||s.ordinal>=firstOrdinal||!Number.isSafeInteger(s.eventSeq)||s.eventSeq>sourcePrefix.endSeq)fail('FLASH_DRAFT_SOURCE_CONFLICT');ids.add(s.id);last=s.ordinal;}
 const scope={sessionId,generation,firstOrdinal,sourcePrefix},aliasMap=makeSourceMap(scope,sources);
 const material=sources.map(({role,text,ordinal},i)=>`[${aliasMap.entries[i].alias}] ${role==='user'?'用户':'鱼鱼'}｜完整回合序数${ordinal+1}\n${text}`).join('\n\n');
 const rendered=prompt.replace(placeholder,()=>material);
 // Keep the established public two-message transport; no old instructions
 // remain in system. Only the approved placeholder is substituted.
 const request={model:'deepseek-flash',messages:[{role:'system',content:''},{role:'user',content:rendered}]};
 return {request,scope,aliasMap,sourceMapHash:aliasMap.mapHash,sources:structuredClone(sources),policyHash,promptSha256,requestHash:hash(request),sourceRowsHash:hash(sources),targetTokens,authority:'DRAFT_ONLY_NOT_HUMAN_REVIEW'};
}
export async function generateDraft(job,{grant,callFlash,measureRequest,sourceEvidenceStore}={}){
 if(job.promptSha256!==promptSha256||job.targetTokens!==5000||job.policyHash!==policyHash||job.requestHash!==hash(job.request)||job.sourceRowsHash!==hash(job.sources))fail('FLASH_DRAFT_JOB_CHANGED');
 verifySourceMap(job.aliasMap,job.scope,job.sources);if(job.sourceMapHash!==job.aliasMap.mapHash)fail('SOURCE_ALIAS_JOB_MAP_CHANGED');
 if(prepareDraft({...job.scope,sources:job.sources,targetTokens:5000}).requestHash!==job.requestHash)fail('FLASH_V81_EXACT_PROMPT_REQUIRED');
 if(grant?.scope!=='v05-personal-flash-draft-only'||grant.policyHash!==policyHash||grant.requestHash!==job.requestHash||grant.sourceRowsHash!==job.sourceRowsHash||grant.sourceMapHash!==job.sourceMapHash||grant.maxCalls!==1||typeof callFlash!=='function'||typeof measureRequest!=='function')fail('FLASH_DRAFT_EXPLICIT_FLOW_GRANT_REQUIRED');
 if(usedGrants.has(grant))fail('FLASH_DRAFT_GRANT_REPLAY');usedGrants.add(grant);
 const quote=await measureRequest(job.request);if(quote?.allowed!==true||quote.serviceMeasured===true)fail('FLASH_DRAFT_CAPACITY_NOT_VERIFIED');
 if(typeof sourceEvidenceStore?.begin!=='function')fail('SOURCE_ALIAS_DURABLE_EVIDENCE_REQUIRED');
 const attempt=sourceEvidenceStore.begin(job);
 try{
  const rawText=await callFlash(job.request);attempt.generated(rawText);
  const evidence=makeSourceEvidence(job,rawText),text=evidence.resolvedText;
  if(!text.trimStart().startsWith('以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。'))fail('FLASH_V81_OUTPUT_IDENTITY_REQUIRED');
  const visibleText='【旧史摘要候选｜后期整理，非原话、非当前直接记忆】\n'+text;
  meter??=createModelTokenMeter();const outputLocalTokens=meter.count(visibleText);if(outputLocalTokens>6000||visibleText.length>20000)fail('FLASH_DRAFT_OUTPUT_REQUIRES_REFINEMENT_NOT_TRUNCATION');
  attempt.accepted(evidence);
  const digest=makeFrozenDigest({sessionHash:v1SessionHash(job.scope.sessionId),sourcePrefix:job.scope.sourcePrefix,processedThroughOrdinal:job.scope.firstOrdinal-1,visibleText,visibleTextSha256:digestTextHash(visibleText),evidenceManifestSha256:evidence.evidenceHash,reviewProofSha256:hash('DRAFT_NOT_A_FACT_REVIEW')});
  return {kind:'V05_FLASH_DRAFT_NOT_ADOPTABLE',digest,selector:{sessionHash:digest.sessionHash,generation:job.scope.generation,processedThroughOrdinal:digest.processedThroughOrdinal,sourcePrefixHash:digest.sourcePrefix.hash},review:null,policyHash,requestHash:job.requestHash,outputLocalTokens,referenceCount:evidence.nativeReferences.length,sourceMapHash:job.sourceMapHash,sourceEvidenceHash:evidence.evidenceHash};
 }catch(e){attempt.rejected(e.code);throw e;}

}

// Reuses an already authorized DSH public LLM service. No credential lookup,
// native Session creation/append or automatic route fallback. Not auto-started.
export function publicFlashTransport(ctx,Llm,{provider,jobId,maxOutputTokens,signal,onUsage,onPrepared}={}){
 if(provider!=='deepseek-account'||!/^v05-draft-job:[a-f0-9]{64}$/.test(jobId??'')||!Number.isSafeInteger(maxOutputTokens)||maxOutputTokens<1||ctx.sessions?.get(jobId))fail('FLASH_DRAFT_ROUTE_SCOPE_REQUIRED');
 let used=false;
 return async request=>{
  if(used)fail('FLASH_DRAFT_TRANSPORT_REPLAY');used=true;if(request.model!=='deepseek-flash')fail('FLASH_DRAFT_MODEL_CHANGED');
  const body=request.messages[1].content,messages=[Llm.createSystemMessage(request.messages[0].content),Llm.createUserMessage({source:{kind:'v05-draft-source',form:'snapshot',sections:[{name:'raw-history',text:body}]},content:[{type:'text',text:body}]})];
  const call=await ctx.llm.prepareCall({provider,model:'deepseek-flash',maxTokens:maxOutputTokens},signal);onPrepared?.({context:call.context,config:call.config,retryPolicy:call.retryPolicy});let text='',finished=false;
  for await(const chunk of call.stream({...call.config,sessionId:jobId,messages,tools:[],signal})){
   if(chunk.type==='text-delta')text+=chunk.text;
   if(chunk.type==='usage')onUsage?.(structuredClone(chunk.usage));
   if(chunk.type==='finish'){if(chunk.reason?.kind!=='stop')fail('FLASH_DRAFT_INCOMPLETE');finished=true;}
  }
  if(!finished||!text.trim())fail('FLASH_DRAFT_INCOMPLETE');return text;
 };
}
