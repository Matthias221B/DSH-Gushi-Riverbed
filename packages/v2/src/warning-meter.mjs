import {isDeepStrictEqual} from 'node:util';

export function measureV2Warning({session,request,legacyTokens,tokenMeter,llm}) {
 if(!Number.isSafeInteger(legacyTokens)||legacyTokens<0)throw new RangeError('V2_INVALID_LEGACY_WARNING_MEASURE');
 const fallback=(reason)=>({tokens:legacyTokens,source:'legacy',reason});
 if(!session||session.id!==request.sessionId||typeof tokenMeter?.measure!=='function')return fallback('native-unavailable');
 try{
  const {messages,tools,signal,sessionId,toolHistory,...config}=request;
  const header=session.requestHeader();
  if(!header||!isDeepStrictEqual(config,header.config)||!isDeepStrictEqual(tools??[],header.tools??[])||
     !isDeepStrictEqual(messages,session.deriveMessages()))return fallback('request-identity');
  const blocks=messages.flatMap(message=>message.content);
  if(blocks.some(b=>b.type==='file')&&typeof llm?.fileRequestText!=='function')return fallback('file-accounting-unavailable');
  if(blocks.some(b=>b.type==='image'&&!b.offloaded)&&!llm?.imageRequestPricing?.(config.provider,config.model))return fallback('image-accounting-unavailable');
  const before=session.seq;
  const native=tokenMeter.measure(session,header);
  if(session.seq!==before||native.logRevision!==before||native.baseline?.kind!=='usage'||
     !Number.isSafeInteger(native.totalTokens)||native.totalTokens<0)return fallback('usage-unverified');
  // DSH can retain an old usage anchor across an explicit Surface replacement.
  // Switch only once this Surface has produced its own successful receipt.
  for(let seq=before-1;seq>=Math.max(0,before-2048);seq--){
   const event=session.eventAt(seq);
   if(event.surfaceOp&&event.surfaceOp!=='append'&&event.surfaceOp.op!=='append')return fallback('surface-replaced');
   if(event.type==='assistant/message'&&event.data?.usage){
    if(isDeepStrictEqual(event.data.usage,native.baseline.usage))return {tokens:native.totalTokens,source:'dsh-native'};
    return fallback('usage-mismatch');
   }
  }
  return fallback('usage-outside-recent-log');
 }catch{return fallback('native-measurement-error');}
}