const KNOWN_HALLUCINATIONS = new Set([
  '谢谢观看',
  '谢谢大家观看',
  '谢谢你的观看',
  '感谢观看',
  '感谢大家观看',
  '感谢你的观看',
  '请订阅我们的频道',
  '请点赞订阅',
  '请不吝点赞订阅转发打赏支持明镜与点点栏目',
  '明镜与点点栏目',
  '字幕由amaraorg社区提供',
  '字幕由amaraorg社区提供谢谢',
  '中文字幕由amaraorg社区提供',
  'thanksforwatching',
  'thankyouforwatching',
  'thankyouforwatchingthatsubtitling',
  'subtitlesbyamaraorg',
  'subtitlesbyamaraorgcommunity',
  'subscribetomychannel',
]);

const HALLUCINATION_PATTERNS = [
  /^请不吝(?:点赞|关注).*(?:订阅|转发|打赏|频道|栏目).*$/u,
  /^(?:请|记得)?(?:点赞|订阅|关注|转发|打赏).*(?:频道|栏目|视频|节目).*$/u,
  /^(?:中文字幕|字幕)(?:由|by).*(?:amara|社区|提供).*$/iu,
  /^subtitles?(?: by| provided by).*(?:amara|community).*$/i,
  /^thanks? for watching[.!]?$/i,
  /^thank you for watching[.!]?$/i,
  /(?:明镜|点点)(?:与|和)?(?:点点)?栏目/u,
];

const SPECIAL_ONLY_RE =
  /^\[?(?:blank_audio|silence|music|inaudible|no speech|noise|applause|laughter)\]?$/i;
const PUNCTUATION_ONLY_RE = /^[\p{P}\p{S}\s]+$/u;
const REPEATED_PHRASE_RE = /(.{2,10})\1{3,}/u;

const TRAILING_HALLUCINATIONS = [
  /[，,。.!！?？\s]*(?:谢谢观看|谢谢大家观看|感谢观看|感谢大家观看)[。.!！]?\s*$/u,
  /[，,。.!！?？\s]*(?:请不吝点赞|请订阅|记得订阅|订阅转发打赏).*(?:频道|栏目|节目).*$/u,
  /[，,。.!！?？\s]*(?:字幕由|中文字幕由).*(?:amara|社区).*$/iu,
];

function compactForMatch(text) {
  return text.toLowerCase().replace(/[\s，,。.!！?？:：;；"'“”‘’()（）[\]【】_-]+/g, '');
}

function stripTrailingHallucination(text) {
  let out = text;
  for (const pattern of TRAILING_HALLUCINATIONS) {
    out = out.replace(pattern, '');
  }
  return out.trim();
}

function hasRunawayRepetition(text) {
  const compact = compactForMatch(text);
  if (!compact) return false;
  if (compact.length >= 16 && REPEATED_PHRASE_RE.test(compact)) return true;

  const chars = [...compact];
  if (chars.length >= 18) {
    const counts = new Map();
    for (const char of chars) counts.set(char, (counts.get(char) || 0) + 1);
    const maxCount = Math.max(...counts.values());
    if (maxCount / chars.length > 0.62) return true;
  }

  const tokens = text
    .toLowerCase()
    .split(/[\s，,。.!！?？:：;；]+/u)
    .filter(Boolean);
  if (tokens.length >= 10) {
    const unique = new Set(tokens).size;
    if (unique / tokens.length < 0.3) return true;
  }
  return false;
}

export function cleanAsrText(text) {
  return String(text || '')
    .replace(/\u0000/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[,，。.!！?？:：;；\s]+/u, '')
    .replace(/[,，。.!！?？:：;；\s]+$/u, '')
    .trim();
}

export function isAsrHallucination(text, meta = {}) {
  const cleaned = cleanAsrText(text);
  if (!cleaned) return { hallucination: true, reason: 'empty' };

  const compact = compactForMatch(cleaned);
  if (!compact) return { hallucination: true, reason: 'punctuation-only' };
  if (SPECIAL_ONLY_RE.test(cleaned) || PUNCTUATION_ONLY_RE.test(cleaned)) {
    return { hallucination: true, reason: 'special-token' };
  }
  if (KNOWN_HALLUCINATIONS.has(compact)) {
    return { hallucination: true, reason: 'known-boilerplate' };
  }
  if (HALLUCINATION_PATTERNS.some((pattern) => pattern.test(cleaned))) {
    return { hallucination: true, reason: 'boilerplate-pattern' };
  }
  if (hasRunawayRepetition(cleaned)) {
    return { hallucination: true, reason: 'runaway-repetition' };
  }

  const peak = Number(meta.peak);
  const durationMs = Number(meta.durationMs);
  if (Number.isFinite(peak) && peak > 0 && peak < 0.0025 && durationMs >= 250) {
    return { hallucination: true, reason: 'low-audio-energy' };
  }
  return { hallucination: false, reason: 'speech' };
}

export function evaluateAsrText(text, meta = {}) {
  const cleaned = cleanAsrText(text);
  const initial =
    meta.hallucinationFilter === false
      ? { hallucination: false, reason: 'speech' }
      : isAsrHallucination(cleaned, meta);
  if (initial.hallucination) {
    return { accepted: false, text: '', reason: initial.reason };
  }

  const stripped =
    meta.hallucinationFilter === false ? cleaned : stripTrailingHallucination(cleaned);
  if (!stripped) {
    return { accepted: false, text: '', reason: 'empty' };
  }

  if (meta.hallucinationFilter !== false) {
    const verdict = isAsrHallucination(stripped, meta);
    if (verdict.hallucination) {
      return { accepted: false, text: '', reason: verdict.reason };
    }
  }

  return { accepted: true, text: stripped, reason: 'ok' };
}
