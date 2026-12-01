// Offline performance candidate. Match SHA256(JSON.stringify(events)) exactly,
// while hashing only newly appended events on DSH's immutable append-only source.
import crypto from 'node:crypto';

const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');

function deeplyFrozen(value, seen = new WeakSet()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return true;
  if (!Object.isFrozen(value)) return false;
  seen.add(value);
  return Object.values(value).every(v => deeplyFrozen(v, seen));
}

export function createAppendOnlySourceProof(initialEvents) {
  let session = null, length = 0, tip = null, digest = null;
  let accumulator = null, recent = new Map();
  let verified = false;
  function fallback(events) {
    if (events.length < initialEvents.length || hash(events.slice(0, initialEvents.length)) !== hash(initialEvents))
      throw new Error('V1_SHARED_LIVE_NATIVE_PREFIX_CHANGED');
    const revision = hash(events);
    return {revision, validatedSeq: false, prefixHashAt: size => hash(events.slice(0,size))};
  }
  function observe(live, events) {
    if (!live || !Object.isFrozen(events)) return fallback(events);
    const same = verified && session === live && events.length >= length &&
      (length === 0 || events[length - 1] === tip);
    const start = same ? length : 0;
    const tail = events.slice(start);
    if (!tail.every((event,j) => event?.seq === start+j && deeplyFrozen(event))) return fallback(events);
    if (!same) {
      if (events.length < initialEvents.length || hash(events.slice(0,initialEvents.length))!==hash(initialEvents))
        throw new Error('V1_SHARED_LIVE_NATIVE_PREFIX_CHANGED');
    }
    let next = same ? accumulator.copy() : crypto.createHash('sha256').update('[');
    for (let i = start; i < events.length; i++) {
      if (i) next.update(',');
      next.update(JSON.stringify(events[i]));
    }
    const current = next.copy().update(']').digest('hex');
    if (!same) recent = new Map();
    recent.set(events.length,current);
    while (recent.size > 128) recent.delete(recent.keys().next().value);
    session=live; length=events.length; tip=events.at(-1)??null;
    accumulator=next; digest=current; verified=true;
    return {revision:digest,validatedSeq:true,
      prefixHashAt: size => recent.get(size) ?? hash(events.slice(0,size))};
  }
  return {observe};
}
