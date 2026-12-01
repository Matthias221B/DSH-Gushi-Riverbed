import test from 'node:test';
import assert from 'node:assert/strict';
import {createModelTokenMeter} from '../src/model-token-meter.mjs';
import {readFileSync} from 'node:fs';
const meter=createModelTokenMeter();
const msg=(id,role,content)=>({id,role,source:{kind:role==='user'?'user':role==='tool'?'tool':'model'},content});
const config={provider:'deepseek-account',model:'deepseek-flash',maxTokens:256000};
const txt=text=>({type:'text',text});
const reasoning=text=>({type:'reasoning',text});
const im={type:'image',attachment:{attachmentId:'sha256:'+('a'.repeat(64)),width:900,height:700,mediaType:'image/jpeg'}};
const pricing={priceImages:images=>images.map(()=>({visualTokens:780,text:'native image handle'}))};

test('v2 counts model-visible payload and tool schema only; capacity headroom is not counted twice',()=>{
 const q={...config,tools:[{name:'find',description:'read-only search',parameters:{type:'object'}}],messages:[msg('u1','user',[txt('鱼鱼，你好'),im]),msg('a1','assistant',[reasoning('先回答问题'),txt('你好')])]};
 const result=meter.measure(q,{imagePricing:pricing});
 assert.equal(result.uncertaintyTokens,0);
 assert.equal(result.protocolAllowance,0);
 assert.equal(result.totalTokens,result.messageTokens+result.toolTokens);
 assert.equal(result.method,'pinned-v41-visible-content-and-route-images');
 const old=meter.measureLegacy(q,{imagePricing:pricing});
 assert.ok(old.totalTokens>result.totalTokens);
 assert.ok(old.uncertaintyTokens>0);
 assert.deepEqual(q.messages[0].content[1],im,'never mutate the retained image block');
});

test('image route is preferred; fallback only retains a documented 1024-token max per image',()=>{
 const q={...config,messages:[msg('u1','user',[txt('发照片'),im])],tools:[]};
 const exact=meter.measure(q,{imagePricing:pricing});
 const fallback=meter.measure(q);
 assert.ok(fallback.totalTokens>=exact.totalTokens);
 assert.ok(fallback.totalTokens-exact.totalTokens<1300,'one image fallback must not multiply cost by arbitrary 2x');
});

test('file projection fails closed when missing; native file text is counted when present',()=>{
 const f={type:'file',attachment:{attachmentId:'sha256:'+('b'.repeat(64)),name:'note.txt'}};
 const q={...config,messages:[msg('u1','user',[f])],tools:[]};
 assert.throws(()=>meter.measure(q),/file request projection is unavailable/);
 assert.ok(meter.measure(q,{fileText:()=> 'the full projected file text'}).totalTokens>0);
});

test('old and new meters stay separate so an authenticated legacy base quote can be replayed',()=>{
 const q={...config,tools:[],messages:[msg('u1','user',[txt('历史原话'),reasoning('以前的推理')])]};
 const old=meter.measureLegacy(q),current=meter.measure(q);
 assert.notEqual(old.totalTokens,current.totalTokens);
 assert.equal(meter.measureLegacy(q).totalTokens,old.totalTokens);
 const context=readFileSync(new URL('../src/generation-context.mjs',import.meta.url),'utf8');
 assert.match(context,/saved\.recipe\.meterRevision!==2/);
 assert.match(context,/validatingLegacyReceipt=false/);
 assert.match(context,/owner\.candidate\.facts\.newGeneration\?\{meterRevision:2\}/);
});
