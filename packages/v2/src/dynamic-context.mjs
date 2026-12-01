import {twoTierContextView} from './two-tier-context.mjs';

// Only chronological contiguous whole-turn expansion. No model, scores,
// summaries, word truncation, archive mutation or extra tool-history band.
export function expandContinuousHistory(request,events,{measure,measureConservative=measure,threshold,contextWindow,reservedOutput=0,reserveRatio=.2,enabled=true,throughSeq}={}){
 if(typeof measure!=='function'||!Number.isFinite(threshold))throw new TypeError('final request meter and threshold required');
 if(!(reserveRatio>=.2&&reserveRatio<1)||!Number.isSafeInteger(contextWindow)||contextWindow<1||!Number.isSafeInteger(reservedOutput)||reservedOutput<0)throw new TypeError('invalid dynamic capacity policy');
 const baseline=twoTierContextView(request.messages,events,{dialogueTurns:200,taskTurns:50,throughSeq});
 if(baseline.status!=='shadow-candidate')throw new Error('dynamic source unresolved: '+baseline.unresolved.map(e=>e.reason).join(','));
 const baseRequest={...request,messages:baseline.messages},baseTokens=measure(baseRequest).totalTokens,basePlanning=Math.max(baseTokens,measureConservative(baseRequest).totalTokens);
 const budget=Math.min(Math.floor(threshold)-1,Math.floor(contextWindow*(1-reserveRatio))-reservedOutput);
 const available=baseline.completedTurns,minimum=Math.min(200,available),start=performance.now();let evaluations=1;
 const facts=(view,tokens,planningTokens,reason)=>({enabled,retainedCompletedTurns:view.retainedCompletedTurns.length,availableCompletedTurns:available,taskCompletedTurns:view.taskCompletedTurns.length,openTurns:view.openTurns.length,budgetTokens:budget,estimatedTokens:tokens,planningTokens,fixed200Tokens:baseTokens,fixed200PlanningTokens:basePlanning,reserveRatio,reservedOutput,threshold,evaluations,selectionMs:performance.now()-start,reason});
 if(!enabled||basePlanning>budget||available<=200)return {request:baseRequest,view:baseline,facts:facts(baseline,baseTokens,basePlanning,!enabled?'fixed-mode':basePlanning>budget?'minimum-kept-no-expansion-budget':'all-available-within-minimum')};
 let low=minimum,high=available,best=baseline,bestRequest=baseRequest,bestTokens=baseTokens,bestPlanning=basePlanning;
 // Adding an older complete turn only adds text/reasoning. Required controls,
 // tool definitions, images and 50-turn tool dependencies are already priced.
 while(low<high){const count=Math.ceil((low+high)/2),view=twoTierContextView(request.messages,events,{dialogueTurns:count,taskTurns:50,throughSeq});if(view.status!=='shadow-candidate')throw new Error('expanded source unresolved');
  const candidate={...request,messages:view.messages},tokens=measure(candidate).totalTokens,planningTokens=Math.max(tokens,measureConservative(candidate).totalTokens);evaluations++;
  if(planningTokens<=budget){low=count;best=view;bestRequest=candidate;bestTokens=tokens;bestPlanning=planningTokens;}else high=count-1;
 }
 return {request:bestRequest,view:best,facts:facts(best,bestTokens,bestPlanning,best.retainedCompletedTurns.length===available?'all-available-history':'capacity-boundary')};
}
