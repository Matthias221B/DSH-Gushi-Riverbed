const prefix = 'Current runtime context. This snapshot supersedes earlier runtime-context snapshots.\n\n';
const VOLATILE_RUNTIME_SECTIONS = new Set(['clock:now', 'app:web-surface']);
const fail = code => { throw Object.assign(new Error(code), {code}); };

function verifiedRuntimeSections(message) {
  if (message?.role !== 'user' || message.source?.kind !== 'runtime-context' ||
      message.source.form !== 'snapshot' || message.content?.length !== 1 ||
      message.content[0].type !== 'text' || !message.content[0].text.startsWith(prefix) ||
      !Array.isArray(message.source.sections) || !message.source.sections.length) return null;
  const sections = message.source.sections;
  if (sections.some(section=>typeof section.name !== 'string' || !section.name || typeof section.text !== 'string') ||
      new Set(sections.map(section=>section.name)).size !== sections.length ||
      prefix+sections.map(section=>section.text).join('\n\n') !== message.content[0].text) return null;
  return sections;
}

function isVerifiedTimeSnapshot(message) {
  if (message?.role !== 'user' || message.source?.kind !== 'time-context' ||
      message.source.form !== 'snapshot' || message.content?.length !== 1 ||
      message.content[0].type !== 'text' || !message.content[0].text.trim() ||
      !Array.isArray(message.source.sections) || !message.source.sections.length) return false;
  return message.source.sections.every(section =>
    typeof section?.name === 'string' && section.name && typeof section?.text === 'string');
}

function validateMarker(replacement) {
  if (replacement?.role !== 'user' || replacement.source?.kind !== 'v2-superseded-runtime-context' ||
      replacement.source.form !== 'notice' || replacement.content?.length !== 1 ||
      replacement.content[0].type !== 'text' || !replacement.content[0].text.trim()) {
    fail('V2_RUNTIME_RETIREMENT_MARKER_INVALID');
  }
  return replacement;
}

/** Only augment an already verified generation-boundary plan. No writes here. */
export function retireSupersededRuntimeSnapshots(events, visibleMessages, plan, createMarker) {
  if (!Array.isArray(events) || !Array.isArray(visibleMessages) || !Array.isArray(plan?.sourceNodes) ||
      !Array.isArray(plan.operations) || typeof createMarker !== 'function') fail('V2_RUNTIME_RETIREMENT_INPUT_INVALID');
  const visible = new Map(visibleMessages.map(message=>[message.id,message]));
  const runtimeSnapshots = [];
  const timeSnapshots = [];
  for (const seq of plan.sourceNodes) {
    const event = events[seq];
    const message = event?.type === 'user/message' ? visible.get(event.data.id) : null;
    const sections = verifiedRuntimeSections(message);
    if (sections) {
      runtimeSnapshots.push({seq, sections});
    } else if (isVerifiedTimeSnapshot(message)) {
      timeSnapshots.push({seq});
    }
  }

  const covered = new Set(plan.operations.flatMap(operation=>operation.shadowedSeqs));
  const extra = [];
  let runtimeRetired = 0;
  let timeRetired = 0;

  const latestRuntime = runtimeSnapshots.at(-1);
  if (latestRuntime) {
    for (const snapshot of runtimeSnapshots.slice(0,-1)) {
      let next=0;
      const exactCoverage=snapshot.sections.every(old=>{
        const index=latestRuntime.sections.findIndex((current,i)=>i>=next&&current.name===old.name&&
          (current.text===old.text||VOLATILE_RUNTIME_SECTIONS.has(old.name)));
        if(index===-1)return false;
        next=index+1;
        return true;
      });
      if (covered.has(snapshot.seq) || !exactCoverage) continue;
      const replacement = validateMarker(createMarker(snapshot.seq, latestRuntime.seq));
      extra.push({startSeq:snapshot.seq,endSeq:snapshot.seq,shadowedSeqs:[snapshot.seq],replacement});
      covered.add(snapshot.seq);
      runtimeRetired++;
    }
  }

  const latestTime = timeSnapshots.at(-1);
  if (latestTime) {
    for (const snapshot of timeSnapshots.slice(0,-1)) {
      if (covered.has(snapshot.seq)) continue;
      const replacement = validateMarker(createMarker(snapshot.seq, latestTime.seq));
      extra.push({startSeq:snapshot.seq,endSeq:snapshot.seq,shadowedSeqs:[snapshot.seq],replacement});
      covered.add(snapshot.seq);
      timeRetired++;
    }
  }

  if (!extra.length) {
    return {
      ...plan,
      runtimeSnapshotsRetired: 0,
      timeSnapshotsRetired: 0,
      ...(latestRuntime ? { latestRuntimeSnapshotSeq: latestRuntime.seq } : {}),
      ...(latestTime ? { latestTimeSnapshotSeq: latestTime.seq } : {}),
    };
  }
  return {
    ...plan,
    operations: [...plan.operations, ...extra].sort((a,b)=>a.startSeq-b.startSeq),
    runtimeSnapshotsRetired: runtimeRetired,
    timeSnapshotsRetired: timeRetired,
    ...(latestRuntime ? { latestRuntimeSnapshotSeq: latestRuntime.seq } : {}),
    ...(latestTime ? { latestTimeSnapshotSeq: latestTime.seq } : {}),
  };
}
