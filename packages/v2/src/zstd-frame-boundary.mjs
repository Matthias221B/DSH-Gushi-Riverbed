// Check only the standard Zstd frame envelope before invoking Node's public
// decoder. Some Node builds return all decoded rows while a final checksum is
// incomplete. This is NOT an event codec, recovery/repair, or payload rewrite.
// Unsupported/skippable frames fail closed instead of guessing their meaning.
export function zstdFrameBytes(bytes,offset=0){
 if(!Buffer.isBuffer(bytes)||!Number.isSafeInteger(offset)||offset<0)throw new TypeError('invalid compressed frame input');
 let p=offset;
 const need=n=>{if(p+n>bytes.length)throw new Error('incomplete compressed frame; refusing repair');};
 need(5);if(bytes.readUInt32LE(p)!==0xfd2fb528)throw new Error('unsupported compressed frame magic');p+=4;
 const descriptor=bytes[p++],sizeFlag=descriptor>>>6,single=Boolean(descriptor&32),checksum=Boolean(descriptor&4),dictBytes=[0,1,2,4][descriptor&3];
 if(descriptor&24)throw new Error('reserved compressed frame descriptor');
 const sizeBytes=sizeFlag===0?(single?1:0):[0,2,4,8][sizeFlag];
 const headerRest=(single?0:1)+dictBytes+sizeBytes;need(headerRest);p+=headerRest;
 let last=false;
 while(!last){
  need(3);const block=bytes.readUIntLE(p,3);p+=3;last=Boolean(block&1);
  const type=(block>>>1)&3,size=block>>>3;if(type===3)throw new Error('reserved compressed block');
  const payload=type===1?1:size;need(payload);p+=payload;
 }
 if(checksum){need(4);p+=4;}
 return p-offset;
}
