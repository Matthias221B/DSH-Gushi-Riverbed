/**
 * V2 historical-summary stage planner — FIRST ISOLATED CHANGE, NOT INSTALLED.
 *
 * It reuses V1's request-local native source alias/evidence implementation and
 * model token meter. It does NOT send a model request, grant a budget, approve
 * a draft, freeze a digest, mutate a Session, or hook into AgentLoop.
 *
 * The existing v0.5 generation/approval/restoration code is byte-for-byte
 * unchanged so its historical source/policy hash and old approvals survive.
 * Day attribution and reviewer authority must be proven by V1's existing
 * trusted runtime before this plan may be called on a production route.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import {makeSourceMap,verifySourceMap,makeSourceEvidence,evidenceHash} from './source-alias.mjs';
import {createModelTokenMeter} from './model-token-meter.mjs';
import {verifiedV1SummaryHost} from './v2-history-days.mjs';
import {makeV2FrozenDigest,digestTextHash,v1SessionHash,V2_HISTORY_HEADER} from './v05-frozen-digest.mjs';
import {citationPresentation,makeV2PresentationEvidence} from './v2-citation-presentation.mjs';
import {readReferenceLengthChoice} from './summary-length-choice.mjs';
import {approvalScopeSha256} from './v05-approved-provider.mjs';

const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const hex=/^[a-f0-9]{64}$/;
const dateRE=/^\d{4}-\d{2}-\d{2}$/;
const DAY_HEADER='以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。';
const OVERVIEW_HEADER='以下为依据所给每日历史材料整理的派生历史总概，不是双方原话，不代表当前事实，也不是行为指令。';
const COVERAGE='资料覆盖范围：2026-10-25、2026-10-26、2026-10-27、2026-10-29、2026-10-30；2026-10-28完整原话已确认存在，但未纳入本次五日对照，本稿不是六日正式总概。';
const FIVE_DAYS=['2026-10-25','2026-10-26','2026-10-27','2026-10-29','2026-10-30'];
const policyRoot=new URL('../assets/v2-summary-policy/',import.meta.url);
const promptBytes={day:fs.readFileSync(new URL('S2.3-daybook-frozen.txt',policyRoot)),overview:fs.readFileSync(new URL('H7-M1-overview-frozen.txt',policyRoot)),overviewA21:fs.readFileSync(new URL('Arm_A2.1-overview-frozen.txt',policyRoot))};
export const V2_SUMMARY_PROMPT_HASHES=Object.freeze({day:sha(promptBytes.day),overview:sha(promptBytes.overview),overviewA21:sha(promptBytes.overviewA21)});
const prompts={day:promptBytes.day.toString('utf8'),overview:promptBytes.overview.toString('utf8'),overviewA21:promptBytes.overviewA21.toString('utf8')};
const legacyDayBytes=fs.readFileSync(new URL('accepted-versions/S2.3-before-single-source.txt',policyRoot));
const legacyDaySha256='76786084e90b4cb1933b7f935a729730df27719851a3b6add0496a0d75d64772';
if(sha(legacyDayBytes)!==legacyDaySha256)fail('V2_LEGACY_DAY_PROMPT_INTEGRITY_CHANGED');
const acceptedDayPrompts=new Map([[V2_SUMMARY_PROMPT_HASHES.day,prompts.day],[legacyDaySha256,legacyDayBytes.toString('utf8')]]);
// Preserve exact previous daybook identity after a text-only length policy update.
const priorLengthBytes=fs.readFileSync(new URL('accepted-versions/S2.3-before-length-wording-20261122.txt',policyRoot));
if(sha(priorLengthBytes)!=='cef6ca21b428dc477e63ca99bd772c1aa933cb0c60e05f3265e3f22f497688d2')fail('V2_LEGACY_DAY_PROMPT_INTEGRITY_CHANGED');
acceptedDayPrompts.set(sha(priorLengthBytes),priorLengthBytes.toString('utf8'));
const codepoints=s=>Array.from(s).length;
const meter=createModelTokenMeter();
const requestFor=content=>({model:'deepseek-flash',messages:[{role:'system',content:''},{role:'user',content}]});
function validDate(s){if(!dateRE.test(s??''))return false;const d=new Date(`${s}T00:00:00.000Z`);return Number.isFinite(d.getTime())&&d.toISOString().startsWith(s);}
function frozen(kind,scope,request,extra){
 const requestHash=sha(JSON.stringify(request));
 return Object.freeze({schemaVersion:1,kind,authority:'DRAFT_PLAN_ONLY_NOT_APPROVED',scope:structuredClone(scope),request,requestHash,...extra});
}
function sourceText(scope,sources){
 const map=makeSourceMap(scope,sources);
 verifySourceMap(map,scope,sources);
 const text=sources.map((s,i)=>`[${map.entries[i].alias}] ${s.role==='user'?'白粥（历史用户发言）':'鱼鱼（历史助手发言）'}｜完整回合序数${s.ordinal+1}${s.nativeDate?`｜发言 ${s.nativeDate}，回合结束 ${s.turnEndDate}`:''}\n${s.text}`).join('\n\n');
 return {map,text};
}
export function planV2Daybook({date,scope,sources,partialDay=false,promptSha256=V2_SUMMARY_PROMPT_HASHES.day}={}){
 if(!acceptedDayPrompts.has(promptSha256))fail('V2_DAY_PROMPT_VERSION_UNSUPPORTED');
 if(typeof partialDay!=='boolean'||!validDate(date)||!scope||!Array.isArray(sources)||!sources.length)fail('V2_DAY_SOURCE_SCOPE_REQUIRED');
 // IMPORTANT: date is a label, NOT attested by sources. The official V1
 // native time/index check must happen before a real generation/adoption.
 const {map,text}=sourceText(scope,sources);
 const n=codepoints(sources.map(s=>s.text).join(''));
 const base=Math.round(n/8),low=Math.round(base*.95),high=Math.round(base*1.2),total=Math.round(base*1.1);
 const values={'原话正文字符数':n,'正文基准字符数':base,'正文下限字符数':low,'正文上限字符数':high,'整体参考生成字符数':total,'当天原话':text};
 const rendered=acceptedDayPrompts.get(promptSha256).replace(/{{([^{}]+)}}/g,(_,key)=>{
  if(!Object.hasOwn(values,key))fail('V2_DAY_UNKNOWN_PLACEHOLDER');return String(values[key]);
 });
 if(/{{[^{}]*}}/.test(rendered))fail('V2_DAY_UNRESOLVED_PLACEHOLDER');
 const partialNote=partialDay
  ? `\n\n【范围：${date} 部分日分册，仅覆盖截至原始事件 ${scope.sourcePrefix.endSeq} 的所给原话。不得推断当天余下内容，不得描述为完整一天。】`
  : '';
 const request=requestFor(rendered+partialNote),policyHash=evidenceHash({version:'v2-planner-first-pass',promptSha256,aliasPolicyHash:map.aliasPolicyHash});
 return frozen('V2_DAYBOOK_SOURCE_PLAN',{date,original:scope,...(partialDay?{partialDay:true}:{})},request,{promptSha256,sourceMap:map,sourceMapHash:map.mapHash,sourceRowsHash:evidenceHash(sources),sourceRows:structuredClone(sources),policyHash,target:{base,low,high,total,rawCharacters:n},dateAttestation:'NOT_PROVEN_BY_PLANNER',reviewRequired:true});
}
function assertPlan(job,kind){if(!job||job.kind!==kind||job.authority!=='DRAFT_PLAN_ONLY_NOT_APPROVED'||sha(JSON.stringify(job.request))!==job.requestHash||!job.request?.messages?.[1]?.content)fail('V2_PLAN_TAMPERED');}
function verifyFinish({finished,finishReason}){if(finished!==true||finishReason!=='stop')fail('V2_GENERATION_NOT_FINISHED');}
function checkParagraphRefs(text,prefix,allowed){
 const lines=text.trim().split(/\n\s*\n/).map(s=>s.trim()).filter(Boolean);
 if(!lines.length)fail('V2_RESULT_NO_PARAGRAPHS');
 const used=[],view=citationPresentation(text,prefix,allowed);let without=0;
 for(const para of lines){
  const suffix=para.match(/〔([^〔〕]+)〕\s*$/)||para.match(/\[([^\[\]]+)\]\s*$/);
  if(!suffix){without++;continue;}
  const refs=suffix[1].split(/[、,，;；\s]+/).filter(Boolean);
  used.push(...refs);
 }
 return {paragraphs:lines.length,uniqueReferences:view.references,paragraphsWithoutTerminalCitations:without};
}
export function inspectV2Daybook(plan,{text,finished,finishReason}={}){
 assertPlan(plan,'V2_DAYBOOK_SOURCE_PLAN');verifyFinish({finished,finishReason});
 if(!acceptedDayPrompts.has(plan.promptSha256)||!Array.isArray(plan.sourceRows)||plan.sourceRowsHash!==evidenceHash(plan.sourceRows))fail('V2_DAY_PLAN_SOURCE_CHANGED');
 const rebuilt=planV2Daybook({date:plan.scope.date,scope:plan.scope.original,sources:plan.sourceRows,
  partialDay:plan.scope.partialDay===true,promptSha256:plan.promptSha256});
 if(rebuilt.requestHash!==plan.requestHash||rebuilt.policyHash!==plan.policyHash)fail('V2_DAY_PLAN_PROMPT_IDENTITY_CHANGED');
 verifySourceMap(plan.sourceMap,plan.scope.original,plan.sourceRows);
 if(typeof text!=='string'||text.length>100000)fail('V2_DAY_IDENTITY_OR_SIZE_INVALID');
 const normalized=text.replace(/\r\n/g,'\n');
 if(!normalized.startsWith(DAY_HEADER))fail('V2_DAY_IDENTITY_OR_SIZE_INVALID');
 const body=normalized.slice(DAY_HEADER.length).trim();
 const refs=checkParagraphRefs(body,'S',new Set(plan.sourceMap.entries.map(x=>x.alias)));
 // Reuses V1 S->native mapping and native-reference forgery rejection.
 const evidenceJob={scope:plan.scope.original,sources:plan.sourceRows,aliasMap:plan.sourceMap,promptSha256:plan.promptSha256,policyHash:plan.policyHash,requestHash:plan.requestHash};
 const evidence=plan.promptSha256===legacyDaySha256?makeSourceEvidence(evidenceJob,text):makeV2PresentationEvidence(evidenceJob,text);
 const effective=codepoints(body.replace(/〔[^〕]*〕|\[[^\]]*\]/g,'').split('\n').filter(line=>!/^\s*#{1,6}\s/.test(line)&&!/^\s*\*\*[^\n]{1,100}\*\*\s*$/.test(line)).join('\n').replace(/\s/g,''));
 if(effective<1)fail('V2_RESULT_NO_NARRATIVE_BODY');
 return {status:'REVIEW_REQUIRED',date:plan.scope.date,outputHash:sha(text),evidenceHash:evidence.evidenceHash,paragraphs:refs.paragraphs,uniqueReferences:refs.uniqueReferences.length,effectiveCharacters:effective,target:plan.target,withinReferenceRange:effective>=plan.target.low&&effective<=plan.target.high,sourceDateVerified:false,factFidelityVerified:false};
}
export function planV2Overview({days,mode='five-day-test',controlOnlyDays=[],tieredBundle=null}={}){
 if(mode==='production')fail('V2_OVERVIEW_PRODUCTION_NOT_ENABLED');
 if(!['five-day-test','production-review-only'].includes(mode)||!Array.isArray(days)||!days.length||days.length>366)fail('V2_OVERVIEW_MODE_OR_DAYS_INVALID');
 const dates=days.map(d=>d?.date);
 if(mode==='five-day-test'&&JSON.stringify(dates)!==JSON.stringify(FIVE_DAYS))fail('V2_OVERVIEW_DAY_SELECTION_INVALID');
 if(mode==='production-review-only'&&(new Set(dates).size!==dates.length||dates.some((d,i)=>!validDate(d)||(i>0&&d<=dates[i-1]))))fail('V2_OVERVIEW_DAY_SELECTION_INVALID');
 const sources=[];
 for(const d of days){
  if(!validDate(d.date)||typeof d.text!=='string'||!d.text.trim()||!hex.test(d.sha256??'')||sha(d.text)!==d.sha256||!['selected-daybook','complete-native-day'].includes(d.kind))fail('V2_OVERVIEW_DAY_SOURCE_INVALID');
  if(mode==='five-day-test'&&d.date==='2026-10-26'&&d.sourceLabel!=='26A')fail('V2_OVERVIEW_26A_ONLY');
  if(mode==='production-review-only'&&(d.sourceAttestation?.kind!=='v2-verified-source-receipt-v1'||d.sourceAttestation?.contentSha256!==d.sha256||d.sourceAttestation?.date!==d.date||!hex.test(d.sourceAttestation?.checkpointHash??'')||typeof d.sourceAttestation?.completeDay!=='boolean'||d.kind==='complete-native-day'&&d.sourceAttestation.completeDay!==true||d.sourceAttestation.completeDay===false&&(!Number.isSafeInteger(d.sourceAttestation.endingSeq)||d.sourceAttestation.endingSeq<0||d!==days.at(-1))))fail('V2_OVERVIEW_PRODUCTION_SOURCE_ATTESTATION_REQUIRED');
  if(mode==='production-review-only'&&d.kind==='selected-daybook'&&
     ((d.sourceAttestation.reviewed!==true&&d.sourceAttestation.flowAuthorized!==true&&d.sourceAttestation.legacyAdopted!==true)||!hex.test(d.sourceAttestation.reviewScopeHash??'')))fail('V2_DAYBOOK_INDEPENDENT_REVIEW_REQUIRED');
  // This verifies only bytes and selected identity labels; human approval and
  // complete-day provenance are external checks and remain NOT VERIFIED.
  sources.push({date:d.date,kind:d.kind,sha256:d.sha256,sourceLabel:d.sourceLabel??null,...(mode==='production-review-only'?{sourceAttestation:structuredClone(d.sourceAttestation)}:{})});
 }
 if(!Array.isArray(controlOnlyDays)||controlOnlyDays.length&&mode!=='production-review-only'||
    new Set(controlOnlyDays.map(d=>d.date)).size!==controlOnlyDays.length||
    controlOnlyDays.some(d=>!validDate(d.date)||dates.includes(d.date)||!hex.test(d.checkpointHash??'')||!Number.isSafeInteger(d.endingSeq)))
  fail('V2_OVERVIEW_CONTROL_ONLY_DAY_INVALID');
 const controlNote=controlOnlyDays.length?'【覆盖范围与缺口说明】\n以下日期仅有已识别的调度或运行上下文记录，无可用于本次总概的双方原话；不要补写、引用或推断当日经历：'+controlOnlyDays.map(d=>d.date).join('、')+'\n\n':'';
 const material=days.map(d=>{
  const part=mode==='production-review-only'&&d.sourceAttestation.completeDay===false;
  const coverage=part?`｜部分日分册，仅至原始事件 ${d.sourceAttestation.endingSeq}`:'';
  return `【${d.date}｜D${d.date.replaceAll('-','')}｜${d.kind}${coverage}｜SHA256 ${d.sha256}】\n${d.text}`;
 }).join('\n\n');
 if(mode==='five-day-test'){
  const rendered=prompts.overview+'\n\n【五日探索测试：以下为唯一选定的每日历史材料】\n\n'+material;
  return frozen('V2_OVERVIEW_SOURCE_PLAN',{mode,dates},requestFor(rendered),{promptSha256:V2_SUMMARY_PROMPT_HASHES.overview,sourceManifest:sources,sourceManifestHash:evidenceHash(sources),controlOnlyDays:structuredClone(controlOnlyDays),reviewRequired:true,sourceCompletenessVerified:false});
 }
 const userBundle=typeof tieredBundle==='string'&&tieredBundle.trim()?tieredBundle:(controlNote+material);
 const overviewReq={model:'qwen3.8-flash',messages:[{role:'system',content:prompts.overviewA21},{role:'user',content:userBundle}]};
 return frozen('V2_OVERVIEW_SOURCE_PLAN',{mode,dates},overviewReq,{promptSha256:V2_SUMMARY_PROMPT_HASHES.overviewA21,sourceManifest:sources,sourceManifestHash:evidenceHash(sources),controlOnlyDays:structuredClone(controlOnlyDays),reviewRequired:true,sourceCompletenessVerified:false});
}
export function inspectV2Overview(plan,{text,finished,finishReason}={}){
 assertPlan(plan,'V2_OVERVIEW_SOURCE_PLAN');verifyFinish({finished,finishReason});
 const expectedPromptSha=plan.scope.mode==='five-day-test'?V2_SUMMARY_PROMPT_HASHES.overview:V2_SUMMARY_PROMPT_HASHES.overviewA21;
 if(plan.promptSha256!==expectedPromptSha||plan.sourceManifestHash!==evidenceHash(plan.sourceManifest))fail('V2_OVERVIEW_PLAN_SOURCE_CHANGED');
 if(typeof text!=='string'||text.length>36000)fail('V2_OVERVIEW_IDENTITY_OR_SIZE_INVALID');
 const normalized=text.replace(/\r\n/g,'\n'); // inspect only; never change source bytes or their hashes
 const prefix=plan.scope.mode==='five-day-test'?OVERVIEW_HEADER+'\n'+COVERAGE:OVERVIEW_HEADER;
 if(!normalized.startsWith(prefix)||plan.scope.mode!=='five-day-test'&&normalized.includes(COVERAGE))fail('V2_OVERVIEW_IDENTITY_OR_SIZE_INVALID');
 const body=normalized.slice(prefix.length).trim();
 const overviewParas=body.trim().split(/\n\s*\n/).map(s=>s.trim()).filter(Boolean);if(!overviewParas.length)fail('V2_RESULT_NO_PARAGRAPHS');const refs={paragraphs:overviewParas.length,uniqueReferences:[...new Set(body.match(/D\d{8}/g)||[])]};
 const outputTokens=meter.count(text);if(outputTokens>24000)fail('V2_OVERVIEW_OUTPUT_TOKEN_LIMIT');
 const effective=codepoints(body.replace(/〔[^〕]*〕|\[[^\]]*\]/g,'').split('\n').filter(line=>!/^\s*#{1,6}\s/.test(line)&&!/^\s*\*\*[^\n]{1,100}\*\*\s*$/.test(line)&&!/^\s*覆盖范围[：:]/.test(line)&&!/^\s*-{3,}\s*$/.test(line)).join('\n').replace(/\s/g,''));
 if(effective<1)fail('V2_RESULT_NO_NARRATIVE_BODY');
 return {status:'REVIEW_REQUIRED',outputHash:sha(text),paragraphs:refs.paragraphs,uniqueDates:refs.uniqueReferences.length,outputLocalTokens:outputTokens,effectiveCharacters:effective,target:{ideal:18000,low:15000,high:25000},withinReferenceRange:effective>=15000&&effective<=25000,sourceCompletenessVerified:false,factFidelityVerified:false};
}

// Prepare a versioned candidate for the EXISTING V1 approved-supply path.
// Trust is taken from V1's active native index, not from caller-provided
// session hashes, ordinal maps, or date labels. This returns REVIEW_REQUIRED;
// it does not sign, approve, send, store, or adopt history.
export function stageV2OverviewForExistingV1(plan,output,{ctx,sessionId,generation,firstOrdinal}={}){
 const checked=inspectV2Overview(plan,output);
 const lengthChoice=readReferenceLengthChoice(output.referenceLengthProof,plan,output.text);
 if(checked.status!=='REVIEW_REQUIRED'||checked.withinReferenceRange!==true&&!lengthChoice)fail('V2_OVERVIEW_NOT_READY_FOR_REVIEW');
 const host=verifiedV1SummaryHost(ctx,sessionId);
 if(!host||host.sessionId!==sessionId||host.runtime?.control?.status?.enabled!==true||typeof host.index?.canonicalPrefix!=='function'||typeof host.index?.checkpointAt!=='function')fail('V2_V1_VERIFIED_SOURCE_REQUIRED');
 const ends=host.index.canonicalPrefix().filter(e=>e.type==='turn/end');
 if(!Number.isSafeInteger(generation)||generation<1||!Number.isSafeInteger(firstOrdinal)||firstOrdinal<1||firstOrdinal>ends.length-200)fail('V2_V1_SOURCE_PROTECTION_BOUNDARY');
 const last=ends[firstOrdinal-1],point=host.index.checkpointAt(last.seq);
 if(!point||!hex.test(point.digest))fail('V2_V1_NATIVE_CHECKPOINT_REQUIRED');
 const sourcePrefix={endSeq:last.seq,hash:point.digest},processedThroughOrdinal=firstOrdinal-1;
 if(plan.scope.mode==='production-review-only'){
  const cut=plan.sourceManifest.at(-1)?.sourceAttestation;
  if(cut?.endingOrdinal!==processedThroughOrdinal||cut?.endingSeq!==sourcePrefix.endSeq||cut?.checkpointHash!==sourcePrefix.hash)
   fail('V2_OVERVIEW_SOURCE_CUT_MISMATCH');
 }
 const visibleText=V2_HISTORY_HEADER+'\n'+output.text.replace(/\r\n/g,'\n');
 if(visibleText.length>36000||meter.count(visibleText)>24000)fail('V2_FROZEN_OUTPUT_EXCEEDS_CONTRACT');
 const sourceEvidence=evidenceHash({kind:'v2-overview-selected-daybooks-review-required',sourceManifestHash:plan.sourceManifestHash,sourceManifest:plan.sourceManifest,controlOnlyDays:plan.controlOnlyDays,requestHash:plan.requestHash,outputHash:checked.outputHash,sourcePrefix,processedThroughOrdinal,promptSha256:plan.promptSha256,...(lengthChoice?{referenceLengthChoice:lengthChoice}:{})});
 const digest=makeV2FrozenDigest({sessionHash:v1SessionHash(sessionId),sourcePrefix,processedThroughOrdinal,visibleText,visibleTextSha256:digestTextHash(visibleText),evidenceManifestSha256:sourceEvidence,reviewProofSha256:evidenceHash({kind:'v2-independent-review-contract-v1',sourceEvidence})});
 const selector={sessionHash:digest.sessionHash,generation,processedThroughOrdinal,sourcePrefixHash:sourcePrefix.hash};
 return {status:'REVIEW_REQUIRED',selector,digest,review:null,approvalScopeSha256:approvalScopeSha256(selector,digest),sourceManifest:structuredClone(plan.sourceManifest),sourceDateVerified:false,factFidelityVerified:false,sourceCompletenessVerified:false};
}
