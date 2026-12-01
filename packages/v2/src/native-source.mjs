import fs from 'node:fs';import zlib from 'node:zlib';import crypto from 'node:crypto';
import {zstdFrameBytes} from './zstd-frame-boundary.mjs';

// Read-only, explicit file. No latest-session scan, persistence repair or
// migration write. Each decoder reports its actual consumed frame length.
export function readNativeSource(file,{expectedSessionId,expectedCwd,expectedSha256},formatCatalog){
 const bytes=fs.readFileSync(file),digest=crypto.createHash('sha256').update(bytes).digest('hex');
 if(expectedSha256&&digest!==expectedSha256)throw new Error('native source bootstrap checksum mismatch');
 let offset=0,header,restore,frames=0;
 while(offset<bytes.length){const frameBytes=zstdFrameBytes(bytes,offset),decoded=zlib.zstdDecompressSync(bytes.subarray(offset,offset+frameBytes),{info:true}),consumed=decoded.engine.bytesWritten;if(!Number.isSafeInteger(consumed)||consumed!==frameBytes)throw new Error('invalid native frame consumption');offset+=consumed;frames++;
  const text=decoded.buffer.toString('utf8');if(!text.endsWith('\n'))throw new Error('partial native record; refusing repair');
  for(const line of text.split('\n'))if(line){const row=JSON.parse(line);if(!header){header=row;if(header.type!=='session'||header.version!==4||header.id!==expectedSessionId||expectedCwd&&header.cwd!==expectedCwd)throw new Error('native source identity/version mismatch');restore=formatCatalog.createRestore(header,{validation:'current',recovery:'strict'});}else restore.decodeRow(row);}
 }
 if(!restore)throw new Error('native source has no header');const artifact=restore.finish();
 if(!artifact.events.every((e,i)=>e.seq===i))throw new Error('native source sequence incomplete');
 return {...artifact,receipt:{fileSha256:digest,bytes:bytes.length,frames,eventCount:artifact.events.length,lastSeq:artifact.events.at(-1)?.seq,readOnly:true}};
}
