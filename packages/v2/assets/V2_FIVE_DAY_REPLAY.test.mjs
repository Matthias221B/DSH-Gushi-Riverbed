/** Read-only replay against existing FIVE selected daybooks + four M1 drafts.
 * No source texts are embedded in this package. Provide source directory and
 * M1 candidate directory containing copied regression inputs. */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {planV2Overview,inspectV2Overview} from '../src/v2-summary-plan.mjs';
const sha=s=>crypto.createHash('sha256').update(s).digest('hex');
const dir=process.argv[2],candidatesDir=process.argv[3];
if(!dir||!candidatesDir)throw Error('USAGE: node assets/V2_FIVE_DAY_REPLAY.test.mjs <five-selected-daybooks-dir> <four-M1-candidates-dir>');
const manifest=[['2026-10-25','2026-10-25__6(1).txt','25'],['2026-10-26','2026-10-26__26A.txt','26A'],['2026-10-27','2026-10-27__A(1).txt','27'],['2026-10-29','2026-10-29__D(1).txt','29'],['2026-10-30','2026-10-30__30A.txt','30']];
const days=manifest.map(([date,file,sourceLabel])=>{const text=fs.readFileSync(path.join(dir,file),'utf8');return {date,kind:'selected-daybook',sourceLabel,text,sha256:sha(text)};});
const plan=planV2Overview({days}),files=['M1-A_H(20261114-103449).txt','M1-B_H2.txt','M1-C_H3.txt','M1-D_F(1).txt'];
let passed=0;
for(const file of files){const text=fs.readFileSync(path.join(candidatesDir,file),'utf8');
 try{const result=inspectV2Overview(plan,{text,finished:true,finishReason:'stop'});console.log('PASS',file,JSON.stringify(result));passed++;}
 catch(e){console.error('FAIL',file,e.code??e.message);process.exitCode=1;}}
console.log(`REAL_FILE_REPLAY ${passed}/${files.length}; sourceMaterialHashes=${JSON.stringify(days.map(({date,sha256})=>({date,sha256})))}`);
if(passed!==files.length)process.exitCode=1;
