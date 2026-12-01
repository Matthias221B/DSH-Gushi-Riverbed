// Shadow-only comparison. Never used as an admission, capacity or budget gate.
// Stores hashes and numeric measurements in memory, not messages or log files.
export function createRequestMeterAlignment({inspectRequest}={}){
 if(typeof inspectRequest!=='function')throw new TypeError('request inspector required');
 const states=new Map(),pendingByRequest=new WeakMap();
 const stateFor=id=>{let s=states.get(id);if(!s){s={epoch:0,anchor:null,pending:null,samples:0,invalidations:0,observerErrors:0,last:null};states.set(id,s);}return s;};
 const valid=n=>Number.isSafeInteger(n)&&n>=0;
 function invalidate(s,reason){s.epoch++;s.anchor=null;s.pending=null;s.invalidations++;s.lastReset=reason;}
 function settle(s,p){
  if(!p.completed||!p.receipt||p.epoch!==s.epoch||s.pending!==p)return;
  const u=p.receipt,parts=[u.inputTokens,u.cacheReadTokens??0,u.cacheWriteTokens??0];
  if(parts.some(n=>!valid(n))){s.pending=null;s.observerErrors++;return;}
  const inputTokens=parts.reduce((a,b)=>a+b,0);
  if(!valid(inputTokens)){s.pending=null;s.observerErrors++;return;}
  const prediction=s.anchor&&s.anchor.identity===p.identity&&s.anchor.epoch===s.epoch
   ?Math.max(0,s.anchor.inputTokens+p.localTokens-s.anchor.localTokens):null;
  s.last={requestHash:p.requestHash,identity:p.identity,epoch:s.epoch,localTokens:p.localTokens,inputTokens,
   localMinusProvider:p.localTokens-inputTokens,shadowPredictedTokens:prediction,
   predictionResidual:prediction===null?null:inputTokens-prediction};
  s.anchor={epoch:s.epoch,identity:p.identity,requestHash:p.requestHash,localTokens:p.localTokens,inputTokens};
  s.pending=null;s.samples++;
 }
 function safely(id,run){const s=stateFor(id);try{run(s);}catch{s.observerErrors++;s.pending=null;s.anchor=null;}}
 return Object.freeze({
  dispatched(request){
   safely(request.sessionId,s=>{
    const sample=inspectRequest(request);
    if(!sample||!valid(sample.localTokens)||!valid(sample.turn)||!valid(sample.step)||
       typeof sample.identity!=='string'||typeof sample.requestHash!=='string'){
     invalidate(s,'unmatched-request-context');return;
    }
    if(s.anchor&&s.anchor.identity!==sample.identity)invalidate(s,'request-representation-changed');
    const p={...sample,sessionId:request.sessionId,epoch:s.epoch,completed:false,receipt:null};
    s.pending=p;pendingByRequest.set(request,p);
   });
  },
  streamSettled(request,{completed}={}){
   safely(request.sessionId,s=>{
    const p=pendingByRequest.get(request);if(!p||p!==s.pending)return;
    if(completed!==true){invalidate(s,'stream-not-completed');return;}
    p.completed=true;settle(s,p);
   });
  },
  event(session,event){
   if(!states.has(session?.id))return;
   safely(session.id,s=>{
    if((event.surfaceOp&&event.surfaceOp!=='append')||event.type==='image/offload'||event.type==='llm/retry-started'){
     invalidate(s,'projection-or-attempt-changed');return;
    }
    const p=s.pending;
    if(event.type!=='assistant/message'||!p||event.data?.turn!==p.turn||event.data?.step!==p.step)return;
    if(!event.data.usage){invalidate(s,'receipt-without-usage');return;}
    p.receipt=event.data.usage;settle(s,p);
   });
  },
  quote(request){
   let sample;try{sample=inspectRequest(request);}catch{return {mode:'shadow-only',status:'unavailable'};}
   const s=states.get(request.sessionId),a=s?.anchor;
   if(!sample||!valid(sample.localTokens)||!a||a.identity!==sample.identity||a.epoch!==s.epoch)
    return {mode:'shadow-only',status:'uncalibrated',localTokens:sample?.localTokens??null};
   return {mode:'shadow-only',status:'calibrated',localTokens:sample.localTokens,
    predictedInputTokens:Math.max(0,a.inputTokens+sample.localTokens-a.localTokens),anchorRequestHash:a.requestHash};
  },
  status(id){const s=states.get(id);return structuredClone({mode:'shadow-only',usedForProtection:false,
   samples:s?.samples??0,epoch:s?.epoch??0,invalidations:s?.invalidations??0,observerErrors:s?.observerErrors??0,
   anchorAvailable:Boolean(s?.anchor),pending:Boolean(s?.pending),lastReset:s?.lastReset??null,last:s?.last??null});},
 });
}
