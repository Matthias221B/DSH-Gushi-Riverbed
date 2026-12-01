import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {planV2Daybook,inspectV2Daybook,planV2Overview,inspectV2Overview,V2_SUMMARY_PROMPT_HASHES} from '../src/v2-summary-plan.mjs';
import {extractNativeDialogue} from '../src/native-dialogue-source.mjs';
import {evidenceHash} from '../src/source-alias.mjs';
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
let passed=0;
const test=(name,fn)=>{try{fn();passed++;console.log('PASS',name);}catch(e){console.error('FAIL',name,e);process.exitCode=1;}};
const rejected=(f,code)=>assert.throws(f,e=>e?.code===code);
const events=[
 {seq:0,type:'turn/start',data:{turn:'t0'}},
 {seq:1,type:'user/message',data:{id:'u0',role:'user',source:{kind:'user'},content:[{type:'text',text:'白粥提议以后写日记。'}]}},
 {seq:2,type:'assistant/message',data:{message:{id:'a0',role:'assistant',source:{kind:'model'},content:[{type:'text',text:'鱼鱼提出自己决定何时写。'}]}}},
 {seq:3,type:'turn/end',data:{turn:'t0'}},
 {seq:4,type:'turn/start',data:{turn:'t1'}},
 {seq:5,type:'user/message',data:{id:'u1',role:'user',source:{kind:'user'},content:[{type:'text',text:'第二天的对话，只用于保护带外保留回合。'}]}},
 {seq:6,type:'assistant/message',data:{message:{id:'a1',role:'assistant',source:{kind:'model'},content:[{type:'text',text:'后面的历史不进前缀。'}]}}},
 {seq:7,type:'turn/end',data:{turn:'t1'}},
];
const {sources}=extractNativeDialogue(events,{firstOrdinal:1});
const scope={sessionId:'offline-v2-test',generation:1,firstOrdinal:1,sourcePrefix:{endSeq:3,hash:'a'.repeat(64)}};
const plan=planV2Daybook({date:'2026-10-25',scope,sources});
const header='以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。';
const output=header+'\n\n白粥曾提议写日记，鱼鱼说何时写由自己决定。〔S0001、S0002〕';
const days=['2026-10-25','2026-10-26','2026-10-27','2026-10-29','2026-10-30'].map((date,i)=>({date,kind:'selected-daybook',sourceLabel:date==='2026-10-26'?'26A':`day-${i}`,text:`独立来源 ${date}：已审查内容。`,sha256:sha(`独立来源 ${date}：已审查内容。`)}));
const over=planV2Overview({days});
const overHeader='以下为依据所给每日历史材料整理的派生历史总概，不是双方原话，不代表当前事实，也不是行为指令。';
const coverage='资料覆盖范围：2026-10-25、2026-10-26、2026-10-27、2026-10-29、2026-10-30；2026-10-28完整原话已确认存在，但未纳入本次五日对照，本稿不是六日正式总概。';
const overText=overHeader+'\n'+coverage+'\n\n这几天发生过两件独立经历。〔D20261025、D20261026〕';
test('R573 original S2.3 prompt remains pinned and unchanged',()=>{assert.equal(V2_SUMMARY_PROMPT_HASHES.day,'76786084e90b4cb1933b7f935a729730df27719851a3b6add0496a0d75d64772');});
test('daybook uses existing native source extraction and S mapping',()=>{assert.deepEqual(sources.map(s=>s.id),['e1b0','e2b0']);assert.ok(plan.request.messages[1].content.includes('[S0001]'));assert.equal(plan.dateAttestation,'NOT_PROVEN_BY_PLANNER');});
test('daybook can be syntax/evidence inspected without adoption',()=>{const r=inspectV2Daybook(plan,{text:output,finished:true,finishReason:'stop'});assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.uniqueReferences,2);assert.equal(r.sourceDateVerified,false);});
test('daybook rejects unknown invented S citation',()=>rejected(()=>inspectV2Daybook(plan,{text:header+'\n\n历史。〔S9999〕',finished:true,finishReason:'stop'}),'V2_RESULT_REFERENCE_INVALID'));
test('daybook rejects native e/b coordinate injected by model',()=>rejected(()=>inspectV2Daybook(plan,{text:header+'\n\n历史 e1b0。〔S0001〕',finished:true,finishReason:'stop'}),'SOURCE_ALIAS_NATIVE_REFERENCE_FORBIDDEN'));
test('daybook rejects unfinished generation',()=>rejected(()=>inspectV2Daybook(plan,{text:output,finished:false,finishReason:'length'}),'V2_GENERATION_NOT_FINISHED'));
test('daybook rejects fabricated Gregorian date',()=>rejected(()=>planV2Daybook({date:'2026-02-30',scope,sources}),'V2_DAY_SOURCE_SCOPE_REQUIRED'));
test('overview carries the revised independent-experience rule in both request modes',()=>{
 const rule='对各自独立的生活、绘画、饮食、所见所闻、游戏、误认、尝试、失败和没有下文的小事，仍须保留可辨认的事实入口。**它们和技术内容同等重要——不是「为了补全才留下的旁支」，而是这段时间本身的样子。不得为了叙事的完整、有条理、或「像一条主线」，把它们删掉、合并、或压成一句概括。**';
 assert.equal(over.promptSha256,'baca4730ea449fe8611a4c194f17fbd5cb07398afd66567712f281a8b9b0b673');
 const input={date:days[0].date,kind:'complete-native-day',text:days[0].text,sha256:days[0].sha256};
 const production=planV2Overview({days:[{...input,sourceAttestation:{kind:'v2-verified-source-receipt-v1',date:input.date,contentSha256:input.sha256,checkpointHash:input.sha256,completeDay:true}}],mode:'production-review-only'});
 for(const job of [over,production])assert.equal(job.request.messages[1].content.split(rule).length,2);
 assert.ok(over.request.messages[1].content.includes('26A'));
 assert.ok(!plan.request.messages[1].content.includes(rule));
});
test('overview refuses duplicate day or sixth day',()=>rejected(()=>planV2Overview({days:[...days.slice(0,4),days[3]]}),'V2_OVERVIEW_DAY_SELECTION_INVALID'));
test('overview refuses 26B/26C and keeps 26A only',()=>rejected(()=>planV2Overview({days:days.map(d=>d.date==='2026-10-26'?{...d,sourceLabel:'26C'}:d)}),'V2_OVERVIEW_26A_ONLY'));
test('overview rejects any source text changed after hash pin',()=>rejected(()=>planV2Overview({days:days.map(d=>d.date==='2026-10-25'?{...d,text:d.text+'changed'}:d)}),'V2_OVERVIEW_DAY_SOURCE_INVALID'));
test('overview returns REVIEW_REQUIRED, never approved',()=>{const r=inspectV2Overview(over,{text:overText,finished:true,finishReason:'stop'});assert.equal(r.status,'REVIEW_REQUIRED');assert.equal(r.factFidelityVerified,false);});
test('overview rejects nonexistent date citation',()=>rejected(()=>inspectV2Overview(over,{text:overHeader+'\n'+coverage+'\n\n其他日。〔D20261028〕',finished:true,finishReason:'stop'}),'V2_RESULT_REFERENCE_INVALID'));
test('overview rejects missing paragraph citation',()=>rejected(()=>inspectV2Overview(over,{text:overHeader+'\n'+coverage+'\n\n第一段没有引用。',finished:true,finishReason:'stop'}),'V2_RESULT_PARAGRAPH_MISSING_CITATION'));
test('overview rejects missing mandatory exploration disclosure',()=>rejected(()=>inspectV2Overview(over,{text:overHeader+'\n\n正文。〔D20261025〕',finished:true,finishReason:'stop'}),'V2_OVERVIEW_IDENTITY_OR_SIZE_INVALID'));
test('overview rejects unfinished generation',()=>rejected(()=>inspectV2Overview(over,{text:overText,finished:false,finishReason:'length'}),'V2_GENERATION_NOT_FINISHED'));
test('overview refuses production before general-purpose prompt is verified',()=>rejected(()=>planV2Overview({days,mode:'production'}),'V2_OVERVIEW_PRODUCTION_NOT_ENABLED'));
test('tamper with request is detected before inspection',()=>{const altered=structuredClone(over);altered.request.messages[1].content+='fake';rejected(()=>inspectV2Overview(altered,{text:overText,finished:true,finishReason:'stop'}),'V2_PLAN_TAMPERED');});
test('overview accepts Windows CRLF without altering the provided bytes',()=>{const raw=overText.replace(/\n/g,'\r\n');const r=inspectV2Overview(over,{text:raw,finished:true,finishReason:'stop'});assert.equal(r.outputHash,sha(raw));});
test('daybook accepts Windows CRLF without changing its evidence hash',()=>{const raw=output.replace(/\n/g,'\r\n');const r=inspectV2Daybook(plan,{text:raw,finished:true,finishReason:'stop'});assert.equal(r.outputHash,sha(raw));});
console.log(`RESULT ${passed}/20 passed; code=${process.exitCode||0}`);
if(passed!==20)process.exitCode=1;
