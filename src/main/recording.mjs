import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import {
  MERGED_SOURCE,
  isSafeRecordingBase,
  mixPcm16,
  planPrune,
  recordingFileBase,
  recordingFileSource,
  sanitizeRecordingFileSource,
  sanitizeRecordingSource,
  sessionFileBase,
  sessionKeyFromBase,
  sessionStartedAt,
  transcriptMarkdownHeader,
  transcriptMarkdownLine,
  transcriptRecord,
  wavDurationMs,
  wavHeader,
} from '../shared/recording-core.mjs';

const log = createLogger('recording');

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function listFiles(dir, matcher) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((name) => matcher.test(name))
    .map((name) => {
      const full = path.join(dir, name);
      try {
        const stat = fs.statSync(full);
        return {
          name,
          path: full,
          base: recordingFileBase(name),
          mtimeMs: stat.mtimeMs,
          bytes: stat.size,
        };
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function countLines(file) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    return text.split('\n').filter((line) => line.trim()).length;
  } catch {
    return 0;
  }
}

function readTranscriptMeta(jsonl) {
  try {
    const first = fs.readFileSync(jsonl, 'utf8').split('\n').find((line) => line.trim());
    if (!first) return { engine: '', model: '' };
    const parsed = JSON.parse(first);
    return { engine: String(parsed.engine || ''), model: String(parsed.model || '') };
  } catch {
    return { engine: '', model: '' };
  }
}

function readMarkdownTitle(md) {
  try {
    const first = fs.readFileSync(md, 'utf8').split('\n')[0] || '';
    const match = /^#\s*面试转写\s*·\s*(.*)$/.exec(first.trim());
    return match ? match[1].trim() : '';
  } catch {
    return '';
  }
}

/**
 * Interview recorder: writes one WAV per audio source while capturing, keeps a
 * retention policy, and stores on-demand transcripts next to the recordings.
 * Recording is opt-in and reads the live config on every call.
 */
// 临时（无痕）场次：开启后不写任何音频与转写文件，停止时把已写的也删掉
let ephemeralOverride = false;

export function setRecordingEphemeral(flag) {
  ephemeralOverride = Boolean(flag);
  return ephemeralOverride;
}

export function createRecordingStore({ baseDir = null, settings = () => getConfig().recording || {} } = {}) {
  const sessions = new Map();
  let lastFinished = null;

  const dirOf = (kind) => path.join(baseDir || app.getPath('userData'), kind);

  function flags() {
    const cfg = settings() || {};
    const keep = cfg.keep && typeof cfg.keep === 'object' ? cfg.keep : {};
    // 总开关关掉时一个文件都不留（下面三项的勾选仍然记住，下次打开恢复）
    const keepEnabled = cfg.keepEnabled !== false;
    return {
      // 是否写文件只看主页的「保存面试录音」开关（旧的总开关已废弃）
      audio: keepEnabled,
      autoPrune: cfg.autoPrune === true,
      keepSessions: Math.max(1, Number(cfg.keepSessions) || 5),
      retentionDays: Math.max(0, Number(cfg.retentionDays) || 0),
      keepEnabled,
      // 缺省全部保留，兼容旧配置
      keep: {
        loopback: keepEnabled && keep.loopback !== false,
        microphone: keepEnabled && keep.microphone !== false,
        merged: keepEnabled && keep.merged !== false,
      },
    };
  }

  function startSession({ audioSessionId, sessionKey = '', title = '' } = {}) {
    const id = Number(audioSessionId) || 0;
    if (!id || sessions.has(id)) return null;
    const startedAt = Date.now();
    const recordingId = randomUUID().replaceAll('-', '');
    const base = sessionFileBase({ sessionKey, startedAt, recordingId });
    sessions.set(id, {
      id,
      base,
      sessionKey: String(sessionKey || ''),
      title: String(title || '').slice(0, 120),
      startedAt,
      files: new Map(),
    });
    return { base, startedAt };
  }

  function openAudioFile(session, source, sampleRate) {
    const dir = ensureDir(dirOf('recordings'));
    const file = path.join(dir, `${session.base}-${source}.wav`);
    const fd = fs.openSync(file, 'wx');
    try {
      fs.writeSync(fd, wavHeader(sampleRate, 0));
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
    const handle = { fd, file, sampleRate: Number(sampleRate) || 16000, bytes: 0 };
    session.files.set(source, handle);
    return handle;
  }

  function appendPcm(audioSessionId, source, pcm, sampleRate = 16000) {
    const cfg = flags();
    if (!cfg.audio || ephemeralOverride) return false;
    const session = sessions.get(Number(audioSessionId) || 0);
    if (!session || !pcm || !pcm.length) return false;
    const key = sanitizeRecordingSource(source);
    // 合并文件需要两路原始流，所以只要勾了 merged 就都写
    if (!cfg.keep[key] && !cfg.keep.merged) return false;
    let handle = session.files.get(key);
    if (!handle) {
      try {
        handle = openAudioFile(session, key, sampleRate);
      } catch (error) {
        log.warn('recording open failed', { error: error.message });
        return false;
      }
    }
    try {
      fs.writeSync(handle.fd, pcm);
      handle.bytes += pcm.length;
      return true;
    } catch (error) {
      log.warn('recording write failed', { error: error.message });
      return false;
    }
  }

  /** 把系统声与麦克风两路原始流按采样对齐混成 <base>-merged.wav（流式，内存占用固定）。 */
  function writeMergedFile(base, files) {
    const loopback = files.find((file) => file.source === 'loopback');
    const microphone = files.find((file) => file.source === 'microphone');
    if (!loopback || !microphone) return null;
    if (loopback.sampleRate !== microphone.sampleRate) {
      log.warn('recording merge skipped: sample rate mismatch', {
        loopback: loopback.sampleRate,
        microphone: microphone.sampleRate,
      });
      return null;
    }
    const dir = ensureDir(dirOf('recordings'));
    const out = path.join(dir, `${base}-${MERGED_SOURCE}.wav`);
    const handles = [];
    const open = (file, flags) => {
      const fd = fs.openSync(file, flags);
      handles.push(fd);
      return fd;
    };
    let written = 0;
    try {
      const fdA = open(loopback.path, 'r');
      const fdB = open(microphone.path, 'r');
      const fdOut = open(out, 'wx');
      fs.writeSync(fdOut, wavHeader(loopback.sampleRate, 0));
      const sizeA = fs.fstatSync(fdA).size;
      const sizeB = fs.fstatSync(fdB).size;
      const chunk = 1 << 20;
      const bufA = Buffer.alloc(chunk);
      const bufB = Buffer.alloc(chunk);
      let posA = 44;
      let posB = 44;
      while (posA < sizeA || posB < sizeB) {
        const lenA = Math.max(0, Math.min(chunk, sizeA - posA));
        const lenB = Math.max(0, Math.min(chunk, sizeB - posB));
        if (lenA > 0) fs.readSync(fdA, bufA, 0, lenA, posA);
        if (lenB > 0) fs.readSync(fdB, bufB, 0, lenB, posB);
        const mixed = mixPcm16(bufA, lenA, bufB, lenB);
        if (mixed.length) {
          fs.writeSync(fdOut, mixed, 0, mixed.length);
          written += mixed.length;
        }
        posA += lenA;
        posB += lenB;
      }
      fs.writeSync(fdOut, wavHeader(loopback.sampleRate, written), 0, 44, 0);
    } finally {
      for (const fd of handles) {
        try {
          fs.closeSync(fd);
        } catch {
          /* already closed */
        }
      }
    }
    if (written <= 0) {
      try {
        fs.rmSync(out, { force: true });
      } catch {
        /* ignore */
      }
      return null;
    }
    return {
      source: MERGED_SOURCE,
      path: out,
      bytes: written,
      sampleRate: loopback.sampleRate,
      durationMs: wavDurationMs(written, loopback.sampleRate),
    };
  }

  function stopSession(audioSessionId) {
    const id = Number(audioSessionId) || 0;
    const session = sessions.get(id);
    if (!session) return null;
    sessions.delete(id);
    const files = [];
    for (const [source, handle] of session.files) {
      try {
        fs.writeSync(handle.fd, wavHeader(handle.sampleRate, handle.bytes), 0, 44, 0);
      } catch (error) {
        log.warn('recording finalize failed', { error: error.message });
      }
      try {
        fs.closeSync(handle.fd);
      } catch {
        /* already closed */
      }
      files.push({
        source,
        path: handle.file,
        bytes: handle.bytes,
        sampleRate: handle.sampleRate,
        durationMs: wavDurationMs(handle.bytes, handle.sampleRate),
      });
    }

    // 按当前配置决定保留哪些文件：先混出 merged，再删掉没勾选的原始文件
    // 临时（无痕）场次：一个文件都不留（appendPcm 正常情况下不会写，这里兜底删掉已写的）
    const keep = ephemeralOverride
      ? { loopback: false, microphone: false, merged: false }
      : flags().keep;
    const kept = [];
    if (keep.merged) {
      try {
        const merged = writeMergedFile(session.base, files);
        if (merged) kept.push(merged);
        else log.warn('recording merge skipped', { base: session.base, sources: files.map((file) => file.source) });
      } catch (error) {
        log.warn('recording merge failed', { error: error.message });
      }
    }
    for (const file of files) {
      if (keep[file.source]) {
        kept.push(file);
        continue;
      }
      try {
        fs.rmSync(file.path, { force: true });
      } catch (error) {
        log.warn('recording drop failed', { file: file.path, error: error.message });
      }
    }
    const order = { loopback: 0, microphone: 1, merged: 2 };
    kept.sort((a, b) => (order[a.source] ?? 9) - (order[b.source] ?? 9));
    const result = {
      audioSessionId: id,
      base: session.base,
      title: session.title,
      startedAt: session.startedAt,
      endedAt: Date.now(),
      files: kept,
    };
    lastFinished = result;
    return result;
  }

  function status() {
    const cfg = flags();
    return {
      audio: cfg.audio,
      autoPrune: cfg.autoPrune,
      keepSessions: cfg.keepSessions,
      retentionDays: cfg.retentionDays,
      keepEnabled: cfg.keepEnabled,
      ephemeral: ephemeralOverride,
      keep: cfg.keep,
      recordingsDir: dirOf('recordings'),
      transcriptsDir: dirOf('transcripts'),
      current: [...sessions.values()].map((session) => ({
        audioSessionId: session.id,
        base: session.base,
        title: session.title,
        startedAt: session.startedAt,
        files: [...session.files.entries()].map(([source, handle]) => ({
          source,
          path: handle.file,
          bytes: handle.bytes,
          durationMs: wavDurationMs(handle.bytes, handle.sampleRate),
        })),
      })),
      last: lastFinished,
    };
  }

  function isRecording(base) {
    return Array.from(sessions.values()).some((session) =>
      base ? session.base === base : session.files.size > 0,
    );
  }

  /** Finalized recordings on disk, newest first. */
  function listSessions() {
    const activeBases = new Set(Array.from(sessions.values(), (session) => session.base));
    const groups = new Map();
    const ensure = (base, mtimeMs) => {
      if (!isSafeRecordingBase(base) || activeBases.has(base)) return null;
      if (!groups.has(base)) {
        groups.set(base, {
          base,
          sessionKey: sessionKeyFromBase(base),
          title: '',
          startedAt: sessionStartedAt(base, mtimeMs),
          files: [],
          transcripts: [],
          transcript: null,
        });
      }
      return groups.get(base);
    };

    for (const file of listFiles(dirOf('recordings'), /\.wav$/i)) {
      const group = ensure(file.base, file.mtimeMs);
      if (!group) continue;
      group.files.push({
        source: recordingFileSource(file.name) || 'unknown',
        path: file.path,
        bytes: file.bytes,
        durationMs: wavDurationMs(Math.max(0, file.bytes - 44), 16000),
        mtimeMs: file.mtimeMs,
      });
      group.startedAt = group.startedAt || sessionStartedAt(file.base, file.mtimeMs);
    }

    for (const file of listFiles(dirOf('transcripts'), /\.(jsonl|md)$/i)) {
      const group = ensure(file.base, file.mtimeMs);
      if (!group) continue;
      const source = recordingFileSource(file.name);
      let transcript = group.transcripts.find((item) => item.source === source);
      if (!transcript) {
        transcript = {
          source,
          jsonl: '',
          md: '',
          lines: 0,
          bytes: 0,
          mtimeMs: 0,
          engine: '',
          model: '',
        };
        group.transcripts.push(transcript);
      }
      if (/\.jsonl$/i.test(file.name)) {
        transcript.jsonl = file.path;
        transcript.lines = countLines(file.path);
        const meta = readTranscriptMeta(file.path);
        transcript.engine = meta.engine;
        transcript.model = meta.model;
      } else {
        transcript.md = file.path;
        const title = readMarkdownTitle(file.path);
        if (title) group.title = title;
      }
      transcript.bytes += file.bytes;
      transcript.mtimeMs = Math.max(transcript.mtimeMs, file.mtimeMs);
    }

    for (const group of groups.values()) {
      group.transcripts.sort((a, b) => (b.mtimeMs || 0) - (a.mtimeMs || 0));
      group.transcript = group.transcripts[0] || null;
    }

    return [...groups.values()].sort((a, b) => (b.startedAt || 0) - (a.startedAt || 0));
  }

  /** Write (or replace) the transcript of one audio source of a recorded session. */
  function writeTranscript(base, { title = '', startedAt = 0, records = [], meta = {}, source = '' } = {}) {
    if (!isSafeRecordingBase(base)) throw new Error('录音标识不合法');
    if (ephemeralOverride) return null;
    const dir = ensureDir(dirOf('transcripts'));
    const key = source ? sanitizeRecordingFileSource(source) : '';
    const suffix = key && key !== 'unknown' ? `-${key}` : '';
    const jsonl = path.join(dir, `${base}${suffix}.jsonl`);
    const md = path.join(dir, `${base}${suffix}.md`);
    const normalized = records.map((record) => transcriptRecord(record));
    fs.writeFileSync(jsonl, normalized.length ? `${normalized.map((r) => JSON.stringify(r)).join('\n')}\n` : '');
    const body = normalized.map((record) => transcriptMarkdownLine(record)).join('\n');
    const header = transcriptMarkdownHeader({ title, base, startedAt: startedAt || Date.now(), meta });
    fs.writeFileSync(md, `${header}${body}${body ? '\n' : ''}`);
    return { jsonl, md, lines: normalized.length };
  }

  function deleteSession(base) {
    if (!isSafeRecordingBase(base)) return { removed: [] };
    const removed = [];
    for (const [dir, matcher] of [
      [dirOf('recordings'), /\.wav$/i],
      [dirOf('transcripts'), /\.(jsonl|md)$/i],
    ]) {
      for (const file of listFiles(dir, matcher)) {
        if (file.base !== base) continue;
        try {
          fs.rmSync(file.path, { force: true });
          removed.push(file.path);
        } catch (error) {
          log.warn('recording delete failed', { file: file.path, error: error.message });
        }
      }
    }
    return { removed };
  }

  function prune({ keepSessions, retentionDays, force = false } = {}) {
    const cfg = flags();
    const explicit = keepSessions !== undefined || retentionDays !== undefined;
    // 默认不自动清理：只有用户打开「自动清理旧录音」或显式传参时才删
    if (!force && !explicit && !cfg.autoPrune) {
      return { removed: [], skipped: true, autoPrune: false };
    }
    const keep = Math.max(1, Number(keepSessions ?? cfg.keepSessions) || 5);
    const days = Math.max(0, Number(retentionDays ?? cfg.retentionDays) || 0);
    const now = Date.now();
    const removed = [];
    for (const [dir, matcher] of [
      [dirOf('recordings'), /\.wav$/i],
      [dirOf('transcripts'), /\.(jsonl|md)$/i],
    ]) {
      const plan = planPrune({ files: listFiles(dir, matcher), keepSessions: keep, retentionDays: days, now });
      for (const name of plan.remove) {
        const full = path.join(dir, name);
        try {
          fs.rmSync(full, { force: true });
          removed.push(full);
        } catch (error) {
          log.warn('recording prune failed', { file: full, error: error.message });
        }
      }
    }
    return { removed, keepSessions: keep, retentionDays: days };
  }

  /** Fix WAV headers left behind by a crash and drop empty files. */
  function repairAll() {
    const fixed = [];
    const removed = [];
    for (const file of listFiles(dirOf('recordings'), /\.wav$/i)) {
      const dataBytes = file.bytes - 44;
      if (dataBytes <= 0) {
        try {
          fs.rmSync(file.path, { force: true });
          removed.push(file.path);
        } catch {
          /* ignore */
        }
        continue;
      }
      let fd = null;
      try {
        fd = fs.openSync(file.path, 'r+');
        const header = Buffer.alloc(44);
        fs.readSync(fd, header, 0, 44, 0);
        const riff = header.readUInt32LE(4);
        const data = header.readUInt32LE(40);
        if (riff !== 36 + dataBytes || data !== dataBytes) {
          const rate = header.readUInt32LE(24);
          const sampleRate = rate >= 8000 && rate <= 48000 ? rate : 16000;
          fs.writeSync(fd, wavHeader(sampleRate, dataBytes), 0, 44, 0);
          fixed.push(file.path);
        }
      } catch (error) {
        log.warn('recording repair failed', { file: file.path, error: error.message });
      } finally {
        if (fd !== null) {
          try {
            fs.closeSync(fd);
          } catch {
            /* ignore */
          }
        }
      }
    }
    return { fixed, removed };
  }

  /** 手动清空：删除录音目录与转写目录里的全部文件。 */
  function clearAll() {
    const removed = [];
    for (const [dir, matcher] of [
      [dirOf('recordings'), /\.wav$/i],
      [dirOf('transcripts'), /\.(jsonl|md)$/i],
    ]) {
      for (const file of listFiles(dir, matcher)) {
        try {
          fs.rmSync(file.path, { force: true });
          removed.push(file.path);
        } catch (error) {
          log.warn('recording clear failed', { file: file.path, error: error.message });
        }
      }
    }
    return { removed };
  }

  return {
    startSession,
    appendPcm,
    stopSession,
    status,
    isRecording,
    listSessions,
    writeTranscript,
    deleteSession,
    clearAll,
    prune,
    repairAll,
  };
}

export const recordingStore = createRecordingStore();
