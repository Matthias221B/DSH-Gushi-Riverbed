// Independent OFFLINE prototype. No provider, Session mutation, event writer,
// semantic model, raw-history database or import of a deployed V1 candidate.
import crypto from 'node:crypto';
export function createGenerations({project,measure,encode,verify,originOf,prefixHash,warning=582860,hardLimit=727040,startFraction=.8,extraMode='continuous',supplementPolicy,initialGeneration=0}){
 if(!(startFraction>0&&startFraction<1)||!Number.isSafeInteger(warning)||!Number.isSafeInteger(hardLimit)||warning<1||warning>=hardLimit||!['continuous','minimum'].includes(extraMode))throw Error('invalid generation capacity policy');
 const selectorVersion=extraMode==='minimum'?'minimum-current-tools-v4':'contiguous-current-tools-v3';
 const digest=x=>crypto.createHash('sha256').update(JSON.stringify(x)).digest('hex'),policyHash=digest({warning,hardLimit,startFraction,extraMode,selectorVersion,...(supplementPolicy?{supplementPolicy}:{})});
 const sessionHash=request=>{if(typeof request.sessionId!=='string'||!request.sessionId)throw Error('GENERATION_SESSION_ID_REQUIRED');return digest(request.sessionId);};
 if(!Number.isSafeInteger(initialGeneration)||initialGeneration<0)throw Error('GENERATION_PREDECESSOR_INVALID');
 let state=null,generation=initialGeneration;
 function limits(capacity){
  if(capacity!==undefined&&capacity!==null){
   const ints=['threshold','contextWindow','reservedOutput','headroomTokens'];
   if(capacity.version!==1||ints.some(k=>!Number.isSafeInteger(capacity[k])||capacity[k]<1)||capacity.reservedOutput<256000||capacity.headroomTokens<65536||capacity.threshold>727040||capacity.threshold>capacity.contextWindow-capacity.reservedOutput-capacity.headroomTokens||typeof capacity.model?.provider!=='string'||typeof capacity.model?.id!=='string')throw Error('GENERATION_CAPACITY_BINDING_INVALID');
  }
  const hard=Math.min(hardLimit,capacity?.threshold??hardLimit),warn=Math.min(warning,hard),startTarget=Math.floor(warn*startFraction);
  if(startTarget<1)throw Error('GENERATION_CAPACITY_BINDING_INVALID');
  return {hardLimit:hard,warning:warn,startTarget,capacity:capacity??null,signature:digest(capacity??{warning,hardLimit})};
 }
 function candidate(request,events,n){const v=project(request.messages,events,{dialogueTurns:n,taskTurns:50,throughSeq:events.at(-1)?.seq});if(v.status!=='shadow-candidate')throw Error('GENERATION_SOURCE_UNRESOLVED');return {...request,messages:v.messages};}
 function selectStart(request,events,completed,completedIds,budget,initialDialogueTurns=200){
  const {startTarget}=budget,base=candidate(request,events,initialDialogueTurns),basePrice=measure(base);
  if(!Number.isSafeInteger(basePrice)||basePrice<0)throw Error('GENERATION_INVALID_MEASUREMENT');
  if(basePrice>=budget.hardLimit)throw Error('GENERATION_MINIMUM_CAPACITY_BLOCKED');
  if(extraMode==='minimum'){if(basePrice>=budget.warning)throw Error('GENERATION_MINIMUM_WARNING_BLOCKED');}
  else if(basePrice>startTarget)throw Error('GENERATION_MINIMUM_GROWTH_CAPACITY_BLOCKED');
  verify(base,events,{firstOrdinal:completed-initialDialogueTurns,completedIds,taskFirstOrdinal:completed-50});encode(base);
  let best=base,price=basePrice,bestN=initialDialogueTurns,attempted=0,stopAtCount=null,stopReason=extraMode==='minimum'?(initialDialogueTurns>200?'approved-initial-digest-handoff':'minimum-only'):'source-exhausted';
  if(extraMode==='continuous')for(let n=201;n<=completed;n++){
   attempted++;const view=project(request.messages,events,{dialogueTurns:n,taskTurns:50,throughSeq:events.at(-1)?.seq});
   if(view.status!=='shadow-candidate'){stopReason='first-structural-boundary';stopAtCount=n;break;}
   const trial={...request,messages:view.messages},p=measure(trial);
   if(!Number.isSafeInteger(p)||p<0)throw Error('GENERATION_INVALID_MEASUREMENT');
   if(p>startTarget){stopReason='first-capacity-boundary';stopAtCount=n;break;}
   verify(trial,events,{firstOrdinal:completed-n,completedIds,taskFirstOrdinal:completed-50});encode(trial);
   best=trial;bestN=n;price=p;
  }
  return {request:best,price,count:bestN,startTarget,basePrice,attempted,stopAtCount,stopReason};
 }
 function choose(request,events,{completed,completedIds,structuralChanged=false,historyConfigHash,toolDefinitionsHash,capacity,initialDialogueTurns,verifiedV2DialogueTurns,assessWarning,restoringCommitted=false}){
  const budget=limits(capacity);
  const identity=sessionHash(request);if(state&&state.sessionHash!==identity)throw Error('GENERATION_SESSION_CONFLICT');
  if(completed<200)throw Error('GENERATION_FEWER_THAN200_EXIST');let reason=state?null:'initial',q,price,warningPrice;
  if(state){if(budget.signature!==state.capacitySignature)reason='capacity-budget-change';else if(historyConfigHash!==state.historyConfigHash)reason='model-config-change';else if(structuralChanged)reason='native-surface-replacement';else{
    const tail=request.messages.filter(m=>{const seq=originOf(m.id);if(seq===undefined)throw Error('GENERATION_CONTROL_SOURCE_UNKNOWN');return seq>state.cut;});q={...request,messages:[...state.messages,...tail]};price=measure(q);warningPrice=assessWarning?assessWarning(q,price):price;if(!Number.isSafeInteger(warningPrice)||warningPrice<0)throw Error('GENERATION_INVALID_WARNING_MEASUREMENT');if(price>=budget.hardLimit||(!restoringCommitted&&warningPrice>=budget.warning))reason='capacity-warning';
  }}
  let selectedCount,firstOrdinal,start,newGeneration=!!reason;
  if(initialDialogueTurns!==undefined&&(state||extraMode!=='minimum'||!Number.isSafeInteger(initialDialogueTurns)||initialDialogueTurns<200||initialDialogueTurns>completed))
   throw Error('GENERATION_INITIAL_HANDOFF_WINDOW_INVALID');
  if(verifiedV2DialogueTurns!==undefined&&(!state||!structuralChanged||!newGeneration||extraMode!=='minimum'||
     !Number.isSafeInteger(verifiedV2DialogueTurns)||verifiedV2DialogueTurns<200||verifiedV2DialogueTurns>completed))
   throw Error('V2_VERIFIED_HANDOFF_WINDOW_INVALID');
  if(newGeneration){start=selectStart(request,events,completed,completedIds,budget,verifiedV2DialogueTurns??initialDialogueTurns);q=start.request;price=start.price;warningPrice=price;selectedCount=start.count;firstOrdinal=completed-selectedCount;}
  else {firstOrdinal=state.firstOrdinal;selectedCount=completed-firstOrdinal;}
  if(!Number.isSafeInteger(price)||price<0||price>=budget.hardLimit||(!restoringCommitted&&warningPrice>=budget.warning))throw Error('GENERATION_CAPACITY_BLOCKED');verify(q,events,{firstOrdinal,completedIds,taskFirstOrdinal:newGeneration?completed-50:state.taskFirstOrdinal});const body=encode(q);
  const next={sessionHash:identity,generation:newGeneration?generation+1:generation,firstOrdinal,taskFirstOrdinal:newGeneration?completed-50:state.taskFirstOrdinal,cut:events.at(-1)?.seq,historyConfigHash,toolDefinitionsHash,baseToolDefinitionsHash:newGeneration?toolDefinitionsHash:state.baseToolDefinitionsHash,capacitySignature:budget.signature,baseCapacity:newGeneration?budget.capacity:state.baseCapacity,messages:q.messages,baseCut:newGeneration?events.at(-1)?.seq:state.baseCut,baseSelectedCount:newGeneration?selectedCount:state.baseSelectedCount,basePrefixHash:newGeneration?prefixHash(events.at(-1)?.seq):state.basePrefixHash,baseBodyHash:newGeneration?digest(body):state.baseBodyHash,startStats:newGeneration?{basePrice:start.basePrice,price:start.price,attempted:start.attempted,stopAtCount:start.stopAtCount,stopReason:start.stopReason}:state.startStats};
  state=next;generation=next.generation;return {request:q,body,facts:{selectorVersion,extraMode,generation,newGeneration,reason,currentToolDefinitionsHash:toolDefinitionsHash,historyConfigHash,selectedTurns:selectedCount,firstOrdinal,taskSpan:completed-next.taskFirstOrdinal,planningTokens:price,warning:budget.warning,hardLimit:budget.hardLimit,startTarget:budget.startTarget,initialSelectedTurns:next.baseSelectedCount,startPlanningTokens:next.startStats.price,minimumPlanningTokensAtStart:next.startStats.basePrice,extraPlanningTokensAtStart:next.startStats.price-next.startStats.basePrice,growthToWarningAtStart:budget.warning-next.startStats.price,growthToHardAtStart:budget.hardLimit-next.startStats.price,growthReserveShortfall:extraMode==='minimum'&&next.startStats.price>budget.startTarget,growthReserveShortfallTokens:extraMode==='minimum'?Math.max(0,next.startStats.price-budget.startTarget):0,attemptedAtStart:next.startStats.attempted,stopAtCount:next.startStats.stopAtCount,stopReason:next.startStats.stopReason},recipe:{schemaVersion:3,sessionHash:identity,policyHash,baseBodyHash:next.baseBodyHash,generation:next.generation,baseCut:next.baseCut,baseSelectedCount:next.baseSelectedCount,basePrefixHash:next.basePrefixHash,firstOrdinal:next.firstOrdinal,taskFirstOrdinal:next.taskFirstOrdinal,historyConfigHash,baseToolDefinitionsHash:next.baseToolDefinitionsHash,baseCapacity:next.baseCapacity,startStats:next.startStats}};
 }
 function restore(recipe,baseRequest,baseEvents){
  const ints=['generation','baseCut','baseSelectedCount','firstOrdinal','taskFirstOrdinal'];
  if(recipe?.schemaVersion!==3||ints.some(k=>!Number.isSafeInteger(recipe[k])||recipe[k]<0)||recipe.generation<1||recipe.baseSelectedCount<200||typeof recipe.basePrefixHash!=='string'||typeof recipe.baseBodyHash!=='string'||typeof recipe.historyConfigHash!=='string'||typeof recipe.baseToolDefinitionsHash!=='string')throw Error('GENERATION_RESTORE_INVALID_RECORD');
  if(recipe.sessionHash!==sessionHash(baseRequest))throw Error('GENERATION_RESTORE_SESSION_CONFLICT');
  const completed=baseEvents.filter(e=>e.type==='turn/end').length;
  if(recipe.baseCut!==baseEvents.at(-1)?.seq||recipe.baseSelectedCount>completed||recipe.firstOrdinal!==completed-recipe.baseSelectedCount||recipe.taskFirstOrdinal!==completed-50||recipe.policyHash!==policyHash)throw Error('GENERATION_RESTORE_COORDINATE_OR_POLICY_CONFLICT');
  const budget=limits(recipe.baseCapacity);
  if(prefixHash(recipe.baseCut)!==recipe.basePrefixHash)throw Error('GENERATION_RESTORE_SOURCE_CONFLICT');const q=candidate(baseRequest,baseEvents,recipe.baseSelectedCount),price=measure(q);if(!Number.isSafeInteger(price)||price<0||price>=budget.hardLimit||price>=budget.warning||extraMode!=='minimum'&&price>budget.startTarget||!recipe.startStats||recipe.startStats.price!==price)throw Error('GENERATION_RESTORE_CAPACITY_CONFLICT');
  if(digest(encode(q))!==recipe.baseBodyHash)throw Error('GENERATION_RESTORE_REQUEST_CONFLICT');if(digest(baseRequest.tools??[])!==recipe.baseToolDefinitionsHash)throw Error('GENERATION_RESTORE_BASE_TOOLS_CONFLICT');state={...recipe,toolDefinitionsHash:recipe.baseToolDefinitionsHash,baseCapacity:budget.capacity,capacitySignature:budget.signature,messages:q.messages,cut:recipe.baseCut};generation=recipe.generation;
 }
 function preview(request,events,options){const previous=state,previousGeneration=generation;let selected,next;try{selected=choose(request,events,options);next=state;}finally{state=previous;generation=previousGeneration;}let closed=false;return {...selected,commit(){if(closed||state!==previous||generation!==previousGeneration)throw Error("GENERATION_STALE_COMMIT");closed=true;state=next;generation=next.generation;},abort(){closed=true;}};} return {choose,preview,restore,get state(){return state;}};
}
