import {createHash} from 'node:crypto';
import fs from 'node:fs';
import {planV2Daybook,inspectV2Daybook} from './v2-summary-plan.mjs';
const system=fs.readFileSync(new URL('../assets/v52_ds_system_prompt.txt',import.meta.url),'utf8');
const template=fs.readFileSync(new URL('../assets/v52_ds_user_template.txt',import.meta.url),'utf8');
const header='以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。';
const fail=code=>{throw Object.assign(Error(code),{code});};
const sha=x=>createHash('sha256').update(typeof x==='string'?x:JSON.stringify(x)).digest('hex');
export const V52_DAYBOOK_POLICY=sha({name:'v5.2-ds',system:sha(system),template:sha(template),implementation:sha(fs.readFileSync(new URL(import.meta.url),'utf8'))});
const chars=s=>Array.from(s).length;
function split(rows){
 const turns=[];
 for(const r of rows){
  if(turns.at(-1)?.[0].ordinal!==r.ordinal)turns.push([]);
  turns.at(-1).push(r);
 }
 const prefix=[0];
 for(const turn of turns)prefix.push(prefix.at(-1)+turn.reduce((n,r)=>n+chars(r.text),0));
 const total=prefix.at(-1);
 const count=Math.min(turns.length,total<=13500?1:Math.max(1,Math.round(total/10500)));
 const parts=[];
 let start=0;
 for(let i=1;i<count;i++){
  const target=total*i/count,last=turns.length-(count-i);
  let best=start+1;
  for(let x=best+1;x<=last;x++)if(Math.abs(prefix[x]-target)<Math.abs(prefix[best]-target))best=x;
  parts.push(turns.slice(start,best).flat());start=best;
 }
 parts.push(turns.slice(start).flat());
 return parts;
}
export async function invokeV52Day(job,invoke){
 const shards=split(job.sourceRows),original=new Map(job.sourceMap.entries.map(e=>[e.nativeId,e])),bodies=[],parts=[];
 for(const [i,rows] of shards.entries()){
  const part=planV2Daybook({date:job.scope.date,scope:job.scope.original,sources:rows,partialDay:job.scope.partialDay===true,promptSha256:job.promptSha256});
  const labels=new Map(part.sourceMap.entries.map(e=>{
   const full=original.get(e.nativeId);
   if(!full||full.textSha256!==e.textSha256)fail('ISOLATED_SHARD_SOURCE_DRIFT');
   return [e.alias,full.alias];
  }));
  const size=rows.reduce((n,r)=>n+chars(r.text),0),base=Math.round(size/8);
  const material=rows.map((r,k)=>'['+part.sourceMap.entries[k].alias+']['+(r.role==='user'?'白粥':'鱼鱼')+'] '+r.text).join('\n\n');
  const fields={'当前片序':i+1,'总片数':shards.length,'原话正文字符数':size,'正文基准字符数':base,'正文下限字符数':Math.round(base*.95),'正文上限字符数':Math.round(base*1.2),'目标段数':Math.max(3,Math.round(base/128)),'当天原话':material};
  const user=template.replace(/\{\{([^{}]+)\}\}/gu,(_,k)=>{if(!(k in fields))fail('ISOLATED_V52_UNKNOWN_PLACEHOLDER');return fields[k];});
  const scope=job.scope.partialDay===true
   ? '【日期与范围】'+job.scope.date+'，本日仅覆盖到原始事件 '+job.scope.original.sourcePrefix.endSeq+'。只叙述本片已给原话，不能声称覆盖完整自然日。\n'
   : '【日期】'+job.scope.date+'。\n';
  const wire={...part.request,messages:[{role:'system',content:system},{role:'user',content:scope+user}]};
  function check(result){
   if(result.finished!==true||result.finishReason!=='stop')fail('V2_GENERATION_NOT_FINISHED');
   const body=result.text.trim().replace(/\r\n/g,'\n');
   if(body.includes(header))fail('ISOLATED_V52_UNEXPECTED_HEADER');
   const normalized=body.split(/\n\s*\n/gu).map(p=>{
    const m=p.match(/(?:〔([^〔〕]+)〕|\[([^\[\]]+)\]|（([^（）]+)）|\(([^()]+)\))\s*$/u);
    if(!m)fail('V2_RESULT_PARAGRAPH_MISSING_CITATION');
    const raw=m.slice(1).find(x=>x!==undefined);
    const refs=raw.trim().split(/[、,，;；\s]+/u);
    if(refs.some(ref=>!labels.has(ref)))fail('V2_RESULT_REFERENCE_INVALID');
    return {body:p.slice(0,m.index),refs};
   });
   inspectV2Daybook(part,{...result,text:header+'\n\n'+normalized.map(x=>x.body+'〔'+x.refs.join('、')+'〕').join('\n\n')});
   return normalized.map(x=>x.body+'〔'+x.refs.map(s=>labels.get(s)).join('、')+'〕');
  }
  const output=await invoke(part,'daybook:'+job.scope.date+':v52-part:'+(i+1),check,wire);
  bodies.push(...check(output));
  parts.push({requestHash:sha(wire),textHash:sha(output.text)});
 }
 const joined={text:header+'\n\n'+bodies.join('\n\n'),finished:true,finishReason:'stop'};
 inspectV2Daybook(job,joined);return {...joined,composition:{policy:V52_DAYBOOK_POLICY,parts}};
}
