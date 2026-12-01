import {verifySourceMap,evidenceHash} from './source-alias.mjs';
const fail=code=>{throw Object.assign(new Error(code),{code});};
const tokenPattern=/^[sSdDＳｓＤｄ][0-9０-９]+$/;
const normalize=token=>token.replace(/[Ｓｓ]/g,'S').replace(/[Ｄｄ]/g,'D').replace(/[０-９]/g,c=>String(c.charCodeAt(0)-0xff10)).toUpperCase();
export function citationPresentation(text,prefix,allowed){
 const numeric=new Map();
 for(const alias of allowed){const key=Number(alias.slice(1));if(!Number.isSafeInteger(key)||numeric.has(key))fail('V2_SOURCE_REFERENCE_AMBIGUOUS');numeric.set(key,alias);}
 const references=[],spans=[];const resolved=text.replace(/〔([^〔〕\r\n]*)〕|\[([^\[\]\r\n]*)\]/g,(whole,a,b,offset)=>{
  const body=a??b,tokens=body.trim().split(/[、,，;；\s]+/).filter(Boolean);
  if(!tokens.some(t=>tokenPattern.test(t)&&normalize(t).startsWith(prefix)))return whole;
  if(!tokens.length||tokens.some(t=>!tokenPattern.test(t)||!normalize(t).startsWith(prefix)))fail('V2_RESULT_SOURCE_NOT_TRACEABLE');
  const aliases=tokens.map(token=>{
   const key=Number(normalize(token).slice(1)),alias=numeric.get(key);
   if(!Number.isSafeInteger(key)||!alias)fail('V2_RESULT_SOURCE_NOT_TRACEABLE');references.push(alias);return alias;
  });
  spans.push({start:offset,end:offset+whole.length,aliases,presentation:tokens});
  return whole.replace(/[sSdDＳｓＤｄ][0-9０-９]+/g,token=>numeric.get(Number(normalize(token).slice(1))));
 });
 if(!references.length)fail('V2_RESULT_EXPLICIT_SOURCES_REQUIRED');
 return {canonicalText:resolved,references:[...new Set(references)],spans};
}
export function makeV2PresentationEvidence(job,rawText){
 verifySourceMap(job.aliasMap,job.scope,job.sources);
 const view=citationPresentation(rawText,'S',new Set(job.aliasMap.entries.map(x=>x.alias))),byAlias=new Map(job.aliasMap.entries.map(x=>[x.alias,x]));
 const nativeReferences=view.references.map(ref=>byAlias.get(ref).nativeId);
 const resolvedText=view.canonicalText.replace(/〔([^〔〕\r\n]*)〕|\[([^\[\]\r\n]*)\]/g,(whole)=>whole.replace(/S\d+/g,token=>byAlias.get(token)?.nativeId??token));
 const payload={version:1,kind:'v2-explicit-source-presentation-v1',aliasMap:job.aliasMap,scope:job.scope,promptSha256:job.promptSha256,
  sourceRequestHash:job.requestHash,rawTextSha256:evidenceHash(rawText),canonicalTextSha256:evidenceHash(view.canonicalText),resolvedTextSha256:evidenceHash(resolvedText),
  referenceAliases:view.references,nativeReferences,presentationSpans:view.spans};
 return {...payload,evidenceHash:evidenceHash(payload)};
}
