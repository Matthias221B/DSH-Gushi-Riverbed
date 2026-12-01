/**
 * V2 Bailian qwen3.8-flash Overview Adapter.
 *
 * Scoped strictly to production overview generation (`mode === 'production-review-only'`).
 * - Single-pass streaming direct output (no automatic retry gate / no Batch).
 * - Official default sampling (omits temperature/top_p and low max_tokens caps).
 * - API key loaded only from env (DASHSCOPE_API_KEY / BAILIAN_API_KEY) or
 *   Windows DPAPI-sealed file in stateDir (bailian-overview-key.dpapi); never logged.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const sha = (x) => crypto.createHash('sha256').update(Buffer.isBuffer(x) || typeof x === 'string' ? x : JSON.stringify(x)).digest('hex');
const fail = (code, details = {}, cause) => { throw Object.assign(new Error(code, cause ? { cause } : undefined), { code, details }); };

export const BAILIAN_CHAT_URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
export const BAILIAN_OVERVIEW_MODEL = 'qwen3.8-flash';
export const BAILIAN_OVERVIEW_REASONING_EFFORT = 'medium';
export const BAILIAN_KEY_FILE = 'bailian-overview-key.dpapi';
const FIRST_LINE_PREFIX = '以下为依据所给每日历史材料整理的派生历史总概';

const promptA21Bytes = fs.readFileSync(new URL('../assets/v2-summary-policy/Arm_A2.1-overview-frozen.txt', import.meta.url));
export const V2_BAILIAN_OVERVIEW_PROMPT_SHA256 = sha(promptA21Bytes);
export const V2_BAILIAN_OVERVIEW_POLICY = sha({
  name: 'bailian-qwen3.8-flash-a2.1-v1',
  url: BAILIAN_CHAT_URL,
  model: BAILIAN_OVERVIEW_MODEL,
  reasoningEffort: BAILIAN_OVERVIEW_REASONING_EFFORT,
  promptSha256: V2_BAILIAN_OVERVIEW_PROMPT_SHA256,
  implementation: sha(fs.readFileSync(new URL(import.meta.url))),
});

export function resolveBailianApiKey(stateDir) {
  const fromEnv = (process.env.DASHSCOPE_API_KEY || process.env.BAILIAN_API_KEY || '').trim();
  if (fromEnv) return fromEnv;
  if (typeof stateDir !== 'string' || !stateDir.trim()) fail('V2_BAILIAN_API_KEY_UNAVAILABLE', { reason: 'missing_state_dir' });
  const keyPath = path.join(fs.realpathSync(stateDir), BAILIAN_KEY_FILE);
  if (!fs.existsSync(keyPath)) fail('V2_BAILIAN_API_KEY_UNAVAILABLE', { reason: 'key_file_missing', file: BAILIAN_KEY_FILE });
  const sealedB64 = fs.readFileSync(keyPath).toString('base64');
  // Unseal via built-in Windows .NET DPAPI (no external Python dependency required)
  const psScript = [
    'Add-Type -AssemblyName System.Security',
    '$b = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim())',
    '$u = [System.Security.Cryptography.ProtectedData]::Unprotect($b, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
    '[Console]::Out.Write([System.Text.Encoding]::UTF8.GetString($u))',
  ].join('; ');
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', psScript], {
    input: sealedB64,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
  });
  const key = String(res.stdout || '').trim();
  if (res.status !== 0 || !key) fail('V2_BAILIAN_API_KEY_UNAVAILABLE', { reason: 'dpapi_unseal_failed', exitCode: res.status });
  return key;
}

export function settledBailianChargeCNY(usage) {
  if (!usage || !Number.isSafeInteger(usage.inputTokens) || usage.inputTokens < 0 ||
      !Number.isSafeInteger(usage.outputTokens) || usage.outputTokens < 0) {
    fail('V2_BAILIAN_USAGE_INVALID');
  }
  const cacheRead = Number.isSafeInteger(usage.cacheReadTokens) && usage.cacheReadTokens > 0 ? usage.cacheReadTokens : 0;
  // Conservative CNY pricing ceiling for qwen3.8-flash (actual ~0.8/1M in, ~2.7/1M out)
  return Number(((usage.inputTokens * 1.0 + cacheRead * 0.25 + usage.outputTokens * 3.0) / 1e6).toFixed(6));
}

export function inspectOverviewObservability(text, expectedRecentDTags = []) {
  const lines = String(text || '').split(/\r?\n/).map((ln) => ln.trim()).filter(Boolean);
  const firstLineOk = lines.length > 0 && lines[0].startsWith(FIRST_LINE_PREFIX);
  const bodyParas = lines.filter((ln, idx) => !(idx === 0 && firstLineOk) && !ln.startsWith('#'));
  let effectiveChars = 0;
  let over5DParas = 0;
  let missingDParas = 0;
  for (const para of bodyParas) {
    const cleaned = para.replace(/〔[^〕]*〕/g, '').replace(/\s+/g, '');
    effectiveChars += [...cleaned].length;
    const dMatches = para.match(/D\d{8}/g) || [];
    if (dMatches.length === 0) missingDParas += 1;
    if (dMatches.length > 5) over5DParas += 1;
  }
  const allDTags = new Set(String(text || '').match(/D\d{8}/g) || []);
  const missingRecentDays = expectedRecentDTags.filter((d) => !allDTags.has(d));
  const lastPara = bodyParas[bodyParas.length - 1] || '';
  const cleanEnd = /[。！？…」』”]\s*(〔[^〕]+〕)?\s*$/.test(lastPara);
  return {
    firstLineOk,
    cleanEnd,
    effectiveChars,
    inTargetRange: effectiveChars >= 15000 && effectiveChars <= 25000,
    paragraphs: bodyParas.length,
    missingDParas,
    over5DParas,
    missingRecentDays,
  };
}

export async function callBailianOverview({ stateDir, wireRequest, signal, timeoutMs = 420000, expectedRecentDTags = [] }) {
  const apiKey = resolveBailianApiKey(stateDir);
  const messages = wireRequest?.messages;
  if (!Array.isArray(messages) || messages.length < 2 || messages[0]?.role !== 'system' || messages[1]?.role !== 'user') {
    fail('V2_BAILIAN_OVERVIEW_MESSAGES_INVALID');
  }
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const resp = await fetch(BAILIAN_CHAT_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        model: BAILIAN_OVERVIEW_MODEL,
        messages,
        enable_thinking: true,
        reasoning_effort: BAILIAN_OVERVIEW_REASONING_EFFORT,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });
    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      fail('V2_BAILIAN_HTTP_ERROR', { status: resp.status, bodyPreview: errText.slice(0, 300) });
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const contentParts = [];
    const reasoningParts = [];
    let finishReason = null;
    let rawUsage = null;

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(dataStr); } catch { continue; }
        if (chunk.usage) rawUsage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (choice.delta?.reasoning_content) reasoningParts.push(choice.delta.reasoning_content);
        if (choice.delta?.content) contentParts.push(choice.delta.content);
      }
    }

    const text = contentParts.join('');
    const elapsedMs = Date.now() - startedAt;
    const promptTotal = Number(rawUsage?.prompt_tokens ?? 0);
    const cacheReadTokens = Number(rawUsage?.prompt_tokens_details?.cached_tokens ?? 0);
    const inputTokens = Math.max(0, promptTotal - cacheReadTokens);
    const outputTokens = Number(rawUsage?.completion_tokens ?? 0);
    const reasoningTokens = Number(rawUsage?.completion_tokens_details?.reasoning_tokens ?? 0);
    const totalTokens = Number(rawUsage?.total_tokens ?? (promptTotal + outputTokens));
    const usage = { inputTokens, cacheReadTokens, outputTokens, totalTokens };
    const chargeCNY = settledBailianChargeCNY(usage);
    const observability = inspectOverviewObservability(text, expectedRecentDTags);

    // Pure non-blocking observability log (no API key, no body dump)
    try {
      if (typeof stateDir === 'string' && fs.existsSync(stateDir)) {
        const logRow = {
          ts: new Date().toISOString(),
          provider: 'bailian',
          model: BAILIAN_OVERVIEW_MODEL,
          reasoning_effort: BAILIAN_OVERVIEW_REASONING_EFFORT,
          elapsed_ms: elapsedMs,
          finish_reason: finishReason,
          prompt_tokens: promptTotal,
          cached_tokens: cacheReadTokens,
          completion_tokens: outputTokens,
          reasoning_tokens: reasoningTokens,
          cost_rmb_est: chargeCNY,
          ...observability,
        };
        fs.appendFileSync(path.join(stateDir, 'v2-overview-observability.jsonl'), JSON.stringify(logRow) + '\n', 'utf8');
      }
    } catch { /* observability must never block overview delivery */ }

    return {
      text,
      finished: finishReason === 'stop',
      finishReason,
      usage,
      chargeCNY,
      elapsedMs,
      observability,
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}


export async function callBailianStream({ stateDir, wireRequest, signal, timeoutMs = 420000, model = BAILIAN_OVERVIEW_MODEL, reasoningEffort = BAILIAN_OVERVIEW_REASONING_EFFORT }) {
  const apiKey = resolveBailianApiKey(stateDir);
  const messages = wireRequest?.messages;
  if (!Array.isArray(messages) || messages.length < 2 || messages[0]?.role !== 'system' || messages[1]?.role !== 'user') {
    fail('V2_BAILIAN_OVERVIEW_MESSAGES_INVALID');
  }
  const resolvedModel = wireRequest?.model || model;
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener?.('abort', onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const startedAt = Date.now();
  try {
    const resp = await fetch(BAILIAN_CHAT_URL, {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: resolvedModel,
        messages,
        enable_thinking: true,
        reasoning_effort: reasoningEffort,
        stream: true,
        stream_options: { include_usage: true },
      }),
      signal: controller.signal,
    });
    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      fail('V2_BAILIAN_HTTP_ERROR', { status: resp.status, bodyPreview: errText.slice(0, 300) });
    }
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8');
    let buffer = '';
    const contentParts = [];
    let finishReason = null;
    let rawUsage = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line || !line.startsWith('data:')) continue;
        const dataStr = line.slice(5).trim();
        if (dataStr === '[DONE]') continue;
        let chunk;
        try { chunk = JSON.parse(dataStr); } catch { continue; }
        if (chunk.usage) rawUsage = chunk.usage;
        const choice = chunk.choices?.[0];
        if (!choice) continue;
        if (choice.finish_reason) finishReason = choice.finish_reason;
        if (choice.delta?.content) contentParts.push(choice.delta.content);
      }
    }
    const text = contentParts.join('');
    const promptTotal = Number(rawUsage?.prompt_tokens ?? 0);
    const cacheReadTokens = Number(rawUsage?.prompt_tokens_details?.cached_tokens ?? 0);
    const inputTokens = Math.max(0, promptTotal - cacheReadTokens);
    const outputTokens = Number(rawUsage?.completion_tokens ?? 0);
    const totalTokens = Number(rawUsage?.total_tokens ?? (promptTotal + outputTokens));
    const usage = { inputTokens, cacheReadTokens, outputTokens, totalTokens };
    return { text, finished: finishReason === 'stop', finishReason, usage, chargeCNY: settledBailianChargeCNY(usage), elapsedMs: Date.now() - startedAt };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}
