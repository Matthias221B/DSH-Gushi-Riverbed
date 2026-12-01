// Registration-phase seam for the original account provider factory.
// The ORIGINAL factory creates the ORIGINAL SDK adapter exactly once; only the
// adapter instance it registers is decorated. Never replace an already-mounted
// provider, patch the registry, or introduce a second transport.
// This standalone seam does not install or enable V1 in DSH.
import {providerRegistrationFacade} from './provider-registration.mjs';

const fail = code => Object.assign(new Error(code), {code});

export function registerV1WithNativeFactory(ctx, {
  nativeApply, nativeConfig, decorate,
  provider='deepseek-account', additionalProviders=[], settingsPath=['nativeProvider'],
}={}) {
  const llm=ctx?.get?.('llm')??ctx?.llm;
  if(typeof nativeApply!=='function'||typeof decorate!=='function'||
     typeof llm?.listProviders!=='function'||typeof llm?.registerAdapter!=='function')
    throw fail('V1_NATIVE_FACTORY_PUBLIC_API_REQUIRED');
  if(!Array.isArray(additionalProviders)||!Array.isArray(settingsPath)||
     typeof provider!=='string'||!provider||
     [...additionalProviders].some(p=>typeof p!=='string'||!p)||
     new Set([provider,...additionalProviders]).size!==additionalProviders.length+1)
    throw fail('V1_NATIVE_PROVIDER_SCOPE_INVALID');
  const routes=[provider,...additionalProviders];
  // SDK registerAdapter is atomic and rejects duplicates, but check first so
  // this seam NEVER attempts to displace an unrelated existing registration.
  const occupied=new Set(llm.listProviders().map(item=>item.id));
  if(routes.some(route=>occupied.has(route)))throw fail('V1_NATIVE_PROVIDER_ALREADY_REGISTERED');
  let stop,directoryStop,bridge,closed=false,created=false;
  const facaded=providerRegistrationFacade(ctx,provider,raw=>{
    if(created)throw fail('V1_NATIVE_FACTORY_REGISTERED_MORE_THAN_ONCE');
    created=true;
    bridge=decorate(raw);
    if(!bridge||typeof bridge.adapter?.prepareCall!=='function'||
       typeof bridge.adapter?.stream!=='function'||
       typeof bridge.dispose!=='function')throw fail('V1_NATIVE_DECORATOR_INVALID');
    return bridge.adapter;
  },disposer=>{stop=disposer},additionalProviders,settingsPath,disposer=>{directoryStop=disposer});
  const cleanup=()=>{
    if(closed)return;
    closed=true;
    try{bridge?.control?.disable?.();}finally{
      try{stop?.();}finally{try{directoryStop?.();}finally{bridge?.dispose?.();}}
    }
  };
  try{
    const result=nativeApply(facaded,nativeConfig);
    if(result&&typeof result.then==='function'){
      Promise.resolve(result).catch(()=>{});
      throw fail('V1_NATIVE_FACTORY_ASYNC_UNSUPPORTED');
    }
    if(!created||!stop)throw fail('V1_NATIVE_FACTORY_DID_NOT_REGISTER_ADAPTER');
    const current=new Set(llm.listProviders().map(p=>p.id));
    if(routes.some(route=>!current.has(route)))throw fail('V1_NATIVE_REGISTRATION_NOT_VISIBLE');
    return Object.freeze({provider,routes:Object.freeze(routes),gate:bridge,dispose:cleanup});
  }catch(error){cleanup();throw error;}
}
