import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import crypto from 'node:crypto';
const source=fs.readFileSync(new URL('../src/shared-desktop-preset.mjs',import.meta.url),'utf8');
const start=source.indexOf('export function nativeClassesForSingleSession(');
const end=source.indexOf('export default class SharedPresetOwner');
assert.ok(start>=0&&end>start);
const code=source.slice(start,end).replace(/^export /,'')+'\nreturn nativeClassesForSingleSession;';
const fn=new Function('fail','randomUUID',code)(c=>{throw new Error(c)},crypto.randomUUID);

test('other sessions use exact native superclass compaction methods; target cannot accidentally invoke native compaction',async()=>{
 const observed=[];const native={id:'other'},fish={id:'fish'};
 class Basic{compactIfNeeded(agent,trigger){observed.push(['auto',agent.session.id,trigger]);return 'native-auto';}
  compactNow(agent){observed.push(['manual',agent.session.id]);return 'native-manual';}
  compactRegion(start,end,agent){observed.push(['range',agent.session.id,start,end]);return 'native-range';}}
 class Pruner{pruneSession(session){observed.push(['prune',session.id]);return {pruned:['native'],charsRemoved:128}}}
 const {GuardedNativeCompaction,GuardedNativePruner}=fn({BasicClass:Basic,PrunerClass:Pruner,managed:id=>id==='fish',authorizedSession:()=>true});
 const compactor=new GuardedNativeCompaction(null,{}),pruner=new GuardedNativePruner(null,{});
 assert.equal(await compactor.compactIfNeeded({session:native},'pressure'), 'native-auto');
 assert.equal(compactor.compactNow({session:native}), 'native-manual');
 assert.equal(compactor.compactRegion(2,4,{session:native}), 'native-range');
 assert.deepEqual(pruner.pruneSession(native),{pruned:['native'],charsRemoved:128});
 assert.deepEqual(observed,[['auto','other','pressure'],['manual','other'],['range','other',2,4],['prune','other']]);
 observed.length=0;
 assert.equal(await compactor.compactIfNeeded({session:fish},'pressure'),null);
 assert.deepEqual(pruner.pruneSession(fish),{pruned:[],charsRemoved:0});
 assert.throws(()=>compactor.compactNow({session:fish}),/V1_NATIVE_MANUAL_COMPACTION_FORBIDDEN/);
 assert.equal(observed.length,0);
});
