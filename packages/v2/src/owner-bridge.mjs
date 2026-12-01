// V1-owned, process-local identity bridge. Never touches Cordis internal
// registry, other providers, any Session log, or persistent permissions.
// An owner is visible only from the same public Context.root AND exact session.
const registry=new WeakMap();
const error=code=>Object.assign(new Error(code),{code});
function rootOf(ctx){
  const root=ctx?.root;
  if(!root||(typeof root!=='object'&&typeof root!=='function'))
    throw error('V1_OWNER_CONTEXT_ROOT_UNSUPPORTED');
  return root;
}
export function publishV1Owner(ctx,owner,sessionIds){
  const root=rootOf(ctx),ids=[...sessionIds];
  if(!owner||typeof owner.authorizationForPreset!=='function'||!ids.length||
     ids.some(id=>typeof id!=='string'||!id)||new Set(ids).size!==ids.length)
    throw error('V1_OWNER_PUBLICATION_INVALID');
  const rows=registry.get(root)??new Map();
  if(ids.some(id=>rows.has(id)))throw error('V1_OWNER_DUPLICATE_SESSION_SCOPE');
  if(!registry.has(root))registry.set(root,rows);
  for(const id of ids)rows.set(id,owner);
  let closed=false;
  return ()=>{
    if(closed)return;
    closed=true;
    for(const id of ids)if(rows.get(id)===owner)rows.delete(id);
    if(rows.size===0)registry.delete(root);
  };
}
export function ownerForV1(ctx,id){
  if(typeof id!=='string'||!id)return null;
  return registry.get(rootOf(ctx))?.get(id)??null;
}
