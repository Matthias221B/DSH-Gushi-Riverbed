import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {shadowEnrollmentState,shadowGenerationState} from '../src/recall-state.mjs';
import {enrollmentContract,authorizeSyntheticEnrollment,admissionForEnrollment} from '../src/controlled-enrollment.mjs';
const policy={enabled:true,extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true};
function fixture(){
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'v1-r6-disk-'));
 const sessionId='SYNTHETIC_DISK_R6',sourceHeader={id:sessionId};
 const index={id:'stable-index',checkpoint:()=>({events:15000,digest:'f'.repeat(64)}),verifiesCheckpoint:()=>true};
 const store=shadowEnrollmentState(dir),receipt=shadowGenerationState(dir);
 const p={sessionId,index,sourceHeader,protectedProvider:'deepseek-account',presetId:'standard',actualPolicy:policy};
 const contract=enrollmentContract(p),permit=authorizeSyntheticEnrollment({explicitOperatorApproval:'THIS_ISOLATED_OPERATION_ONLY',sessionId,contract});
 return {dir,store,receipt,p,permit};
}
test('crash/cold reopening PENDING does not silently grant ACTIVE',async()=>{
 const f=fixture();try{
  const a=admissionForEnrollment({...f.p,permit:f.permit,store:f.store,prior:null});
  assert.equal(f.store.load().phase,'PENDING');
  const initial=structuredClone(f.store.load());
  await assert.rejects(()=>a.complete(null),{code:'R6_GENERATION_COMMIT_UNCONFIRMED'});
  assert.deepEqual(shadowEnrollmentState(f.dir).load(),initial);
  assert.throws(()=>admissionForEnrollment({...f.p,store:shadowEnrollmentState(f.dir),prior:null}),{code:'R6_PENDING_REQUIRES_MANUAL_REVIEW'});
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
test('persisted native proof permits ACTIVE, cold reopening requires same receipt identity',async()=>{
 const f=fixture();try{
  const a=admissionForEnrollment({...f.p,permit:f.permit,store:f.store,prior:null});
  const r={active:true,controlledEnrollment:a.stamp,committed:{bodyHash:crypto.randomBytes(32).toString('hex')}};
  f.receipt.save(r);
  assert.deepEqual(shadowGenerationState(f.dir).load(),r);
  await a.complete(shadowGenerationState(f.dir).load());
  assert.equal(shadowEnrollmentState(f.dir).load().phase,'ACTIVE');
  const resumed=admissionForEnrollment({...f.p,store:shadowEnrollmentState(f.dir),prior:shadowGenerationState(f.dir).load()});
  assert.equal(resumed.fresh,false);resumed.assert();
  assert.throws(()=>admissionForEnrollment({...f.p,store:f.store,prior:{...r,controlledEnrollment:{contractHash:'bad'}}}),
   {code:'R6_ACTIVE_GENERATION_MISSING_OR_MISMATCH'});
 }finally{fs.rmSync(f.dir,{recursive:true,force:true});}
});
