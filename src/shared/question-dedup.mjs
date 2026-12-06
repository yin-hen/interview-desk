export function normalizeQuestionText(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[\p{P}\p{S}\s]+/gu, '');
}

function longestCommonSubstring(a, aStart, aEnd, b, bStart, bEnd) {
  const rows = aEnd - aStart;
  const cols = bEnd - bStart;
  if (rows <= 0 || cols <= 0) return { aIndex: aStart, bIndex: bStart, length: 0 };

  let bestLen = 0;
  let bestA = aStart;
  let bestB = bStart;
  let prev = new Uint16Array(cols + 1);
  let curr = new Uint16Array(cols + 1);

  for (let i = 1; i <= rows; i += 1) {
    const chA = a.charCodeAt(aStart + i - 1);
    curr.fill(0);
    for (let j = 1; j <= cols; j += 1) {
      if (chA === b.charCodeAt(bStart + j - 1)) {
        const len = prev[j - 1] + 1;
        curr[j] = len;
        if (len > bestLen) {
          bestLen = len;
          bestA = aStart + i - len;
          bestB = bStart + j - len;
        }
      }
    }
    const swap = prev;
    prev = curr;
    curr = swap;
  }
  return { aIndex: bestA, bIndex: bestB, length: bestLen };
}

/**
 * Ratcliff/Obershelp similarity ratio in [0, 1], matching Python's
 * difflib.SequenceMatcher.ratio() on normalized question strings.
 */
export function sequenceSimilarity(rawA, rawB) {
  const a = String(rawA || '').slice(0, 400);
  const b = String(rawB || '').slice(0, 400);
  if (!a.length && !b.length) return 1;
  if (!a.length || !b.length) return 0;
  if (a === b) return 1;

  let matches = 0;
  const stack = [[0, a.length, 0, b.length]];
  while (stack.length) {
    const [aStart, aEnd, bStart, bEnd] = stack.pop();
    const { aIndex, bIndex, length } = longestCommonSubstring(a, aStart, aEnd, b, bStart, bEnd);
    if (!length) continue;
    matches += length;
    if (aStart < aIndex && bStart < bIndex) {
      stack.push([aStart, aIndex, bStart, bIndex]);
    }
    const rightA = aIndex + length;
    const rightB = bIndex + length;
    if (rightA < aEnd && rightB < bEnd) {
      stack.push([rightA, aEnd, rightB, bEnd]);
    }
  }
  return (2 * matches) / (a.length + b.length);
}

/**
 * Global short-window deduplicator for automatic voice-triggered questions.
 * Compares across audio channels (preventing speaker bleed from triggering two
 * answers) while allowing constrained follow-up questions to pass through.
 */
export function createQuestionDeduplicator({
  enabled = true,
  windowMs = 30000,
  ratioThreshold = 0.85,
  minContainmentChars = 4,
  maxExtensionChars = 4,
} = {}) {
  let lastEntry = null;

  const optNumber = (val, fallback) => {
    const raw = typeof val === 'function' ? val() : val;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  const optBool = (val, fallback) => {
    const raw = typeof val === 'function' ? val() : val;
    return typeof raw === 'boolean' ? raw : fallback;
  };

  function evaluate(text, { now = Date.now(), enabled: en, windowMs: wMs, ratioThreshold: rThresh } = {}) {
    const isEnabled = optBool(en ?? enabled, true);
    const effectiveWindowMs = Math.max(0, optNumber(wMs ?? windowMs, 30000));
    const effectiveRatio = Math.min(1, Math.max(0.5, optNumber(rThresh ?? ratioThreshold, 0.85)));
    const compact = normalizeQuestionText(text);

    if (!isEnabled || effectiveWindowMs <= 0 || !compact || !lastEntry) {
      return { duplicate: false, reason: '', ratio: 0, matchedText: '' };
    }
    const ageMs = now - lastEntry.timestamp;
    if (ageMs < 0 || ageMs > effectiveWindowMs) {
      return { duplicate: false, reason: '', ratio: 0, matchedText: '' };
    }

    const prev = lastEntry.compact;
    const ratio = sequenceSimilarity(prev, compact);
    if (prev === compact || ratio >= effectiveRatio) {
      return {
        duplicate: true,
        reason: 'duplicate-question',
        detail: prev === compact ? 'exact' : 'similarity',
        ratio,
        ageMs,
        matchedText: lastEntry.rawText,
        matchedSource: lastEntry.source,
      };
    }

    const minChars = Math.max(2, Number(minContainmentChars) || 4);
    if (prev.length >= minChars && compact.length >= minChars) {
      if (prev.includes(compact)) {
        return {
          duplicate: true,
          reason: 'duplicate-question',
          detail: 'contained-echo',
          ratio,
          ageMs,
          matchedText: lastEntry.rawText,
          matchedSource: lastEntry.source,
        };
      }
      if (compact.includes(prev) && compact.length - prev.length <= maxExtensionChars) {
        return {
          duplicate: true,
          reason: 'duplicate-question',
          detail: 'minor-extension',
          ratio,
          ageMs,
          matchedText: lastEntry.rawText,
          matchedSource: lastEntry.source,
        };
      }
    }

    return { duplicate: false, reason: '', ratio, matchedText: '' };
  }

  function record(text, { source = '', now = Date.now() } = {}) {
    const rawText = String(text || '').trim();
    const compact = normalizeQuestionText(rawText);
    if (!compact) return false;
    lastEntry = {
      rawText,
      compact,
      source: String(source || ''),
      timestamp: now,
    };
    return true;
  }

  function reset() {
    lastEntry = null;
  }

  function snapshot() {
    return lastEntry ? { ...lastEntry } : null;
  }

  return {
    evaluate,
    record,
    reset,
    snapshot,
  };
}
