import {assertNoUnreviewedAssistantTail} from './history-review-boundary.mjs';
import {extendSourceCheckpoint} from './evidence-search.mjs';
import {extractNativeDialogue} from './native-dialogue-source.mjs';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {isDeepStrictEqual} from 'node:util';

const permits = new WeakMap();
const lineages = new WeakMap();
const MAX_PRIOR_REVISION_DEPTH = 32;
const REVISION_CACHE_VERSION = 1;
const sha = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const textSha = value => crypto.createHash('sha256').update(value).digest('hex');
const fail = (code, details = {}) => { throw Object.assign(new Error(code), {code, details}); };
export const ONE_TIME_REVISION_SCOPE = 'v2-one-time-history-revision-v1';

function fileSha256Sync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buf = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const read = fs.readSync(fd, buf, 0, buf.length, null);
      if (read === 0) break;
      hash.update(read === buf.length ? buf : buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function digestAt(store, seq) {
  if (store instanceof Uint8Array) {
    const start = seq * 32;
    return Buffer.from(store.buffer, store.byteOffset + start, 32).toString('hex');
  }
  return store.get(seq) ?? null;
}

function buildTurnEndEvents(events, throughSeq) {
  const list = [];
  for (let n = 0; n <= throughSeq; n++) {
    if (events[n]?.type === 'turn/end') {
      list.push(Object.freeze({type: 'turn/end', seq: n}));
    }
  }
  return Object.freeze(list);
}

function verifyDecision(decision, approval, trust) {
  if (decision?.scope !== ONE_TIME_REVISION_SCOPE || !decision.decisionId ||
      decision.candidateSha256 !== trust?.candidateSha256 ||
      !/^[a-f0-9]{64}$/.test(decision.candidateSha256 ?? '')) {
    fail('V2_REVISION_EXPLICIT_CANDIDATE_DECISION_REQUIRED');
  }
  const key = crypto.createPublicKey(trust.publicKey);
  if (key.asymmetricKeyType !== 'ed25519' || typeof approval !== 'string' ||
      !crypto.verify(null, Buffer.from(JSON.stringify(decision)), key, Buffer.from(approval, 'base64'))) {
    fail('V2_REVISION_DECISION_SIGNATURE_INVALID');
  }
}

function assemble(stream, llm) {
  const assembler = new llm.BlockAssembler();
  for (const record of llm.expandAssistantStream(stream)) assembler.push(record.chunk);
  return assembler.blocks();
}

function checkEvent(original, revised, entries, llm) {
  if (original.type !== 'assistant/message' || revised.type !== original.type) {
    fail('V2_REVISION_ASSISTANT_SOURCE_REQUIRED');
  }
  const expected = structuredClone(original);
  const indexes = new Set();
  for (const entry of entries) {
    if (indexes.has(entry.block)) fail('V2_REVISION_DUPLICATE_BLOCK');
    indexes.add(entry.block);
    const block = original.data.message.content[entry.block];
    // Legacy signed entries authorize reasoning only. Visible text requires an
    // explicit blockType in the same exact, signed manifest; no inferred edits.
    const authorizedType = entry.blockType ?? 'reasoning';
    if (!['reasoning','text'].includes(authorizedType) ||
        original.data.message.id !== entry.messageId || block?.type !== authorizedType ||
        textSha(block.text) !== entry.beforeSha256) fail('V2_REVISION_BLOCK_IDENTITY_CHANGED');
    let end = 0;
    for (const cut of entry.ranges) {
      if (!Number.isSafeInteger(cut.startUtf16) || !Number.isSafeInteger(cut.endUtf16) ||
          cut.startUtf16 < end || cut.endUtf16 <= cut.startUtf16 || cut.endUtf16 > block.text.length ||
          textSha(block.text.slice(cut.startUtf16, cut.endUtf16)) !== cut.sliceSha256) {
        fail('V2_REVISION_EXACT_RANGE_CHANGED', {stage:'validate-revision-range',eventSeq:original.seq,blockIndex:entry.block,startUtf16:cut.startUtf16,endUtf16:cut.endUtf16});
      }
      end = cut.endUtf16;
    }
    let text = block.text;
    for (const cut of [...entry.ranges].reverse()) {
      text = text.slice(0, cut.startUtf16) + text.slice(cut.endUtf16);
    }
    if (textSha(text) !== entry.afterSha256) fail('V2_REVISION_RESULT_CHANGED');
    expected.data.message.content[entry.block].text = text;
  }
  if (!isDeepStrictEqual(assemble(original.data.stream, llm), original.data.message.content) ||
      !isDeepStrictEqual(assemble(revised.data.stream, llm), revised.data.message.content)) {
    fail('V2_REVISION_STREAM_CONTENT_CONFLICT');
  }
  const oldChunks = llm.expandAssistantStream(original.data.stream);
  const newChunks = llm.expandAssistantStream(revised.data.stream);
  const orderedIndexes = [...new Set(oldChunks.map(record=>record.chunk.index).filter(Number.isInteger))];
  if (orderedIndexes.length !== original.data.message.content.length || oldChunks.length !== newChunks.length) {
    fail('V2_REVISION_STREAM_COORDINATES_CHANGED');
  }
  const allowed = new Map([...indexes].map(index=>[orderedIndexes[index],original.data.message.content[index].type]));
  const masked = structuredClone(newChunks);
  for (let index = 0; index < oldChunks.length; index++) {
    const before = oldChunks[index].chunk;
    const after = masked[index].chunk;
    const authorizedType = allowed.get(before.index);
    if (authorizedType && before.type === `${authorizedType}-delta` && after.type === before.type) {
      after.text = before.text;
    }
    if (authorizedType && before.type === 'block-end' && after.type === before.type &&
        before.block.type === authorizedType && after.block.type === authorizedType) {
      after.block.text = before.block.text;
    }
  }
  if (!isDeepStrictEqual(oldChunks, masked)) fail('V2_REVISION_UNAPPROVED_STREAM_FIELD_CHANGED');
  expected.data.stream = revised.data.stream;
  if (!isDeepStrictEqual(expected, revised)) fail('V2_REVISION_UNAPPROVED_EVENT_FIELD_CHANGED');
}

export function authorizeOneTimeHistoryRevision({decision, approval, trust, manifest, archived, revised, oldReceipt, llm, priorPermit, canConsume=true}) {
  verifyDecision(decision, approval, trust);
  if (archived.header.id !== decision.sessionId || !isDeepStrictEqual(archived.header, revised.header) ||
      decision.oldSourceSha256 !== archived.receipt.fileSha256 ||
      decision.newSourceSha256 !== revised.receipt.fileSha256 || decision.manifestSha256 !== sha(manifest) ||
      decision.oldReceiptSha256 !== sha(oldReceipt) || oldReceipt?.active !== true ||
      !Number.isSafeInteger(oldReceipt.recipe?.generation) || oldReceipt.recipe.generation < 1 ||
      manifest.source?.id !== decision.sessionId || archived.events.length !== revised.events.length ||
      archived.events.length !== manifest.source.lastSeq + 1 || !Array.isArray(manifest.entries) || !manifest.entries.length) {
    fail('V2_REVISION_BOUND_SOURCE_OR_RECEIPT_CONFLICT');
  }
  const grouped = new Map();
  const sourceFloor = Math.max(oldReceipt.historyDigest?.sourcePrefix?.endSeq ?? -1,
    ...((oldReceipt.approvedSupply?.rows ?? []).map(row=>row.digest.sourcePrefix.endSeq)));
  for (const entry of manifest.entries) {
    if (!Number.isSafeInteger(entry.event) || entry.event < 0 || entry.event >= archived.events.length ||
        (entry.event <= sourceFloor && (entry.blockType ?? 'reasoning') !== 'reasoning')) {
      fail('V2_REVISION_APPROVED_SUMMARY_SOURCE_LOCKED', {stage:'validate-revision-source',eventSeq:entry.event,blockIndex:entry.block,protectedThroughSeq:sourceFloor});
    }
    if (!Array.isArray(entry.ranges) || !entry.ranges.length) fail('V2_REVISION_EMPTY_BLOCK_EDIT');
    const entries = grouped.get(entry.event) ?? [];
    entries.push(entry);
    grouped.set(entry.event, entries);
  }
  for (let index = 0; index < archived.events.length; index++) {
    if (archived.events[index].seq !== index || revised.events[index].seq !== index) fail('V2_REVISION_EVENT_SEQUENCE_GAP');
    const entries = grouped.get(index);
    if (entries) checkEvent(archived.events[index], revised.events[index], entries, llm);
    else if (!isDeepStrictEqual(archived.events[index], revised.events[index])) fail('V2_REVISION_UNLISTED_EVENT_CHANGED');
  }
  // Old approvals remain approvals of the ORIGINAL archive, never of a new
  // hash written over the old one. Only exact reasoning edits may cross their
  // source boundary, and the independently selected dialogue must be identical.
  const digests = [oldReceipt.historyDigest,...(oldReceipt.approvedSupply?.rows??[]).map(row=>row.digest)].filter(Boolean);
  const protectedEdits = manifest.entries.filter(entry=>entry.event<=sourceFloor);
  const prior=priorPermit?permits.get(priorPermit):null;
  const priorReceiptHash=oldReceipt.oneTimeRevision?.decisionSha256;
  if((priorReceiptHash!==undefined||decision.previousRevisionDecisionSha256!==undefined)&&!prior)
    fail('V2_REVISION_PRIOR_PROOF_CONFLICT');
  if(priorPermit&&(!prior||prior.proof.decision.sessionId!==decision.sessionId||
      oldReceipt.oneTimeRevision?.decisionSha256!==prior.proof.decisionSha256||
      decision.previousRevisionDecisionSha256!==prior.proof.decisionSha256))
    fail('V2_REVISION_PRIOR_PROOF_CONFLICT');
  const parentLineage=prior?.lineage??null;

  let lineage = null;
  if (protectedEdits.length || parentLineage) {
    for (const firstOrdinal of new Set(digests.map(d=>d.processedThroughOrdinal+1))) {
      if (!isDeepStrictEqual(extractNativeDialogue(archived.events,{firstOrdinal}).sources,
          extractNativeDialogue(revised.events,{firstOrdinal}).sources)) fail('V2_REVISION_SUMMARY_DIALOGUE_CHANGED');
    }
    const turnEndEvents = buildTurnEndEvents(archived.events, sourceFloor);
    const oldPoints = Buffer.allocUnsafe((sourceFloor + 1) * 32);
    const newPoints = Buffer.allocUnsafe((sourceFloor + 1) * 32);
    let a = {events: 0, digest: '0'.repeat(64)}, b = a;
    let diverged = false;
    for (let n = 0; n <= sourceFloor; n++) {
      if (!diverged && !grouped.has(n)) {
        a = extendSourceCheckpoint(a, [archived.events[n]]);
        b = a;
        const raw = Buffer.from(a.digest, 'hex');
        raw.copy(oldPoints, n * 32);
        raw.copy(newPoints, n * 32);
      } else {
        diverged = true;
        a = extendSourceCheckpoint(a, [archived.events[n]]);
        b = extendSourceCheckpoint(b, [revised.events[n]]);
        Buffer.from(a.digest, 'hex').copy(oldPoints, n * 32);
        Buffer.from(b.digest, 'hex').copy(newPoints, n * 32);
      }
    }
    const digestSeqs = new Set(digests.map(d => d.sourcePrefix.endSeq));
    for (const d of digests) {
      const oldHash = digestAt(oldPoints, d.sourcePrefix.endSeq);
      if (oldHash !== d.sourcePrefix.hash && !resolveHistoryDigestLineage(parentLineage, d, oldHash)) {
        fail('V2_REVISION_ORIGINAL_DIGEST_SOURCE_CONFLICT');
      }
    }
    lineage = Object.freeze({});
    lineages.set(lineage, {
      turnEndEvents,
      oldPoints,
      newPoints,
      protectedThrough: sourceFloor,
      approvedDigests: new Set(digests.map(d => sha(d))),
      digestSeqs,
      parentLineage,
    });
  }
  const permit = Object.freeze({});
  permits.set(permit, {used:false, lineage, ...(canConsume?{archived,oldReceipt:structuredClone(oldReceipt),eventCount:revised.events.length,revisedEventsSha256:sha(revised.events)}:{}),
    proof:{version:1,decision:structuredClone(decision),approval,
      decisionSha256:sha(decision),previousGeneration:oldReceipt.recipe.generation,
      previousReceiptSha256:sha(oldReceipt),archivedSourceSha256:archived.receipt.fileSha256,
      revisedSourceSha256:revised.receipt.fileSha256,manifestSha256:sha(manifest),
      ...(lineage?{summarySourceLineage:{version:1,protectedThrough:sourceFloor,approvedDigestHashes:digests.map(d=>sha(d)),
        archivedPrefixHash:digestAt(lineages.get(lineage).oldPoints, sourceFloor),
        workingPrefixHash:digestAt(lineages.get(lineage).newPoints, sourceFloor)}}:{})}});
  return permit;
}

export function revisionHistoryLineage(permit) {
  const value=permits.get(permit);if(!value)fail('V2_REVISION_UNKNOWN_LINEAGE_PERMIT');
  return value.lineage;
}

export function resolveHistoryCheckpointLineage(lineage,{endSeq,hash},currentPrefix) {
  const value=lineages.get(lineage);
  if(!value||!Number.isSafeInteger(endSeq)||endSeq<0||endSeq>value.protectedThrough||
      digestAt(value.newPoints, endSeq)!==currentPrefix) return null;
  const oldHash = digestAt(value.oldPoints, endSeq);
  if(oldHash!==hash)return resolveHistoryCheckpointLineage(value.parentLineage,{endSeq,hash},oldHash);
  return {events:value.turnEndEvents,prefixAt:seq=>{
    if(!Number.isSafeInteger(seq)||seq<0||seq>value.protectedThrough)fail('V2_REVISION_LINEAGE_PREFIX_OUTSIDE_SCOPE');
    const digest = digestAt(value.oldPoints, seq);
    if (digest === null) fail('V2_REVISION_LINEAGE_PREFIX_OUTSIDE_SCOPE');
    return {events:seq+1,digest};
  }};
}

export function resolveHistoryDigestLineage(lineage,digest,currentPrefix) {
  const value=lineages.get(lineage);
  if(!value?.approvedDigests.has(sha(digest)))return null;
  return resolveHistoryCheckpointLineage(lineage,digest.sourcePrefix,currentPrefix);
}

export function consumeOneTimeHistoryRevision(permit, sessionId, events, oldReceipt) {
  const value = permits.get(permit);
  if (!value || value.used || !value.archived) fail('V2_REVISION_PERMIT_ALREADY_USED_OR_UNKNOWN');
  if (value.proof.decision.sessionId !== sessionId || sha(oldReceipt) !== value.proof.previousReceiptSha256 ||
      events.length < value.eventCount || sha(events.slice(0,value.eventCount)) !== value.revisedEventsSha256) {
    fail('V2_REVISION_PERMIT_SOURCE_CHANGED');
  }
  assertNoUnreviewedAssistantTail(events.slice(0,value.eventCount),events);
  value.used = true;
  return value;
}

export function readOneTimeHistoryRevisionProof(permit){
 const value=permits.get(permit);
 if(!value)fail('V2_REVISION_UNKNOWN_LINEAGE_PERMIT');
 return structuredClone(value.proof);
}

export function verifyPriorHistoryRevision(descriptor,{readSource,readJson,llm},depth=0){
  const chain = [];
  let cur = descriptor;
  let d = depth;
  while (cur) {
    if (d > MAX_PRIOR_REVISION_DEPTH) fail('V2_REVISION_PRIOR_DEPTH_INVALID');
    chain.push(cur);
    cur = cur.revision?.previousRevision;
    d++;
  }
  if (!chain.length) fail('V2_REVISION_PRIOR_DEPTH_INVALID');
  let priorPermit;
  for (let i = chain.length - 1; i >= 0; i--) {
    const node = chain[i];
    const p = node.revision;
    const manifest = readJson(p.manifestPath);
    const archived = readSource(p.archivedSourcePath);
    const revised = readSource(p.revisedSourcePath);
    const oldReceipt = readJson(p.previousReceiptPath);
    priorPermit = authorizeOneTimeHistoryRevision({
      decision: p.decision,
      approval: p.approval,
      trust: node.trust,
      manifest,
      archived,
      revised,
      oldReceipt,
      llm,
      priorPermit,
      canConsume: false,
    });
  }
  return priorPermit;
}

export function matchesHistoryRevisionPrefix(events,revised){
  if(events.length<revised.length)return false;
  return revised.every((event,i)=>isDeepStrictEqual(events[i],event));
}

function collectRevisionChainDescriptors(revision, topTrust) {
  const descriptors = [{revision, trust: topTrust}];
  let cur = revision.previousRevision;
  let depth = 0;
  while (cur) {
    if (depth > MAX_PRIOR_REVISION_DEPTH) fail('V2_REVISION_PRIOR_DEPTH_INVALID');
    descriptors.push(cur);
    cur = cur.revision?.previousRevision;
    depth++;
  }
  return descriptors;
}

/**
 * Verifies every Ed25519 signature, chain link, and raw on-disk file SHA-256
 * for a committed revision chain without decompressing .zstd archives.
 * Returns a deterministic cacheKey bound to the exact files and signatures.
 */
export function verifyCommittedRevisionChainFiles({revision, trust, sessionId, safeRead, readJson}) {
  const descriptors = collectRevisionChainDescriptors(revision, trust);
  const chainFacts = [];
  for (let i = 0; i < descriptors.length; i++) {
    const {revision: r, trust: t} = descriptors[i];
    verifyDecision(r.decision, r.approval, t);
    if (r.decision.sessionId !== sessionId) fail('V2_REVISION_BOUND_SOURCE_OR_RECEIPT_CONFLICT');
    const archivedFile = safeRead(r.archivedSourcePath);
    const revisedFile = safeRead(r.revisedSourcePath);
    const manifest = readJson(r.manifestPath);
    const oldReceipt = readJson(r.previousReceiptPath);
    if (fileSha256Sync(archivedFile) !== r.decision.oldSourceSha256 ||
        fileSha256Sync(revisedFile) !== r.decision.newSourceSha256 ||
        sha(manifest) !== r.decision.manifestSha256 ||
        sha(oldReceipt) !== r.decision.oldReceiptSha256 ||
        oldReceipt?.active !== true) {
      fail('V2_REVISION_BOUND_SOURCE_OR_RECEIPT_CONFLICT');
    }
    const decisionSha256 = sha(r.decision);
    const next = descriptors[i + 1];
    if (next) {
      const parentDecisionSha256 = sha(next.revision.decision);
      if (r.decision.previousRevisionDecisionSha256 !== parentDecisionSha256 ||
          oldReceipt.oneTimeRevision?.decisionSha256 !== parentDecisionSha256) {
        fail('V2_REVISION_PRIOR_PROOF_CONFLICT');
      }
    } else if (r.decision.previousRevisionDecisionSha256 !== undefined ||
               oldReceipt.oneTimeRevision?.decisionSha256 !== undefined) {
      fail('V2_REVISION_PRIOR_PROOF_CONFLICT');
    }
    chainFacts.push({
      decisionSha256,
      oldSourceSha256: r.decision.oldSourceSha256,
      newSourceSha256: r.decision.newSourceSha256,
      manifestSha256: r.decision.manifestSha256,
      oldReceiptSha256: r.decision.oldReceiptSha256,
      candidateSha256: t.candidateSha256,
      publicKeySha256: textSha(t.publicKey),
    });
  }
  return sha({version: REVISION_CACHE_VERSION, sessionId, chainFacts});
}

function serializeLineage(lineage) {
  if (!lineage) return null;
  const layers = [];
  let cur = lineage;
  while (cur) {
    const v = lineages.get(cur);
    if (!v) fail('V2_REVISION_UNKNOWN_LINEAGE_PERMIT');
    const seqSet = new Set(v.turnEndEvents.map(e => e.seq));
    seqSet.add(v.protectedThrough);
    for (const s of v.digestSeqs ?? []) seqSet.add(s);
    const seqs = [...seqSet].sort((x, y) => x - y);
    const checkpoints = seqs.map(seq => {
      const oldH = digestAt(v.oldPoints, seq);
      const newH = digestAt(v.newPoints, seq);
      return oldH === newH ? [seq, oldH] : [seq, oldH, newH];
    });
    layers.push({
      protectedThrough: v.protectedThrough,
      approvedDigests: [...v.approvedDigests],
      turnEndSeqs: v.turnEndEvents.map(e => e.seq),
      checkpoints,
    });
    cur = v.parentLineage;
  }
  return layers;
}

function deserializeLineage(layers) {
  if (layers === null) return null;
  if (!Array.isArray(layers) || !layers.length) return null;
  let parentLineage = null;
  for (let i = layers.length - 1; i >= 0; i--) {
    const layer = layers[i];
    if (!Number.isSafeInteger(layer?.protectedThrough) || layer.protectedThrough < 0 ||
        !Array.isArray(layer.approvedDigests) || !Array.isArray(layer.turnEndSeqs) ||
        !Array.isArray(layer.checkpoints)) {
      return null;
    }
    const oldPoints = new Map();
    const newPoints = new Map();
    for (const row of layer.checkpoints) {
      if (!Array.isArray(row) || (row.length !== 2 && row.length !== 3)) return null;
      const [seq, oldH, newH] = row;
      if (!Number.isSafeInteger(seq) || typeof oldH !== 'string') return null;
      oldPoints.set(seq, oldH);
      newPoints.set(seq, row.length === 3 ? newH : oldH);
    }
    const turnEndEvents = Object.freeze(layer.turnEndSeqs.map(seq => Object.freeze({type: 'turn/end', seq})));
    const lineage = Object.freeze({});
    lineages.set(lineage, {
      turnEndEvents,
      oldPoints,
      newPoints,
      protectedThrough: layer.protectedThrough,
      approvedDigests: new Set(layer.approvedDigests),
      digestSeqs: new Set(layer.checkpoints.map(r => r[0])),
      parentLineage,
    });
    parentLineage = lineage;
  }
  return parentLineage;
}

export function exportRevisionLineageCache({cacheKey, permit, revisedEventCount, revisedPrefixDigest}) {
  const value = permits.get(permit);
  if (!value) fail('V2_REVISION_UNKNOWN_LINEAGE_PERMIT');
  const payload = {
    version: REVISION_CACHE_VERSION,
    cacheKey,
    proof: structuredClone(value.proof),
    revisedEventCount,
    revisedPrefixDigest,
    lineageLayers: serializeLineage(value.lineage),
  };
  return {version: REVISION_CACHE_VERSION, payload, checksum: sha(payload)};
}

export function restoreRevisionLineageCache({cached, cacheKey, priorProof, liveEvents, livePrefixAt}) {
  if (!cached || cached.version !== REVISION_CACHE_VERSION || !cached.payload ||
      cached.checksum !== sha(cached.payload)) {
    return null;
  }
  const p = cached.payload;
  if (p.cacheKey !== cacheKey ||
      !Number.isSafeInteger(p.revisedEventCount) || p.revisedEventCount < 1 ||
      typeof p.revisedPrefixDigest !== 'string' ||
      !isDeepStrictEqual(p.proof, priorProof)) {
    return null;
  }
  if (liveEvents.length < p.revisedEventCount) fail('V2_REVISION_WORKING_SOURCE_NOT_INSTALLED');
  if (livePrefixAt(p.revisedEventCount - 1).digest !== p.revisedPrefixDigest) {
    fail('V2_REVISION_WORKING_SOURCE_NOT_INSTALLED');
  }
  const lineage = deserializeLineage(p.lineageLayers);
  if (p.lineageLayers !== null && !lineage) return null;
  if (p.proof.summarySourceLineage) {
    const ssl = p.proof.summarySourceLineage;
    if (!lineage) return null;
    const v = lineages.get(lineage);
    if (v.protectedThrough !== ssl.protectedThrough ||
        digestAt(v.oldPoints, ssl.protectedThrough) !== ssl.archivedPrefixHash ||
        digestAt(v.newPoints, ssl.protectedThrough) !== ssl.workingPrefixHash ||
        livePrefixAt(ssl.protectedThrough).digest !== ssl.workingPrefixHash) {
      return null;
    }
  }
  const permit = Object.freeze({});
  permits.set(permit, {used: false, lineage, proof: structuredClone(p.proof)});
  return permit;
}
