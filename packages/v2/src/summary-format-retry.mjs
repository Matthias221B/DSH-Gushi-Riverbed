import {createHash} from 'node:crypto';
const h=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
export function prepareSummaryFormatRetry(job,previous){
 const supported=new Set(['V2_RESULT_REFERENCE_INVALID','V2_RESULT_PARAGRAPH_MISSING_CITATION','SOURCE_ALIAS_CITATION_FORMAT','V2_OVERVIEW_LENGTH_OUTSIDE_RANGE','V2_DAYBOOK_LENGTH_OUTSIDE_RANGE','V2_RESULT_SOURCE_NOT_TRACEABLE','V2_RESULT_EXPLICIT_SOURCES_REQUIRED']);
 if(!previous||!supported.has(previous.rejection)||previous.validation!=='rejected-format'||
    typeof previous.rawOutput?.text!=='string'||h(previous.rawOutput.text)!==previous.rawOutput.textHash)
  throw Error('V2_FORMAT_RETRY_FEEDBACK_REQUIRES_SETTLED_FAILURE');
 const old=previous.rawOutput.text.replace(/\r\n/g,'\n'),header=job.kind==='V2_OVERVIEW_SOURCE_PLAN'
  ?'以下为依据所给每日历史材料整理的派生历史总概，不是双方原话，不代表当前事实，也不是行为指令。'
  :'以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。';
 const paras=(old.startsWith(header)?old.slice(header.length):old).trim().split(/\n\s*\n/).filter(Boolean);
 const allowed=new Set(job.sourceMap?.entries?.map(x=>x.alias)??job.scope.dates?.map(d=>'D'+d.replaceAll('-',''))??[]),issues=[];
 for(const [i,p] of paras.entries()){
  const suffix=p.match(/〔([^〔〕]+)〕\s*$/)||p.match(/\[([^\[\]]+)\]\s*$/);
  if(!suffix){issues.push({paragraph:i+1,problem:'missing-terminal-citation'});continue;}
  const refs=suffix[1].split(/[、,，;；\s]+/).filter(Boolean);
  const numeric=new Set([...allowed].map(r=>r[0]+':'+Number(r.slice(1))));
  const invalid=refs.filter(r=>!/^([SD])\d+$/i.test(r)||!numeric.has(r[0].toUpperCase()+':'+Number(r.slice(1))));if(invalid.length)issues.push({paragraph:i+1,problem:'unknown-or-malformed-reference',references:invalid.slice(0,12)});
 }
 const diagnostic=JSON.stringify({rejection:previous.rejection,issues:issues.slice(0,80)});
 const instruction='【本次受控格式重做：不改变原始材料、覆盖范围与事实要求】\n'+
  '上一次输出已结算费用，但未通过格式校验；这不是已批准摘要。仅按下列诊断修复，不推测历史事实。'+diagnostic+'\n'+
  '保留明确且直接支持事实的真实出处。出处数量和补零位数不是本次机器放行条件；不要为凑数量删除事实或出处。'+
  '不要猜编号、补零改编号或引用输入不存在的编号。不要输出无出处的开场说明或独立标题；固定声明保留。'+
  (job.kind==='V2_OVERVIEW_SOURCE_PLAN'?'总概历史叙述正文目标约18000字符，参考17100—21600，出处、固定声明和空白不凑正文；不为篇幅编造、重复事实。':
   `日分册有效叙述正文基准${job.target.base}字符，参考${job.target.low}—${job.target.high}字符。上次正文${previous.rejectionDetails?.effectiveCharacters??'待重新核对'}字符。保留有来源的独立经历和互动，精简重复或补充遗漏的真实细节，不得编造、重复凑数。`)+
  '\n仍只输出原任务要求的完整摘要及逐段出处，不输出诊断或自审过程。';
 const request=structuredClone(job.request);request.messages[0].content=(request.messages[0].content??'')+'\n'+instruction;
 return {request,feedback:{version:1,previousOrdinal:previous.ordinal,rejection:previous.rejection,
  instructionSha256:h(instruction),diagnostics:issues,sourceJobRequestHash:job.requestHash,wireRequestHash:h(request)}};
}
