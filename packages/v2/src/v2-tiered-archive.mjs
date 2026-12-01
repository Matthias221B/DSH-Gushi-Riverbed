/**
 * V2 Tiered Archive (L1 / L2 / L3) for Overview Input Preparation.
 *
 * Strictly scoped to assembling the upstream `user` material before overview generation.
 * Does NOT touch V5.2-DS daybooks, 200+50 protection bands, ledgers, or native sessions.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createModelTokenMeter } from './model-token-meter.mjs';
import { callBailianStream, BAILIAN_OVERVIEW_MODEL, BAILIAN_OVERVIEW_REASONING_EFFORT } from './v2-bailian-overview.mjs';

const sha = (x) => crypto.createHash('sha256').update(Buffer.isBuffer(x) || typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const fail = (code, details = {}) => { throw Object.assign(new Error(code), { code, details }); };

const archivePromptBytes = fs.readFileSync(new URL('../assets/v2-summary-policy/Arm_L1L2L3-archive-frozen.txt', import.meta.url));
export const V2_TIERED_ARCHIVE_PROMPT_SHA256 = sha(archivePromptBytes);
const archivePromptTemplate = archivePromptBytes.toString('utf8');

export const V2_TIERED_ARCHIVE_POLICY = sha({
  name: 'v2-tiered-archive-l1l2l3-v1',
  freshMaxDays: 34,
  freshTriggerDays: 35,
  l1SpanDays: 14,
  l2MinAgeDays: 60,
  l2SpanBlocks: 2,
  l3MinAgeDays: 180,
  l3SpanBlocks: 3,
  contextPaddingDays: 4,
  rawNativeDayTokenLimit: 6000,
  promptSha256: V2_TIERED_ARCHIVE_PROMPT_SHA256,
  implementation: sha(fs.readFileSync(new URL(import.meta.url))),
});

const TIER_SPECS = {
  L1: {
    depth: '14天中淡归档',
    targetChars: '9,000–10,000 字',
    sourceType: '原始日分册（含前后各4天只读衔接背景）',
    model: BAILIAN_OVERVIEW_MODEL,
    reasoningEffort: BAILIAN_OVERVIEW_REASONING_EFFORT,
  },
  L2: {
    depth: '28天远淡归档',
    targetChars: '6,500–7,000 字',
    sourceType: '原始日分册重读（不套娃旧档，含前后各4天只读衔接背景）',
    model: 'qwen4-max',
    reasoningEffort: 'high',
  },
  L3: {
    depth: '84天极远冻结归档',
    targetChars: '5,000–6,000 字',
    sourceType: '3块连续28天阶段归档受控精简冻结',
    model: 'qwen4-max',
    reasoningEffort: 'high',
  },
};

function parseDateMs(dateStr) {
  return Date.parse(`${dateStr}T00:00:00.000Z`);
}

function addCalendarDays(dateStr, deltaDays) {
  return new Date(parseDateMs(dateStr) + deltaDays * 86400000).toISOString().slice(0, 10);
}

function ageDays(olderDate, latestDate) {
  return Math.floor((parseDateMs(latestDate) - parseDateMs(olderDate)) / 86400000);
}

function calendarSpanDays(startDate, endDate) {
  return ageDays(startDate, endDate) + 1;
}

export function renderTieredArchivePrompt({ level, startDate, endDate }) {
  const spec = TIER_SPECS[level];
  if (!spec) fail('V2_ARCHIVE_LEVEL_UNSUPPORTED', { level });
  const vars = {
    ARCHIVE_DEPTH: spec.depth,
    TARGET_START: startDate,
    TARGET_END: endDate,
    TARGET_CHARS: spec.targetChars,
    SOURCE_TYPE: spec.sourceType,
  };
  return archivePromptTemplate.replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, k) => {
    if (!Object.hasOwn(vars, k)) fail('V2_ARCHIVE_UNKNOWN_PLACEHOLDER', { key: k });
    return vars[k];
  });
}

function formatDayBlock(d, mode) {
  const part = mode === 'production-review-only' && d.sourceAttestation?.completeDay === false;
  const coverage = part ? `｜部分日分册，仅至原始事件 ${d.sourceAttestation.endingSeq}` : '';
  return `【${d.date}｜D${d.date.replaceAll('-', '')}｜${d.kind}${coverage}｜SHA256 ${d.sha256}】\n${d.text}`;
}

/**
 * Compute deterministic tier partitioning strictly by CALENDAR DAYS:
 * - Starting from `days[0].date`, whenever calendar span from `cursorDate` to `latestDate` >= 35 days,
 *   peel a 14-calendar-day window `[cursorDate, cursorDate + 13d]` as L1 (skipping empty windows with 0 daybooks).
 * - Consecutive 2 L1 calendar windows whose `endDate` are both >= 60 calendar days before `latestDate`
 *   collapse into 1 L2 (28 calendar days, reading raw daybooks directly, never L1).
 * - Consecutive 3 L2 calendar windows whose `endDate` are all >= 180 calendar days before `latestDate`
 *   collapse into 1 L3 (84 calendar days, merging the 3 L2 texts).
 */
export function planTieredPartitions(days) {
  if (!Array.isArray(days) || !days.length) return { l3: [], l2: [], l1: [], fresh: [] };
  const firstDate = days[0].date;
  const latestDate = days.at(-1).date;

  // Step 1: peel oldest 14-calendar-day windows while calendar span >= 35
  const rawL1 = [];
  let cursorDate = firstDate;
  while (calendarSpanDays(cursorDate, latestDate) >= 35) {
    const startDate = cursorDate;
    const endDate = addCalendarDays(cursorDate, 13);
    const hasDays = days.some((d) => d.date >= startDate && d.date <= endDate);
    if (hasDays) {
      rawL1.push({ level: 'L1', startDate, endDate });
    }
    cursorDate = addCalendarDays(cursorDate, 14);
  }
  const fresh = days.filter((d) => d.date >= cursorDate);

  // Step 2: promote pairs of consecutive L1 blocks that are both >= 60 calendar days old into L2
  const rawL2 = [];
  const keptL1 = [];
  let i = 0;
  while (i < rawL1.length) {
    if (
      i + 1 < rawL1.length &&
      ageDays(rawL1[i].endDate, latestDate) >= 60 &&
      ageDays(rawL1[i + 1].endDate, latestDate) >= 60
    ) {
      rawL2.push({
        level: 'L2',
        startDate: rawL1[i].startDate,
        endDate: rawL1[i + 1].endDate,
      });
      i += 2;
    } else {
      keptL1.push(rawL1[i]);
      i += 1;
    }
  }

  // Step 3: promote triples of consecutive L2 blocks that are all >= 180 calendar days old into L3
  const l3 = [];
  const keptL2 = [];
  let j = 0;
  while (j < rawL2.length) {
    if (
      j + 2 < rawL2.length &&
      ageDays(rawL2[j].endDate, latestDate) >= 180 &&
      ageDays(rawL2[j + 1].endDate, latestDate) >= 180 &&
      ageDays(rawL2[j + 2].endDate, latestDate) >= 180
    ) {
      l3.push({
        level: 'L3',
        startDate: rawL2[j].startDate,
        endDate: rawL2[j + 2].endDate,
        sourceL2Blocks: [rawL2[j], rawL2[j + 1], rawL2[j + 2]],
      });
      j += 3;
    } else {
      keptL2.push(rawL2[j]);
      j += 1;
    }
  }

  return { l3, l2: keptL2, l1: keptL1, fresh, freshStartDate: cursorDate };
}

function assertNoLongUnsummarizedNativeDays(days, meter) {
  for (const d of days) {
    if (d.kind === 'complete-native-day') {
      const tokens = meter.count(d.text);
      if (tokens >= 6000) {
        fail('V2_UNSUMMARIZED_LONG_NATIVE_DAY_BLOCKED', {
          date: d.date,
          tokens,
          limit: 6000,
        });
      }
    }
  }
}

function archiveFileBase(archiveDir, level, startDate, endDate) {
  const s = startDate.replaceAll('-', '');
  const e = endDate.replaceAll('-', '');
  return path.join(archiveDir, `${level}_${s}_${e}`);
}

function readCachedArchive(base, expectedSourceSha) {
  const txtPath = `${base}.txt`;
  const metaPath = `${base}.meta.json`;
  if (!fs.existsSync(txtPath) || !fs.existsSync(metaPath)) return null;
  try {
    const text = fs.readFileSync(txtPath, 'utf8');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (
      text.trim().length > 0 &&
      meta.sourceSha256 === expectedSourceSha &&
      meta.promptSha256 === V2_TIERED_ARCHIVE_PROMPT_SHA256 &&
      meta.textSha256 === sha(text)
    ) {
      return { text, meta, cached: true };
    }
  } catch { /* fall through to regenerate */ }
  return null;
}

function writeImmutableArchive(base, text, meta) {
  fs.mkdirSync(path.dirname(base), { recursive: true });
  const txtPath = `${base}.txt`;
  const metaPath = `${base}.meta.json`;
  const fullMeta = { ...meta, textSha256: sha(text), createdAt: new Date().toISOString() };
  fs.writeFileSync(txtPath, text, 'utf8');
  fs.writeFileSync(metaPath, JSON.stringify(fullMeta, null, 2), 'utf8');
  return { text, meta: fullMeta, cached: false };
}

function buildRawSpanUserInput(days, startDate, endDate, mode) {
  const preStart = addCalendarDays(startDate, -4);
  const preEnd = addCalendarDays(startDate, -1);
  const postStart = addCalendarDays(endDate, 1);
  const postEnd = addCalendarDays(endDate, 4);
  const pre = days.filter((d) => d.date >= preStart && d.date <= preEnd);
  const target = days.filter((d) => d.date >= startDate && d.date <= endDate);
  const post = days.filter((d) => d.date >= postStart && d.date <= postEnd);
  const sections = [];
  if (pre.length) {
    sections.push(`【前4天日历区间只读衔接背景（${preStart}至${preEnd}，仅供理解来龙去脉，不写入正文归档）】\n\n` + pre.map((d) => formatDayBlock(d, mode)).join('\n\n'));
  }
  sections.push(`【目标归档日历区间：${startDate} 至 ${endDate}（实际含材料${target.length}天）】\n\n` + target.map((d) => formatDayBlock(d, mode)).join('\n\n'));
  if (post.length) {
    sections.push(`【后4天日历区间只读衔接背景（${postStart}至${postEnd}，仅供理解后续收束，不写入正文归档）】\n\n` + post.map((d) => formatDayBlock(d, mode)).join('\n\n'));
  }
  return { userContent: sections.join('\n\n---\n\n'), touchedDays: [...pre, ...target, ...post] };
}

async function resolveOrGenerateBlock({ level, startDate, endDate, userContent, sourceSha256, archiveDir, stateDir, signal, caller }) {
  const base = archiveFileBase(archiveDir, level, startDate, endDate);
  const hit = readCachedArchive(base, sourceSha256);
  if (hit) return hit;

  const spec = TIER_SPECS[level];
  const systemPrompt = renderTieredArchivePrompt({ level, startDate, endDate });
  const wireRequest = {
    model: spec.model,
    reasoningEffort: spec.reasoningEffort,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userContent },
    ],
  };
  const invoke = caller ?? (async (req) => callBailianStream({ stateDir, wireRequest: req, signal, timeoutMs: 420000, model: spec.model, reasoningEffort: spec.reasoningEffort }));
  const res = await invoke(wireRequest, { level, startDate, endDate, model: spec.model, reasoningEffort: spec.reasoningEffort });
  if (!res || typeof res.text !== 'string' || !res.text.trim() || res.finished !== true) {
    fail('V2_ARCHIVE_GENERATION_INCOMPLETE', { level, startDate, endDate, finishReason: res?.finishReason ?? null });
  }
  return writeImmutableArchive(base, res.text.trim(), {
    level,
    startDate,
    endDate,
    model: spec.model,
    reasoningEffort: spec.reasoningEffort,
    sourceSha256,
    promptSha256: V2_TIERED_ARCHIVE_PROMPT_SHA256,
    usage: res.usage ?? null,
  });
}

/**
 * Prepare the tiered `userBundle` for overview generation.
 * - When `days.length < 35`, returns `tiered: false` and `userBundle: null` (zero overhead; overview uses original day list).
 * - When `days.length >= 35`, generates/reads immutable L1/L2/L3 archive blocks and assembles:
 *   [coverage note] -> [L3 asc] -> [L2 asc] -> [L1 asc] -> [fresh 21..34 days asc].
 */
export async function prepareTieredOverviewBundle({
  days,
  controlOnlyDays = [],
  mode = 'production-review-only',
  stateDir,
  signal,
  caller,
} = {}) {
  const meter = createModelTokenMeter();
  assertNoLongUnsummarizedNativeDays(days, meter);

  const partitions = planTieredPartitions(days);
  if (!partitions.l1.length && !partitions.l2.length && !partitions.l3.length) {
    return { tiered: false, userBundle: null, partitions, generatedCount: 0, cachedCount: 0 };
  }
  if (typeof stateDir !== 'string' || !stateDir.trim()) fail('V2_ARCHIVE_STATE_DIR_REQUIRED');
  const archiveDir = path.join(fs.realpathSync(stateDir), 'archive');

  let generatedCount = 0;
  let cachedCount = 0;

  const ensureL1orL2 = async (block) => {
    const { userContent, touchedDays } = buildRawSpanUserInput(days, block.startDate, block.endDate, mode);
    const sourceSha256 = sha({
      level: block.level,
      startDate: block.startDate,
      endDate: block.endDate,
      days: touchedDays.map((d) => ({ date: d.date, sha256: d.sha256 })),
    });
    const out = await resolveOrGenerateBlock({
      level: block.level,
      startDate: block.startDate,
      endDate: block.endDate,
      userContent,
      sourceSha256,
      archiveDir,
      stateDir,
      signal,
      caller,
    });
    if (out.cached) cachedCount++; else generatedCount++;
    return { ...block, ...out };
  };

  // Resolve L3 (each L3 merges 3 underlying L2 blocks; ensure those 3 L2 exist first)
  const resolvedL3 = [];
  for (const b3 of partitions.l3) {
    const l2Parts = [];
    for (const b2 of b3.sourceL2Blocks) {
      l2Parts.push(await ensureL1orL2(b2));
    }
    const userContent = l2Parts
      .map((p) => `【L2阶段归档｜${p.startDate}至${p.endDate}｜SHA256 ${p.meta.textSha256}】\n${p.text}`)
      .join('\n\n---\n\n');
    const sourceSha256 = sha({
      level: 'L3',
      startDate: b3.startDate,
      endDate: b3.endDate,
      l2Hashes: l2Parts.map((p) => p.meta.textSha256),
    });
    const out = await resolveOrGenerateBlock({
      level: 'L3',
      startDate: b3.startDate,
      endDate: b3.endDate,
      userContent,
      sourceSha256,
      archiveDir,
      stateDir,
      signal,
      caller,
    });
    if (out.cached) cachedCount++; else generatedCount++;
    resolvedL3.push({ ...b3, ...out });
  }

  const resolvedL2 = [];
  for (const b2 of partitions.l2) resolvedL2.push(await ensureL1orL2(b2));

  const resolvedL1 = [];
  for (const b1 of partitions.l1) resolvedL1.push(await ensureL1orL2(b1));

  // Assemble final userBundle in fixed order: [coverage note] -> [L3] -> [L2] -> [L1] -> [fresh]
  const parts = [];
  const partialTail = days.at(-1)?.sourceAttestation?.completeDay === false
    ? `；末日 ${days.at(-1).date} 为部分日分册（仅至原始事件 ${days.at(-1).sourceAttestation.endingSeq}）`
    : '';
  const gapNote = controlOnlyDays.length
    ? `；以下日期仅有调度/运行上下文记录、无双方原话，不得补写或引用：${controlOnlyDays.map((d) => d.date).join('、')}`
    : '';
  parts.push(`【覆盖范围与缺口说明】\n本次材料覆盖 ${days[0].date} 至 ${days.at(-1).date}（共 ${days.length} 天；含 L3 归档 ${resolvedL3.length} 块、L2 归档 ${resolvedL2.length} 块、L1 归档 ${resolvedL1.length} 块、近期鲜活完整日分册 ${partitions.fresh.length} 天${partialTail}${gapNote}）。`);

  for (const b of resolvedL3) {
    parts.push(`【L3极远冻结归档｜${b.startDate}至${b.endDate}｜SHA256 ${b.meta.textSha256}】\n${b.text}`);
  }
  for (const b of resolvedL2) {
    parts.push(`【L2远淡归档｜${b.startDate}至${b.endDate}｜SHA256 ${b.meta.textSha256}】\n${b.text}`);
  }
  for (const b of resolvedL1) {
    parts.push(`【L1中淡归档｜${b.startDate}至${b.endDate}｜SHA256 ${b.meta.textSha256}】\n${b.text}`);
  }
  for (const d of partitions.fresh) {
    parts.push(formatDayBlock(d, mode));
  }

  return {
    tiered: true,
    userBundle: parts.join('\n\n'),
    partitions: {
      l3: resolvedL3.map((x) => ({ startDate: x.startDate, endDate: x.endDate, cached: x.cached, chars: x.text.length })),
      l2: resolvedL2.map((x) => ({ startDate: x.startDate, endDate: x.endDate, cached: x.cached, chars: x.text.length })),
      l1: resolvedL1.map((x) => ({ startDate: x.startDate, endDate: x.endDate, cached: x.cached, chars: x.text.length })),
      freshDays: partitions.fresh.length,
    },
    generatedCount,
    cachedCount,
  };
}
