function compactCharLength(text) {
  return String(text || '')
    .replace(/[\p{P}\p{S}\s]+/gu, '')
    .length;
}

export function joinTranscriptFragments(prev, next) {
  const a = String(prev || '').trim();
  const b = String(next || '').trim();
  if (!a) return b;
  if (!b) return a;
  const joinWithSpace = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b);
  return joinWithSpace ? `${a} ${b}` : `${a}${b}`;
}

/**
 * Buffers brief utterances from the active interviewer source and merges
 * fragments split by VAD pauses while strictly isolating buffers by session,
 * audio source, interviewer epoch, and conversation clear revision.
 */
export function createSegmentMerger({
  enabled = true,
  windowMs = 800,
  immediateChars = 6,
  maxBufferSegments = 4,
  maxBufferChars = 400,
  onFlush,
  onDrop,
} = {}) {
  let pending = null;
  let timer = null;

  const optNumber = (val, fallback) => {
    const raw = typeof val === 'function' ? val() : val;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  };
  const optBool = (val, fallback) => {
    const raw = typeof val === 'function' ? val() : val;
    return typeof raw === 'boolean' ? raw : fallback;
  };

  function clearTimer() {
    clearTimeout(timer);
    timer = null;
  }

  function dropPending(reason = 'reset') {
    clearTimer();
    if (!pending) return null;
    const dropped = pending;
    pending = null;
    onDrop?.(dropped, reason);
    return dropped;
  }

  function buildSingleEntry(item) {
    const text = String(item.text || '').trim();
    const utteranceId = Number(item.utteranceId) || 0;
    const now = Number(item.now) || Date.now();
    return {
      sessionId: Number(item.sessionId) || 0,
      source: String(item.source || ''),
      text,
      utteranceId,
      utteranceIds: utteranceId ? [utteranceId] : [],
      mergedCount: 1,
      capturedAt: Number(item.capturedAt) || now,
      startedAt: Number(item.capturedAt) || now,
      firstBufferedAt: now,
      lastAt: now,
      mergeWaitMs: 0,
      elapsedMs: Number(item.elapsedMs) || 0,
      queueWaitMs: Number(item.queueWaitMs) || 0,
      clearRevision: item.clearRevision,
      interviewerEpoch: item.interviewerEpoch,
      interviewerWindowId: item.interviewerWindowId,
      meta: item.meta || {},
    };
  }

  function flush(reason = 'manual', now = Date.now()) {
    clearTimer();
    if (!pending) return null;
    const entry = {
      ...pending,
      mergeWaitMs: Math.max(0, now - (pending.firstBufferedAt || now)),
      flushReason: reason,
    };
    pending = null;
    onFlush?.(entry);
    return entry;
  }

  function scheduleTimeout(delayMs) {
    clearTimer();
    timer = setTimeout(() => {
      flush('timeout');
    }, Math.max(10, delayMs));
  }

  function push(item) {
    const now = Number(item?.now) || Date.now();
    const isEnabled = optBool(enabled, true);
    const effectiveWindowMs = Math.max(0, optNumber(windowMs, 800));
    const effectiveImmediateChars = Math.max(1, optNumber(immediateChars, 6));
    const incoming = buildSingleEntry({ ...item, now });

    if (!isEnabled || effectiveWindowMs <= 0) {
      if (pending) dropPending('disabled');
      return {
        action: 'flushed',
        flushReason: 'bypassed',
        entry: { ...incoming, flushReason: 'bypassed' },
      };
    }

    if (pending) {
      const sameContext =
        pending.sessionId === incoming.sessionId &&
        pending.source === incoming.source &&
        pending.clearRevision === incoming.clearRevision &&
        pending.interviewerEpoch === incoming.interviewerEpoch;
      if (!sameContext) {
        dropPending('context-changed');
      } else if (pending.interviewerWindowId !== incoming.interviewerWindowId) {
        flush('window-changed', now);
      } else if (now - pending.lastAt > effectiveWindowMs) {
        flush('window-elapsed', now);
      }
    }

    if (!pending) {
      if (compactCharLength(incoming.text) >= effectiveImmediateChars) {
        return {
          action: 'flushed',
          flushReason: 'immediate-long',
          entry: { ...incoming, flushReason: 'immediate-long' },
        };
      }
      pending = incoming;
      scheduleTimeout(effectiveWindowMs);
      return {
        action: 'buffered',
        flushReason: '',
        entry: { ...pending },
      };
    }

    const mergedText = joinTranscriptFragments(pending.text, incoming.text);
    const mergedEntry = {
      ...pending,
      text: mergedText,
      utteranceId: incoming.utteranceId || pending.utteranceId,
      utteranceIds: [...pending.utteranceIds, ...incoming.utteranceIds],
      mergedCount: pending.mergedCount + 1,
      capturedAt: Math.max(pending.capturedAt, incoming.capturedAt),
      lastAt: now,
      mergeWaitMs: Math.max(0, now - (pending.firstBufferedAt || now)),
      elapsedMs: Math.max(pending.elapsedMs, incoming.elapsedMs),
      queueWaitMs: Math.max(pending.queueWaitMs, incoming.queueWaitMs),
      meta: incoming.meta || pending.meta,
    };

    const hitsThreshold =
      compactCharLength(mergedText) >= effectiveImmediateChars ||
      mergedEntry.mergedCount >= 2 ||
      mergedText.length >= maxBufferChars ||
      mergedEntry.mergedCount >= maxBufferSegments;

    if (hitsThreshold) {
      clearTimer();
      pending = null;
      return {
        action: 'flushed',
        flushReason: 'merged',
        entry: { ...mergedEntry, flushReason: 'merged' },
      };
    }

    pending = mergedEntry;
    scheduleTimeout(effectiveWindowMs);
    return {
      action: 'buffered',
      flushReason: '',
      entry: { ...pending },
    };
  }

  return {
    push,
    flush,
    clear: dropPending,
    hasPending: () => Boolean(pending),
    peek: () => (pending ? { ...pending } : null),
  };
}
