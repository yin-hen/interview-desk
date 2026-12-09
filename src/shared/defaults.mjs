export const DEFAULT_CONFIG = {
  llm: {
    baseUrl: 'http://127.0.0.1:8080/v1',
    apiKey: '',
    apiKeyOrigin: '',
    // 可选：改用环境变量提供 Key（填变量名，如 DASHSCOPE_API_KEY）；需用户在模型配置页授权后才生效
    apiKeyEnv: '',
    model: 'qwen4-35b-a3b',
    temperature: 0.4,
    systemPrompt:
      '你是一名面试辅助助手。用户会给你面试官刚刚说出的问题（语音转写，可能有错别字）。' +
      '请用简体中文给出直接可念出口的答案要点：先一句话结论，再列 3-5 条要点，最后给出可选的追问准备。' +
      '不要寒暄，不要复述问题，不要编造项目经历。',
    autoAnswer: true,
    answerOnlyQuestions: true,
    answerMode: 'rag-llm',
    answerTemplate: 'auto',
    dedupEnabled: true,
    dedupWindowMs: 30000,
    dedupSimilarity: 0.85,
    maxContextChars: 6000,
  },
  knowledge: {
    // 旧版总开关：保留只为兼容老配置，实际生效的是 qaEnabled / ragEnabled
    enabled: true,
    qaEnabled: true,
    qaDirectHit: true,
    qaMinSimilarity: 0.72,
    ragEnabled: true,
    ragMode: 'hybrid',
    ragTopK: 3,
    ragMinScore: 0.15,
    ragMaxChars: 1400,
    embeddingEnabled: true,
    embeddingBaseUrl: 'http://127.0.0.1:11434/v1',
    embeddingApiKey: '',
    embeddingApiKeyOrigin: '',
    embeddingApiKeyEnv: '',
    embeddingReuseLlmKey: false,
    embeddingModel: 'bge-m3',
    embeddingTimeoutMs: 800,
  },
  candidate: {
    activePresetId: '',
    presets: [
      {
        id: 'backend',
        name: '后端开发',
        role: '后端开发工程师',
        resume: '',
        jobDescription: '',
        asrPrompt: '',
      },
      {
        id: 'frontend',
        name: '前端开发',
        role: '前端开发工程师',
        resume: '',
        jobDescription: '',
        asrPrompt: '',
      },
      {
        id: 'general',
        name: '通用 / 行为面',
        role: '软件工程师',
        resume: '',
        jobDescription: '',
        asrPrompt: '',
      },
    ],
  },
  serviceProfiles: {
    activeProfileId: '',
    items: [],
  },
  // 模型预设：activeId 指向当前预设（'custom' = 自定义）；用户自建预设存在 userData/model-presets.json
  modelPresets: {
    activeId: 'custom',
    // 环境变量授权表：{ 变量名: true }。只有在这里明确授权的变量才会被读入内存
  },
  asr: {
    protocol: 'dashscope-realtime',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    apiKey: '',
    apiKeyOrigin: '',
    apiKeyEnv: '',
    model: 'qwen3-asr-flash-realtime',
    appId: '',
    resourceId: '',
    language: 'zh',
    prompt: '',
    hallucinationFilter: true,
    autoStartLocal: true,
    autoStopLocal: true,
    mergeShortSegments: true,
    mergeWindowMs: 800,
    mergeImmediateChars: 6,
    requestTimeoutMs: 15000,
    partialTimeoutMs: 4000,
    maxSegmentAgeMs: 12000,
    maxResultAgeMs: 20000,
  },
  audio: {
    source: 'loopback',
    interviewerSource: 'loopback',
    captureMode: 'channel',
    triggerMode: 'toggle',
    answerCooldownMs: 3000,
    manualAutoCloseOnAnswer: true,
    manualAutoExitMs: 0,
    inputDeviceId: '',
    echoCancellation: true,
    partialTranscription: true,
    partialIntervalMs: 900,
    partialMinSeconds: 0.9,
    partialWindowSeconds: 4,
    vadThreshold: 0.012,
    speechOnsetBlocks: 2,
    silenceMs: 800,
    minSegmentSeconds: 0.6,
    maxSegmentSeconds: 15,
    maxQueueSize: 4,
    sampleRate: 16000,
  },
  vision: {
    mode: 'ocr',
    language: 'zh-Hans-CN',
    baseUrl: '',
    apiKey: '',
    apiKeyOrigin: '',
    apiKeyEnv: '',
    reuseLlmKey: false,
    model: '',
    maxImageWidth: 1600,
    questionGate: true,
    systemPrompt:
      '你是一名面试与笔试辅助助手。用户会提供当前屏幕截图或截图的 OCR 文本。' +
      '请先识别真正的题目、选项和代码，再输出简体中文 Markdown，严格使用以下结构：\n' +
      '## 题目识别\n用 1-3 句话概括截图中的题目。\n' +
      '## 一句话结论\n给出最直接的答案。\n' +
      '## 解题思路\n用 2-5 条编号步骤说明依据。\n' +
      '## 可直接作答\n给出可以照着说或写的完整答案；代码题给关键代码。\n' +
      '## 追问准备\n列出 1-3 个可能的追问。\n' +
      '只依据截图和给定上下文；看不清或缺少信息时明确说明，不要编造。',
  },
  capture: {
    scope: 'region',
    display: 'cursor',
    saveScreenshots: true,
    uploadAnswerScreenshots: false,
    rememberRegion: true,
    regions: [],
  },
  upload: {
    mode: 'local',
    url: '',
    method: 'PUT',
    field: 'file',
    headers: {},
  },
  history: {
    enabled: true,
    maxEntries: 200,
  },
  recording: {
    // 旧版「录音总开关」：已废弃，是否录音只看下面的 keepEnabled（主页「保存面试录音」）
    audio: true,
    // 自动清理默认关闭：用户已经决定要不要保留录音，不该再被悄悄删掉
    autoPrune: false,
    keepSessions: 5,
    retentionDays: 30,
    // 唯一开关：打开才录音并按 keep 勾选保存；关掉则完全不写文件（下面三项的勾选仍然记住）
    keepEnabled: false,
    // 录音结束后保留哪些文件；merged = 系统声 + 麦克风混音（需要两路原始流）
    keep: { loopback: true, microphone: true, merged: true },
  },
  network: {
    localOnly: false,
    requestTimeoutMs: 45000,
    maxResponseBytes: 8 * 1024 * 1024,
  },
  storage: {
    screenshotRetentionDays: 14,
    maxScreenshots: 200,
    logRetentionDays: 14,
  },
  window: {
    opacity: 0.96,
    alwaysOnTop: true,
    clickThrough: false,
    contentProtection: false,
    teleprompter: false,
    answerFontSize: 14,
    theme: 'auto',
    bounds: { width: 520, height: 640 },
  },
  shortcuts: {
    toggleWindow: 'CommandOrControl+Shift+A',
    screenshot: 'CommandOrControl+Shift+S',
    toggleClickThrough: 'CommandOrControl+Shift+T',
    toggleAlwaysOnTop: 'CommandOrControl+Shift+O',
    toggleProtection: 'CommandOrControl+Shift+P',
    toggleAudio: 'CommandOrControl+Shift+Space',
    toggleInterviewer: 'CommandOrControl+Shift+M',
    opacityUp: 'CommandOrControl+Shift+Alt+Up',
    opacityDown: 'CommandOrControl+Shift+Alt+Down',
    clearContext: 'CommandOrControl+Alt+K',
    reaskLast: 'CommandOrControl+Shift+Alt+R',
  },
};

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function mergeConfig(base, patch) {
  if (!isPlainObject(patch)) return structuredClone(base);
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue;
    out[key] = isPlainObject(value) && isPlainObject(base?.[key])
      ? mergeConfig(base[key], value)
      : value;
  }
  return out;
}

