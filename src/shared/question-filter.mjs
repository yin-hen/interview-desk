const FILLERS = new Set([
  '嗯',
  '啊',
  '哦',
  '呃',
  '好',
  '好的',
  '行',
  '可以',
  '对',
  '是的',
  '没错',
  '明白',
  '了解',
  '收到',
  '谢谢',
  '继续',
  '下一题',
  '稍等',
  '等一下',
  '没问题',
  'ok',
  'okay',
]);

const QUESTION_MARK_RE = /[?？]\s*$/;
const QUESTION_PARTICLE_RE = /[吗呢嘛]\s*[。.!！]?$/;
const CHINESE_QUESTION_RE =
  /(什么|为什么|为何|怎么|怎样|如何|是否|能否|可否|能不能|可不可以|有没有|有哪些|哪个|哪些|哪一|多少|多久|多大|几种|何时|哪里|哪儿|谁)/;
const REQUEST_VERB_SOURCE =
  '(?:自我)?(?:说|讲|聊|谈|介绍|解释|描述|分析|设计|实现|写|手写|举例|比较|判断|说明|列举|回答)';
const REQUEST_START_RE = new RegExp(
  `^(?:请问|能不能|可不可以|` +
    `(?:请(?:你)?|麻烦(?:你)?|劳驾)(?:先|再)?(?:简单|具体|详细|重点)?${REQUEST_VERB_SOURCE}|` +
    `你(?:这边|那边|能|可以|可不可以)?(?:给我|跟我)?(?:先|再)?(?:简单|具体|详细|重点)?${REQUEST_VERB_SOURCE})`,
);
const SHORT_REQUEST_RE =
  /^(说一?下|讲一?下|聊一?下|谈一?下|介绍一?下|解释一?下|描述一?下|回答一?下|谈谈|聊聊|说说|讲讲|举例|分析|设计|实现|写|手写|比较|判断|说明|列举)/;
const QUALIFIED_REQUEST_RE =
  /^(简单|具体|详细|重点)(?:说|讲|介绍|解释|描述|谈|聊|分析|设计|实现|写|比较|说明|回答)/;
const GIVE_ME_REQUEST_RE =
  /^(给我|请你|麻烦你)(?:说|讲|介绍|解释|描述|谈|聊|分析|设计|实现|写|比较|说明|回答)/;
const TOPIC_PROMPT_RE =
  /^(你的|您的|你目前|你现在|你最近|你未来|谈谈你|说说你|介绍一下你).*(经历|经验|优势|优点|缺点|劣势|规划|项目|理解|看法|认识|评价|背景|情况|原因|技术栈|能力)/;
const ANSWER_START_RE =
  /^(我不知道|我不确定|我(?:当时|之前|平时|这边|负责|主要|觉得|认为|使用|用|做|参与))/;
const ENGLISH_QUESTION_RE =
  /(?:\b(?:what|why|how|when|where|which|who|whom|whose|can you|could you|would you|will you|do you|did you|are you|is there|tell me|explain|describe|walk me through|compare|difference between)\b)/i;

function normalizedText(text) {
  return String(text || '')
    .replace(/\s+/g, ' ')
    .trim();
}

function compactForFiller(text) {
  return normalizedText(text)
    .toLowerCase()
    .replace(/[，,。.!！?？\s]+/g, '');
}

export function isFillerTranscript(text) {
  const compact = compactForFiller(text);
  return Boolean(compact && FILLERS.has(compact));
}

export function classifyInterviewQuestion(text) {
  const normalized = normalizedText(text);
  const compact = compactForFiller(text);
  if (!compact) {
    return { isQuestion: false, score: 0, reason: '空转写' };
  }
  if (FILLERS.has(compact)) {
    return { isQuestion: false, score: 0, reason: '语气词或确认语' };
  }

  let score = 0;
  if (QUESTION_MARK_RE.test(normalized)) score += 5;
  if (QUESTION_PARTICLE_RE.test(normalized)) score += 3;
  if (REQUEST_START_RE.test(normalized)) score += 4;
  if (SHORT_REQUEST_RE.test(normalized)) score += 4;
  if (QUALIFIED_REQUEST_RE.test(normalized)) score += 4;
  if (GIVE_ME_REQUEST_RE.test(normalized)) score += 4;
  if (TOPIC_PROMPT_RE.test(normalized)) score += 4;
  if (CHINESE_QUESTION_RE.test(normalized)) score += 3;
  if (ENGLISH_QUESTION_RE.test(normalized)) score += 4;
  if (ANSWER_START_RE.test(normalized)) score -= 4;

  const isQuestion = score >= 3;
  return {
    isQuestion,
    score,
    reason: isQuestion ? 'detected-question' : 'not-a-question',
  };
}

export function evaluateAutoAnswer(
  text,
  { autoAnswer = true, answerOnlyQuestions = true } = {},
) {
  const gate = answerOnlyQuestions
    ? classifyInterviewQuestion(text)
    : { isQuestion: true, score: 0, reason: 'all-transcripts' };
  return {
    ...gate,
    filtered: Boolean(autoAnswer && !gate.isQuestion),
  };
}

export function normalizeAudioSource(value, fallback = '') {
  if (value === 'loopback' || value === 'system') return 'loopback';
  if (value === 'microphone' || value === 'mic') return 'microphone';
  if (value === 'mixed') return 'mixed';
  return fallback;
}

export function evaluateVoiceChannelGate({
  source = '',
  requestedSource = 'loopback',
  activeSources = [],
  interviewerSource = 'loopback',
  autoAnswer = true,
  capturedAt = 0,
  interviewerSwitchedAt = 0,
  interviewerChanged = false,
  latestAnsweredCapturedAt = 0,
  conversationClearedAt = 0,
  conversationCleared = false,
  captureMode = 'channel',
  inInterviewerWindow = false,
  cooldownUntil = 0,
  now = 0,
} = {}) {
  const channel = normalizeAudioSource(source, '');
  const expectedInterviewer = normalizeAudioSource(interviewerSource, 'loopback');
  const normalizedRequested = normalizeAudioSource(requestedSource, 'loopback');
  const normalizedActive = Array.isArray(activeSources)
    ? activeSources.map((item) => normalizeAudioSource(item, '')).filter(Boolean)
    : [];
  const dualGateActive =
    (channel === 'loopback' || channel === 'microphone') &&
    (normalizedActive.length > 1 || normalizedRequested === 'mixed');

  if (!autoAnswer) {
    return { allowed: false, filtered: false, reason: 'auto-answer-off', source: channel };
  }
  if (
    conversationCleared ||
    (capturedAt > 0 && conversationClearedAt > 0 && capturedAt < conversationClearedAt)
  ) {
    return { allowed: false, filtered: true, reason: 'stale-cleared', source: channel };
  }
  if (captureMode === 'single-manual') {
    if (!inInterviewerWindow) {
      return { allowed: false, filtered: true, reason: 'interviewer-window-closed', source: channel };
    }
    if (cooldownUntil > 0 && Number(now) < Number(cooldownUntil)) {
      return { allowed: false, filtered: true, reason: 'answer-cooldown', source: channel };
    }
  } else if (dualGateActive && channel !== expectedInterviewer) {
    return { allowed: false, filtered: true, reason: 'non-interviewer-source', source: channel };
  } else if (
    interviewerChanged ||
    (capturedAt > 0 && interviewerSwitchedAt > 0 && capturedAt < interviewerSwitchedAt)
  ) {
    return { allowed: false, filtered: true, reason: 'interviewer-switched', source: channel };
  }
  if (capturedAt > 0 && latestAnsweredCapturedAt > 0 && capturedAt < latestAnsweredCapturedAt) {
    return { allowed: false, filtered: true, reason: 'superseded-by-newer', source: channel };
  }
  return { allowed: true, filtered: false, reason: '', source: channel };
}

export function evaluateVoiceAnswerGate({
  text,
  source = '',
  requestedSource = 'loopback',
  activeSources = [],
  interviewerSource = 'loopback',
  autoAnswer = true,
  answerOnlyQuestions = true,
  capturedAt = 0,
  interviewerSwitchedAt = 0,
  interviewerChanged = false,
  latestAnsweredCapturedAt = 0,
  conversationClearedAt = 0,
  conversationCleared = false,
  answerInProgress = false,
  captureMode = 'channel',
  inInterviewerWindow = false,
  cooldownUntil = 0,
  now = 0,
} = {}) {
  const questionGate = evaluateAutoAnswer(text, { autoAnswer, answerOnlyQuestions });
  const channelGate = evaluateVoiceChannelGate({
    source,
    requestedSource,
    activeSources,
    interviewerSource,
    autoAnswer,
    capturedAt,
    interviewerSwitchedAt,
    interviewerChanged,
    latestAnsweredCapturedAt,
    conversationClearedAt,
    conversationCleared,
    captureMode,
    inInterviewerWindow,
    cooldownUntil,
    now,
  });

  if (!channelGate.allowed) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: channelGate.filtered,
      reason: channelGate.reason,
      source: channelGate.source,
    };
  }

  if (!questionGate.isQuestion) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: true,
      source: channelGate.source,
    };
  }

  if (answerInProgress) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: true,
      reason: 'answer-in-progress',
      source: channelGate.source,
    };
  }

  return {
    ...questionGate,
    shouldAnswer: true,
    filtered: false,
    source: channelGate.source,
  };
}
