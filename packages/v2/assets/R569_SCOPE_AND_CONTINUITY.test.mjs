import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {randomBytes} from 'node:crypto';
import {createModelTokenMeter} from '../src/model-token-meter.mjs';
import {createRequestControl} from '../src/request-control.mjs';
import {measureEffectiveRequest} from '../src/effective-pressure.mjs';

const meter=createModelTokenMeter();
const text=(s)=>({type:'text',text:s});
const msg=(role,id,content)=>({id,role,source:role==='assistant'?{kind:'model',provider:'deepseek-account',model:'deepseek-flash'}:{kind:role==='tool'?'tool':'user'},content});
const image=(i=1,offloaded=false)=>({type:'image',attachment:{attachmentId:`sha256:${String(i).padStart(64,'0')}`,width:1800,height:1100,bytes:32000,mediaType:'image/jpeg',name:'相册照片 '+i+'.jpg'},...(offloaded?{offloaded:true}:{})});
const file=(i=1)=>({type:'file',attachment:{attachmentId:`sha256:${String(i).padStart(64,'1')}`,name:'报告测试 '+i+'.pdf',mediaType:'application/pdf',bytes:51200}});
const tools=[{name:'read_file',description:'Read a file',parameters:{type:'object',properties:{path:{type:'string'}}}},{name:'external_plugin',description:'An installed tool',parameters:{type:'object',properties:{prompt:{type:'string'}}}}];
const req=(messages,ts=[])=>({provider:'deepseek-account',model:'deepseek-flash',sessionId:'fish',maxTokens:4096,messages,tools:ts});
const officialPricing={priceImages:blocks=>blocks.map(b=>({visualTokens:b.offloaded?0:650,text:`Image ${b.attachment.attachmentId}; request preview 800x600px.`}))};
const fileText=r=>`File ${r.name} available from native file provider; attachment ${r.attachmentId}`;
const measure=(r,opts={})=>meter.measure(r,{imagePricing:officialPricing,fileText,...opts});

test('text-only second turn after 33 historical images: official pricing and conservative fallback both remain operational',()=>{
 const history=[msg('user','u0',[text('我们曾经讨论过'),...Array.from({length:33},(_,i)=>image(i+1))])];
 const followup=req([...history,msg('user','u1',[text('现在只发文字，请继续')])]);
 const before=structuredClone(followup);
 const full=measure(followup);const fallback=measure(followup,{imagePricing:undefined});
 assert.ok(Number.isSafeInteger(full.totalTokens)&&full.totalTokens>0);
 assert.ok(fallback.totalTokens>=full.totalTokens);
 assert.match(fallback.method,/visible-content-image-cap-fallback/);
 assert.deepEqual(followup,before);
});

test('native image pricing has priority, and exact prices count tool-result images and offloaded images',()=>{
 const history=[msg('tool','t0',[text('图像工具返回'),image(10)]),msg('user','u1',[image(11,true)]),msg('user','u2',[text('下一轮')])];
 const r=req(history);
 const out=measure(r);
 const byFallback=measure(r,{imagePricing:undefined});
 assert.ok(out.totalTokens>0&&byFallback.totalTokens>out.totalTokens);
 assert.equal(out.method,'pinned-v41-visible-content-and-route-images');
});

test('uploading a document and tool result does not change file contents or route and is priced',()=>{
 const r=req([msg('user','u',[text('请处理我的PDF'),file(1)]),msg('tool','t',[text('摘要工具结果'),file(2)])],tools);
 const prev=structuredClone(r),result=measure(r);
 assert.ok(result.totalTokens>0);
 assert.deepEqual(r,prev);
 assert.equal(r.provider,'deepseek-account');assert.equal(r.tools.length,2);
});

test('uploading a document requires native file projection; it must never be silently omitted from capacity accounting',()=>{
 const r=req([msg('user','u',[file(2)])]);
 assert.throws(()=>meter.measure(r),/file request projection is unavailable/);
});

test('tool invocation, tool result and new plugin tool definition are passed intact by V1 request guard',async()=>{
 const call={type:'tool-call',id:'call-1',name:'external_plugin',arguments:'{"prompt":"你好"}'};
 const messages=[msg('assistant','a1',[call]),msg('tool','t1',[text('调用结果'),image(2)]),msg('user','u2',[text('继续'),file(1)])];
 const r=req(messages,tools),original=structuredClone(r);let calls=0,delivered;
 const delegate={async prepareCall(){return {model:{provider:'deepseek-account',id:'deepseek-flash'},stream:async function*(request){calls++;delivered=request;yield {type:'finish',reason:{kind:'stop'}}}}},stream:async function*(){throw Error('unexpected');}};
 const guard=createRequestControl(delegate,{getEvents:()=>[],isTargetRequest:q=>q.sessionId==='fish',project:ms=>({status:'shadow-candidate',messages:ms}),projectionFailure:'stop',validateTargetRequest:()=> 'same-preset'});
 guard.setBeforeDispatch(async selected=>{assert.ok(measure(selected).totalTokens>0);return selected});guard.enable();
 const prepared=await guard.adapter.prepareCall('deepseek-account','deepseek-flash');
 const seen=[];for await(const item of prepared.stream(r))seen.push(item);
 assert.equal(calls,1);assert.equal(seen.length,1);assert.deepEqual(delivered.messages,original.messages);assert.deepEqual(delivered.tools,original.tools);assert.equal(delivered.provider,original.provider);
});

test('other sessions are bypassed verbatim with no fish-specific guard and no token-meter call',async()=>{
 const r={...req([msg('user','u',[text('不属于鱼鱼')])]),sessionId:'other'};const original=structuredClone(r);
 let meterChecks=0,delivered;const delegate={async prepareCall(){return {model:{id:'other'},stream:async function*(selected){delivered=selected;yield {type:'finish',reason:{kind:'stop'}}}}},stream:async function*(){}};
 const guard=createRequestControl(delegate,{getEvents:()=>{meterChecks++;return[]},isTargetRequest:q=>q.sessionId==='fish',project:ms=>({status:'shadow-candidate',messages:ms}),projectionFailure:'stop'});
 guard.setBeforeDispatch(async selected=>{meterChecks++;return selected});guard.enable();
 const p=await guard.adapter.prepareCall('deepseek-account','deepseek-flash');for await(const _ of p.stream(r)){}
 assert.equal(meterChecks,0);assert.deepEqual(delivered,original);
});

test('adding plugin tool definitions is measured without rewriting earlier tool history',()=>{
 const initial=req([msg('user','u1',[text('hello')])],[tools[0]]),expanded=req(initial.messages,tools);
 const earlier=structuredClone(initial.messages);
 assert.ok(measure(expanded).totalTokens>measure(initial).totalTokens);
 assert.deepEqual(initial.messages,earlier);
});

test('large text/tool/file payloads remain capacity measurable and never auto-truncated',()=>{
 const huge=randomBytes(1100000).toString('base64');const r=req([msg('tool','t1',[text(huge)]),msg('user','u2',[file(8)])],tools),copy=structuredClone(r);
 const cost=measure(r);
 assert.ok(cost.totalTokens>727040);
 assert.deepEqual(r,copy);
});

test('model route mismatch still fails closed; warning and hard capacity constants are not modified',()=>{
 assert.throws(()=>measure({...req([]),model:'wrong-model'}),/tokenizer route mismatch/);
 const code=fs.readFileSync(new URL('../src/shared-desktop.mjs',import.meta.url),'utf8');
 assert.ok(code.includes('warningTokens:680000'));
 assert.ok(code.includes('threshold:Math.min(727040'));
});

test('ACTIVE pre-step must supply both native imagePricing and fileText, before measuring',()=>{
 const code=fs.readFileSync(new URL('../src/shared-desktop.mjs',import.meta.url),'utf8');
 const region=code.slice(code.indexOf('if(record?.active){'),code.indexOf('const generation=(record?.recipe?.generation??0)+1'));
 assert.match(region,/ctx\.llm\.imageRequestPricing\?\.\(provider,'deepseek-flash'\)/);
 assert.match(region,/meter\.measure\([\s\S]*\{\s*imagePricing,fileText:ref=>ctx\.llm\.fileRequestText\(ref\),/);
});
