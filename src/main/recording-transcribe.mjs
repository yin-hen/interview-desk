import fs from 'node:fs';
import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import { transcribePcm } from './asr.mjs';
import { createRealtimeAsrManager } from './realtime-asr.mjs';
import { resolveAsrProtocol, validateRealtimeAsrSetup } from '../shared/asr-protocol.mjs';
import {
  planTranscribeChunks,
  transcriptRecord,
  wavDurationMs,
} from '../shared/recording-core.mjs';

const log = createLogger('recording-transcribe');

function engineLabel(asr) {
  const protocol = resolveAsrProtocol(asr);
  const kind = protocol === 'dashscope-realtime' ? '百炼实时' : 'Whisper HTTP';
  return `${kind} · ${asr.model || '未填模型'}`;
}

/**
 * Pick the ASR settings used for an on-demand transcription: either the current
 * ASR config or a saved service profile (local Whisper or 百炼 realtime).
 */
export function resolveTranscribeEngine({ profileId = '', config = getConfig() } = {}) {
  const id = String(profileId || '').trim();
  if (!id || id === 'current') {
    const asr = { ...config.asr };
    return {
      kind: 'current',
      profileId: '',
      name: '当前 ASR 配置',
      asr,
      protocol: resolveAsrProtocol(asr),
      label: engineLabel(asr),
    };
  }
  const profile = (config.serviceProfiles?.items || []).find((item) => item.id === id);
  if (!profile) throw new Error('未找到指定的服务配置档');
  if (!profile.asr || typeof profile.asr !== 'object') throw new Error('该配置档未包含语音识别设置');
  const asr = { ...config.asr, ...profile.asr };
  const protocol = resolveAsrProtocol(asr);
  const name = profile.name || id;
  const kind = protocol === 'dashscope-realtime' ? '百炼实时' : 'Whisper HTTP';
  const model = asr.model || '未填模型';
  return {
    kind: 'profile',
    profileId: id,
    name,
    asr,
    protocol,
    label: name.includes(kind.split(' ')[0]) ? `${name} · ${model}` : `${name} · ${kind} · ${model}`,
  };
}

export function describeTranscribeEngines(config = getConfig()) {
  const engines = [];
  try {
    const current = resolveTranscribeEngine({ config });
    engines.push({
      id: 'current',
      label: `当前 ASR 配置（${current.label}）`,
      protocol: current.protocol,
      model: current.asr.model || '',
    });
  } catch {
    /* ignore */
  }
  for (const profile of config.serviceProfiles?.items || []) {
    try {
      const engine = resolveTranscribeEngine({ profileId: profile.id, config });
      engines.push({
        id: profile.id,
        label: engine.label,
        protocol: engine.protocol,
        model: engine.asr.model || '',
      });
    } catch {
      /* skip broken profile */
    }
  }
  return engines;
}

export function readWavFile(file) {
  const raw = fs.readFileSync(file);
  if (raw.length < 44) throw new Error('录音文件过短，无法转写');
  const sampleRate = raw.readUInt32LE(24) || 16000;
  const declared = raw.readUInt32LE(40) || raw.length - 44;
  const dataBytes = Math.max(0, Math.min(declared, raw.length - 44));
  return {
    pcm: raw.subarray(44, 44 + dataBytes),
    sampleRate,
    durationMs: wavDurationMs(dataBytes, sampleRate),
  };
}

function transcribeWithRealtime({ pcm, sampleRate, asr, source, signal }) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const manager = createRealtimeAsrManager({
      sessionId: 0,
      signal,
      asr,
      onFinal: (payload) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          manager.close();
        } catch {
          /* ignore */
        }
        resolve({ text: payload?.text || '', elapsedMs: payload?.elapsedMs || 0 });
      },
      onError: (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          manager.close();
        } catch {
          /* ignore */
        }
        reject(error instanceof Error ? error : new Error(String(error)));
      },
      onDiscard: (info) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          manager.close();
        } catch {
          /* ignore */
        }
        reject(new Error(`转写被中断：${info?.reason || 'unknown'}`));
      },
    });
    timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        try {
          manager.close();
        } catch {
          /* ignore */
        }
        reject(new Error('百炼实时转写超时'));
      },
      Math.max(30000, (Number(asr.requestTimeoutMs) || 15000) + 20000),
    );

    const utteranceId = 1;
    const pieceBytes = Math.max(2, Math.floor(sampleRate) * 2 * 2);
    const first = pcm.subarray(0, Math.min(pieceBytes, pcm.length));
    manager.handleStream({
      kind: 'start',
      utteranceId,
      source,
      sampleRate,
      pcm: first,
      capturedAt: Date.now(),
      durationMs: Math.round((first.length / 2 / sampleRate) * 1000),
    });
    for (let offset = first.length; offset < pcm.length; offset += pieceBytes) {
      const piece = pcm.subarray(offset, Math.min(offset + pieceBytes, pcm.length));
      manager.handleStream({
        kind: 'chunk',
        utteranceId,
        source,
        sampleRate,
        pcm: piece,
        durationMs: Math.round((piece.length / 2 / sampleRate) * 1000),
      });
    }
    manager.handleStream({
      kind: 'commit',
      utteranceId,
      source,
      endReason: 'chunk-end',
      durationMs: Math.round((pcm.length / 2 / sampleRate) * 1000),
    });
  });
}

async function defaultTranscribe({ pcm, sampleRate, asr, source, signal }) {
  if (resolveAsrProtocol(asr) === 'dashscope-realtime') {
    const setup = validateRealtimeAsrSetup(asr);
    if (!setup.ok) throw new Error(`${setup.error}${setup.hint ? `（${setup.hint}）` : ''}`);
    return transcribeWithRealtime({ pcm, sampleRate, asr, source, signal });
  }
  const result = await transcribePcm(pcm, sampleRate, { purpose: 'final', source, signal, asr });
  return { text: result?.text || '', elapsedMs: result?.elapsedMs || 0 };
}

/**
 * Transcribe one recorded WAV file on demand. Silent chunks are skipped, each
 * transcribed chunk becomes one transcript record, and the result is written
 * through `writeTranscript` (the recording store).
 */
export async function transcribeRecording({
  file,
  base,
  title = '',
  startedAt = 0,
  source = 'loopback',
  engine,
  writeTranscript = null,
  transcribe = defaultTranscribe,
  chunkSeconds,
  onProgress = null,
  signal = null,
}) {
  if (!engine?.asr) throw new Error('未选择转写模型');
  const { pcm, sampleRate, durationMs } = readWavFile(file);
  const chunks = planTranscribeChunks({ pcm, sampleRate, chunkSeconds });
  const records = [];
  let skippedSilent = 0;
  let chars = 0;
  const startedAtMs = Date.now();

  const report = (chunkIndex) => {
    onProgress?.({
      base,
      source,
      done: chunkIndex + 1,
      total: chunks.length,
      chunkIndex,
      skippedSilent,
      chars,
      engineLabel: engine.label,
    });
  };
  report(-1);

  for (const chunk of chunks) {
    if (signal?.aborted) throw new Error('转写已取消');
    if (chunk.silent) {
      skippedSilent += 1;
      report(chunk.index);
      continue;
    }
    const slice = pcm.subarray(chunk.offset, chunk.offset + chunk.length);
    const result = await transcribe({ pcm: slice, sampleRate, asr: engine.asr, source, signal });
    if (signal?.aborted) throw new Error('转写已取消');
    const text = String(result?.text || '').trim();
    if (text) {
      records.push(
        transcriptRecord({
          at: (Number(startedAt) || Date.now()) + chunk.startMs,
          source,
          text,
          durationMs: chunk.endMs - chunk.startMs,
          asrMs: result?.elapsedMs || 0,
          chunkIndex: chunk.index,
          startMs: chunk.startMs,
          endMs: chunk.endMs,
          engine: engine.protocol,
          model: engine.asr.model || '',
        }),
      );
      chars += text.length;
    }
    report(chunk.index);
  }

  const meta = {
    engineLabel: engine.label,
    source,
    chunks: chunks.length,
    skippedSilent,
    durationMs,
  };
  if (signal?.aborted) throw new Error('转写已取消');
  if (writeTranscript && !fs.existsSync(file)) throw new Error('原录音已删除，无法保存转写');
  const written = writeTranscript
    ? writeTranscript(base, { title, startedAt: Number(startedAt) || Date.now(), records, meta, source })
    : null;
  if (writeTranscript && !written) throw new Error('当前场次无法保存录音转写');
  const summary = {
    base,
    source,
    engineLabel: engine.label,
    chunks: chunks.length,
    transcribed: records.length,
    skippedSilent,
    chars,
    durationMs,
    elapsedMs: Date.now() - startedAtMs,
    records,
    written,
  };
  log.info('recording transcribed', {
    base,
    source,
    engine: engine.label,
    chunks: summary.chunks,
    transcribed: summary.transcribed,
    skippedSilent,
    elapsedMs: summary.elapsedMs,
  });
  return summary;
}
