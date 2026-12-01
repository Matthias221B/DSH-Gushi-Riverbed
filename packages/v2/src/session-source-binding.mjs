import fs from 'node:fs';import path from 'node:path';import crypto from 'node:crypto';import {isDeepStrictEqual} from 'node:util';import {createRequire} from 'node:module';
import {resolveDshHome} from '@deepseek-ai/dsh-home-paths';import {sessionFormatCatalog} from '@deepseek-ai/dsh-session-format-catalog';
import {sessionFormatLogFilename} from '@deepseek-ai/dsh-session-format';import {Session,appendPluginRecord} from '@deepseek-ai/dsh-session';
import {readNativeSource} from './native-source.mjs';
const digest=x=>crypto.createHash('sha256').update(typeof x==='string'||Buffer.isBuffer(x)?x:JSON.stringify(x)).digest('hex');
const fail=code=>{throw Object.assign(new Error(code),{code});};
const layoutSHA='973dd78679b2661d6f492343bc22b124ae958aa597d3b36c698a2c650f909984';
// A version-pinned reader of the backend's documented on-disk format, not a
// call to its private locator/cache/root. Never search for another candidate.
function segment(raw){if(!raw.length)fail('V1_EMPTY_SOURCE_SEGMENT');if(raw==='.')return '~002E';if(raw==='..')return '~002E~002E';let s='';for(let i=0;i<raw.length;i++){const c=raw[i];s+=/^[A-Za-z0-9._-]$/.test(c)?c:'~'+raw.charCodeAt(i).toString(16).toUpperCase().padStart(4,'0');}return s;}
function project(cwd){if(cwd===undefined)return '_no-cwd';if(!cwd.length)fail('V1_EMPTY_SOURCE_CWD');let s='',sep=false;for(let i=0;i<cwd.length;i++){const c=cwd[i];if(/[\\/:]/.test(c)){if(!sep)s+='-';sep=true;}else{s+=/^[A-Za-z0-9._-]$/.test(c)?c:'~'+cwd.charCodeAt(i).toString(16).toUpperCase().padStart(4,'0');sep=false;}}return '--'+(s.replace(/^-+/,'')||'root').slice(0,251)+'--';}
function noLinks(root,file){let p=root;for(const part of ['',...path.relative(root,file).split(path.sep)]){if(part)p=path.join(p,part);const st=fs.lstatSync(p);if(st.isSymbolicLink())fail('V1_SOURCE_LINK_REFUSED');}}
export async function resolveSessionSource(ctx,sessionId,{checkPresetDeclaration=true}={}){
 if(typeof sessionId!=='string'||!sessionId.length)fail('V1_SESSION_ID_REQUIRED');
 // A service publication can synchronously wake this consumer before Loader
 // finishes assigning the provider entry's public Fiber. Yield that stack,
 // then await only the independent persistence provider, never the Host tree.
 await Promise.resolve();
 const profile=ctx.get('profileContext'),home=fs.realpathSync(resolveDshHome());
 if(typeof profile?.installAnchor!=='string')fail('V1_STORAGE_INSTALL_ANCHOR_REQUIRED');
 const code=createRequire(profile.installAnchor).resolve('@deepseek-ai/dsh-session-persistence-jsonl');
 if(digest(fs.readFileSync(code))!==layoutSHA)fail('V1_SOURCE_LAYOUT_VERSION_UNREVIEWED');
 if(!profile?.dir||fs.realpathSync(profile.dir)!==fs.realpathSync(path.join(home,'profiles','desktop')))fail('V1_CURRENT_DESKTOP_PROFILE_UNVERIFIED');
 const rows=[...ctx.get('loader').entries()].filter(e=>e.options.name==='@deepseek-ai/dsh-session-persistence-jsonl'&&!e.disabled);
 if(rows.length!==1)fail('V1_STORAGE_CONFIG_NOT_UNIQUE');
 if(!rows[0].fiber)fail('V1_STORAGE_PROVIDER_NOT_READY');
 await rows[0].fiber.await();if(rows[0].fiber.state!==2)fail('V1_STORAGE_PROVIDER_NOT_READY');
 // Fiber.config is the documented, validated public plugin configuration.
 const config=rows[0].fiber.config;
 if(typeof config?.root!=='string'||(config.compression??'zstd')!=='zstd')fail('V1_STORAGE_FORMAT_UNSUPPORTED');
 const root=path.resolve(config.root);if(root!==path.join(home,'sessions'))fail('V1_STORAGE_ROOT_OUTSIDE_REVIEWED_SCOPE');
 noLinks(home,root);
 const stat=await ctx.sessionPersistence.stat(sessionId);
 if(!stat||stat.formatStatus!=='current'||stat.header.version!==4||stat.header.id!==sessionId)fail('V1_CURRENT_SOURCE_IDENTITY_REQUIRED');
 const file=path.join(root,project(stat.header.cwd),segment(sessionId),sessionFormatLogFilename(4)+'.zstd');
 if(!file.startsWith(root+path.sep))fail('V1_SOURCE_ESCAPE');noLinks(root,file);
 const source=readNativeSource(file,{expectedSessionId:sessionId,expectedCwd:stat.header.cwd},sessionFormatCatalog);
 const handle=await ctx.sessionPersistence.open(sessionId,'read');
 try{const logical=await handle.read(0);if(!isDeepStrictEqual(source.header,handle.header)||source.inheritedEventCount!==handle.inheritedEventCount||!isDeepStrictEqual(source.events,logical.events))fail('V1_PUBLIC_AND_RAW_SOURCE_CONFLICT');}finally{await handle.close();}
 const after=await ctx.sessionPersistence.stat(sessionId);
 if(!after||String(after.revision)!==String(stat.revision)||source.receipt.bytes!==after.sizeBytes)fail('V1_SOURCE_CHANGED_DURING_CONFIRMATION');
 const live=ctx.sessions.get(sessionId);
 if(live&&(live.seq!==source.events.length||!isDeepStrictEqual(live.snapshotEvents(),source.events)))fail('V1_LIVE_SOURCE_NOT_DURABLE');
 const preset=source.header.agentPreset;if(!preset)fail('V1_RECORDED_PRESET_REQUIRED');
 // The public inventory diagnostics may wait for Host activation to settle.
 // Only the explicit post-boot confirmation may call them. Normal plugin
 // activation retains the original agent/created + before-dispatch checks.
 if(checkPresetDeclaration){
  const inventory=await ctx.get('agentPresets').compositionInventory(),declared=inventory.find(p=>p.id===preset);
  const ownGuard=new URL('./desktop-preset-compaction.mjs',import.meta.url).href,sharedGuard=new URL('./shared-desktop-preset.mjs',import.meta.url).href;
  if(!declared||!declared.rows.some(r=>[ownGuard,sharedGuard,'local-fish-memory-a68s-shadow/preset-compaction','local-fish-memory-a68s-shadow/shared-preset'].includes(r.moduleName)))fail('V1_PROTECTED_PRESET_DECLARATION_REQUIRED');
 }
 const replayHeader=source.header?.isSeeded?{...source.header,isSeeded:false}:source.header,replay=typeof Session.create==='function'?Session.create(sessionId,undefined,replayHeader):new Session(sessionId,undefined,replayHeader);for(const e of source.events)e.ignorable===true&&typeof appendPluginRecord==='function'?appendPluginRecord(replay,e.type,e.data):replay.append(e.type,e.data,{surfaceOp:e.surfaceOp,...e.sourceEventSeqs?{sourceEventSeqs:e.sourceEventSeqs}:{}});
 const header=replay.requestHeader(),selection=source.events.findLast(e=>e.type==='model/selection')?.data??header?.config;
 if(selection?.model!=='deepseek-flash'||selection.provider!=='deepseek-account')fail('V1_MODEL_ROUTE_UNREVIEWED');
 return {file,source,profileDir:profile.dir,metadata:{sessionId,presetId:preset,presetDeclarationChecked:checkPresetDeclaration,provider:selection.provider,model:selection.model,events:source.events.length,completed:source.events.filter(e=>e.type==='turn/end').length,revision:String(after.revision),sizeBytes:after.sizeBytes,rawSha256:source.receipt.fileSha256,logicalSha256:digest(source.events),layoutSHA,sourceMethod:'public-profile-config + public-stat/read + pinned-documented-format + strict-native-validation'}};
}
