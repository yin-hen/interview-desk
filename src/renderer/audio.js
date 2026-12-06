/* Hidden window: captures system loopback and/or microphone on independent branches,
   runs per-branch energy VAD, sends rolling partial snapshots while speaking, and emits
   source-tagged PCM segments. Captured audio is never monitored to the speakers. */

import { createVadSegmenter } from '../shared/vad-segmenter.mjs';

const bridge = window.audioBridge;

let ctx = null;
let streams = [];
let branches = [];
let outputSink = null;
let running = false;
let config = null;
let activeSessionId = 0;
let pendingStart = null;
let stopping = false;

let lastLevelSent = 0;
let utteranceId = 0;
let analyzerScratch = null;

function status(state, extra = {}, sessionId = activeSessionId) {
  bridge.status({
    state,
    sessionId: Number(sessionId) || 0,
    ...extra,
  });
}

function stopMedia(media) {
  try {
    media?.getTracks?.().forEach((track) => track.stop());
  } catch {
    /* media may already be closed */
  }
}

function openLoopback() {
  return navigator.mediaDevices.getDisplayMedia({
    video: true,
    audio: {
      echoCancellation: false,
      noiseSuppression: false,
      autoGainControl: false,
    },
  });
}

async function openMicrophone(settings, isCurrent) {
  const audio = {
    echoCancellation: settings.echoCancellation !== false,
    noiseSuppression: true,
    autoGainControl: true,
    channelCount: { ideal: 1 },
    sampleRate: { ideal: 16000 },
  };
  const deviceId = String(settings.inputDeviceId || '').trim();
  if (deviceId) {
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: { ...audio, deviceId: { exact: deviceId } },
      });
    } catch (error) {
      if (!isCurrent()) throw error;
      status('info', {
        message: `指定麦克风不可用，已回退默认设备：${error.message}`,
      });
    }
  }
  return navigator.mediaDevices.getUserMedia({ audio });
}

async function openRequestedSource(sourceName, settings, isCurrent) {
  const requested =
    sourceName === 'microphone'
      ? ['microphone']
      : sourceName === 'mixed'
        ? ['loopback', 'microphone']
        : ['loopback'];
  const opened = [];
  const errors = [];

  for (const kind of requested) {
    if (!isCurrent()) break;
    try {
      const media = kind === 'microphone'
        ? await openMicrophone(settings, isCurrent)
        : await openLoopback();
      if (!isCurrent()) {
        stopMedia(media);
        break;
      }
      if (kind === 'loopback' && !media.getAudioTracks().length) {
        stopMedia(media);
        throw new Error('系统没有返回音频轨道（loopback 不可用）');
      }
      media.getVideoTracks?.().forEach((track) => track.stop());
      streams.push(media);
      opened.push({ kind, media });
    } catch (error) {
      errors.push(`${kind}: ${error.message}`);
    }
  }

  if (!opened.length && isCurrent() && sourceName === 'loopback') {
    try {
      const media = await openMicrophone(settings, isCurrent);
      if (isCurrent()) {
        streams.push(media);
        opened.push({ kind: 'microphone', media });
      } else stopMedia(media);
      errors.push('loopback 失败，已回退麦克风');
    } catch (error) {
      errors.push(`microphone: ${error.message}`);
    }
  }

  if (!isCurrent()) return { requested, opened: [], errors };
  if (!opened.length) {
    throw new Error(errors.join('; ') || '没有可用的音频源');
  }
  return { requested, opened, errors };
}

function analyzerRms(branch) {
  if (!branch?.analyser || !analyzerScratch) return 0;
  branch.analyser.getFloatTimeDomainData(analyzerScratch);
  let sum = 0;
  for (let i = 0; i < analyzerScratch.length; i += 1) {
    sum += analyzerScratch[i] * analyzerScratch[i];
  }
  return Math.sqrt(sum / analyzerScratch.length);
}

function measureBranchLevels() {
  let loopback = null;
  let microphone = null;
  const sources = [];
  for (const branch of branches) {
    sources.push(branch.kind);
    const level = analyzerRms(branch);
    if (branch.kind === 'loopback') loopback = level;
    else if (branch.kind === 'microphone') microphone = level;
  }
  return { loopback, microphone, sources };
}

function processManualBlock(branch, block) {
  const { samples, now, capturedAt } = block;
  const { segmenter, boundaries } = branch;
  const startAt = capturedAt - (samples.length * 1000) / ctx.sampleRate;
  const events = [];
  let offset = 0;
  while (boundaries.length && boundaries[0] <= capturedAt) {
    const boundary = boundaries.shift();
    const cut = Math.max(offset, Math.round(((boundary - startAt) * ctx.sampleRate) / 1000));
    if (cut > offset) {
      events.push(...segmenter.pushBlock(samples.subarray(offset, cut), now, boundary));
    }
    events.push(...segmenter.splitAt(boundary));
    offset = cut;
  }
  if (offset < samples.length) {
    events.push(...segmenter.pushBlock(samples.subarray(offset), now, capturedAt));
  }
  return events;
}

function onBranchAudio(branch, event) {
  if (!running || !ctx) return;
  const input = event.inputBuffer.getChannelData(0);
  if (config.recording?.audio === true) {
    const pcm16 = new Int16Array(input.length);
    for (let index = 0; index < input.length; index += 1) {
      const sample = Math.max(-1, Math.min(1, input[index]));
      pcm16[index] = Math.round(sample * 32767);
    }
    bridge.record(pcm16, ctx.sampleRate, { sessionId: activeSessionId, source: branch.kind });
  }
  const now = performance.now();
  const capturedAt = Date.now();
  let throughAt = capturedAt;
  let emitted;
  if (config.captureMode === 'single-manual') {
    // Keep one block pending so a window boundary can cut audio already buffered by Web Audio.
    const block = branch.pendingBlock;
    branch.pendingBlock = { samples: new Float32Array(input), now, capturedAt };
    if (!block) return;
    throughAt = block.capturedAt;
    emitted = processManualBlock(branch, block);
  } else {
    emitted = branch.segmenter.pushBlock(input, now, capturedAt);
  }
  if (now - lastLevelSent > 120) {
    const channels = measureBranchLevels();
    const total = Math.max(channels.loopback ?? 0, channels.microphone ?? 0);
    const speechAt = Math.max(...branches.map((item) => item.segmenter.lastSpeechAt));
    bridge.level(total, activeSessionId, channels, { capturedAt: throughAt, speechAt });
    lastLevelSent = now;
  }

  for (const item of emitted) {
    if (item.type === 'partial') {
      bridge.partial(item.pcm, item.sampleRate, item.durationMs, {
        sessionId: activeSessionId,
        source: item.source,
        utteranceId: item.utteranceId,
        revision: item.revision,
        windowStartMs: item.windowStartMs,
        bufferedMs: item.bufferedMs,
        speechMs: item.speechMs,
        rms: item.rms,
        peak: item.peak,
        capturedAt: item.capturedAt,
      });
    } else if (item.type === 'segment') {
      bridge.segment(item.pcm, item.sampleRate, item.durationMs, {
        sessionId: activeSessionId,
        source: item.source,
        utteranceId: item.utteranceId,
        partials: item.partials,
        speechMs: item.speechMs,
        endReason: item.endReason,
        rms: item.rms,
        peak: item.peak,
        capturedAt: item.capturedAt,
        speechStartedAt: item.speechStartedAt,
        speechEndedAt: item.speechEndedAt,
      });
    } else if (item.type === 'stream-start' || item.type === 'stream-chunk' || item.type === 'stream-commit') {
      const kind = item.type === 'stream-start' ? 'start' : item.type === 'stream-chunk' ? 'chunk' : 'commit';
      bridge.stream?.({
        kind,
        sessionId: activeSessionId,
        source: item.source,
        utteranceId: item.utteranceId,
        sampleRate: item.sampleRate,
        pcm: item.pcm,
        durationMs: item.durationMs,
        speechMs: item.speechMs,
        endReason: item.endReason,
        rms: item.rms,
        peak: item.peak,
        capturedAt: item.capturedAt,
        speechStartedAt: item.speechStartedAt,
        speechEndedAt: item.speechEndedAt,
      });
    } else if (item.type === 'discard') {
      bridge.discarded?.({
        sessionId: activeSessionId,
        source: item.source,
        utteranceId: item.utteranceId,
        reason: item.reason,
        endReason: item.endReason,
        hadPartial: item.hadPartial,
        durationMs: item.durationMs,
        speechMs: item.speechMs,
        minSegmentMs: item.minSegmentMs,
        capturedAt: item.capturedAt,
      });
    }
  }
}

async function listDevices(requestId = 0, requestPermission = false) {
  let probe = null;
  let permissionError = '';
  if (requestPermission) {
    try {
      probe = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (error) {
      permissionError = error.message;
    }
  }

  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    const shape = (device, index) => ({
      deviceId: device.deviceId,
      groupId: device.groupId,
      label:
        device.label ||
        `${device.kind === 'audioinput' ? '麦克风' : '播放设备'} ${index + 1}`,
      kind: device.kind,
    });
    bridge.devices({
      requestId,
      inputs: devices
        .filter((device) => device.kind === 'audioinput' && device.deviceId !== 'default')
        .map(shape),
      outputs: devices.filter((device) => device.kind === 'audiooutput').map(shape),
      permissionError,
    });
  } catch (error) {
    bridge.devices({
      requestId,
      inputs: [],
      outputs: [],
      permissionError: error.message,
    });
  } finally {
    probe?.getTracks().forEach((track) => track.stop());
  }
}

function disposeMediaGraph() {
  try {
    for (const branch of branches) {
      branch.segmenter?.reset();
      if (branch.processor) {
        branch.processor.disconnect();
        branch.processor.onaudioprocess = null;
      }
      branch.source?.disconnect();
      branch.analyser?.disconnect();
    }
    if (outputSink) outputSink.disconnect();
  } catch {
    /* best effort */
  }
  for (const stream of streams) stopMedia(stream);
  outputSink = null;
  branches = [];
  streams = [];
}

function start(payload = {}) {
  const sessionId = Number(payload.sessionId) || 0;
  if (!sessionId || activeSessionId || stopping) return;

  activeSessionId = sessionId;
  config = payload.settings || {};
  lastLevelSent = 0;
  status('starting', {}, sessionId);

  const isCurrent = () => activeSessionId === sessionId;
  pendingStart = startMedia(config, isCurrent, sessionId).catch((error) => {
    if (isCurrent()) status('error', { message: `无法启动收音：${error.message}` }, sessionId);
  });
}

async function startMedia(settings, isCurrent, sessionId) {
  const requestedSource = settings.source || 'loopback';
  const { requested, opened, errors } = await openRequestedSource(requestedSource, settings, isCurrent);
  if (!isCurrent()) return;

  const actualSources = opened.map((item) => item.kind);
  const fallbackFrom =
    requestedSource === 'loopback' &&
    !actualSources.includes('loopback') &&
    actualSources.includes('microphone')
      ? 'loopback'
      : '';
  const degraded = Boolean(
    fallbackFrom || errors.length > 0 || actualSources.length < requested.length,
  );
  if (errors.length) {
    status(
      'info',
      {
        message: errors.join('；'),
        requestedSource,
        sources: actualSources,
        degraded,
        fallbackFrom,
      },
      sessionId,
    );
  }

  ctx = new AudioContext({ sampleRate: 16000, latencyHint: 'interactive' });
  if (ctx.state === 'suspended') {
    await ctx.resume();
    if (!isCurrent()) return;
  }
  analyzerScratch = new Float32Array(512);
  outputSink = ctx.createGain();
  outputSink.gain.value = 0;
  outputSink.connect(ctx.destination);

  for (const item of opened) {
    for (const track of item.media.getAudioTracks()) {
      track.addEventListener('ended', () => {
        if (!stopping && isCurrent()) {
          const sourceLabel = item.kind === 'loopback' ? '系统声音' : '麦克风';
          status(
            'error',
            {
              message: `${sourceLabel}输入已断开或停止`,
              reason: 'track-ended',
              branch: item.kind,
            },
            sessionId,
          );
        }
      });
    }
    const source = ctx.createMediaStreamSource(item.media);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 512;
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const baseVadThreshold = Number(settings.vadThreshold) || 0.012;
    const effectiveVadThreshold =
      item.kind === 'microphone' ? Math.max(0.002, baseVadThreshold * 0.6) : baseVadThreshold;
    const segmenter = createVadSegmenter({
      ...settings,
      vadThreshold: effectiveVadThreshold,
      source: item.kind,
      sampleRate: ctx.sampleRate,
      allocateUtteranceId: () => {
        utteranceId += 1;
        return utteranceId;
      },
    });
    const branch = {
      kind: item.kind,
      source,
      analyser,
      processor,
      segmenter,
      boundaries: [],
      pendingBlock: null,
    };
    processor.onaudioprocess = (event) => onBranchAudio(branch, event);
    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(outputSink);
    branches.push(branch);
  }

  running = true;
  status(
    'started',
    {
      sampleRate: ctx.sampleRate,
      tracks: streams.reduce((sum, stream) => sum + stream.getAudioTracks().length, 0),
      requestedSource,
      requestedSources: requested,
      sources: actualSources,
      degraded,
      fallbackFrom,
      fallbackMessage: errors.join('；'),
      labels: opened.map((item) => item.media.getAudioTracks()[0]?.label || ''),
      echoCancellation: settings.echoCancellation !== false,
      partialTranscription: Boolean(settings.partialTranscription),
      inputDeviceId: settings.inputDeviceId || '',
    },
    sessionId,
  );
}

async function stop(payload = {}) {
  const stoppingId = Number(payload.sessionId) || activeSessionId;
  if (!stoppingId || stopping || (activeSessionId && stoppingId !== activeSessionId)) return;
  stopping = true;
  activeSessionId = 0;
  running = false;
  config = null;
  disposeMediaGraph();
  const closingContext = ctx;
  ctx = null;
  analyzerScratch = null;
  await Promise.allSettled([pendingStart, closingContext?.close()]);
  pendingStart = null;
  stopping = false;
  status('stopped', { released: true }, stoppingId);
}

bridge.onStart(start);
bridge.onInterviewerBoundary(({ sessionId, at }) => {
  if (sessionId !== activeSessionId || config?.captureMode !== 'single-manual') return;
  for (const branch of branches) branch.boundaries.push(at);
});
bridge.onStop((payload) => {
  void stop(payload);
});
bridge.onListDevices(({ requestId, requestPermission }) => {
  listDevices(requestId, Boolean(requestPermission));
});

navigator.mediaDevices?.addEventListener?.('devicechange', () => listDevices(0, false));

window.addEventListener('error', (event) => {
  status('error', { message: event.message });
});
