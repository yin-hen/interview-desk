function toMsOrNull(value) {
  if (value == null || value === '') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return null;
  return Math.round(num);
}

function toCount(value) {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

/**
 * Normalizes end-to-end stage latency metrics for voice, screenshot, and manual Q&A.
 */
export function normalizeStageTiming(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const timing = {
    vadMs: toMsOrNull(input.vadMs),
    vadSpeechMs: toMsOrNull(input.vadSpeechMs),
    queueWaitMs: toMsOrNull(input.queueWaitMs),
    asrFirstPartialMs: toMsOrNull(input.asrFirstPartialMs),
    asrMs: toMsOrNull(input.asrMs),
    mergeWaitMs: toMsOrNull(input.mergeWaitMs),
    mergedCount: toCount(input.mergedCount) || 1,
    ragMs: toMsOrNull(input.ragMs),
    ocrMs: toMsOrNull(input.ocrMs),
    llmTtftMs: toMsOrNull(input.llmTtftMs),
    llmTotalMs: toMsOrNull(input.llmTotalMs),
    totalMs: toMsOrNull(input.totalMs),
    asrProtocol: String(input.asrProtocol || '').slice(0, 32),
    audioSource: String(input.audioSource || '').slice(0, 32),
  };
  const hasAny =
    timing.vadMs != null ||
    timing.queueWaitMs != null ||
    timing.asrFirstPartialMs != null ||
    timing.asrMs != null ||
    timing.mergeWaitMs != null ||
    timing.ragMs != null ||
    timing.ocrMs != null ||
    timing.llmTtftMs != null ||
    timing.llmTotalMs != null ||
    timing.totalMs != null;
  return hasAny ? timing : null;
}

export function formatDurationCompact(ms) {
  if (ms == null || !Number.isFinite(Number(ms))) return '';
  const rounded = Math.max(0, Math.round(Number(ms)));
  if (rounded >= 1000) return `${(rounded / 1000).toFixed(1)}s`;
  return `${rounded}ms`;
}

/**
 * Formats a concise human-readable timing strip from a normalized stage timing record.
 */
export function formatStageTimingSummary(timing, { includeVad = false, compact = false } = {}) {
  const norm = normalizeStageTiming(timing);
  if (!norm) return '';
  const parts = [];
  if (includeVad && norm.vadMs != null && norm.vadMs > 0) {
    parts.push(`${compact ? 'VAD' : 'VAD 音长'} ${formatDurationCompact(norm.vadMs)}`);
  }
  if (norm.queueWaitMs != null && norm.queueWaitMs > 0) {
    parts.push(`排队 ${formatDurationCompact(norm.queueWaitMs)}`);
  }
  if (norm.asrFirstPartialMs != null && norm.asrFirstPartialMs > 0) {
    parts.push(`ASR 首包 ${formatDurationCompact(norm.asrFirstPartialMs)}`);
  }
  if (norm.asrMs != null) {
    parts.push(`ASR ${formatDurationCompact(norm.asrMs)}`);
  }
  if (norm.mergeWaitMs != null && norm.mergeWaitMs > 0) {
    parts.push(`合并 ${formatDurationCompact(norm.mergeWaitMs)}`);
  }
  if (norm.ragMs != null) {
    parts.push(`知识库 ${formatDurationCompact(norm.ragMs)}`);
  }
  if (norm.ocrMs != null && norm.ocrMs > 0) {
    parts.push(`OCR ${formatDurationCompact(norm.ocrMs)}`);
  }
  if (norm.llmTtftMs != null) {
    parts.push(`首字 ${formatDurationCompact(norm.llmTtftMs)}`);
  }
  if (norm.llmTotalMs != null) {
    parts.push(`回答 ${formatDurationCompact(norm.llmTotalMs)}`);
  }
  if (!compact && norm.totalMs != null && norm.totalMs > 0) {
    parts.push(`端到端 ${formatDurationCompact(norm.totalMs)}`);
  }
  return parts.join(' · ');
}

function pushBounded(list, value, maxSamples) {
  if (value == null || !Number.isFinite(Number(value)) || value < 0) return;
  list.push(Math.round(Number(value)));
  if (list.length > maxSamples) list.shift();
}

function averageOf(list) {
  if (!list.length) return null;
  let sum = 0;
  for (const val of list) sum += val;
  return Math.round(sum / list.length);
}

/**
 * Aggregates live stage latencies and discard/filter counters for observability.
 */
export function createPipelineObserver({ maxSamples = 60 } = {}) {
  const cap = Math.max(5, Number(maxSamples) || 60);
  const buckets = {
    vadMs: [],
    queueWaitMs: [],
    asrFirstPartialMs: [],
    asrMs: [],
    mergeWaitMs: [],
    ragMs: [],
    ocrMs: [],
    llmTtftMs: [],
    llmTotalMs: [],
    totalMs: [],
  };
  const counts = {
    transcribed: 0,
    merged: 0,
    answered: 0,
    qaDirectHits: 0,
    ragHits: 0,
    llmErrors: 0,
    llmAborted: 0,
    discardsTotal: 0,
    filteredTotal: 0,
    discardByReason: {},
    filterByReason: {},
  };
  let latest = null;
  let updatedAt = '';

  function recordAsrFinal({ timing } = {}) {
    counts.transcribed += 1;
    const norm = normalizeStageTiming(timing);
    if (!norm) return;
    pushBounded(buckets.vadMs, norm.vadMs, cap);
    pushBounded(buckets.queueWaitMs, norm.queueWaitMs, cap);
    pushBounded(buckets.asrFirstPartialMs, norm.asrFirstPartialMs, cap);
    pushBounded(buckets.asrMs, norm.asrMs, cap);
    updatedAt = new Date().toISOString();
  }

  function recordMerge({ mergedCount = 1, mergeWaitMs = 0 } = {}) {
    if (mergedCount > 1) counts.merged += 1;
    if (mergeWaitMs > 0) pushBounded(buckets.mergeWaitMs, mergeWaitMs, cap);
    updatedAt = new Date().toISOString();
  }

  function recordDiscard(reason = 'discarded') {
    const key = String(reason || 'discarded');
    counts.discardsTotal += 1;
    counts.discardByReason[key] = (counts.discardByReason[key] || 0) + 1;
    updatedAt = new Date().toISOString();
  }

  function recordFiltered(reason = 'filtered') {
    const key = String(reason || 'filtered');
    counts.filteredTotal += 1;
    counts.filterByReason[key] = (counts.filterByReason[key] || 0) + 1;
    updatedAt = new Date().toISOString();
  }

  function recordLlm({
    source = 'manual',
    timing,
    ok = true,
    aborted = false,
    knowledgeMode = '',
    ragCount = 0,
  } = {}) {
    if (aborted) {
      counts.llmAborted += 1;
      updatedAt = new Date().toISOString();
      return;
    }
    if (!ok) {
      counts.llmErrors += 1;
      updatedAt = new Date().toISOString();
      return;
    }
    counts.answered += 1;
    if (knowledgeMode === 'qa-direct') counts.qaDirectHits += 1;
    if (Number(ragCount) > 0) counts.ragHits += 1;
    const norm = normalizeStageTiming(timing);
    if (norm) {
      pushBounded(buckets.ragMs, norm.ragMs, cap);
      pushBounded(buckets.ocrMs, norm.ocrMs, cap);
      pushBounded(buckets.llmTtftMs, norm.llmTtftMs, cap);
      pushBounded(buckets.llmTotalMs, norm.llmTotalMs, cap);
      pushBounded(buckets.totalMs, norm.totalMs, cap);
      latest = {
        ...norm,
        source: String(source || 'manual'),
        at: new Date().toISOString(),
      };
    }
    updatedAt = new Date().toISOString();
  }

  function snapshot() {
    return {
      updatedAt,
      latest: latest ? { ...latest } : null,
      averages: {
        vadMs: averageOf(buckets.vadMs),
        queueWaitMs: averageOf(buckets.queueWaitMs),
        asrFirstPartialMs: averageOf(buckets.asrFirstPartialMs),
        asrMs: averageOf(buckets.asrMs),
        mergeWaitMs: averageOf(buckets.mergeWaitMs),
        ragMs: averageOf(buckets.ragMs),
        ocrMs: averageOf(buckets.ocrMs),
        llmTtftMs: averageOf(buckets.llmTtftMs),
        llmTotalMs: averageOf(buckets.llmTotalMs),
        totalMs: averageOf(buckets.totalMs),
      },
      counts: {
        transcribed: counts.transcribed,
        merged: counts.merged,
        answered: counts.answered,
        qaDirectHits: counts.qaDirectHits,
        ragHits: counts.ragHits,
        llmErrors: counts.llmErrors,
        llmAborted: counts.llmAborted,
        discardsTotal: counts.discardsTotal,
        filteredTotal: counts.filteredTotal,
        discardByReason: { ...counts.discardByReason },
        filterByReason: { ...counts.filterByReason },
      },
    };
  }

  function reset() {
    for (const list of Object.values(buckets)) list.length = 0;
    counts.transcribed = 0;
    counts.merged = 0;
    counts.answered = 0;
    counts.qaDirectHits = 0;
    counts.ragHits = 0;
    counts.llmErrors = 0;
    counts.llmAborted = 0;
    counts.discardsTotal = 0;
    counts.filteredTotal = 0;
    counts.discardByReason = {};
    counts.filterByReason = {};
    latest = null;
    updatedAt = '';
  }

  return {
    recordAsrFinal,
    recordMerge,
    recordDiscard,
    recordFiltered,
    recordLlm,
    snapshot,
    reset,
  };
}
