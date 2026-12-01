// SDK heuristics applied only to the final selected request. No Session-wide
// usage floor, second history store, I/O, token-budget cropping or summarizer.
export function measureEffectiveRequest(request, { estimateMessage, estimateContent, estimateToolsTokens, imagePricing, fileText }) {
  let messageTokens = request.messages.reduce((sum, message) => sum + estimateMessage(message), 0);
  const blocks = request.messages.flatMap(message => message.content);
  const images = blocks.filter(block => block.type === 'image');
  if (images.length && imagePricing) {
    const prices = imagePricing.priceImages(images);
    if (prices.length !== images.length) throw new Error('image price occurrence mismatch');
    messageTokens -= estimateContent(images);
    for (const price of prices) {
      if (!Number.isFinite(price.visualTokens) || price.visualTokens < 0 || typeof price.text !== 'string') throw new Error('invalid image pressure price');
      messageTokens += price.visualTokens + estimateContent([{ type: 'text', text: price.text }]);
    }
  }
  for (const block of blocks.filter(block => block.type === 'file')) {
    if (!fileText) throw new Error('file request projection is unavailable');
    messageTokens += estimateContent([{ type: 'text', text: fileText(block.attachment) }]) - estimateContent([block]);
  }
  const toolTokens = estimateToolsTokens({ tools: request.tools });
  const totalTokens = messageTokens + toolTokens;
  if (!Number.isFinite(totalTokens) || totalTokens < 0) throw new Error('invalid effective request estimate');
  return { messageTokens, toolTokens, totalTokens };
}

// Deliberately overprices textual JSON at one UTF-8 byte per planning token.
// This is a conservative local allowance, not the provider's tokenizer or a
// certified bound for opaque signatures/image accounting on an unknown model.
export function measureConservativeRequest(request,{imagePricing,fileText}={}){
 const content=blocks=>blocks.reduce((sum,b)=>sum+8+Buffer.byteLength(JSON.stringify(b),'utf8'),0);
 return measureEffectiveRequest(request,{estimateMessage:m=>8+content(m.content),estimateContent:content,estimateToolsTokens:({tools})=>tools?.length?16+Buffer.byteLength(JSON.stringify(tools),'utf8'):0,imagePricing,fileText});
}
