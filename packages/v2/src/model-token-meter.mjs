import fs from 'node:fs';import crypto from 'node:crypto';
import {Tokenizer} from '../vendor/hf-tokenizers-0.2.0/tokenizers.mjs';
import {measureEffectiveRequest} from './effective-pressure.mjs';

const HASHES={tokenizer:'c90dfa01249db1be4245780a052ede752e1361c612ac6d08e2bdada7d599476b',config:'6ac8c8dc065ed118161d02dd532749ae3f52c243deac27872134fae2f50d8547'};
let sharedTokenizer;
function loadModelTokenizer(){
 const read=(name,file)=>{const bytes=fs.readFileSync(new URL('../assets/deepseek-v41-flash-1017/'+file,import.meta.url));if(crypto.createHash('sha256').update(bytes).digest('hex')!==HASHES[name])throw new Error('pinned tokenizer integrity mismatch');return JSON.parse(bytes.toString('utf8'));};
 return sharedTokenizer??=new Tokenizer(read('tokenizer','tokenizer.json'),read('config','tokenizer_config.json'));
}
export function createModelTokenMeter(){
 const cache=new Map();let cacheHits=0,encodes=0;
 const MAX_CACHE_ENTRIES=32768;
 const count=text=>{const key=crypto.createHash('sha256').update(text).digest('hex');const hit=cache.get(key);if(hit!==undefined){cacheHits++;cache.delete(key);cache.set(key,hit);return hit;}const n=loadModelTokenizer().encode(text,{add_special_tokens:false}).ids.length;if(!Number.isSafeInteger(n)||n<0)throw new Error('invalid local tokenizer result');encodes++;if(cache.size>=MAX_CACHE_ENTRIES)cache.delete(cache.keys().next().value);cache.set(key,n);return n;};
 function measureLegacy(request,{imagePricing,fileText}={}){
  if(request.provider!=='deepseek-account'||request.model!=='deepseek-flash')throw new Error('tokenizer route mismatch; refusing guessed model accounting');
  // DeepSeek's published V4.1 vision accounting caps one retained image at
  // 1024 tokens. A route can legally omit imageRequestPricing (e.g. during a
  // provider/Plugin reload). Never price such an image at zero or block a
  // normal text turn solely because the optional pricing seam is unavailable.
  // Reserve 2048 per occurrence (vision cap + conservative textual/path
  // envelope) *in addition* to tokenizing its full durable metadata. This
  // fallback is explicitly an estimate, not a claim of exact wire accounting.
  const fallbackImagePricing={priceImages:images=>images.map(block=>({
   visualTokens:2048,
   text:JSON.stringify(block.attachment),
  }))};
  const imagesPresent=request.messages.some(m=>m.content.some(b=>b.type==='image'));
  const resolvedImagePricing=imagePricing??(imagesPresent?fallbackImagePricing:undefined);
  const content=blocks=>blocks.reduce((sum,b)=>sum+32+count(JSON.stringify(b)),0);
  const measured=measureEffectiveRequest(request,{estimateMessage:m=>32+content(m.content),estimateContent:content,estimateToolsTokens:({tools})=>tools?.length?256*tools.length+count(JSON.stringify(tools)):0,imagePricing:resolvedImagePricing,fileText});
  // Covers server/protocol formatting differences without calling raw bytes
  // model tokens. This allowance supplements the unchanged capacity reserve.
  const protocolAllowance=4096,uncertaintyTokens=Math.ceil(measured.totalTokens*.1);
  return {...measured,localStructuredTokens:measured.totalTokens,protocolAllowance,uncertaintyTokens,totalTokens:measured.totalTokens+protocolAllowance+uncertaintyTokens,method:imagesPresent&&!imagePricing?'pinned-v41-tokenizer-conservative-image-fallback':'pinned-v41-tokenizer-plus-explicit-protocol-allowance',serviceMeasured:false};
 }
 // Count model-visible content, not the complete durable JSON wrapper.
 // The capacity threshold already reserves 256000 output + 65536 headroom.
 const content=blocks=>blocks.reduce((sum,b)=>{
  let tokens;
  if(b.type==='text'||b.type==='reasoning')tokens=count(b.text);
  else if(b.type==='tool-call')tokens=count(b.name)+count(b.arguments);
  else if(b.type==='image'||b.type==='file')tokens=count(JSON.stringify(b.attachment));
  else tokens=count(JSON.stringify(b));
  return sum+4+tokens;
 },0);
 function measure(request,{imagePricing,fileText}={}){
  if(request.provider!=='deepseek-account'||request.model!=='deepseek-flash')throw new Error('tokenizer route mismatch; refusing guessed model accounting');
  const imagesPresent=request.messages.some(m=>m.content.some(b=>b.type==='image'));
  // Fallback is a conservative maximum for the pinned V4.1 image path.
  // The route's exact image pricing remains authoritative whenever available.
  const fallbackImagePricing={priceImages:images=>images.map(b=>({visualTokens:1024,text:JSON.stringify(b.attachment)}))};
  const measured=measureEffectiveRequest(request,{
   estimateMessage:m=>4+content(m.content),estimateContent:content,
   estimateToolsTokens:({tools})=>tools?.length?4+count(JSON.stringify(tools)):0,
   imagePricing:imagePricing??(imagesPresent?fallbackImagePricing:undefined),fileText,
  });
  return {...measured,localStructuredTokens:measured.totalTokens,protocolAllowance:0,uncertaintyTokens:0,
   totalTokens:measured.totalTokens,
   method:imagesPresent&&!imagePricing?'pinned-v41-visible-content-image-cap-fallback':'pinned-v41-visible-content-and-route-images',serviceMeasured:false};
 }
 return {measure,measureLegacy,count,get status(){return {model:'DeepSeek-V4.1-Flash-1017',revision:'1bae0e1088993b9b82de08f59de5be5a34e42170',cachedFragments:cache.size,cacheHits,encodes,networkCalls:0,inferenceCalls:0};}};
}
