// Request-local citation identifiers. No Session writes or semantic approval.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
export const canonical=x=>JSON.stringify(sort(x));
function sort(x){return Array.isArray(x)?x.map(sort):x&&typeof x==='object'?Object.fromEntries(Object.keys(x).sort().map(k=>[k,sort(x[k])])):x;}
export const evidenceHash=x=>crypto.createHash('sha256').update(typeof x==='string'?x:canonical(x)).digest('hex');
const fail=c=>{throw Object.assign(new Error(c),{code:c});},HEX=/^[a-f0-9]{64}$/;
export const aliasProtocol='v81-request-local-source-alias-v1';
export const aliasPolicyHash=evidenceHash({protocol:aliasProtocol,implementation:evidenceHash(fs.readFileSync(new URL(import.meta.url),'utf8'))});
export function makeSourceMap(scope,sources){
 if(!scope?.sessionId||!Number.isSafeInteger(scope.generation)||scope.generation<1||!Number.isSafeInteger(scope.firstOrdinal)||scope.firstOrdinal<1||!Number.isSafeInteger(scope.sourcePrefix?.endSeq)||!HEX.test(scope.sourcePrefix.hash??'')||!Array.isArray(sources)||!sources.length)fail('SOURCE_ALIAS_SCOPE_INVALID');
 const seen=new Set();let lastOrdinal=-1,lastSeq=-1,lastBlock=-1;
 const entries=sources.map((s,i)=>{
  const m=/^e(0|[1-9]\d*)b(0|[1-9]\d*)$/.exec(s.id??''),eventSeq=Number(m?.[1]),blockIndex=Number(m?.[2]);
  if(!m||!Number.isSafeInteger(eventSeq)||!Number.isSafeInteger(blockIndex)||s.eventSeq!==eventSeq||seen.has(s.id)||!['user','assistant'].includes(s.role)||typeof s.text!=='string'||evidenceHash(s.text)!==s.textSha256||!Number.isSafeInteger(s.ordinal)||s.ordinal<0||s.ordinal<lastOrdinal||s.ordinal>=scope.firstOrdinal||eventSeq>scope.sourcePrefix.endSeq||eventSeq<lastSeq||eventSeq===lastSeq&&blockIndex<=lastBlock)fail('SOURCE_ALIAS_NATIVE_SOURCE_CONFLICT');
  seen.add(s.id);lastOrdinal=s.ordinal;lastSeq=eventSeq;lastBlock=blockIndex;
  return {alias:'S'+String(i+1).padStart(4,'0'),nativeId:s.id,eventSeq,blockIndex,role:s.role,ordinal:s.ordinal,textSha256:s.textSha256};
 });
 const payload={schemaVersion:1,protocol:aliasProtocol,aliasPolicyHash,scope:{sessionHash:evidenceHash(JSON.stringify(scope.sessionId)),generation:scope.generation,firstOrdinal:scope.firstOrdinal,sourcePrefix:structuredClone(scope.sourcePrefix)},sourceRowsHash:evidenceHash(sources),entries};
 return {...payload,mapHash:evidenceHash(payload)};
}
export function verifySourceMap(map,scope,sources){
 const expected=makeSourceMap(scope,sources);if(canonical(map)!==canonical(expected))fail('SOURCE_ALIAS_MAP_SOURCE_MISMATCH');return expected;
}
function verifyMapEnvelope(map){
 const {mapHash,...payload}=map??{};
 if(!HEX.test(mapHash??'')||evidenceHash(payload)!==mapHash||map.protocol!==aliasProtocol||map.aliasPolicyHash!==aliasPolicyHash||!Array.isArray(map.entries)||!map.entries.length)fail('SOURCE_ALIAS_MAP_INVALID');
 const aliases=new Set(),ids=new Set();for(const [i,r] of map.entries.entries()){
  if(r.alias!=='S'+String(i+1).padStart(4,'0')||aliases.has(r.alias)||ids.has(r.nativeId)||r.nativeId!==`e${r.eventSeq}b${r.blockIndex}`||!['user','assistant'].includes(r.role)||!HEX.test(r.textSha256??''))fail('SOURCE_ALIAS_MAP_AMBIGUOUS');aliases.add(r.alias);ids.add(r.nativeId);
 }return map;
}
export function resolveAliases(raw,map){
 verifyMapEnvelope(map);if(typeof raw!=='string'||!raw.trim())fail('SOURCE_ALIAS_OUTPUT_EMPTY');
 // Native coordinates belong to the program. A model-written coordinate is
 // never silently substituted, even when it happens to exist in this source.
 if(/\be\d+b\d+\b/.test(raw))fail('SOURCE_ALIAS_NATIVE_REFERENCE_FORBIDDEN');
 const byAlias=new Map(map.entries.map(r=>[r.alias,r])),refs=[],spans=[];
 const resolved=raw.replace(/〔([^〔〕\r\n]*)〕|\[([^\[\]\r\n]*)\]/g,(whole,a,b,offset)=>{
  const body=a??b;if(!/[SsＳｓ][0-9０-９]/.test(body))return whole;
  if(!/^S\d{4,}(?:\s*[,，、;；\s]\s*S\d{4,})*$/.test(body.trim()))fail('SOURCE_ALIAS_CITATION_FORMAT');
  const tokens=body.match(/S\d+/g);for(const id of tokens){if(!byAlias.has(id))fail('SOURCE_ALIAS_UNKNOWN');refs.push(id);}
  spans.push([offset,offset+whole.length]);return whole.replace(/S\d+/g,id=>byAlias.get(id).nativeId);
 });
 if(!refs.length)fail('SOURCE_ALIAS_REFERENCES_REQUIRED');
 for(const match of raw.matchAll(/\b[Ss]\d+\b/g))if(!spans.some(([a,b])=>match.index>=a&&match.index<b))fail('SOURCE_ALIAS_OUTSIDE_CITATION');
 return {resolvedText:resolved,referenceAliases:[...new Set(refs)],nativeReferences:[...new Set(refs.map(id=>byAlias.get(id).nativeId))]};
}
export function makeSourceEvidence(job,rawText){
 verifySourceMap(job.aliasMap,job.scope,job.sources);const result=resolveAliases(rawText,job.aliasMap);
 const payload={schemaVersion:1,protocol:aliasProtocol,aliasMap:job.aliasMap,promptSha256:job.promptSha256,policyHash:job.policyHash,requestHash:job.requestHash,rawText,rawTextSha256:evidenceHash(rawText),...result,resolvedTextSha256:evidenceHash(result.resolvedText)};
 return {...payload,evidenceHash:evidenceHash(payload)};
}
export function verifySourceEvidence(packet,{scope,sources,digest,promptSha256,policyHash}={}){
 const {evidenceHash:receipt,...payload}=packet??{};
 if(!HEX.test(receipt??'')||evidenceHash(payload)!==receipt||packet.protocol!==aliasProtocol||packet.promptSha256!==promptSha256||packet.policyHash!==policyHash||evidenceHash(packet.rawText)!==packet.rawTextSha256||evidenceHash(packet.resolvedText)!==packet.resolvedTextSha256)fail('SOURCE_ALIAS_EVIDENCE_INVALID');
 verifySourceMap(packet.aliasMap,scope,sources);const resolved=resolveAliases(packet.rawText,packet.aliasMap);
 if(canonical(resolved)!==canonical({resolvedText:packet.resolvedText,referenceAliases:packet.referenceAliases,nativeReferences:packet.nativeReferences}))fail('SOURCE_ALIAS_RESOLUTION_CHANGED');
 if(digest&&(digest.evidenceManifestSha256!==receipt||digest.visibleText!=='【旧史摘要候选｜后期整理，非原话、非当前直接记忆】\n'+packet.resolvedText||digest.sessionHash!==packet.aliasMap.scope.sessionHash||digest.processedThroughOrdinal!==scope.firstOrdinal-1||canonical(digest.sourcePrefix)!==canonical(scope.sourcePrefix)))fail('SOURCE_ALIAS_DIGEST_BINDING_CONFLICT');
 return receipt;
}
// Small immutable derived evidence files in the EXISTING state directory.
// Raw conversation blocks are never stored here. Only map hashes/coordinates
// and the generated alias/native drafts; filenames contain no private text.
export function createSourceEvidenceStore(dir){
 if(!fs.existsSync(dir))fs.mkdirSync(dir,{recursive:true});const root=fs.realpathSync(dir);
 const file=(prefix,id)=>{if(!HEX.test(id))fail('SOURCE_ALIAS_STORE_ID_INVALID');return path.join(root,`${prefix}-${id}.json`);};
 const read=f=>{try{const st=fs.lstatSync(f);if(!st.isFile()||st.isSymbolicLink()||st.size>8*1024*1024)fail('SOURCE_ALIAS_STORE_FILE_INVALID');return JSON.parse(fs.readFileSync(f,'utf8'));}catch(e){if(e.code?.startsWith('SOURCE_ALIAS_'))throw e;fail('SOURCE_ALIAS_EVIDENCE_UNREADABLE');}};
 const write=(f,value,immutable=false)=>{
  if(fs.existsSync(f)){const old=read(f);if(immutable){if(canonical(old)!==canonical(value))fail('SOURCE_ALIAS_STORE_CONFLICT');return;}}
  const tmp=file('v05-source-write',crypto.randomBytes(32).toString('hex'));try{fs.writeFileSync(tmp,canonical(value),{flag:'wx',mode:0o600});fs.renameSync(tmp,f);if(canonical(read(f))!==canonical(value))fail('SOURCE_ALIAS_STORE_WRITE_UNCONFIRMED');}catch(e){if(e.code?.startsWith('SOURCE_ALIAS_'))throw e;fail('SOURCE_ALIAS_STORE_WRITE_FAILED');}
 };
 return {
  loadAccepted:id=>read(file('v05-source-evidence',id)),
  begin(job){
   const id=evidenceHash({requestHash:job.requestHash,mapHash:job.aliasMap.mapHash}),f=file('v05-source-pending',id);
   if(fs.existsSync(f))fail('SOURCE_ALIAS_ATTEMPT_ALREADY_RECORDED');
   let state={schemaVersion:1,protocol:aliasProtocol,requestHash:job.requestHash,promptSha256:job.promptSha256,policyHash:job.policyHash,aliasMap:job.aliasMap,status:'prepared'};write(f,state);
   return {generated(rawText){state={...state,status:'generated',rawText,rawTextSha256:evidenceHash(rawText)};write(f,state);},accepted(packet){write(file('v05-source-evidence',packet.evidenceHash),packet,true);state={...state,status:'accepted',evidenceHash:packet.evidenceHash};write(f,state);},rejected(code){state={...state,status:'rejected',failure:typeof code==='string'&&/^[A-Z0-9_]+$/.test(code)?code:'SOURCE_ALIAS_GENERATION_FAILED'};write(f,state);}};
  }
 };
}
