import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {admissionForEnrollment,enrollmentContract} from '../src/controlled-enrollment.mjs';

const sha=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex');

test('already ACTIVE R6 enrollment is restored read-only from durable receipt; no fresh permit, no reset',()=>{
 const sessionId='fish',header={id:sessionId},point={events:345,hash:'immutable-native-prefix'};
 const index={id:'index-1',checkpoint:()=>point,verifiesCheckpoint:other=>sha(other)===sha(point)};
 const presetId='standard',protectedProvider='deepseek-account';
 const actualPolicy={enabled:true,extraMode:'minimum',warningTokens:680000,preserveNativeCheckpoints:true};
 const contract=enrollmentContract({sessionId,index,sourceHeader:header,protectedProvider,presetId});
 const original={version:1,scope:'r6-controlled-shadow-enrollment-v1',phase:'ACTIVE',contract,contractHash:sha(contract),nonceHash:'old-valid-nonce-hash'};
 let writes=0;
 const store={load:()=>structuredClone(original),save:()=>{writes++}};
 const prior={controlledEnrollment:{contractHash:original.contractHash,nonceHash:original.nonceHash}};
 const adm=admissionForEnrollment({store,prior,sessionId,index,sourceHeader:header,protectedProvider,presetId,actualPolicy});
 assert.equal(adm.fresh,false);adm.assert();assert.equal(writes,0);
 assert.deepEqual(adm.stamp,prior.controlledEnrollment);
 assert.deepEqual(store.load(),original);
});
