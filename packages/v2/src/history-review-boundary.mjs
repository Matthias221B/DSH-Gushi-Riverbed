import {isDeepStrictEqual} from 'node:util';
import {createHash} from 'node:crypto';
import {inspectIncrementalControlCycles} from './one-time-control-cycles.mjs';

const hash = value => createHash('sha256').update(value).digest('hex');
const fail = (code,details) => { throw Object.assign(new Error(code),{code,details}); };

/** Compare exact frozen logical events. Discovery returns coordinates, never a deletion decision. */
export function inspectHistoryReviewDelta(reviewedEvents,currentEvents) {
  if (!Array.isArray(reviewedEvents) || !Array.isArray(currentEvents) ||
      currentEvents.length < reviewedEvents.length ||
      !currentEvents.every((event,index)=>event.seq===index) ||
      !isDeepStrictEqual(currentEvents.slice(0,reviewedEvents.length),reviewedEvents)) {
    fail('V2_REVISION_REVIEW_BASE_CHANGED',{stage:'review-incremental-history'});
  }
  const blocks=[];
  for (const event of currentEvents.slice(reviewedEvents.length)) {
    if (event.type !== 'assistant/message') continue;
    const message=event.data?.message;
    for (const [index,block] of (message?.content??[]).entries()) {
      if (!['reasoning','text'].includes(block.type) || typeof block.text !== 'string' || !block.text.trim()) continue;
      blocks.push({eventSeq:event.seq,turn:event.data.turn,step:event.data.step,messageId:message.id,
        blockIndex:index,blockType:block.type,textSha256:hash(block.text),characters:block.text.length});
    }
  }
  return {reviewedThroughSeq:reviewedEvents.length-1,currentThroughSeq:currentEvents.length-1,
    additionalEvents:currentEvents.length-reviewedEvents.length,assistantBlocksToReview:blocks,
    reasoningBlocksToReview:blocks.filter(block=>block.blockType==='reasoning'),
    textBlocksToReview:blocks.filter(block=>block.blockType==='text')};
}

export function assertNoUnreviewedAssistantTail(reviewedEvents,currentEvents) {
  const delta=inspectHistoryReviewDelta(reviewedEvents,currentEvents);
  const incremental=inspectIncrementalControlCycles(currentEvents,{afterSeq:reviewedEvents.length-1});
  if (incremental.entries.length||incremental.uncertain.length) {
    fail('V2_REVISION_INCREMENTAL_REVIEW_REQUIRED',{stage:'review-incremental-history',
      reviewedThroughSeq:delta.reviewedThroughSeq,currentThroughSeq:delta.currentThroughSeq,
      blocks:incremental.entries.length+incremental.uncertain.length,
      firstNewAssistantSeq:(incremental.entries[0]??incremental.uncertain[0]).event,
      preparationRequired:true});
  }
  return {...delta,incremental};
}
