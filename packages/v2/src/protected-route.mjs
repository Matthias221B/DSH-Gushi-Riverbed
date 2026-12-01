// This is a local registration identity, not a different model or API service.
// Only the verified V1 host may register it, using the SAME account adapter that
// owns the canonical route (required by SDK reasoning replay-state identity).
export const PROTECTED_PROVIDER='fish-memory-v1-protected';
export function bindProtectedMeter(meter){
 return {measure(request,options){
  if(!['deepseek-account',PROTECTED_PROVIDER].includes(request.provider))throw new Error('unbound provider route; refusing measurement');
  return meter.measure(request.provider===PROTECTED_PROVIDER?{...request,provider:'deepseek-account'}:request,options);
 },get status(){return meter.status;}};
}
