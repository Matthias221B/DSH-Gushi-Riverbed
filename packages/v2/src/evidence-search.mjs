import crypto from 'node:crypto';

const hash=value=>crypto.createHash('sha256').update(value).digest('hex');
const plain=value=>value&&typeof value==='object'&&!Array.isArray(value);
const keysAre=(value,allowed)=>Object.keys(value).every(key=>allowed.includes(key));
// Persistence v4 packs causal seq arrays into ranges. Hash the same logical
// references and object fields, independent of that wire representation.
// This sorts metadata KEYS only, never memories, arrays or original words.
const canonicalEventText=event=>{
 let value=event;
 if(event.sourceEventSeqs){const refs=[];for(const ref of event.sourceEventSeqs){const [a,b]=Array.isArray(ref)?ref:[ref,ref];if(!Number.isSafeInteger(a)||!Number.isSafeInteger(b)||a<0||b<a||b>=event.seq||refs.length+b-a+1>event.seq)throw new Error('invalid source causal range');for(let n=a;n<=b;n++)refs.push(n);}value={...event,sourceEventSeqs:refs};}
 return JSON.stringify(value,(_key,v)=>v&&typeof v==='object'&&!Array.isArray(v)?Object.fromEntries(Object.keys(v).sort().map(k=>[k,v[k]])):v);
};
export function extendSourceCheckpoint(point,events){
 let count=point.events,digest=point.digest;
 for(const e of events){if(e.seq!==count)throw new Error('source checkpoint suffix gap');digest=hash(digest+'\n'+canonicalEventText(e));count++;}
 return {events:count,digest};
}
const sourceClass=message=>message.role==='assistant'?'assistant':message.role==='tool'?'tool':message.role==='user'&&['user','plugin:dsh-onebot','plugin:dsh-adapter-qq'].includes(message.source?.kind)?'human':message.role==='user'&&message.source?.kind==='plugin'&&message.source.plugin==='dsh-adapter-qq'?'human':'control';

// No value selection, BM25, vector score, second dialogue store or I/O. Source
// coordinates borrow the already-decoded immutable archive. Literal scan cost
// is measured before adding a larger search dependency.
export function createEvidenceSearch({events,sourceId,sourceSha256,historyLineage=null}){
 if(!sourceId||!/^[a-f0-9]{64}$/.test(sourceSha256)||!Array.isArray(events))throw new TypeError('verified archive source required');
 const records=[];const byId=new Map();const turns=[];let turn;let nextSeq=0;const segments=[],eventBatches=[];const coverage={events:0,timeRange:{first:null,last:null},eventTypes:{},textBySource:{},blocksByType:{},excluded:[],nonTextBlocks:0,derivedBlocks:0,originalTextBlocks:0,textCodeUnits:0};
 const id=hash(sourceId);let prefixDigest='0'.repeat(64);const prefixDigests=[];
 const ingest=(batch,segment)=>{for(const event of batch){
  if(event.seq!==coverage.events)throw new Error('canonical source event sequence mismatch');
  if(!Number.isSafeInteger(event.time))throw new Error('source timestamp unavailable; refusing to guess a time group');
  prefixDigest=hash(prefixDigest+'\n'+canonicalEventText(event));prefixDigests.push(prefixDigest);
  coverage.timeRange.first=coverage.timeRange.first===null?event.time:Math.min(coverage.timeRange.first,event.time);coverage.timeRange.last=coverage.timeRange.last===null?event.time:Math.max(coverage.timeRange.last,event.time);
  coverage.events++;
  coverage.eventTypes[event.type]=(coverage.eventTypes[event.type]??0)+1;
  if(event.type==='turn/start'){turn={ordinal:turns.length+1,turn:event.data.turn,startSeq:event.seq,endSeq:null,time:event.time,records:[]};turns.push(turn);}
  const message=event.type==='user/message'?event.data:['assistant/message','tool/result','system/message','developer/message'].includes(event.type)?event.data.message:null;
  if(message){
   const summary=message.source?.kind==='compact-checkpoint';const derived=event.surfaceOp&&typeof event.surfaceOp==='object'&&event.surfaceOp.op==='replace';
   if(summary)coverage.excluded.push({eventSeq:event.seq,reason:'native-summary-not-original'});
   message.content.forEach((block,blockIndex)=>{
    coverage.blocksByType[block.type]=(coverage.blocksByType[block.type]??0)+1;
    const field=typeof block.text==='string'?'text':block.type==='tool-call'&&typeof block.arguments==='string'?'arguments':null;
    const text=field?block[field]:null;const category=sourceClass(message);const record={id:'evidence-'+event.seq+'-'+blockIndex,archive:segment.sourceId,archiveSha256:segment.sourceSha256,sourceFormat:segment.format,eventSeq:event.seq,time:event.time,
     turnOrdinal:turn?.ordinal??null,turn:turn?.turn??null,role:message.role,sourceKind:message.source?.kind??null,category,blockIndex,field,blockType:block.type,messageId:message.id,
     original:!summary&&!derived,text,block,bodySha256:hash(text??JSON.stringify(block)),sourceEventSeqs:event.sourceEventSeqs??[]};
    records.push(record);byId.set(record.id,record);if(turn)turn.records.push(record);
    if(derived)coverage.derivedBlocks++;
    if(text===null)coverage.nonTextBlocks++;
    else if(record.original){coverage.originalTextBlocks++;coverage.textCodeUnits+=text.length;coverage.textBySource[category+':'+block.type]=(coverage.textBySource[category+':'+block.type]??0)+1;}
   });
  }
  if(event.type==='turn/end'&&turn?.turn===event.data.turn){turn.endSeq=event.seq;turn=undefined;}
 }nextSeq+=batch.length;eventBatches.push([...batch]);segments.push({...segment,startSeq:batch[0]?.seq??nextSeq,endSeq:batch.at(-1)?.seq??nextSeq-1});};
 ingest(events,{sourceId,sourceSha256,format:'verified-native-zstd-copy'});
 const appendVerified=({events:batch,sourceId:label,sourceSha256:digest})=>{
  if(!Array.isArray(batch)||!batch.length||typeof label!=='string'||!label.length||digest!==hash(JSON.stringify(batch)))throw new Error('append requires a verified serialized accepted-event segment');
  let active=turn?.turn;
  for(let i=0;i<batch.length;i++){
   const event=batch[i];if(event.seq!==nextSeq+i||typeof event.type!=='string'||!Number.isSafeInteger(event.time))throw new Error('append event sequence/time mismatch');
   if(event.type==='turn/start'){if(active!==undefined)throw new Error('append overlaps an open turn');active=event.data.turn;}
   if(event.type==='turn/end'){if(active!==event.data.turn)throw new Error('append closes another turn');active=undefined;}
   const message=event.type==='user/message'?event.data:['assistant/message','tool/result','system/message','developer/message'].includes(event.type)?event.data.message:null;
   if(message&&(!Array.isArray(message.content)||message.content.some(block=>!plain(block)||typeof block.type!=='string')))throw new Error('append contains an invalid message');
  }
  ingest(batch,{sourceId:label,sourceSha256:digest,format:'accepted-event-json-segment'});
  return {throughSeq:nextSeq-1,segmentSha256:digest,records:records.length};
 };
 const appendSnapshot=({events:all,sourceId:label,sourceSha256:digest})=>{
  if(!Array.isArray(all)||all.length<nextSeq||typeof label!=='string'||!/^[a-f0-9]{64}$/.test(digest))throw new Error('invalid native snapshot extension');
  let prefix='0'.repeat(64);for(let i=0;i<nextSeq;i++){if(all[i].seq!==i)throw new Error('snapshot prefix sequence mismatch');prefix=hash(prefix+'\n'+canonicalEventText(all[i]));}
  if(prefix!==prefixDigest)throw new Error('native snapshot rewrote a trusted event prefix');
  const tail=all.slice(nextSeq);if(tail.length)appendVerified({events:tail,sourceId:label+':native-file-sha256:'+digest,sourceSha256:hash(JSON.stringify(tail))});
  return {throughSeq:nextSeq-1,events:nextSeq};
 };
 const reference=record=>Object.fromEntries(Object.entries(record).filter(([key])=>!['text','block'].includes(key)));
 const get=recordId=>{const record=byId.get(recordId);if(!record)throw new Error('unknown evidence coordinate');if(hash(record.field?record.block[record.field]:JSON.stringify(record.block))!==record.bodySha256)throw new Error('source content changed after indexing');return record;};
 const validatePlan=raw=>{
  if(!plain(raw)||!keysAre(raw,['clauses'])||!Array.isArray(raw.clauses)||raw.clauses.length>24)throw new Error('query auxiliary accepts only bounded literal clauses, no scores or recommendations');
  let total=0;const clauses=raw.clauses.map(clause=>{
   if(!plain(clause)||!keysAre(clause,['all','sources','recordIds'])||!Array.isArray(clause.all)||clause.all.length<1||clause.all.length>8)throw new Error('invalid query clause');
   if(clause.sources!==undefined&&(!Array.isArray(clause.sources)||!clause.sources.length||clause.sources.some(s=>!['human','assistant','tool','control'].includes(s))))throw new Error('invalid objective source constraint');
   if(clause.recordIds!==undefined&&(!Array.isArray(clause.recordIds)||!clause.recordIds.length||clause.recordIds.length>16||clause.recordIds.some(id=>typeof id!=='string'||!byId.has(id)||!byId.get(id).original)))throw new Error('invalid verified source coordinate');
   for(const term of clause.all){if(typeof term!=='string'||!term.length||term.length>128)throw new Error('invalid literal search term');total+=term.length;}
   return {all:[...new Set(clause.all)],...clause.sources?{sources:[...new Set(clause.sources)]}:{},...clause.recordIds?{recordIds:[...new Set(clause.recordIds)]}:{}};
  });if(total>1024)throw new Error('query auxiliary text capacity exceeded');return {clauses};
 };
 const search=({query,expansion={clauses:[]},producer='none',now,beforeSeq,hours=72,hookLocations=[],hookTerms=[]})=>{
  if(typeof query!=='string'||!query.length||!Number.isSafeInteger(now)||!Number.isSafeInteger(beforeSeq)||!Number.isFinite(hours)||hours<=0)throw new TypeError('query and replay boundary required');
  let validated;let rejected=null;try{validated=validatePlan(expansion);}catch(error){validated={clauses:[]};rejected=error.message;}
  const clauses=[{all:[query],origin:'original'},...validated.clauses.map(clause=>({...clause,origin:'auxiliary'})),...hookTerms.map(term=>({all:[term],origin:'hook'}))];
  // Hook evidence supplements the union; it never replaces full-text results.
  const hookRanges=hookLocations.map(r=>({start:r.startSeq,end:r.endSeq}));
  const hits=[];let futureExcluded=0;let activeExcluded=0;
  for(const record of records){
   if(!record.original||record.text===null)continue;
   if(record.time>now){futureExcluded++;continue;}if(record.eventSeq>=beforeSeq){activeExcluded++;continue;}
   const matching=clauses.filter(clause=>(!clause.sources||clause.sources.includes(record.category))&&(!clause.recordIds||clause.recordIds.includes(record.id))&&clause.all.every(term=>record.text.includes(term)));
   const hook=hookRanges.some(range=>record.eventSeq>=range.start&&record.eventSeq<=range.end);
   if(!matching.length&&!hook)continue;
   let at=record.text.length;let end=at;for(const clause of matching)for(const term of clause.all){const position=record.text.indexOf(term);if(position<at){at=position;end=position+term.length;}else if(position===at)end=Math.max(end,position+term.length);}
   if(hook&&!matching.length){at=0;end=0;}
   hits.push({...reference(record),group:record.time>=now-hours*3600000?'recent':'older',match:{start:at,end},matchedOriginal:matching.some(c=>c.origin==='original'),matchedExpansion:matching.some(c=>c.origin==='auxiliary'),matchedHook:hook||matching.some(c=>c.origin==='hook')});
  }
  let rawExpansion;try{rawExpansion=structuredClone(expansion);}catch{rawExpansion={unserializable:true};}
  const audit={query,rawExpansion,acceptedExpansion:validated,hookTerms:[...hookTerms],producer,expansionRejected:rejected,now,beforeSeq,hours,sourceId,sourceSha256,sourceSegments:segments.map(s=>({...s})),
   ordering:'original archive event sequence, then content-block position; not relevance',numericRanking:false,futureExcluded,activeExcluded,
   total:hits.length,recent:hits.filter(h=>h.group==='recent').length,older:hits.filter(h=>h.group==='older').length,candidateIds:hits.map(h=>h.id)};
  // Lexical canonicalization here identifies an unordered query set only. It
  // never sorts candidates; their sequence remains original archive order.
  const setId='set-'+hash(JSON.stringify({query,clauses:validated.clauses.map(c=>JSON.stringify(c)).sort(),now,beforeSeq,hours,ids:audit.candidateIds})).slice(0,24);
  return Object.freeze({id:setId,hits:Object.freeze(hits),audit:Object.freeze(audit)});
 };
 const excerpt=(hit,context=32)=>{
  const record=get(hit.id);if(!record.original||record.text===null)throw new Error('not original text evidence');
  let start=Math.max(0,hit.match.start-context);let end=Math.min(record.text.length,Math.max(hit.match.end,hit.match.start+1)+context);
  if(start>0&&/[\uDC00-\uDFFF]/.test(record.text[start]))start--;
  if(end<record.text.length&&/[\uD800-\uDBFF]/.test(record.text[end-1]))end++;
  return {id:hit.id,time:hit.time,role:hit.role,sourceKind:hit.sourceKind,blockType:hit.blockType,eventSeq:hit.eventSeq,turnOrdinal:hit.turnOrdinal,bodySha256:hit.bodySha256,
   quote:{start,end,total:record.text.length,text:record.text.slice(start,end)},notice:'原文固定范围片段；不是摘要或完整语境，不保证与当前是同一事件。'};
 };
 const unitsFor=(recordId,contextTurns)=>{
  const record=get(recordId);if(!record.original)throw new Error('summary/derived replacement cannot be presented as original');
  if(!Number.isSafeInteger(contextTurns)||contextTurns<0||contextTurns>1)throw new Error('contextTurns must be 0 or 1');
  const target=record.turnOrdinal?turns[record.turnOrdinal-1]:null;
  const selected=target?turns.slice(Math.max(0,target.ordinal-1-contextTurns),target.ordinal+contextTurns):[];
  const entries=target?selected.flatMap(t=>t.records).filter(r=>r.original):[record];
  return {source:reference(record),context:selected.map(t=>({ordinal:t.ordinal,startSeq:t.startSeq,endSeq:t.endSeq,time:t.time})),units:entries.map(r=>({
   meta:{eventSeq:r.eventSeq,time:r.time,turn:r.turnOrdinal,role:r.role,sourceKind:r.sourceKind,messageId:r.messageId,blockIndex:r.blockIndex,originalBlockType:r.blockType,bodySha256:r.bodySha256,representation:r.field?'exact-'+r.field:'exact-block-json'},
   literal:r.text??JSON.stringify(r.block)}))};
 };
 const sourcePage=({now,beforeSeq,category,offset=0,limit=8,characters=128,hours=72})=>{
  if(!['human','assistant'].includes(category)||!Number.isSafeInteger(now)||!Number.isSafeInteger(beforeSeq)||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>8||!Number.isSafeInteger(characters)||characters<16||characters>192)throw new Error('explicit bounded source-assistance scope required');
  const eligible=records.filter(r=>r.original&&r.category===category&&r.blockType==='text'&&r.field==='text'&&r.time<=now&&r.time>=now-hours*3600000&&r.eventSeq<beforeSeq).reverse();
  const items=eligible.slice(offset,offset+limit).map(record=>{get(record.id);let end=Math.min(characters,record.text.length);if(end<record.text.length&&/[\uD800-\uDBFF]/.test(record.text[end-1]))end++;return {...reference(record),text:record.text.slice(0,end),span:{start:0,end,total:record.text.length}};});
  return {category,ordering:'reverse original archive position; experimental source-reading order, not value',now,beforeSeq,hours,total:eligible.length,offset,items,notRead:eligible.length-offset-items.length,nextOffset:offset+items.length<eligible.length?offset+items.length:null,
   limits:'Only public conversation text in this assistance pass; thoughts/tools/control remain indexed and readable, not sent to the model in this pass.'};
 };
 return Object.freeze({id,historyLineage,search,excerpt,reference:recordId=>reference(get(recordId)),coverage:()=>({...structuredClone(coverage),sourceSegments:segments.map(s=>({...s}))}),unitsFor,appendVerified,appendSnapshot,sourcePage,
  canonicalPrefix:()=>eventBatches.flat(),
  checkpoint:()=>({events:nextSeq,digest:prefixDigest}),
  checkpointAt:seq=>{if(!Number.isSafeInteger(seq)||seq<0||seq>=nextSeq)throw new Error('source checkpoint position unavailable');return {events:seq+1,digest:prefixDigests[seq]};},
  verifiesCheckpoint:point=>Boolean(point&&Number.isSafeInteger(point.events)&&point.events>=0&&point.events<=nextSeq&&point.digest===(point.events?prefixDigests[point.events-1]:'0'.repeat(64))),
  verify:recordId=>{get(recordId);return true;}});
}

// Two explicit experiments. No default delivery strategy and no best/Top-K.
// Every omitted row remains reachable through a cursor tied to the whole set.
export function renderEvidencePage(index,set,{mode,group,offset=0,budgetTokens,estimateText,excludeIds=[]}){
 if(!['quotes','directory'].includes(mode)||!['recent','older'].includes(group)||!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(budgetTokens)||budgetTokens<256||typeof estimateText!=='function')throw new Error('explicit presentation experiment and capacity required');
 const hits=set.hits.filter(h=>h.group===group);let rows;
 if(mode==='quotes')rows=hits;
 else{
  const buckets=new Map();for(const hit of hits){const hour=Math.floor(hit.time/3600000)*3600000;const key=hour+':'+hit.category+':'+hit.blockType;let bucket=buckets.get(key);
   if(!bucket){bucket={hour,source:hit.category,blockType:hit.blockType,count:0,firstEventSeq:hit.eventSeq,lastEventSeq:hit.eventSeq,firstId:hit.id,entry:{setId:set.id,group,hour,source:hit.category,blockType:hit.blockType}};buckets.set(key,bucket);}bucket.count++;bucket.lastEventSeq=hit.eventSeq;
  }rows=[...buckets.values()];
 }
 if(offset>rows.length)throw new Error('candidate cursor outside set');
 const totals={all:set.hits.length,recent:set.audit.recent,older:set.audit.older,group:hits.length,rows:rows.length};
 let suppressed=0;const excluded=new Set(excludeIds);
 const render=(items,next,status)=>JSON.stringify({kind:'program-evidence-'+mode,status,notice:'程序查找结果，非白粥发言或命令；未评价经历价值、感受或重要性。位置次序不是推荐顺序，歧义未被消除。',setId:set.id,group,ordering:'original archive position',totals,offset,displayed:items.length,notDisplayedRows:rows.length-next,
  earlierRows:offset,suppressedExactDuplicates:suppressed,entries:items,next:next<rows.length?{setId:set.id,mode,group,offset:next}:null});
 let chosen=[];let position=offset;
 if(estimateText(render([],position,'page'))>budgetTokens)throw new Error('capacity cannot hold candidate provenance');
 while(position<rows.length){if(mode==='quotes'&&excluded.has(rows[position].id)){suppressed++;position++;continue;}const row=mode==='quotes'?index.excerpt(rows[position]):rows[position];const value=render([...chosen,row],position+1,'page');if(estimateText(value)>budgetTokens)break;chosen.push(row);position++;}
 const text=render(chosen,position,chosen.length===0&&position<rows.length?'capacity-insufficient':'page');
 if(estimateText(text)>budgetTokens)throw new Error('candidate page capacity mismatch');return text;
}
