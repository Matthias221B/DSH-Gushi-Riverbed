import {createHash} from 'node:crypto';
const hash=s=>createHash('sha256').update(s).digest('hex');
// Exact, deliberately narrow grammar. This is a one-time migration rule,
// neither a live response filter nor a judgement of meaningful thought.
export const CONTROL_CYCLE_POLICY=Object.freeze({version:1,
  cycles:[['好','做','停'],['好','做','好','做','停'],['reply','好'],['写','做','自然'],
    ['做','好','写','做','好','停','好'],['做','好','停','好','做','好','读'],
    ['做','好','停','好','做','好','改']],minimumCycles:3,
  singleTokens:['好','做','写','reply'],minimumSingleLines:6,
  protect:['fenced-code','quotation','blockquote','list','explicit-example-introduction'],
  remove:'complete-control-only-run',unknown:'report-without-deleting'});
export const CONTROL_CYCLE_POLICY_SHA256=hash(JSON.stringify(CONTROL_CYCLE_POLICY));
const atom=line=>{
 const s=line.trim();
 if(/^[（(]停[）)](?:[。.!！])?$/.test(s))return '停';
 const m=/^(好|做|写|读|改|嗯|自然|输出|现在|继续|reply)[。.!！]$/i.exec(s);
 return m?m[1].toLowerCase():null;
};
function mechanical(tokens){
 for(const motif of CONTROL_CYCLE_POLICY.cycles){
  for(let start=0;start<=tokens.length-motif.length*3;start++){
   let n=0;while(start+n<tokens.length&&tokens[start+n]===motif[n%motif.length])n++;
   if(n>=motif.length*3)return true;
  }
 }
 return CONTROL_CYCLE_POLICY.singleTokens.some(t=>tokens.length>=6&&tokens.every(x=>x===t));
}
export function discoverControlCycleRanges(text){
 const ranges=[],uncertain=[];let offset=0,fence=null,quoteDepth=0,asciiQuote=false,run=[],example=false;
 const flush=()=>{
  if(run.length){
   const row={startUtf16:run[0].start,endUtf16:run.at(-1).end};
   if(mechanical(run.map(x=>x.token)))ranges.push(row);
   else if(run.length>=6)uncertain.push(row);
  }run=[];
 };
 for(const raw of text.match(/[^\n]*(?:\n|$)/g)??[]){
  if(!raw)continue;
  const start=offset;offset+=raw.length;
  const trimmed=raw.trim(),boundary=/^\s*(`{3,}|~{3,})/.exec(raw);
  if(boundary){flush();fence=fence===boundary[1][0]?null:(fence??boundary[1][0]);continue;}
  if(example&&(!trimmed||atom(raw))){flush();continue;}
  const opens=(raw.match(/[「『“]/g)??[]).length,closes=(raw.match(/[」』”]/g)??[]).length;
  const doubles=(raw.match(/(?<!\\)"/g)??[]).length;
  const protectedLine=fence!==null||quoteDepth>0||opens>0||closes>0||asciiQuote||doubles>0||raw.includes('`')||
    /^(?: {4}|\t)/.test(raw)||/^\s*(?:>|[-*+]\s|\d+[.)、]\s)/.test(raw);
  quoteDepth=Math.max(0,quoteDepth+opens-closes);
  if(doubles%2)asciiQuote=!asciiQuote;
  if(!trimmed){if(protectedLine)flush();continue;}
  const token=protectedLine?null:atom(raw);
  if(token)run.push({start,end:offset,token});
  else{
   flush();
   // A discussion quoting a loop must not itself become a deletion target.
   example=/(?:循环|重复|示例|举例|引用|原文|例如|比如|模式|写下|说过).*[：:]\s*$/.test(trimmed);
   if(protectedLine&&example&&atom(raw))continue;
  }
 }
 flush();
 return {ranges:ranges.map(r=>({...r,sliceSha256:hash(text.slice(r.startUtf16,r.endUtf16))})),uncertain};
}
export function inspectIncrementalControlCycles(events,{afterSeq}={}){
 if(!Number.isSafeInteger(afterSeq)||afterSeq< -1||!Array.isArray(events))throw Error('V2_INCREMENTAL_REVIEW_BOUNDARY_INVALID');
 const entries=[],uncertain=[];let inspectedBlocks=0;
 for(const event of events){
  if(event.seq<=afterSeq||event.type!=='assistant/message')continue;
  const message=event.data?.message;
  if(!['model','assistant'].includes(message?.source?.kind))continue;
  for(const [block,content] of (message.content??[]).entries()){
   if(!['text','reasoning'].includes(content.type)||typeof content.text!=='string')continue;
   inspectedBlocks++;
   const found=discoverControlCycleRanges(content.text);
   if(found.uncertain.length)uncertain.push({event:event.seq,block,blockType:content.type,messageId:message.id,ranges:found.uncertain,textSha256:hash(content.text)});
   if(!found.ranges.length)continue;
   let after=content.text;
   for(const cut of [...found.ranges].reverse())after=after.slice(0,cut.startUtf16)+after.slice(cut.endUtf16);
   entries.push({event:event.seq,turn:event.data.turn,step:event.data.step,block,blockType:content.type,messageId:message.id,
    beforeSha256:hash(content.text),afterSha256:hash(after),ranges:found.ranges,origin:'incremental-control-cycle-v1'});
  }
 }
 return {policySha256:CONTROL_CYCLE_POLICY_SHA256,afterSeq,throughSeq:events.at(-1)?.seq??-1,inspectedBlocks,entries,uncertain};
}
