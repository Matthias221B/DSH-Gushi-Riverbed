/** Immutable generation-bound selection, independent of the changing live request tail. */
import {v1SessionHash} from './v05-frozen-digest.mjs';
const fail=(s)=>{throw Object.assign(new Error(s),{code:s});};
const isObj=x=>x&&typeof x==='object'&&!Array.isArray(x);
const strict=(v,keys)=>isObj(v)&&Object.keys(v).sort().join('|')===keys.slice().sort().join('|');
const HEX=/^[a-f0-9]{64}$/;
export function validatePreparedSelector(selector,digest){
 if(!strict(selector,['sessionHash','generation','processedThroughOrdinal','sourcePrefixHash'])||
  !HEX.test(selector.sessionHash)||!HEX.test(selector.sourcePrefixHash)||
  !Number.isSafeInteger(selector.generation)||selector.generation<1||
  !Number.isSafeInteger(selector.processedThroughOrdinal)||selector.processedThroughOrdinal<0)
  fail('V05_PREPARED_SELECTOR_INVALID');
 if(!digest||digest.sessionHash!==selector.sessionHash||
  digest.processedThroughOrdinal!==selector.processedThroughOrdinal||
  digest.sourcePrefix?.hash!==selector.sourcePrefixHash)
  fail('V05_PREPARED_SOURCE_BINDING_CONFLICT');
 return selector;
}
export function createPreparedV05Provider(rows){
 if(!Array.isArray(rows)||rows.length>10000)fail('V05_PREPARED_SET_INVALID');
 const entries=new Map();
 for(const item of rows){
  if(!strict(item,['selector','digest']))fail('V05_PREPARED_ENTRY_INVALID');
  validatePreparedSelector(item.selector,item.digest);
  const {sessionHash,generation,processedThroughOrdinal}=item.selector;
  const key=JSON.stringify([sessionHash,generation,processedThroughOrdinal]);
  if(entries.has(key))fail('V05_DUPLICATE_GENERATION_SELECTOR');
  entries.set(key,structuredClone(item.digest));
 }
 return Object.freeze(function preparedHistoryDigest({sessionId,generation,processedThroughOrdinal}){
  const row=entries.get(JSON.stringify([v1SessionHash(sessionId),generation,processedThroughOrdinal]));
  return row?structuredClone(row):null;
 });
}
