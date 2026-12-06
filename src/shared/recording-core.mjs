/* Pure helpers for the interview recorder: file naming, WAV headers, transcript records,
   chunk planning for on-demand transcription and retention planning.
   No Electron access, so selftest can import it. */

export const RECORDING_SOURCES = ['loopback', 'microphone'];
/** 合并音源：系统声 + 麦克风按采样对齐相加，停止录音时生成。 */
export const MERGED_SOURCE = 'merged';
/** 落盘文件名里可能出现的音源（比采集音源多一个 merged）。 */
export const RECORDING_FILE_SOURCES = [...RECORDING_SOURCES, MERGED_SOURCE];
export const TRANSCRIBE_CHUNK_SECONDS = 30;
export const TRANSCRIBE_SILENCE_RMS = 0.0035;

const SOURCE_LABELS = { loopback: '系统声', microphone: '麦克风', merged: '系统声+麦克风' };

export function recordingSourceLabel(source) {
  return Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : '未知源';
}

export function formatRecordingDuration(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return minutes ? `${minutes} 分 ${pad(seconds)} 秒` : `${seconds} 秒`;
}

export function sanitizeRecordingSource(source) {
  const value = String(source || '').trim();
  return RECORDING_SOURCES.includes(value) ? value : 'unknown';
}

/** 文件名 / 转写记录用的音源：额外允许 merged。 */
export function sanitizeRecordingFileSource(source) {
  const value = String(source || '').trim();
  return RECORDING_FILE_SOURCES.includes(value) ? value : 'unknown';
}

export function isSafeRecordingBase(base) {
  return /^[\w-]{1,120}$/.test(String(base || ''));
}

function pad(value, width = 2) {
  return String(value).padStart(width, '0');
}

const RECORDING_BASE_SUFFIX = /-(\d{8})-(\d{6})(?:-(\d{3})-[a-f0-9]{32})?$/;

export function sessionFileBase({ sessionKey = '', startedAt = Date.now(), recordingId = '' } = {}) {
  const date = new Date(Number(startedAt) || Date.now());
  const stamp =
    `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}-` +
    `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  const key = String(sessionKey || '').replace(/[^\w-]/g, '').slice(0, 40) || 'session';
  const suffix = recordingId ? `-${pad(date.getMilliseconds(), 3)}-${recordingId}` : '';
  return `${key}-${stamp}${suffix}`;
}

/** Recover the local start time from both current and legacy recording names. */
export function sessionStartedAt(base, fallback = 0) {
  const match = RECORDING_BASE_SUFFIX.exec(String(base || ''));
  if (!match) return Number(fallback) || 0;
  const [, date, time, milliseconds = '000'] = match;
  const iso = `${date.slice(0, 4)}-${date.slice(4, 6)}-${date.slice(6, 8)}T${time.slice(0, 2)}:${time.slice(2, 4)}:${time.slice(4, 6)}.${milliseconds}`;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : Number(fallback) || 0;
}

export function sessionKeyFromBase(base) {
  return String(base || '').replace(RECORDING_BASE_SUFFIX, '');
}

export function recordingFileBase(name) {
  return String(name || '')
    .replace(/-(loopback|microphone|merged|unknown)\.(wav|jsonl|md)$/i, '')
    .replace(/\.(jsonl|md)$/i, '');
}

export function recordingFileSource(name) {
  const match = /-(loopback|microphone|merged|unknown)\.(wav|jsonl|md)$/i.exec(String(name || ''));
  return match ? match[1].toLowerCase() : '';
}

export function wavHeader(sampleRate, dataBytes) {
  const rate = Math.max(8000, Math.min(48000, Number(sampleRate) || 16000));
  const bytes = Math.max(0, Number(dataBytes) || 0);
  const header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + bytes, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(bytes, 40);
  return header;
}

export function wavDurationMs(dataBytes, sampleRate) {
  const rate = Math.max(1, Number(sampleRate) || 16000);
  return Math.round(((Number(dataBytes) || 0) / 2 / rate) * 1000);
}

/** RMS of a PCM16 little-endian slice, normalized to 0..1. */
export function pcm16Rms(pcm, offset = 0, length = (pcm?.length || 0) - offset) {
  if (!pcm || typeof pcm.readInt16LE !== 'function') return 0;
  const start = Math.max(0, Number(offset) || 0);
  const end = Math.min(pcm.length, start + Math.max(0, Number(length) || 0));
  const count = Math.floor((end - start) / 2);
  if (count <= 0) return 0;
  let sum = 0;
  for (let index = 0; index < count; index += 1) {
    const sample = pcm.readInt16LE(start + index * 2) / 32768;
    sum += sample * sample;
  }
  return Math.sqrt(sum / count);
}

/**
 * Split PCM16 audio into fixed windows and flag silent ones so on-demand
 * transcription can skip them (the main cost saver).
 */
export function planTranscribeChunks({
  pcm,
  sampleRate = 16000,
  chunkSeconds = TRANSCRIBE_CHUNK_SECONDS,
  silenceRms = TRANSCRIBE_SILENCE_RMS,
} = {}) {
  const rate = Math.max(1, Number(sampleRate) || 16000);
  const chunkBytes = Math.max(2, Math.floor((Number(chunkSeconds) || TRANSCRIBE_CHUNK_SECONDS) * rate) * 2);
  const total = Math.max(0, Number(pcm?.length) || 0);
  const chunks = [];
  for (let offset = 0, index = 0; offset < total; offset += chunkBytes, index += 1) {
    const length = Math.min(chunkBytes, total - offset);
    const rms = pcm16Rms(pcm, offset, length);
    chunks.push({
      index,
      offset,
      length,
      startMs: Math.round((offset / 2 / rate) * 1000),
      endMs: Math.round(((offset + length) / 2 / rate) * 1000),
      rms: Number(rms.toFixed(5)),
      silent: rms < (Number(silenceRms) || TRANSCRIBE_SILENCE_RMS),
    });
  }
  return chunks;
}

export function transcriptRecord(entry = {}) {
  const score = Number(entry.score);
  return {
    at: new Date(Number(entry.at) || Date.now()).toISOString(),
    audioSessionId: Number(entry.audioSessionId) || 0,
    interviewSessionId: String(entry.interviewSessionId || '').slice(0, 80),
    source: sanitizeRecordingFileSource(entry.source),
    utteranceId: Number(entry.utteranceId) || 0,
    text: String(entry.text || '').slice(0, 4000),
    durationMs: Math.max(0, Number(entry.durationMs) || 0),
    speechMs: Math.max(0, Number(entry.speechMs) || 0),
    endReason: String(entry.endReason || '').slice(0, 32),
    asrMs: Math.max(0, Number(entry.asrMs) || 0),
    question: Boolean(entry.question),
    answered: Boolean(entry.answered),
    filtered: Boolean(entry.filtered),
    filterReason: String(entry.filterReason || '').slice(0, 48),
    score: Number.isFinite(score) ? Number(score.toFixed(3)) : 0,
    chunkIndex: Number(entry.chunkIndex) || 0,
    startMs: Math.max(0, Number(entry.startMs) || 0),
    endMs: Math.max(0, Number(entry.endMs) || 0),
    engine: String(entry.engine || '').slice(0, 32),
    model: String(entry.model || '').slice(0, 80),
  };
}

function formatOffset(ms) {
  const total = Math.max(0, Math.round((Number(ms) || 0) / 1000));
  return `${pad(Math.floor(total / 60))}:${pad(total % 60)}`;
}

export function transcriptMarkdownLine(entry = {}) {
  const record = transcriptRecord(entry);
  const source = recordingSourceLabel(record.source);
  const tag = record.answered
    ? ' · 已作答'
    : record.question
      ? ' · 题目(未作答)'
      : record.filtered
        ? ` · 已过滤(${record.filterReason || 'filtered'})`
        : '';
  const stamp = record.engine
    ? `${formatOffset(record.startMs)}–${formatOffset(record.endMs)}`
    : record.at.slice(11, 19);
  return `- ${stamp} [${source}] ${record.text}${tag}`;
}

export function transcriptMarkdownHeader({ title = '', base = '', startedAt = Date.now(), meta = {} } = {}) {
  const lines = [`# 面试转写 · ${title || base}`, ''];
  lines.push(`- 开始时间：${new Date(Number(startedAt) || Date.now()).toISOString()}`);
  if (meta.engineLabel) lines.push(`- 转写模型：${meta.engineLabel}`);
  if (meta.source) lines.push(`- 音源：${meta.source}`);
  if (Number.isFinite(Number(meta.chunks))) {
    lines.push(`- 分段：${meta.chunks} 段（跳过静音 ${meta.skippedSilent || 0} 段）`);
  }
  lines.push('- 说明：每行一条识别结果；「已过滤」表示未自动触发作答。', '');
  return lines.join('\n');
}

/**
 * Retention plan. `files` is a list of { name, base, mtimeMs }.
 * Groups by session base, keeps the newest `keepSessions` groups, and drops groups
 * older than `retentionDays` (0 disables the age rule).
 */
export function planPrune({ files = [], keepSessions = 5, retentionDays = 30, now = Date.now() } = {}) {
  const groups = new Map();
  for (const file of files) {
    const base = String(file?.base || '');
    if (!base) continue;
    if (!groups.has(base)) groups.set(base, { base, newest: 0, files: [] });
    const group = groups.get(base);
    group.files.push(file);
    group.newest = Math.max(group.newest, Number(file.mtimeMs) || 0);
  }
  const ordered = [...groups.values()].sort((a, b) => b.newest - a.newest);
  const keep = Math.max(1, Number(keepSessions) || 1);
  const maxAgeMs = Math.max(0, Number(retentionDays) || 0) * 86400000;
  const remove = [];
  const kept = [];
  ordered.forEach((group, index) => {
    const tooOld = maxAgeMs > 0 && now - group.newest > maxAgeMs;
    const overLimit = index >= keep;
    if (tooOld || overLimit) remove.push(...group.files.map((file) => file.name));
    else kept.push(group.base);
  });
  return { remove, kept };
}
/**
 * 把两段 PCM16 小端音频按采样对齐相加并限幅（合并系统声与麦克风）。
 * 较短的一段按静音补齐，返回偶数长度的新 Buffer。
 */
export function mixPcm16(a, lenA, b, lenB) {
  const lengthA = Math.max(0, Number(lenA) || 0);
  const lengthB = Math.max(0, Number(lenB) || 0);
  const length = Math.max(lengthA, lengthB) & ~1;
  const out = Buffer.alloc(length);
  for (let offset = 0; offset + 1 < length; offset += 2) {
    const left = offset + 1 < lengthA ? a.readInt16LE(offset) : 0;
    const right = offset + 1 < lengthB ? b.readInt16LE(offset) : 0;
    const sum = left + right;
    out.writeInt16LE(sum > 32767 ? 32767 : sum < -32768 ? -32768 : sum, offset);
  }
  return out;
}

