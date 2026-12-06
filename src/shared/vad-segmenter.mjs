export function audioStats(samples) {
  let sumSquares = 0;
  let peak = 0;
  for (let i = 0; i < samples.length; i += 1) {
    const value = samples[i];
    sumSquares += value * value;
    const abs = Math.abs(value);
    if (abs > peak) peak = abs;
  }
  return {
    rms: samples.length ? Math.sqrt(sumSquares / samples.length) : 0,
    peak,
  };
}

export function floatToPcm16(samples) {
  const pcm = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i += 1) {
    const sample = Math.max(-1, Math.min(1, samples[i]));
    pcm[i] = sample < 0 ? sample * 0x8000 : sample * 0x7fff;
  }
  return pcm;
}

export function mergeFloatChunks(chunks, totalSamples, limitSamples = 0) {
  const total = limitSamples > 0 ? Math.min(totalSamples, limitSamples) : totalSamples;
  if (!total) return new Float32Array(0);

  const merged = new Float32Array(total);
  let outputOffset = total;
  let remaining = total;
  for (let index = chunks.length - 1; index >= 0 && remaining > 0; index -= 1) {
    const chunk = chunks[index];
    const take = Math.min(chunk.length, remaining);
    outputOffset -= take;
    merged.set(chunk.subarray(chunk.length - take), outputOffset);
    remaining -= take;
  }
  return merged;
}

/**
 * Stateful energy VAD and bounded segmenter for a single audio source.
 * Supports both batch segment emission (HTTP ASR) and gated live PCM
 * streaming (Realtime WebSocket ASR) while enforcing minSegmentSeconds
 * and maxSegmentSeconds identically in both modes.
 */
export function createVadSegmenter({
  source = 'loopback',
  sampleRate = 16000,
  vadThreshold = 0.012,
  speechOnsetBlocks = 2,
  silenceMs = 800,
  minSegmentSeconds = 0.6,
  maxSegmentSeconds = 15,
  partialTranscription = true,
  partialIntervalMs = 900,
  partialMinSeconds = 0.9,
  partialWindowSeconds = 4,
  partialMinStepSeconds = 0.25,
  streamRealtime = false,
  allocateUtteranceId = null,
} = {}) {
  const rate = Math.max(8000, Number(sampleRate) || 16000);
  const threshold = Math.max(0.0005, Number(vadThreshold) || 0.012);
  const requiredOnsetBlocks = Math.max(1, Math.round(Number(speechOnsetBlocks) || 2));
  const maxSilenceMs = Math.max(100, Number(silenceMs) || 800);
  const minSegmentMs = Math.max(100, Math.round((Number(minSegmentSeconds) || 0.6) * 1000));
  const maxSegmentMs = Math.max(500, Math.round((Number(maxSegmentSeconds) || 15) * 1000));
  const partialEnabled = Boolean(partialTranscription);
  const partialInterval = Math.max(400, Number(partialIntervalMs) || 900);
  const partialMinSamples = Math.round(Math.max(0.3, Number(partialMinSeconds) || 0.9) * rate);
  const partialWindowSamples = Math.round(Math.max(1, Number(partialWindowSeconds) || 4) * rate);
  const partialMinStepSamples = Math.round(
    Math.max(0.1, Number(partialMinStepSeconds) || 0.25) * rate,
  );
  const realtimeMode = Boolean(streamRealtime);

  let localUtteranceSeq = 0;
  let chunks = [];
  let bufferedSamples = 0;
  let speechSamples = 0;
  let silenceSamples = 0;
  let speaking = false;
  let speechStartedAt = 0;
  let lastSpeechAt = 0;
  let speechOnsetCount = 0;
  let onsetChunks = [];
  let utteranceId = 0;
  let partialRevision = 0;
  let nextPartialAt = 0;
  let lastPartialSpeechSamples = 0;
  let streamStarted = false;
  let totalSumSquares = 0;
  let maxPeak = 0;

  function nextId() {
    if (typeof allocateUtteranceId === 'function') return allocateUtteranceId();
    localUtteranceSeq += 1;
    return localUtteranceSeq;
  }

  function resetBuffer() {
    chunks = [];
    bufferedSamples = 0;
    speechSamples = 0;
    silenceSamples = 0;
    speechOnsetCount = 0;
    onsetChunks = [];
    partialRevision = 0;
    nextPartialAt = 0;
    lastPartialSpeechSamples = 0;
    streamStarted = false;
    totalSumSquares = 0;
    maxPeak = 0;
  }

  function reset() {
    speaking = false;
    lastSpeechAt = 0;
    resetBuffer();
  }

  function finish(capturedAt, endReason, lastStreamChunk) {
    if (!speaking) {
      resetBuffer();
      return [];
    }

    const durationMs = Math.round((bufferedSamples / rate) * 1000);
    const speechMs = Math.round((speechSamples / rate) * 1000);
    const meta = { source, utteranceId, durationMs, speechMs, endReason, capturedAt };
    let events;
    if (speechMs < minSegmentMs || durationMs < minSegmentMs) {
      events = [{
        type: 'discard', ...meta, minSegmentMs, hadPartial: partialRevision > 0, reason: 'below-min-segment',
      }];
    } else {
      const pcm = floatToPcm16(streamStarted
        ? (lastStreamChunk || new Float32Array(0))
        : mergeFloatChunks(chunks, bufferedSamples));
      const final = {
        ...meta,
        sampleRate: rate,
        rms: Math.sqrt(totalSumSquares / bufferedSamples),
        peak: maxPeak,
        speechStartedAt,
        speechEndedAt: lastSpeechAt,
      };
      if (realtimeMode) {
        const commit = { type: 'stream-commit', ...final, pcm };
        events = streamStarted ? [commit] : [
          { type: 'stream-start', ...final, pcm },
          { ...commit, pcm: new Int16Array(0) },
        ];
      } else {
        events = [{ type: 'segment', ...final, pcm, partials: partialRevision }];
      }
    }
    speaking = false;
    resetBuffer();
    return events;
  }

  function pushBlock(inputChunk, nowMs = Date.now(), capturedAt = Date.now()) {
    const copy =
      inputChunk instanceof Float32Array
        ? new Float32Array(inputChunk)
        : Float32Array.from(inputChunk || []);
    if (!copy.length) return [];

    let blockSumSquares = 0;
    let blockPeak = 0;
    for (let i = 0; i < copy.length; i += 1) {
      const value = copy[i];
      blockSumSquares += value * value;
      const abs = Math.abs(value);
      if (abs > blockPeak) blockPeak = abs;
    }
    const blockRms = Math.sqrt(blockSumSquares / copy.length);
    const aboveThreshold = blockRms > threshold;
    const sustainSpeech = blockRms > threshold * 0.55 || blockPeak > threshold * 3.5;
    if (speaking ? sustainSpeech : aboveThreshold) lastSpeechAt = capturedAt;
    const events = [];

    if (!speaking) {
      if (aboveThreshold) {
        onsetChunks.push({ copy, sumSquares: blockSumSquares, peak: blockPeak, capturedAt });
        speechOnsetCount += 1;
      } else {
        onsetChunks = [];
        speechOnsetCount = 0;
      }

      if (speechOnsetCount < requiredOnsetBlocks) {
        return events;
      }

      utteranceId = nextId();
      speechStartedAt = onsetChunks[0].capturedAt;
      partialRevision = 0;
      nextPartialAt = nowMs + partialInterval;
      lastPartialSpeechSamples = 0;
      speaking = true;
      silenceSamples = 0;
      streamStarted = false;
      totalSumSquares = 0;
      maxPeak = 0;
      for (const onset of onsetChunks) {
        chunks.push(onset.copy);
        bufferedSamples += onset.copy.length;
        speechSamples += onset.copy.length;
        totalSumSquares += onset.sumSquares;
        if (onset.peak > maxPeak) maxPeak = onset.peak;
      }
      onsetChunks = [];
      speechOnsetCount = 0;
    } else {
      if (sustainSpeech) {
        silenceSamples = 0;
        speechSamples += copy.length;
      } else {
        silenceSamples += copy.length;
      }
      if (!realtimeMode || !streamStarted) {
        chunks.push(copy);
      }
      bufferedSamples += copy.length;
      totalSumSquares += blockSumSquares;
      if (blockPeak > maxPeak) maxPeak = blockPeak;
    }

    const silentMs = (silenceSamples / rate) * 1000;
    const bufferedMs = (bufferedSamples / rate) * 1000;
    const speechMs = Math.round((speechSamples / rate) * 1000);
    const durationMs = Math.round(bufferedMs);
    if (silentMs >= maxSilenceMs) return finish(capturedAt, 'silence', copy);
    if (bufferedMs >= maxSegmentMs) return finish(capturedAt, 'max-duration', copy);

    if (realtimeMode) {
      if (streamStarted) {
        events.push({
          type: 'stream-chunk',
          source,
          pcm: floatToPcm16(copy),
          sampleRate: rate,
          durationMs,
          speechMs,
          utteranceId,
          capturedAt,
        });
      } else if (speechMs >= minSegmentMs && durationMs >= minSegmentMs) {
        const initial = mergeFloatChunks(chunks, bufferedSamples);
        chunks = [];
        streamStarted = true;
        events.push({
          type: 'stream-start',
          source,
          pcm: floatToPcm16(initial),
          sampleRate: rate,
          durationMs,
          speechMs,
          utteranceId,
          capturedAt,
        });
      }
      return events;
    }

    if (
      partialEnabled &&
      nowMs >= nextPartialAt &&
      bufferedSamples >= partialMinSamples &&
      speechSamples - lastPartialSpeechSamples >= partialMinStepSamples
    ) {
      const mergedPartial = mergeFloatChunks(chunks, bufferedSamples, partialWindowSamples);
      const stats = audioStats(mergedPartial);
      partialRevision += 1;
      lastPartialSpeechSamples = speechSamples;
      nextPartialAt = nowMs + partialInterval;
      events.push({
        type: 'partial',
        source,
        pcm: floatToPcm16(mergedPartial),
        sampleRate: rate,
        durationMs: Math.round((mergedPartial.length / rate) * 1000),
        utteranceId,
        revision: partialRevision,
        windowStartMs: Math.max(0, Math.round(((bufferedSamples - mergedPartial.length) / rate) * 1000)),
        bufferedMs: durationMs,
        speechMs,
        rms: stats.rms,
        peak: stats.peak,
        capturedAt,
      });
    }

    return events;
  }

  return {
    source,
    pushBlock,
    splitAt: (capturedAt) => finish(capturedAt, 'interviewer-boundary'),
    get lastSpeechAt() { return lastSpeechAt; },
    reset,
    get speaking() {
      return speaking;
    },
    get bufferedSamples() {
      return bufferedSamples;
    },
    get speechSamples() {
      return speechSamples;
    },
  };
}
