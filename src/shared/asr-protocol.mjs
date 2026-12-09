import { isLoopbackHost } from './network-policy.mjs';

/** 转写协议清单（界面下拉与主进程共用） */
export const ASR_PROTOCOLS = [
  { id: 'auto', label: '自动识别（按地址判断）', short: '自动识别' },
  { id: 'whisper-http', label: 'Whisper HTTP（分段上传）', short: 'Whisper HTTP' },
  { id: 'dashscope-realtime', label: '阿里云百炼实时（Qwen3-ASR Realtime）', short: '百炼实时', badge: '推荐' },
  { id: 'openai-realtime', label: 'OpenAI Realtime 转写', short: 'OpenAI Realtime' },
  { id: 'volcengine-realtime', label: '火山豆包实时（双向流式）', short: '火山豆包实时', badge: '实验性' },
  { id: 'xfyun-realtime', label: '讯飞实时（RTASR）', short: '讯飞实时', badge: '实验性' },
];

export const ASR_PROTOCOL_IDS = ASR_PROTOCOLS.map((item) => item.id);

/** 走 WebSocket 的实时协议（其余按 Whisper HTTP 分段上传） */
export const REALTIME_ASR_PROTOCOLS = [
  'dashscope-realtime',
  'openai-realtime',
  'volcengine-realtime',
  'xfyun-realtime',
];

export const DEFAULT_VOLCENGINE_RESOURCE_ID = 'volc.bigasr.sauc.duration';
export const DEFAULT_VOLCENGINE_MODEL = 'bigmodel';
export const DEFAULT_OPENAI_TRANSCRIBE_MODEL = 'gpt-live-transcribe';
export const XFYUN_DEFAULT_WS_URL = 'wss://rtasr.xfyun.cn/v1/ws';

const VOLCENGINE_DEFAULT_PATH = '/api/v3/sauc/bigmodel';

export function isRealtimeProtocol(protocol) {
  return REALTIME_ASR_PROTOCOLS.includes(String(protocol || ''));
}

export function asrProtocolLabel(protocol) {
  const found = ASR_PROTOCOLS.find((item) => item.id === String(protocol || ''));
  return found ? found.label : String(protocol || '');
}

export function asrProtocolShortLabel(protocol) {
  const found = ASR_PROTOCOLS.find((item) => item.id === String(protocol || ''));
  return found ? found.short : String(protocol || '');
}

/** 标了「实验性」的协议：只验证过协议帧，没有跑过端到端 */
export const EXPERIMENTAL_ASR_PROTOCOLS = ASR_PROTOCOLS.filter((item) => item.badge === '实验性').map(
  (item) => item.id,
);

export function asrProtocolBadge(protocol) {
  const found = ASR_PROTOCOLS.find((item) => item.id === String(protocol || ''));
  return found?.badge || '';
}

export function isExperimentalAsrProtocol(protocol) {
  return EXPERIMENTAL_ASR_PROTOCOLS.includes(String(protocol || ''));
}

/** 下拉里显示的完整文字：名称 +（推荐 / 实验性） */
export function asrProtocolOptionLabel(protocol) {
  const found = ASR_PROTOCOLS.find((item) => item.id === String(protocol || ''));
  if (!found) return String(protocol || '');
  return found.badge ? `${found.label}（${found.badge}）` : found.label;
}

function safeHostname(rawUrl) {
  try {
    return new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
  } catch {
    return '';
  }
}

export function resolveAsrProtocol(asr = {}) {
  const explicit = String(asr?.protocol || 'auto').trim().toLowerCase();
  if (explicit !== 'auto' && ASR_PROTOCOL_IDS.includes(explicit)) {
    return explicit;
  }
  const url = String(asr?.url || '').trim().toLowerCase();
  const model = String(asr?.model || '').trim().toLowerCase();
  const host = safeHostname(url);
  if (host.includes('openspeech.bytedance.com') || /\/api\/v\d+\/sauc\//.test(url)) {
    return 'volcengine-realtime';
  }
  if (host === 'xfyun.cn' || host.endsWith('.xfyun.cn')) {
    return 'xfyun-realtime';
  }
  if (url.includes('intent=transcription') || (host === 'api.openai.com' && url.includes('/realtime'))) {
    return 'openai-realtime';
  }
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
  return isRealtimeProtocol(resolveAsrProtocol(asr));
}

/**
 * 按协议推导最终 WebSocket 地址（纯函数，不含任何密钥）：
 *   dashscope  https→wss，路径改 /api-ws/v1/realtime 并补 model
 *   openai     路径改 /v1/realtime，带 intent=transcription，去掉 model
 *   volcengine 路径不在 /api/vN/sauc/ 下时改默认双向流式地址
 *   xfyun      固定 rtasr.xfyun.cn/v1/ws（签名参数由主进程适配器追加）
 */
export function buildRealtimeAsrUrl(rawUrl, model = '', protocol = 'dashscope-realtime') {
  const proto = isRealtimeProtocol(protocol) ? protocol : 'dashscope-realtime';
  const trimmed = String(rawUrl || '').trim();

  if (proto === 'xfyun-realtime') {
    let parsed = null;
    try {
      parsed = new URL(trimmed);
    } catch {
      parsed = null;
    }
    if (parsed && (parsed.hostname === 'xfyun.cn' || parsed.hostname.endsWith('.xfyun.cn'))) {
      parsed.protocol = 'wss:';
      if (!/\/ws$/i.test(parsed.pathname)) parsed.pathname = '/v1/ws';
      parsed.search = '';
      return parsed.toString();
    }
    return XFYUN_DEFAULT_WS_URL;
  }

  const parsed = new URL(trimmed);
  if (parsed.protocol === 'https:') parsed.protocol = 'wss:';
  else if (parsed.protocol === 'http:') parsed.protocol = 'ws:';

  if (proto === 'volcengine-realtime') {
    if (!/\/api\/v\d+\/sauc\//i.test(parsed.pathname)) {
      parsed.pathname = VOLCENGINE_DEFAULT_PATH;
    }
    return parsed.toString();
  }

  if (proto === 'openai-realtime') {
    const base = parsed.pathname.replace(/\/+$/, '');
    if (!/\/realtime$/i.test(base)) {
      const versionMatch = base.match(/^(.*?\/v\d+)(?:\/|$)/i);
      const prefix = versionMatch ? versionMatch[1] : `${base}/v1`;
      parsed.pathname = `${prefix}/realtime`;
    }
    parsed.searchParams.delete('model');
    parsed.searchParams.set('intent', 'transcription');
    return parsed.toString();
  }

  const resolvedModel = String(model || '').trim() || 'qwen3-asr-flash-realtime';
  if (!/\/api-ws\/v\d+\/realtime$/i.test(parsed.pathname)) {
    parsed.pathname = '/api-ws/v1/realtime';
  }
  if (!parsed.searchParams.get('model')) {
    parsed.searchParams.set('model', resolvedModel);
  }
  return parsed.toString();
}

function setupError(code, error, hint) {
  return { ok: false, code, error, hint };
}

/**
 * Validates common Realtime ASR configuration mismatches (e.g. still pointing at
 * local Whisper HTTP /inference, Whisper model names, or missing cloud API Key)
 * before attempting a WebSocket handshake.
 */
export function validateRealtimeAsrSetup(asr = {}) {
  const protocol = resolveAsrProtocol(asr);
  if (!isRealtimeProtocol(protocol)) return { ok: true, protocol };

  const rawUrl = String(asr?.url || '').trim();
  const shortLabel = asrProtocolShortLabel(protocol);
  if (!rawUrl) {
    return setupError(
      'missing-url',
      `${shortLabel}接口地址为空`,
      '请填写接口地址（可在输入框下拉里选择服务商，也可以直接手填）。',
    );
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return setupError(
      'invalid-url',
      'ASR 接口地址格式无效',
      '请填写以 https:// 或 wss:// 开头的地址。',
    );
  }

  const apiKey = String(asr?.apiKey || '').trim();
  const appId = String(asr?.appId || '').trim();
  const loopback = isLoopbackHost(parsed.hostname);

  if (protocol === 'dashscope-realtime') {
    const pathName = parsed.pathname || '';
    if (/\/inference$/i.test(pathName) || /\/audio\/transcriptions$/i.test(pathName)) {
      return setupError(
        'whisper-url-mismatch',
        `当前接口地址仍是 Whisper HTTP 接口（${rawUrl}），无法使用百炼实时`,
        '请将接口地址改为百炼地址（如 https://.../compatible-mode/v1 或 wss://...），填写 API Key 并把模型改为 qwen3-asr-flash-realtime；若要使用本地 Whisper，请把转写协议切回“Whisper HTTP”或“自动识别”。',
      );
    }
    if (!loopback && !apiKey) {
      return setupError(
        'missing-api-key',
        '百炼实时转写缺少 API Key',
        '使用云端百炼实时识别必须填写有效的百炼 API Key（本地 Whisper 无需 Key，不会自动复用）。',
      );
    }
    const model = String(asr?.model || '').trim();
    if (/^(whisper|large-v|medium|small|base|tiny|ggml)/i.test(model) && !/qwen|realtime/i.test(model)) {
      return setupError(
        'whisper-model-mismatch',
        `当前模型名仍是 Whisper 模型（${model}），无法用于百炼实时`,
        '请将模型名修改为 qwen3-asr-flash-realtime（或具体的 qwen3-asr-flash-realtime 快照模型）。',
      );
    }
    return { ok: true, protocol, wsUrl: buildRealtimeAsrUrl(rawUrl, model, protocol) };
  }

  if (protocol === 'xfyun-realtime') {
    if (!appId) {
      return setupError(
        'missing-app-id',
        '讯飞实时转写缺少 AppID',
        '请在“AppID”填写讯飞控制台的 appid；签名只需要 appid + API Key（apiKey），不需要 apiSecret。',
      );
    }
    if (!apiKey) {
      return setupError(
        'missing-api-key',
        '讯飞实时转写缺少 API Key',
        '请填写讯飞控制台的 apiKey（用于生成 signa 签名）。',
      );
    }
  }

  if (protocol === 'volcengine-realtime') {
    if (!apiKey) {
      return setupError(
        'missing-api-key',
        '火山豆包实时转写缺少 API Key',
        '新版控制台填 APP Key（对应 X-Api-Key）；旧版控制台填 Access Token，并同时填写 AppID。',
      );
    }
  }

  if (protocol === 'openai-realtime' && !loopback && !apiKey) {
    return setupError(
      'missing-api-key',
      'OpenAI Realtime 转写缺少 API Key',
      '请填写 OpenAI API Key（兼容网关填对应密钥）。',
    );
  }

  return {
    ok: true,
    protocol,
    wsUrl: buildRealtimeAsrUrl(rawUrl, asr?.model, protocol),
  };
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
    case 'transcription_session.updated':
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
    case 'conversation.item.input_audio_transcription.delta':
      return {
        kind: 'delta',
        text: typeof msg.delta === 'string' ? msg.delta : '',
        itemId: String(msg.item_id || ''),
      };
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
