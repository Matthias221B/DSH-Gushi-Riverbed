// A context facade for a caller-owned provider factory. The original factory
// keeps its configuration, account service, model catalogue and registration
// disposer. No existing adapter is patched, replaced or privately inspected.
export function providerRegistrationFacade(ctx,provider,decorate,onDisposer,additionalProviders=[],configurationPath=[],onDirectoryDisposer){
 if(typeof provider!=='string'||!provider||typeof decorate!=='function')throw new TypeError('explicit provider and decorator required');
 if(!Array.isArray(additionalProviders)||additionalProviders.some(p=>typeof p!=='string'||!p)||new Set([provider,...additionalProviders]).size!==1+additionalProviders.length)throw new TypeError('distinct owned route names required');
 if(!Array.isArray(configurationPath)||configurationPath.some(p=>typeof p!=='string'||!p))throw new TypeError('explicit provider settings path required');
 const llm=ctx.llm;let count=0;
 const wrapped=new Proxy(llm,{get(target,key){
  if(key==='registerConfigurableProviders'&&configurationPath.length)return entries=>{
   const mapped=values=>values.map(entry=>{if(entry.provider!==provider)throw new Error('provider settings outside declared scope');return {...entry,settingsPath:[...configurationPath,...entry.settingsPath??[]]};});
   const registration=target.registerConfigurableProviders(mapped(entries));
   onDirectoryDisposer?.(registration);
   return new Proxy(registration,{get(t,k){if(k==='replace')return values=>t.replace(mapped(values));const v=Reflect.get(t,k,t);return typeof v==='function'?v.bind(t):v;}});
  };
  if(key==='registerAdapter')return(providers,adapter)=>{
   if(providers.length!==1||providers[0]!==provider||count++)throw new Error('provider factory registration outside declared scope');
   const stop=target.registerAdapter([...providers,...additionalProviders],decorate(adapter));onDisposer?.(stop);return stop;
  };
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 }});
 return new Proxy(ctx,{get(target,key){
  if(key==='llm')return wrapped;
  if(key==='get')return(name,...args)=>name==='llm'?wrapped:target.get(name,...args);
  const value=Reflect.get(target,key,target);return typeof value==='function'?value.bind(target):value;
 }});
}
