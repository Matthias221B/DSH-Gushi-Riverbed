import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {createAppendOnlySourceProof} from '../src/append-only-source-proof.mjs';
const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const deepFreeze = o => { if(o&&typeof o==='object'&&!Object.isFrozen(o)){ for(const x of Object.values(o))deepFreeze(x); Object.freeze(o);}return o;};
const raw = n => ({type:'tool/result',seq:n,time:n,data:{a:'test',nested:[{contents:'abc'+n}]}});

test('append-only frozen source: exact hash of full JSON array, and prior-cut proof',()=>{
 const session={};const src=Array.from({length:50},(_,i)=>deepFreeze(raw(i)));
 const guard=createAppendOnlySourceProof(src.slice(0,45));
 let snapshot=Object.freeze(src.slice(0,50));const first=guard.observe(session,snapshot);
 assert.equal(first.revision,hash(snapshot));assert.equal(first.prefixHashAt(50),hash(snapshot));
 const next=deepFreeze(raw(50));snapshot=Object.freeze([...snapshot,next]);const second=guard.observe(session,snapshot);
 assert.equal(second.revision,hash(snapshot));assert.equal(second.prefixHashAt(50),first.revision);
 assert.equal(second.validatedSeq,true);
});
test('identity change, rollback, untrusted mutation all fail or use full fallback',()=>{
 const a={};const src=Array.from({length:20},(_,i)=>deepFreeze(raw(i)));
 const guard=createAppendOnlySourceProof(src.slice(0,15));
 const current=Object.freeze([...src]);guard.observe(a,current);
 const bad=Object.freeze([...src]);bad[0] // baseline proof remains identical after owner change
 assert.equal(guard.observe({},bad).revision,hash(bad));
 const tampered=Object.freeze([{...src[0],data:{changed:1}},...src.slice(1)]);
 assert.throws(()=>guard.observe({},tampered),/V1_SHARED_LIVE_NATIVE_PREFIX_CHANGED/);
 const mutable=src.map(e=>({...e}));
 const f=guard.observe(a,mutable);assert.equal(f.validatedSeq,false);
});
test('rejected unfinished/corrupted seq at live append',()=>{
 const s={};const all=Object.freeze(Array.from({length:3},(_,i)=>deepFreeze(raw(i))));
 const guard=createAppendOnlySourceProof(all.slice(0,2));guard.observe(s,all);
 const invalid=Object.freeze([...all,deepFreeze({...raw(3),seq:9})]);
 assert.equal(guard.observe(s,invalid).validatedSeq,false);
});

test('bounded committed-prefix checkpoints remain exact after many normal appends', () => {
 const initial=Array.from({length:10},(_,i)=>deepFreeze(raw(i)));
 const proof=createAppendOnlySourceProof(initial);
 const owner={};
 let events=Object.freeze([...initial]);
 let q=proof.observe(owner,events);
 const firstHash=q.revision;
 for(let i=10;i<110;i++){
  events=Object.freeze([...events,deepFreeze(raw(i))]);
  q=proof.observe(owner,events);
  assert.equal(q.validatedSeq,true);
  assert.equal(q.revision,hash(events));
 }
 assert.equal(q.prefixHashAt(10),firstHash);
 assert.equal(q.prefixHashAt(100),hash(events.slice(0,100)));
});

test('old checkpoints correctly fall back after bounded eviction without losing protection',()=>{
 const initial=Array.from({length:4},(_,i)=>deepFreeze(raw(i)));
 const proof=createAppendOnlySourceProof(initial);
 const owner={};let events=Object.freeze([...initial]);
 proof.observe(owner,events);
 for(let i=4;i<150;i++){
  events=Object.freeze([...events,deepFreeze(raw(i))]);
  proof.observe(owner,events);
 }
 const q=proof.observe(owner,events);
 assert.equal(q.prefixHashAt(4),hash(initial));
 assert.equal(q.revision,hash(events));
});
