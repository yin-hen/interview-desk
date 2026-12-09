// 模型预设：纯数据 + 纯函数（不依赖 electron / DOM，selftest 可直接断言）。
//
// 一个预设只描述「四类模型的连接配置」：LLM / ASR / 向量 Embedding / 视觉。
// 行为类设置（回答模式、答案模板、系统提示词、OCR 语言、截图闸门……）不属于预设。
//
// API Key 有两种来源：
//   1. 直接保存的 Key（存在用户预设文件里，用 safeStorage 加密）；
//   2. 环境变量引用（apiKeyEnv，例如 DASHSCOPE_API_KEY）——只有用户在 API Key 输入框里
//      填了变量名、或授权使用引用该变量的预设时才会引用；运行时读入内存，永远不写进任何
//      配置文件。应用不会枚举本机环境变量：只在切换到引用 ALIYUN_ENV_KEYS 的预设时，
//      按这份固定名单判断「存在且非空」，再由用户决定是否授权使用。

export const PRESET_CUSTOM_ID = 'custom';
export const PRESET_CUSTOM_NAME = '自定义';

/**
 * 切换到引用这些变量的预设时，允许探测并询问授权的环境变量名（按优先级）。
 * 只判断「存在且非空」，绝不读取或回传变量值。
 */
export const ALIYUN_ENV_KEYS = ['DASHSCOPE_API_KEY', 'ALI_API_KEY', 'ALIBABA_CLOUD_API_KEY'];

/** API Key 输入框里可识别的已知变量名（只用于输入识别，不会主动探测或弹窗） */
export const KNOWN_ENV_KEYS = ALIYUN_ENV_KEYS;

/** 环境变量名：字母或下划线开头，最多 64 位 */
export const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** 预设 id：字母数字、连字符、下划线 */
export const PRESET_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

// 旧配置可能仍指向此预设，保留 ID 用于识别旧的只读状态。
export const RETIRED_ALIYUN_PRESET_ID = 'aliyun';

export const BUILTIN_PRESETS = [];

/** 各段允许出现在预设里的字段（其余一律丢弃） */
export const PRESET_FIELDS = {
  llm: ['baseUrl', 'model', 'apiKeyEnv'],
  asr: ['protocol', 'url', 'model', 'language', 'apiKeyEnv'],
  knowledge: [
    'embeddingEnabled',
    'embeddingBaseUrl',
    'embeddingModel',
    'embeddingReuseLlmKey',
    'embeddingApiKeyEnv',
    'ragMode',
  ],
  vision: ['mode', 'baseUrl', 'model', 'reuseLlmKey', 'apiKeyEnv'],
};

export const PRESET_SECTIONS = Object.keys(PRESET_FIELDS);

/** 各段保存明文 Key 的字段名 */
export const PRESET_SECRET_FIELDS = {
  llm: 'apiKey',
  asr: 'apiKey',
  vision: 'apiKey',
  knowledge: 'embeddingApiKey',
};

export function isEnvName(value) {
  return typeof value === 'string' && ENV_NAME_PATTERN.test(value);
}

export function isPresetId(value) {
  return typeof value === 'string' && PRESET_ID_PATTERN.test(value);
}

/**
 * 把用户在 API Key 输入框里填的内容解析成环境变量名。
 * 只有「看起来是变量名，且本机确实存在该变量或属于已知变量」时才当成环境变量，
 * 避免把真正的 Key 误判成变量名。返回 '' 表示按普通 Key 处理。
 */
export function parseEnvKeyInput(value, env = process.env) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  const candidate = raw.replace(/^(?:env:|\$)/i, '').trim();
  if (!isEnvName(candidate)) return '';
  if (Object.prototype.hasOwnProperty.call(env || {}, candidate)) return candidate;
  if (KNOWN_ENV_KEYS.includes(candidate)) return candidate;
  return '';
}

/**
 * 环境变量引用的状态：
 *   none    未配置引用
 *   missing 配置了引用，但本机没有这个环境变量
 *   active  变量存在（运行时读入内存，不落盘）
 */
export function envKeyState({ name = '', env = process.env } = {}) {
  const envName = String(name || '').trim();
  if (!isEnvName(envName)) return 'none';
  return String((env || {})[envName] || '').trim() ? 'active' : 'missing';
}

function trimText(value, max = 400) {
  return typeof value === 'string' ? value.trim().slice(0, max) : undefined;
}

/** 规范化一份预设值：只保留白名单字段，类型不对的丢弃。 */
export function sanitizePresetValues(values) {
  const out = {};
  if (!values || typeof values !== 'object') return out;
  for (const section of PRESET_SECTIONS) {
    const source = values[section];
    if (!source || typeof source !== 'object') continue;
    const target = {};
    for (const field of PRESET_FIELDS[section]) {
      const value = source[field];
      if (typeof value === 'boolean') {
        target[field] = value;
        continue;
      }
      const text = trimText(value);
      if (text === undefined) continue;
      if (field === 'apiKeyEnv' || field === 'embeddingApiKeyEnv') {
        if (text && !isEnvName(text)) continue;
        target[field] = text;
        continue;
      }
      if (field === 'protocol' && !['auto', 'whisper-http', 'dashscope-realtime'].includes(text)) {
        continue;
      }
      if (field === 'ragMode' && !['lexical', 'hybrid'].includes(text)) continue;
      if (field === 'mode' && !['vision', 'ocr'].includes(text)) continue;
      target[field] = text;
    }
    if (Object.keys(target).length) out[section] = target;
  }
  return out;
}

/** 给 UI 的一句话摘要 */
export function describePreset(values) {
  const v = values || {};
  const parts = [];
  if (v.llm?.model) parts.push(`LLM ${v.llm.model}`);
  if (v.asr?.model) parts.push(`ASR ${v.asr.model}`);
  if (v.vision?.mode === 'vision' && v.vision?.model) parts.push(`视觉 ${v.vision.model}`);
  else if (v.vision?.mode === 'ocr') parts.push('视觉 本地 OCR');
  parts.push(v.knowledge?.embeddingEnabled === false ? '向量 关闭（仅 BM25）' : `向量 ${v.knowledge?.embeddingModel || '未指定'}`);
  return parts.join(' · ');
}

export function listBuiltinPresets() {
  return BUILTIN_PRESETS.map((preset) => ({
    id: preset.id,
    name: preset.name,
    builtin: true,
    desc: preset.desc || '',
    values: sanitizePresetValues(preset.values),
  }));
}

export function findBuiltinPreset(id) {
  return BUILTIN_PRESETS.find((preset) => preset.id === String(id || '')) || null;
}

/** 本机存在且非空的候选变量名（只回传名字，不回传值） */
export function detectEnvCandidates({ names = ALIYUN_ENV_KEYS, env = process.env } = {}) {
  const list = Array.isArray(names) ? names : ALIYUN_ENV_KEYS;
  const source = env && typeof env === 'object' ? env : {};
  return list.filter((name) => isEnvName(name) && String(source[name] || '').trim());
}

/** 预设值里引用到、且必须先授权才能使用的环境变量名 */
export function gatedEnvNames(values, names = ALIYUN_ENV_KEYS) {
  const preset = sanitizePresetValues(values);
  const found = [];
  for (const section of PRESET_SECTIONS) {
    const fields = preset[section];
    if (!fields) continue;
    for (const field of PRESET_FIELDS[section]) {
      if (field !== 'apiKeyEnv' && field !== 'embeddingApiKeyEnv') continue;
      const name = String(fields[field] || '').trim();
      if (name && names.includes(name) && !found.includes(name)) found.push(name);
    }
  }
  return found;
}

/**
 * 处理预设里的环境变量引用：
 *   override  用户明确选定的变量名（例如授权了 ALI_API_KEY）→ 所有受闸门控制的引用都改成它；
 *   granted   已授权的变量名集合；未授权的引用显式置空
 *             （不能只删字段：patch 省略 apiKeyEnv 会保留旧引用，Key 会被悄悄用上）。
 */
export function applyEnvGate(values, { granted = [], override = '', names = ALIYUN_ENV_KEYS } = {}) {
  const preset = sanitizePresetValues(values);
  const allow = new Set(Array.isArray(granted) ? granted : []);
  const chosen = isEnvName(override) && names.includes(override) ? override : '';
  for (const section of PRESET_SECTIONS) {
    const fields = preset[section];
    if (!fields) continue;
    for (const field of PRESET_FIELDS[section]) {
      if (field !== 'apiKeyEnv' && field !== 'embeddingApiKeyEnv') continue;
      const name = String(fields[field] || '').trim();
      if (!name || !names.includes(name)) continue;
      if (chosen) fields[field] = chosen;
      else if (!allow.has(name)) fields[field] = '';
    }
  }
  return preset;
}
