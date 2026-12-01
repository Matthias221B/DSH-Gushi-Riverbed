// Public preset projection and registry only. Never changes preset selection.
export function assertTargetPreset(ctx,agent,targetSessionId){
 if(agent?.session?.id!==targetSessionId)throw new Error('target session is not available');
 const registry=ctx.get('agentPresets'),recorded=registry?ctx.sessionProjections.stateOf(agent.session,'agentPreset')??agent.session.header.agentPreset:agent.session.header.agentPreset;
 if(!registry){if(recorded)throw new Error('recorded preset registry is not ready');return true;}
 const actual=registry.composedPreset(agent.ctx),engine=registry.serviceFor(agent,'compaction');
 if(recorded&&actual!==recorded)throw new Error('recorded target preset is not composed; refusing target admission');
 if((recorded||actual)&&(engine?.v1TargetSessionId!==targetSessionId||typeof engine?.v1ProtectionIdentity!=='string'))throw new Error('unreplaced or missing target preset compactor; refusing target admission');
 // Cordis may return a different traced proxy for the same service. This
 // owner-minted primitive is stable, changes on recreation, and is never sent.
 return engine?.v1ProtectionIdentity??true;
}
