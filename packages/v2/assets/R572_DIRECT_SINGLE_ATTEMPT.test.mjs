import test from 'node:test';import assert from 'node:assert/strict';
import {assertPreparedV05DirectFlash} from '../src/v05-personal-flow-runtime.mjs';
import {publicFlashTransport} from '../src/flash-draft-bridge.mjs';
const good={provider:'deepseek-account',model:'deepseek-flash',maxTokens:32768};
test('DSH direct prepared single attempt accepts provider default five AGENT retries',()=>{
 assert.equal(assertPreparedV05DirectFlash({config:good,retryPolicy:{mode:'normal',maxRetries:5}}),true);
 assert.equal(assertPreparedV05DirectFlash({config:good,retryPolicy:{mode:'always'}}),true);
 assert.equal(assertPreparedV05DirectFlash({config:good}),true);
});
test('route and output maxima remain enforced',()=>{
 for(const config of [{...good,provider:'wrong'},{...good,model:'unknown'},{...good,maxTokens:32769},{...good,maxTokens:0},{...good,maxTokens:2.5}])
  assert.throws(()=>assertPreparedV05DirectFlash({config}),/V05_PERSONAL_FLOW_PREPARED_ROUTE_OR_RETRY_UNVERIFIED/);
});
test('v05 direct transport dispatches one stream and no agent retries',async()=>{
 let prepared=0,dispatched=0,seen;
 const jobId='v05-draft-job:'+'a'.repeat(64);
 const ctx={
  sessions:{get:()=>undefined},
  llm:{async prepareCall(c){
   prepared++;
   return {config:c,context:{contextWindow:1048576},retryPolicy:{mode:'normal',maxRetries:5},
    stream(options){
     dispatched++;assert.equal(options.sessionId,jobId);assertPreparedV05DirectFlash({config:c});
     return (async function*(){yield {type:'text-delta',text:'single'};yield {type:'finish',reason:{kind:'stop'}};})();
    }};
  }}
 };
 const Llm={createSystemMessage:text=>({role:'system',content:[{type:'text',text}]}),createUserMessage:data=>({role:'user',...data})};
 const run=publicFlashTransport(ctx,Llm,{provider:'deepseek-account',jobId,maxOutputTokens:32768,onPrepared:p=>{seen=p;assertPreparedV05DirectFlash(p);}});
 assert.equal(await run({model:'deepseek-flash',messages:[{content:''},{content:'history'}]}),'single');
 assert.equal(prepared,1);assert.equal(dispatched,1);assert.equal(seen.retryPolicy.maxRetries,5);
 await assert.rejects(run({model:'deepseek-flash',messages:[{content:''},{content:'history'}]}),/FLASH_DRAFT_TRANSPORT_REPLAY/);
});
