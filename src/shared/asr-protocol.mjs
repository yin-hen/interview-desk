import { isLoopbackHost } from './network-policy.mjs';

export function resolveAsrProtocol(asr = {}) {
  const explicit = String(asr?.protocol || 'auto').trim().toLowerCase();
  if (explicit === 'whisper-http' || explicit === 'dashscope-realtime') {
    return explicit;
  }
  const url = String(asr?.url || '').trim().toLowerCase();
  const model = String(asr?.model || '').trim().toLowerCase();
  if (
    url.startsWith('ws://') ||
    url.startsWith('wss://') ||
    url.includes('/api-ws/') ||
    model.includes('realtime') ||
    (model.includes('qwen') &&
      model.includes('asr') &&
      (url.includes('dashscope') || url.includes('maas.aliyuncs.com')))
  ) {
    return 'dashscope-realtime';
  }
  return 'whisper-http';
}

export function isRealtimeAsrConfig(asr = {}) {
  return resolveAsrProtocol(asr) === 'dashscope-realtime';
}

export function buildRealtimeAsrUrl(rawUrl, model = 'qwen3-asr-flash-realtime') {
  const parsed = new URL(String(rawUrl || '').trim());
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';

  const resolvedModel = String(model || '').trim() || 'qwen3-asr-flash-realtime';
  if (!/\/api-ws\/v\d+\/realtime$/i.test(parsed.pathname)) {
    parsed.pathname = '/api-ws/v1/realtime';
  }
  if (!parsed.searchParams.get('model')) {
    parsed.searchParams.set('model', resolvedModel);
  }
  return parsed.toString();
}

/**
 * Validates common Realtime ASR configuration mismatches (e.g. still pointing at
 * local Whisper HTTP /inference, Whisper model names, or missing cloud API Key)
 * before attempting a WebSocket handshake.
 */
export function validateRealtimeAsrSetup(asr = {}) {
  if (!isRealtimeAsrConfig(asr)) return { ok: true };
  const rawUrl = String(asr?.url || '').trim();
  if (!rawUrl) {
    return {
      ok: false,
      code: 'missing-url',
      error: '百炼实时接口地址为空',
      hint: '请填写百炼 Base URL（如 https://dashscope.aliyuncs.com/compatible-mode/v1）或 wss:// 实时地址。',
    };
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return {
      ok: false,
      code: 'invalid-url',
      error: 'ASR 接口地址格式无效',
      hint: '请填写以 https:// 或 wss:// 开头的百炼地址。',
    };
  }
  const pathName = parsed.pathname || '';
  if (/\/inference$/i.test(pathName) || /\/audio\/transcriptions$/i.test(pathName)) {
    return {
      ok: false,
      code: 'whisper-url-mismatch',
      error: `当前接口地址仍是 Whisper HTTP 接口（${rawUrl}），无法使用百炼实时`,
      hint: '请将接口地址改为百炼地址（如 https://.../compatible-mode/v1 或 wss://...），填写 API Key 并把模型改为 qwen3-asr-flash-realtime；若要使用本地 Whisper，请把转写协议切回“Whisper HTTP”或“自动识别”。',
    };
  }
  const apiKey = String(asr?.apiKey || '').trim();
  if (!isLoopbackHost(parsed.hostname) && !apiKey) {
    return {
      ok: false,
      code: 'missing-api-key',
      error: '百炼实时转写缺少 API Key',
      hint: '使用云端百炼实时识别必须填写有效的百炼 API Key（本地 Whisper 无需 Key，不会自动复用）。',
    };
  }
  const model = String(asr?.model || '').trim();
  if (/^(whisper|large-v|medium|small|base|tiny|ggml)/i.test(model) && !/qwen|realtime/i.test(model)) {
    return {
      ok: false,
      code: 'whisper-model-mismatch',
      error: `当前模型名仍是 Whisper 模型（${model}），无法用于百炼实时`,
      hint: '请将模型名修改为 qwen3-asr-flash-realtime（或具体的 qwen3-asr-flash-realtime 快照模型）。',
    };
  }
  return { ok: true, wsUrl: buildRealtimeAsrUrl(rawUrl, model) };
}

export function parseRealtimeServerEvent(rawData) {
  let msg;
  try {
    msg = typeof rawData === 'string' ? JSON.parse(rawData) : JSON.parse(String(rawData ?? ''));
  } catch (error) {
    throw new Error('ASR Realtime 返回了无法解析的消息', { cause: error });
  }
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    throw new Error('ASR Realtime 消息结构无效');
  }

  switch (msg.type) {
    case 'session.created':
      return { kind: 'session-created', session: msg.session || null };
    case 'session.updated':
      return { kind: 'session-updated', session: msg.session || null };
    case 'session.finished':
      return { kind: 'session-finished' };
    case 'input_audio_buffer.speech_started':
      return { kind: 'speech-started', itemId: String(msg.item_id || '') };
    case 'input_audio_buffer.speech_stopped':
      return { kind: 'speech-stopped', itemId: String(msg.item_id || '') };
    case 'input_audio_buffer.committed':
      return { kind: 'committed', itemId: String(msg.item_id || '') };
    case 'conversation.item.input_audio_transcription.text': {
      const confirmedText = typeof msg.text === 'string' ? msg.text : '';
      const stashText = typeof msg.stash === 'string' ? msg.stash : '';
      return {
        kind: 'partial',
        text: `${confirmedText}${stashText}`.trim(),
        confirmedText,
        stashText,
        itemId: String(msg.item_id || ''),
        language: String(msg.language || ''),
      };
    }
    case 'conversation.item.input_audio_transcription.completed':
      return {
        kind: 'completed',
        transcript: typeof msg.transcript === 'string' ? msg.transcript.trim() : '',
        itemId: String(msg.item_id || ''),
        language: String(msg.language || ''),
        usage: msg.usage || null,
      };
    case 'conversation.item.input_audio_transcription.failed':
      return {
        kind: 'failed',
        itemId: String(msg.item_id || ''),
        code: String(msg.error?.code || ''),
        message: String(msg.error?.message || 'Realtime ASR 转写失败'),
      };
    case 'error':
      return {
        kind: 'error',
        code: String(msg.error?.code || ''),
        message: String(msg.error?.message || 'Realtime ASR 服务返回错误'),
      };
    default:
      return { kind: 'other', type: msg.type, raw: msg };
  }
}
