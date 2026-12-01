import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Caller supplies an existing shadow-only directory. Fixed basename, atomic
// metadata replacement; never used for original archives, profiles or trees.
function metadataStore(directory,basename){
 const root=fs.realpathSync(directory);const file=path.join(root,basename);
 if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw new Error('recall metadata must not be a link');
 return {load(){
   try{return fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):null;}
   catch(error){throw Object.assign(new Error('V2_STATE_READ_FAILED',{cause:error}),{
    code:'V2_STATE_READ_FAILED',details:{stage:'read-state',stateFile:basename,
     reason:error instanceof SyntaxError?'invalid-json':'filesystem',filesystemCode:error.code??null}});}
  },
  save(value){
   const temp=path.join(root,'.recall-state-'+randomUUID()+'.tmp');let fd;
   try{
    fd=fs.openSync(temp,'wx',0o600);fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);
    fs.closeSync(fd);fd=undefined;fs.renameSync(temp,file);
   }catch(error){
    if(fd!==undefined)try{fs.closeSync(fd);}catch{}
    try{fs.unlinkSync(temp);}catch{}
    throw Object.assign(new Error('V2_STATE_SAVE_FAILED',{cause:error}),{
     code:'V2_STATE_SAVE_FAILED',details:{stage:'save-state',stateFile:basename,filesystemCode:error.code??'UNKNOWN'}});
   }
  },file};
}
export const shadowRecallState=directory=>metadataStore(directory,'recall-delivery-state.json');
export const shadowSourceState=directory=>metadataStore(directory,'base-source-checkpoint.json');
export const shadowGenerationState=directory=>metadataStore(directory,'generation-state-v2.json');

// Append-only query/coordinate audit, not another original-dialogue archive.
export function shadowQueryAudit(directory){
 const root=fs.realpathSync(directory);const file=path.join(root,'query-coordinate-audit.jsonl');
 if(fs.existsSync(file)&&fs.lstatSync(file).isSymbolicLink())throw new Error('query audit must not be a link');
 return {append(value){fs.appendFileSync(file,JSON.stringify(value)+'\n','utf8');},file};
}

export const shadowEnrollmentState=directory=>metadataStore(directory,'controlled-enrollment-v1.json');
export const shadowPersonalFlowBudget=directory=>metadataStore(directory,'personal-flash-flow-budget-v1.json');
// V2 authorization is versioned separately: do not rewrite a persisted v0.5
// one-shot grant whose policy hash is bound to the original generator bytes.
export const shadowV2SummaryBudget=directory=>metadataStore(directory,'v2-summary-budget-v1.json');

export const shadowV2FlowState=directory=>metadataStore(directory,'v2-personal-flow-v1.json');
export const shadowRevisionLineageCache=directory=>metadataStore(directory,'revision-lineage-cache-v1.json');
