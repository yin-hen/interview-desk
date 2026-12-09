// 实时语音识别协议适配器（主进程专用：签名、gzip 帧都要 node:crypto / node:zlib）。
//
// 每个适配器把「连接参数 + 握手 + 发包节流 + 事件解析」收敛在一处，
// realtime-asr.mjs 只负责 turn 队列、重试与超时，不关心具体厂商协议。
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  DEFAULT_OPENAI_TRANSCRIBE_MODEL,
  DEFAULT_VOLCENGINE_MODEL,
  DEFAULT_VOLCENGINE_RESOURCE_ID,
  XFYUN_DEFAULT_WS_URL,
  buildRealtimeAsrUrl,
  parseRealtimeServerEvent,
} from '../shared/asr-protocol.mjs';

const OPENAI_TRANSCRIBE_RATE = 24000;
const VOLCENGINE_AUDIO_RATE = 16000;
const XFYUN_AUDIO_RATE = 16000;

// ---- 火山豆包二进制协议常量 ----
const VOLC_FULL_CLIENT = 0b0001;
const VOLC_AUDIO_ONLY = 0b0010;
const VOLC_FULL_SERVER = 0b1001;
const VOLC_ERROR = 0b1111;
const VOLC_FLAG_POSITIVE_SEQ = 0b0001;
const VOLC_FLAG_LAST_NO_SEQ = 0b0010;
const VOLC_FLAG_LAST_NEGATIVE_SEQ = 0b0011;
const SERIAL_NONE = 0b0000;
const SERIAL_JSON = 0b0001;
const COMPRESS_NONE = 0b0000;
const COMPRESS_GZIP = 0b0001;

function toBuffer(raw) {
  if (!raw) return null;
  if (Buffer.isBuffer(raw)) return raw;
  if (typeof raw === 'string') return Buffer.from(raw, 'utf8');
  if (raw instanceof ArrayBuffer) return Buffer.from(raw);
  if (ArrayBuffer.isView(raw)) return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  return null;
}

function toText(raw) {
  if (typeof raw === 'string') return raw;
  const buf = toBuffer(raw);
  return buf ? buf.toString('utf8') : '';
}

/** 热词串（逗号 / 顿号 / 分号 / 换行分隔）→ 去重数组 */
export function splitHotwords(prompt, max = 30) {
  const seen = new Set();
  const out = [];
  for (const part of String(prompt || '').split(/[,，、;；\n\r]+/)) {
    const word = part.trim();
    if (!word || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= max) break;
  }
  return out;
}

function bearerHeaders(asr, extra = {}) {
  const headers = { ...extra };
  const apiKey = String(asr?.apiKey || '').trim();
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  return headers;
}

/** PCM16 单声道线性插值重采样（仅用于厂商要求固定采样率的实时协议） */
export function resamplePcm16(buffer, fromRate, toRate) {
  if (!fromRate || !toRate || fromRate === toRate) return buffer;
  const inCount = Math.floor(buffer.length / 2);
  if (!inCount) return Buffer.alloc(0);
  const outCount = Math.max(1, Math.round((inCount * toRate) / fromRate));
  const out = Buffer.allocUnsafe(outCount * 2);
  const ratio = fromRate / toRate;
  for (let i = 0; i < outCount; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = idx < inCount ? buffer.readInt16LE(idx * 2) : 0;
    const b = idx + 1 < inCount ? buffer.readInt16LE((idx + 1) * 2) : a;
    const value = Math.round(a + (b - a) * frac);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, value)), i * 2);
  }
  return out;
}

/**
 * 按固定间隔发包的队列：把一次性到达的整段音频切成厂商建议的小包，
 * commit 时等队列排空后再发结束包（避免「发太快」或「最后一包早于音频」）。
 */
function createPacedSender({ intervalMs, packetBytes, buildPacket }) {
  const queue = [];
  let timer = null;
  let onDrain = null;
  let stopped = false;
  let io = null;

  function step() {
    timer = null;
    if (stopped || !io) return;
    if (queue.length) {
      const chunk = queue.shift();
      const isLast = queue.length === 0 && Boolean(onDrain);
      try {
        io.sendBinary(buildPacket(chunk, isLast));
      } catch {
        /* 连接已断，交由 close/error 事件处理 */
      }
      if (queue.length) {
        schedule();
        return;
      }
    }
    if (onDrain) {
      const fn = onDrain;
      onDrain = null;
      fn();
    }
  }

  function schedule() {
    if (timer || stopped) return;
    timer = setTimeout(step, intervalMs);
  }

  return {
    push(ioArg, pcm) {
      io = ioArg;
      if (stopped || !pcm || !pcm.length) return;
      const size = Math.max(2, packetBytes);
      for (let i = 0; i < pcm.length; i += size) {
        queue.push(pcm.subarray(i, Math.min(i + size, pcm.length)));
      }
      schedule();
    },
    commit(ioArg, fn) {
      io = ioArg;
      onDrain = fn;
      if (!queue.length && !timer) {
        onDrain = null;
        fn();
      }
    },
    pendingMs() {
      return queue.length * intervalMs + (timer ? intervalMs : 0);
    },
    dispose() {
      stopped = true;
      queue.length = 0;
      onDrain = null;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
    },
  };
}

/** 讯飞 RTASR 签名：base64(HmacSHA1(MD5(appid + ts) 的 hex, apiKey)) */
export function buildXfyunSigna(appId, ts, apiKey) {
  const md5 = crypto.createHash('md5').update(`${appId}${ts}`, 'utf8').digest('hex');
  return crypto.createHmac('sha1', String(apiKey || '')).update(md5, 'utf8').digest().toString('base64');
}

export function buildVolcengineFrame({
  messageType,
  flags = 0,
  serialization = SERIAL_NONE,
  compression = COMPRESS_NONE,
  sequence = 0,
  payload = Buffer.alloc(0),
}) {
  const header = Buffer.alloc(4);
  header[0] = 0x11; // protocol version 1 + header size 1（4 字节）
  header[1] = ((messageType & 0x0f) << 4) | (flags & 0x0f);
  header[2] = ((serialization & 0x0f) << 4) | (compression & 0x0f);
  header[3] = 0x00;
  const parts = [header];
  if ((flags & VOLC_FLAG_POSITIVE_SEQ) !== 0) {
    const seq = Buffer.alloc(4);
    seq.writeInt32BE(Number(sequence) || 0, 0);
    parts.push(seq);
  }
  const size = Buffer.alloc(4);
  size.writeUInt32BE(payload.length, 0);
  parts.push(size);
  parts.push(payload);
  return Buffer.concat(parts);
}

export function parseVolcengineFrame(raw) {
  const buf = toBuffer(raw);
  if (!buf || buf.length < 4) return { kind: 'other', reason: 'short-frame' };
  const headerSize = (buf[0] & 0x0f) * 4 || 4;
  const messageType = (buf[1] >> 4) & 0x0f;
  const flags = buf[1] & 0x0f;
  const serialization = (buf[2] >> 4) & 0x0f;
  const compression = buf[2] & 0x0f;
  let offset = headerSize;
  if (offset + 4 > buf.length) return { kind: 'other', reason: 'truncated-header' };

  let sequence = null;
  if ((flags & VOLC_FLAG_POSITIVE_SEQ) !== 0) {
    sequence = buf.readInt32BE(offset);
    offset += 4;
  }

  if (messageType === VOLC_ERROR) {
    if (offset + 8 > buf.length) {
      return { kind: 'error', code: 0, message: '火山豆包返回了不完整的错误帧' };
    }
    const code = buf.readUInt32BE(offset);
    offset += 4;
    const size = buf.readUInt32BE(offset);
    offset += 4;
    let message = buf.subarray(offset, offset + size);
    if (compression === COMPRESS_GZIP) {
      try {
        message = zlib.gunzipSync(message);
      } catch {
        /* 保留原始字节 */
      }
    }
    return { kind: 'error', code, message: message.toString('utf8') || `火山豆包错误 ${code}` };
  }

  if (offset + 4 > buf.length) return { kind: 'other', reason: 'truncated-size' };
  const size = buf.readUInt32BE(offset);
  offset += 4;
  let payload = buf.subarray(offset, offset + size);
  if (compression === COMPRESS_GZIP) {
    try {
      payload = zlib.gunzipSync(payload);
    } catch {
      /* 保留原始字节 */
    }
  }
  let json = null;
  if (serialization === SERIAL_JSON) {
    try {
      json = JSON.parse(payload.toString('utf8'));
    } catch {
      json = null;
    }
  }
  return {
    kind: 'frame',
    messageType,
    flags,
    sequence,
    isLast: (flags & VOLC_FLAG_LAST_NO_SEQ) !== 0,
    json,
    payload,
  };
}

function normalizeSharedEvent(evt) {
  if (evt.kind === 'session-updated') return { kind: 'ready' };
  if (evt.kind === 'partial') return { kind: 'partial', text: evt.text };
  if (evt.kind === 'completed') {
    return { kind: 'completed', transcript: evt.transcript, usage: evt.usage || null };
  }
  if (evt.kind === 'failed' || evt.kind === 'error') {
    return { kind: evt.kind, code: evt.code, message: evt.message };
  }
  return { kind: 'other' };
}

/* ---------------- 阿里云百炼实时 ---------------- */
function createDashscopeAdapter({ asr = {}, sampleRate = 16000, baseWsUrl = '' }) {
  let eventSeq = 0;
  const language = String(asr.language || '').trim();
  const corpusText = String(asr.prompt || '').trim().slice(0, 1500);
  return {
    protocol: 'dashscope-realtime',
    wsUrl: baseWsUrl || buildRealtimeAsrUrl(asr.url, asr.model, 'dashscope-realtime'),
    headers: bearerHeaders(asr, { 'OpenAI-Beta': 'realtime=v1' }),
    readyOnOpen: false,
    onOpen(io) {
      const transcription = {};
      if (language) transcription.language = language;
      if (corpusText) transcription.corpus = { text: corpusText };
      io.sendJson({
        event_id: `ev_${++eventSeq}`,
        type: 'session.update',
        session: {
          modalities: ['text'],
          input_audio_format: 'pcm',
          sample_rate: sampleRate,
          input_audio_transcription: transcription,
          turn_detection: null,
        },
      });
    },
    sendAudio(io, base64Audio) {
      io.sendJson({
        event_id: `ev_${++eventSeq}`,
        type: 'input_audio_buffer.append',
        audio: base64Audio,
      });
    },
    commit(io) {
      io.sendJson({ event_id: `ev_${++eventSeq}`, type: 'input_audio_buffer.commit' });
    },
    commitDelayMs: () => 0,
    finish(io) {
      io.sendJson({ type: 'session.finish' });
    },
    parseEvent(raw) {
      return normalizeSharedEvent(parseRealtimeServerEvent(toText(raw)));
    },
    onClose: () => null,
    dispose() {},
  };
}

/* ---------------- OpenAI Realtime 转写 ---------------- */
function createOpenAiAdapter({ asr = {}, sampleRate = 16000, baseWsUrl = '' }) {
  const model = String(asr.model || '').trim() || DEFAULT_OPENAI_TRANSCRIBE_MODEL;
  const keywords = splitHotwords(asr.prompt, 30);
  const language = String(asr.language || '').trim();
  const deltas = new Map();
  return {
    protocol: 'openai-realtime',
    wsUrl: baseWsUrl || buildRealtimeAsrUrl(asr.url, model, 'openai-realtime'),
    headers: bearerHeaders(asr),
    readyOnOpen: false,
    onOpen(io) {
      const transcription = { model };
      if (keywords.length) transcription.keywords = keywords;
      if (language) transcription.languages = [language];
      io.sendJson({
        type: 'session.update',
        session: {
          type: 'transcription',
          audio: {
            input: {
              format: { type: 'audio/pcm', rate: OPENAI_TRANSCRIBE_RATE },
              transcription,
              turn_detection: null,
            },
          },
        },
      });
    },
    sendAudio(io, base64Audio) {
      let pcm = Buffer.from(String(base64Audio || ''), 'base64');
      if (sampleRate !== OPENAI_TRANSCRIBE_RATE) {
        pcm = resamplePcm16(pcm, sampleRate, OPENAI_TRANSCRIBE_RATE);
      }
      if (!pcm.length) return;
      io.sendJson({ type: 'input_audio_buffer.append', audio: pcm.toString('base64') });
    },
    commit(io) {
      io.sendJson({ type: 'input_audio_buffer.commit' });
    },
    commitDelayMs: () => 0,
    finish() {
      /* 转写会话没有 session.finish，直接关闭连接即可 */
    },
    parseEvent(raw) {
      const evt = parseRealtimeServerEvent(toText(raw));
      if (evt.kind === 'delta') {
        const key = evt.itemId || 'default';
        const next = `${deltas.get(key) || ''}${evt.text}`;
        deltas.set(key, next);
        return { kind: 'partial', text: next.trim() };
      }
      if (evt.kind === 'completed') {
        deltas.delete(evt.itemId || 'default');
        return { kind: 'completed', transcript: evt.transcript, usage: evt.usage || null };
      }
      return normalizeSharedEvent(evt);
    },
    onClose: () => null,
    dispose() {
      deltas.clear();
    },
  };
}

/* ---------------- 火山豆包（双向流式） ---------------- */
function createVolcengineAdapter({ asr = {}, sampleRate = 16000, baseWsUrl = '' }) {
  const appId = String(asr.appId || '').trim();
  const apiKey = String(asr.apiKey || '').trim();
  const resourceId = String(asr.resourceId || '').trim() || DEFAULT_VOLCENGINE_RESOURCE_ID;
  const headers = {
    'X-Api-Resource-Id': resourceId,
    'X-Api-Request-Id': crypto.randomUUID(),
    'X-Api-Sequence': '-1',
    'X-Api-Connect-Id': crypto.randomUUID(),
  };
  if (appId) {
    headers['X-Api-App-Key'] = appId;
    headers['X-Api-Access-Key'] = apiKey;
  } else {
    headers['X-Api-Key'] = apiKey;
  }

  const hotwords = splitHotwords(asr.prompt, 100);
  const request = {
    model_name: String(asr.model || '').trim() || DEFAULT_VOLCENGINE_MODEL,
    enable_itn: true,
    enable_punc: true,
    enable_ddc: false,
    show_utterances: true,
    result_type: 'full',
  };
  if (hotwords.length) {
    request.corpus = { context: JSON.stringify({ hotwords: hotwords.map((word) => ({ word })) }) };
  }
  const fullRequest = {
    user: { uid: `interview-assistant-${crypto.randomUUID().slice(0, 8)}` },
    audio: {
      format: 'pcm',
      codec: 'raw',
      rate: VOLCENGINE_AUDIO_RATE,
      bits: 16,
      channel: 1,
    },
    request,
  };

  let sequence = 0;
  let lastPacketSent = false;
  let firstResponseSeen = false;
  let lastText = '';

  const sender = createPacedSender({
    intervalMs: 200,
    packetBytes: Math.max(2, Math.round(VOLCENGINE_AUDIO_RATE * 2 * 0.2)),
    buildPacket(pcm, isLast) {
      sequence += 1;
      if (isLast) lastPacketSent = true;
      return buildVolcengineFrame({
        messageType: VOLC_AUDIO_ONLY,
        flags: isLast ? VOLC_FLAG_LAST_NEGATIVE_SEQ : VOLC_FLAG_POSITIVE_SEQ,
        serialization: SERIAL_NONE,
        compression: COMPRESS_GZIP,
        sequence: isLast ? -sequence : sequence,
        payload: zlib.gzipSync(pcm),
      });
    },
  });

  function sendEmptyLastPacket(io) {
    if (lastPacketSent) return;
    lastPacketSent = true;
    sequence += 1;
    io.sendBinary(
      buildVolcengineFrame({
        messageType: VOLC_AUDIO_ONLY,
        flags: VOLC_FLAG_LAST_NEGATIVE_SEQ,
        serialization: SERIAL_NONE,
        compression: COMPRESS_NONE,
        sequence: -sequence,
        payload: Buffer.alloc(0),
      }),
    );
  }

  return {
    protocol: 'volcengine-realtime',
    closeAfterTurn: true,
    wsUrl: baseWsUrl || buildRealtimeAsrUrl(asr.url, asr.model, 'volcengine-realtime'),
    headers,
    // 首包确认由服务端响应给出；这里先放行音频，避免服务端迟迟不回导致整轮卡住
    readyOnOpen: true,
    onOpen(io) {
      io.sendBinary(
        buildVolcengineFrame({
          messageType: VOLC_FULL_CLIENT,
          flags: 0,
          serialization: SERIAL_JSON,
          compression: COMPRESS_GZIP,
          payload: zlib.gzipSync(Buffer.from(JSON.stringify(fullRequest), 'utf8')),
        }),
      );
    },
    sendAudio(io, base64Audio) {
      let pcm = Buffer.from(String(base64Audio || ''), 'base64');
      if (sampleRate !== VOLCENGINE_AUDIO_RATE) {
        pcm = resamplePcm16(pcm, sampleRate, VOLCENGINE_AUDIO_RATE);
      }
      sender.push(io, pcm);
    },
    commit(io) {
      sender.commit(io, () => sendEmptyLastPacket(io));
    },
    commitDelayMs: () => sender.pendingMs(),
    finish() {
      /* 火山没有显式结束帧：最后一包已经标记结束，直接关闭连接即可 */
    },
    parseEvent(raw) {
      const frame = parseVolcengineFrame(raw);
      if (frame.kind === 'error') {
        return { kind: 'error', code: String(frame.code), message: frame.message };
      }
      if (frame.kind !== 'frame' || frame.messageType !== VOLC_FULL_SERVER) {
        return { kind: 'other' };
      }
      const error = frame.json?.error;
      if (error) {
        return {
          kind: 'error',
          code: String(error.code || ''),
          message: String(error.message || '火山豆包转写失败'),
        };
      }
      const text = typeof frame.json?.result?.text === 'string' ? frame.json.result.text.trim() : '';
      if (text) lastText = text;
      const wasFirst = !firstResponseSeen;
      firstResponseSeen = true;
      if (frame.isLast) return { kind: 'completed', transcript: text || lastText };
      if (text) return { kind: 'partial', text };
      return wasFirst ? { kind: 'ready' } : { kind: 'other' };
    },
    onClose: () => null,
    dispose() {
      sender.dispose();
    },
  };
}

/* ---------------- 讯飞 RTASR ---------------- */
function mapXfyunLang(language) {
  const value = String(language || '').trim().toLowerCase();
  if (!value) return '';
  if (value.startsWith('zh') || value === 'cn') return 'cn';
  if (value.startsWith('en')) return 'en';
  if (value.startsWith('ja')) return 'ja';
  if (value.startsWith('ko')) return 'ko';
  if (value.startsWith('ru')) return 'ru';
  if (value.startsWith('fr')) return 'fr';
  if (value.startsWith('es')) return 'es';
  return '';
}

function createXfyunAdapter({ asr = {}, sampleRate = 16000, baseWsUrl = '' }) {
  const appId = String(asr.appId || '').trim();
  const apiKey = String(asr.apiKey || '').trim();
  const ts = String(Math.floor(Date.now() / 1000));
  const url = new URL(baseWsUrl || XFYUN_DEFAULT_WS_URL);
  url.searchParams.set('appid', appId);
  url.searchParams.set('ts', ts);
  url.searchParams.set('signa', buildXfyunSigna(appId, ts, apiKey));
  const lang = mapXfyunLang(asr.language);
  if (lang) url.searchParams.set('lang', lang);

  const segments = new Map();
  let endSent = false;

  function joinedText() {
    return [...segments.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, text]) => text)
      .join('')
      .trim();
  }

  const sender = createPacedSender({
    intervalMs: 40,
    packetBytes: Math.round(XFYUN_AUDIO_RATE * 2 * 0.04),
    buildPacket: (pcm) => pcm,
  });

  function sendEndFrame(io) {
    if (endSent) return;
    endSent = true;
    io.sendBinary(Buffer.from(JSON.stringify({ end: true }), 'utf8'));
  }

  return {
    protocol: 'xfyun-realtime',
    wsUrl: url.toString(),
    headers: {},
    // 讯飞要求收到 action=started 之后才开始送音频
    readyOnOpen: false,
    onOpen() {},
    sendAudio(io, base64Audio) {
      let pcm = Buffer.from(String(base64Audio || ''), 'base64');
      if (sampleRate !== XFYUN_AUDIO_RATE) {
        pcm = resamplePcm16(pcm, sampleRate, XFYUN_AUDIO_RATE);
      }
      sender.push(io, pcm);
    },
    commit(io) {
      sender.commit(io, () => sendEndFrame(io));
    },
    commitDelayMs: () => sender.pendingMs(),
    finish(io) {
      sendEndFrame(io);
    },
    parseEvent(raw) {
      let msg = null;
      try {
        msg = JSON.parse(toText(raw));
      } catch {
        return { kind: 'other' };
      }
      const action = String(msg?.action || '');
      if (action === 'started') return { kind: 'ready' };
      if (action === 'error') {
        const code = String(msg.code || '');
        return {
          kind: 'error',
          code,
          message: `${msg.desc || '讯飞实时转写失败'}${code ? `（错误码 ${code}）` : ''}`,
        };
      }
      if (action !== 'result') return { kind: 'other', raw: msg };

      let data = msg.data;
      if (typeof data === 'string') {
        try {
          data = JSON.parse(data);
        } catch {
          return { kind: 'other' };
        }
      }
      const st = data?.cn?.st;
      const piece = (Array.isArray(st?.rt) ? st.rt : [])
        .map((rt) =>
          (Array.isArray(rt?.ws) ? rt.ws : [])
            .map((ws) => (Array.isArray(ws?.cw) ? ws.cw : []).map((cw) => cw?.w || '').join(''))
            .join(''),
        )
        .join('');
      const segId = Number(data?.seg_id) || 0;
      if (piece) segments.set(segId, piece);
      const text = joinedText();
      return text ? { kind: 'partial', text } : { kind: 'other' };
    },
    onClose() {
      if (!endSent) return null;
      const text = joinedText();
      return text ? { kind: 'completed', transcript: text } : null;
    },
    dispose() {
      sender.dispose();
      segments.clear();
    },
  };
}

export function createRealtimeAsrAdapter(options = {}) {
  const protocol = String(options.protocol || 'dashscope-realtime');
  if (protocol === 'openai-realtime') return createOpenAiAdapter(options);
  if (protocol === 'volcengine-realtime') return createVolcengineAdapter(options);
  if (protocol === 'xfyun-realtime') return createXfyunAdapter(options);
  return createDashscopeAdapter(options);
}
