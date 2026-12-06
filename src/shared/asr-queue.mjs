/**
 * Bounded serial audio-segment queue with drop-oldest overflow eviction and
 * capture-time expiration so slow ASR never drops the newest question.
 */
export function createAsrSegmentQueue({
  maxQueueSize = 4,
  maxSegmentAgeMs = 12000,
  onProcess,
  onDiscard = null,
  now = () => Date.now(),
} = {}) {
  if (typeof onProcess !== 'function') {
    throw new Error('createAsrSegmentQueue requires onProcess');
  }

  const resolveTotalCapacity = () =>
    Math.max(1, Number(typeof maxQueueSize === 'function' ? maxQueueSize() : maxQueueSize) || 4);
  const resolveAgeLimitMs = () =>
    Math.max(100, Number(typeof maxSegmentAgeMs === 'function' ? maxSegmentAgeMs() : maxSegmentAgeMs) || 12000);

  let active = null;
  const pending = [];
  let draining = false;

  function emitDiscard(item, reason, extra = {}) {
    const current = now();
    const queueWaitMs = Math.max(0, current - item.enqueuedAt);
    const ageMs = Math.max(0, current - item.capturedAt);
    onDiscard?.({
      ...item,
      reason,
      queueWaitMs,
      ageMs,
      ...extra,
    });
  }

  function isExpired(item, current = now()) {
    return current - item.capturedAt > resolveAgeLimitMs();
  }

  function pruneExpiredPending(current = now()) {
    while (pending.length && isExpired(pending[0], current)) {
      const stale = pending.shift();
      emitDiscard(stale, 'stale-in-queue');
    }
  }

  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (pending.length) {
        const item = pending.shift();
        const startedAt = now();
        const queueWaitMs = Math.max(0, startedAt - item.enqueuedAt);
        const ageMs = Math.max(0, startedAt - item.capturedAt);

        if (ageMs > resolveAgeLimitMs()) {
          emitDiscard(item, 'stale-in-queue', { queueWaitMs, ageMs });
          continue;
        }

        active = item;
        try {
          await onProcess({ ...item, startedAt, queueWaitMs, ageMs });
        } catch (error) {
          emitDiscard(item, 'process-error', { error: error?.message || String(error) });
        } finally {
          if (active === item) active = null;
        }
      }
    } finally {
      draining = false;
    }
  }

  function enqueue(rawItem) {
    const enqueuedAt = now();
    const capturedAt = Number(rawItem?.capturedAt) || enqueuedAt;
    const item = {
      ...rawItem,
      capturedAt,
      enqueuedAt,
    };

    const ageLimitMs = resolveAgeLimitMs();
    const totalCapacity = resolveTotalCapacity();
    const maxPending = Math.max(0, totalCapacity - 1);

    if (enqueuedAt - item.capturedAt > ageLimitMs) {
      emitDiscard(item, 'stale-before-enqueue', {
        queueWaitMs: 0,
        ageMs: Math.max(0, enqueuedAt - item.capturedAt),
      });
      return { queued: false, reason: 'stale-before-enqueue' };
    }

    pruneExpiredPending(enqueuedAt);

    if (active && maxPending === 0) {
      emitDiscard(item, 'queue-overflow', { queueWaitMs: 0 });
      return { queued: false, reason: 'queue-overflow' };
    }

    while (active && pending.length >= maxPending) {
      const evicted = pending.shift();
      emitDiscard(evicted, 'queue-overflow');
    }
    while (!active && pending.length >= totalCapacity) {
      const evicted = pending.shift();
      emitDiscard(evicted, 'queue-overflow');
    }

    pending.push(item);
    void drain();
    return {
      queued: true,
      depth: pending.length + (active ? 1 : 0),
    };
  }

  function clear(reason = 'session-stopped') {
    while (pending.length) {
      const dropped = pending.shift();
      emitDiscard(dropped, reason);
    }
  }

  return {
    enqueue,
    clear,
    isBusy: () => Boolean(active || pending.length),
    isRunning: () => Boolean(active),
    pendingCount: () => pending.length,
    depth: () => pending.length + (active ? 1 : 0),
  };
}
