// 服务商小表 + 模型用途过滤（纯数据 + 纯函数，主进程与渲染层共用）。
//
// 表里的地址是各厂商公开的 OpenAI 兼容入口；厂商改名或换域名时在这里改一处即可。
// 界面只把它当「候选」：下拉里能选，输入框里也能随时手填别的地址。

export const SERVICE_PROVIDERS = [
  {
    id: 'aliyun-bailian',
    kind: 'chat',
    name: '阿里云百炼',
    aliases: ['dashscope', 'aliyun', 'bailian'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
  },
  {
    id: 'openai',
    kind: 'chat',
    name: 'OpenAI',
    aliases: ['openai', 'gpt'],
    baseUrl: 'https://api.openai.com/v1',
  },
  {
    id: 'deepseek',
    kind: 'chat',
    name: 'DeepSeek 深度求索',
    aliases: ['deepseek'],
    baseUrl: 'https://api.deepseek.com/v1',
  },
  {
    id: 'siliconflow',
    kind: 'chat',
    name: '硅基流动',
    aliases: ['siliconflow', 'silicon'],
    baseUrl: 'https://api.siliconflow.cn/v1',
  },
  {
    id: 'zhipu',
    kind: 'chat',
    name: '智谱 GLM',
    aliases: ['zhipu', 'glm', 'bigmodel'],
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  },
  {
    id: 'moonshot',
    kind: 'chat',
    name: '月之暗面 Kimi',
    aliases: ['moonshot', 'kimi'],
    baseUrl: 'https://api.moonshot.cn/v1',
  },
  {
    id: 'ollama',
    kind: 'chat',
    name: '本机 Ollama',
    aliases: ['ollama'],
    baseUrl: 'http://127.0.0.1:11434/v1',
  },
  {
    id: 'lmstudio',
    kind: 'chat',
    name: '本机 LM Studio',
    aliases: ['lmstudio', 'lm-studio'],
    baseUrl: 'http://127.0.0.1:1234/v1',
  },
  {
    id: 'local-openai',
    kind: 'chat',
    name: '本机 OpenAI 兼容服务',
    aliases: ['local', 'vllm', 'one-api'],
    baseUrl: 'http://127.0.0.1:8080/v1',
  },
  // ---- 语音识别 ----
  // preset：选中后要连带切换的转写协议模板（见 renderer 的 applyAsrPreset）
  //   dashscope / openai-realtime / volcengine-realtime / xfyun-realtime / local / http
  // model：选中后若当前模型不匹配则填入的默认模型
  {
    id: 'aliyun-asr',
    kind: 'asr',
    name: '阿里云百炼（实时语音）',
    badge: '推荐',
    aliases: ['dashscope', 'asr', 'realtime', 'qwen'],
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    preset: 'dashscope',
    model: 'qwen3-asr-flash-realtime',
  },
  {
    id: 'openai-realtime-asr',
    kind: 'asr',
    name: 'OpenAI Realtime 转写',
    aliases: ['openai', 'realtime', 'transcribe', 'gpt-live'],
    baseUrl: 'wss://api.openai.com/v1/realtime?intent=transcription',
    preset: 'openai-realtime',
    model: 'gpt-live-transcribe',
  },
  {
    id: 'volcengine-asr',
    kind: 'asr',
    name: '火山豆包（实时语音）',
    badge: '实验性',
    aliases: ['volcengine', 'doubao', 'bytedance', 'sauc', 'bigmodel'],
    baseUrl: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
    preset: 'volcengine-realtime',
    model: 'bigmodel',
  },
  {
    id: 'xfyun-asr',
    kind: 'asr',
    name: '讯飞（实时语音）',
    badge: '实验性',
    aliases: ['xfyun', 'iflytek', 'rtasr', '讯飞'],
    baseUrl: 'wss://rtasr.xfyun.cn/v1/ws',
    preset: 'xfyun-realtime',
    model: '',
  },
  {
    id: 'local-whisper',
    kind: 'asr',
    name: '本机 Whisper',
    aliases: ['whisper', 'local', 'whisper.cpp'],
    baseUrl: 'http://127.0.0.1:8080/inference',
    preset: 'local',
    model: 'large-v3-turbo',
  },
  {
    id: 'local-faster-whisper',
    kind: 'asr',
    name: '本机 faster-whisper-server',
    aliases: ['faster-whisper', 'fw', 'systran'],
    baseUrl: 'http://127.0.0.1:8000/v1/audio/transcriptions',
    preset: 'http',
    model: 'Systran/faster-whisper-small',
  },
  {
    id: 'openai-whisper',
    kind: 'asr',
    name: 'OpenAI Whisper',
    aliases: ['openai', 'whisper'],
    baseUrl: 'https://api.openai.com/v1/audio/transcriptions',
    preset: 'http',
    model: 'whisper-1',
  },
  {
    id: 'groq-whisper',
    kind: 'asr',
    name: 'Groq Whisper',
    aliases: ['groq', 'whisper-large'],
    baseUrl: 'https://api.groq.com/openai/v1/audio/transcriptions',
    preset: 'http',
    model: 'whisper-large-v3-turbo',
  },
  {
    id: 'siliconflow-asr',
    kind: 'asr',
    name: '硅基流动（SenseVoice）',
    aliases: ['siliconflow', 'silicon', 'sensevoice'],
    baseUrl: 'https://api.siliconflow.cn/v1/audio/transcriptions',
    preset: 'http',
    model: 'FunAudioLLM/SenseVoiceSmall',
  },
];

/** 某一类连接（chat / asr）的候选服务商 */
export function providerOptions(kind = 'chat') {
  return SERVICE_PROVIDERS.filter((item) => item.kind === kind);
}

/** 输入框里的地址是不是表里的某个候选（用于联动切换协议等副作用） */
export function findProviderByUrl(kind, url) {
  const value = String(url || '').trim().replace(/\/+$/, '');
  if (!value) return null;
  return (
    SERVICE_PROVIDERS.find(
      (item) => item.kind === kind && item.baseUrl.replace(/\/+$/, '') === value,
    ) || null
  );
}

export const MODEL_PURPOSES = ['llm', 'embedding', 'vision', 'asr'];

const MAX_MODEL_OPTIONS = 400;

const EMBEDDING_PATTERN = /embed|embedding|\bbge\b|\bgte\b|\be5\b|jina-embed|ada-002|vector/i;
const RERANK_PATTERN = /rerank|reranker/i;
const ASR_PATTERN = /asr|speech-to-text|whisper|transcribe|sensevoice|paraformer/i;
const TTS_PATTERN = /\btts\b|text-to-speech|cosyvoice|sambert|voice/i;
const IMAGE_PATTERN = /(^|[-_/])(image|img|flux|sdxl|stable-diffusion|dall-e|kolors|wanx)([-_/]|$)|qwen-image/i;
const VIDEO_PATTERN = /(^|[-_/])(video|vidu|cogvideo|hailuo)([-_/]|$)|\bwan\d/i;
const VISION_PATTERN = /(-vl\b|\bvl-|vision|omni|gpt-4o|gemini|claude|pixtral|llava|internvl|glm-4v)/i;

function isNonChatModel(id) {
  return (
    EMBEDDING_PATTERN.test(id) ||
    RERANK_PATTERN.test(id) ||
    ASR_PATTERN.test(id) ||
    TTS_PATTERN.test(id) ||
    IMAGE_PATTERN.test(id) ||
    VIDEO_PATTERN.test(id)
  );
}

/**
 * 按用途过滤模型列表（纯名字启发式，不请求任何接口）：
 *   llm        对话模型：排除嵌入 / 重排 / 语音 / 图像 / 视频生成
 *   vision     视觉模型：对话模型里把带视觉标记的排在前面
 *   embedding  只留嵌入模型
 *   asr        只留语音识别模型
 * 一个都没匹配上时返回全部（filtered=false），避免按钮给出一个空列表。
 */
export function filterModelsByPurpose(ids, purpose = 'llm') {
  const unique = [
    ...new Set(
      (Array.isArray(ids) ? ids : []).map((value) => String(value || '').trim()).filter(Boolean),
    ),
  ];
  let picked = [];
  if (purpose === 'embedding') {
    picked = unique.filter((id) => EMBEDDING_PATTERN.test(id) && !RERANK_PATTERN.test(id));
  } else if (purpose === 'asr') {
    picked = unique.filter((id) => ASR_PATTERN.test(id));
  } else {
    const chat = unique.filter((id) => !isNonChatModel(id));
    if (purpose === 'vision') {
      const vision = chat.filter((id) => VISION_PATTERN.test(id));
      picked = [...vision, ...chat.filter((id) => !VISION_PATTERN.test(id))];
    } else {
      picked = chat;
    }
  }
  const matched = picked.length;
  const models = matched ? picked : unique;
  return {
    models: models.slice(0, MAX_MODEL_OPTIONS),
    total: unique.length,
    matched,
    filtered: matched > 0 && matched < unique.length,
    truncated: models.length > MAX_MODEL_OPTIONS,
  };
}
