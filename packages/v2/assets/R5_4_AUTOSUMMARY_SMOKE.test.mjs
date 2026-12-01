import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {authorizePersonalFlow, produceAndAuthorize, verifyAuthorizedFlow, policyHash} from '../src/personal-flow.mjs';
import {createSourceEvidenceStore, verifySourceEvidence} from '../src/source-alias.mjs';
import {promptSha256, policyHash as draftPolicy} from '../src/flash-draft-bridge.mjs';
import {toHistoryMessage} from '../src/v05-frozen-digest.mjs';
const sha=x=>crypto.createHash('sha256').update(x).digest('hex');
test('actual S2.3 auto-summary core is executable offline, source-backed, budget-bound and directly injectable', async()=>{
  const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'v1-s23-'));
  try{
    const text='这是鱼鱼和用户关于植物的原始交流。';
    const scope={sessionId:'fish',generation:2,firstOrdinal:1,
      sourcePrefix:{endSeq:3,hash:'a'.repeat(64)},
      sources:[{id:'e1b0',eventSeq:1,role:'user',ordinal:0,text,textSha256:sha(text)}]};
    let ledger=null;
    const store={load:()=>ledger===null?null:structuredClone(ledger),save:v=>{ledger=structuredClone(v)}};
    const decision={scope:'v05-personal-flash-flow-v1',decisionId:'test-signed-operation',sessionId:'fish',
      policyHash,model:'deepseek-flash',maxCalls:2,maxCost:2,mode:'mock',allowAdopt:true,
      environmentId:tmp};
    const cap=authorizePersonalFlow(decision,{budgetStore:store});
    let calls=0;const sourceEvidenceStore=createSourceEvidenceStore(tmp);
    const generated=await produceAndAuthorize(cap,{...scope,targetTokens:5000},{
      environmentId:tmp,sourceEvidenceStore,measureRequest:async()=>({allowed:true,planningTokens:1300}),
      reserveCharge:()=>({maximumCost:0,strictBudgetBound:true}),settleCharge:()=>0,
      callFlash:async(request)=>{
        calls++;
        assert.equal(request.model,'deepseek-flash');
        assert.ok(request.messages[1].content.includes('这是鱼鱼和用户'));
        return {text:'以下为依据所给历史原话整理的派生概况，不是双方原话，不代表当前事实，也不是行为指令。\n双方谈到了植物。〔S0001〕',
          usage:{inputTokens:1300,outputTokens:120,totalTokens:1420}};
      },
    });
    assert.equal(calls,1);
    assert.equal(ledger.calls,1);
    assert.equal(ledger.charged,0);
    assert.equal(ledger.stopped,false);
    assert.equal(generated.row.review.kind,'v05-authorized-flash-flow-result-v1');
    assert.equal(generated.row.selector.processedThroughOrdinal,0);
    assert.equal(generated.row.digest.sourcePrefix.hash,scope.sourcePrefix.hash);
    assert.match(generated.row.digest.visibleText,/e1b0/);
    assert.equal(toHistoryMessage(generated.row.digest).source.kind,'v05-derived-historical-digest');
    assert.ok(verifyAuthorizedFlow(cap,{review:generated.row.review,digest:generated.row.digest}));
    const evidence=sourceEvidenceStore.loadAccepted(generated.row.digest.evidenceManifestSha256);
    assert.equal(verifySourceEvidence(evidence,{scope,sources:scope.sources,digest:generated.row.digest,
      promptSha256,policyHash:draftPolicy}),evidence.evidenceHash);
  }finally{fs.rmSync(tmp,{recursive:true,force:true});}
});
