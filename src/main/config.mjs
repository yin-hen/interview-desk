import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { DEFAULT_CONFIG, mergeConfig } from '../shared/defaults.mjs';
import {
  PRESET_CUSTOM_ID,
  PRESET_SECRET_FIELDS,
  RETIRED_ALIYUN_PRESET_ID,
  envKeyState,
  isEnvName,
  isPresetId,
  parseEnvKeyInput,
  sanitizePresetValues,
} from '../shared/model-presets.mjs';
import { normalizeAnswerMode } from '../shared/answer-modes.mjs';
import {
  assertCredentialOrigin,
  endpointOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import {
  decryptSecret,
  encryptSecret,
  isEncryptedSecret,
  isSecretStorageAvailable,
} from './secrets.mjs';

// 旧版出厂默认模型：只用于把「从未改动过」的配置迁移到新的默认值
const LEGACY_DEFAULT_LLM_MODEL = 'gpt-4o-mini';
const LEGACY_DEFAULT_LLM_BASE_URL = 'https://api.openai.com/v1';

const SECRET_SERVICES = [
  {
    name: 'llm',
    key: 'apiKey',
    originKey: 'apiKeyOrigin',
    envKey: 'apiKeyEnv',
    endpointKey: 'baseUrl',
    hasKey: 'hasApiKey',
    actionKey: 'apiKeyAction',
  },
  {
    name: 'asr',
    key: 'apiKey',
    originKey: 'apiKeyOrigin',
    envKey: 'apiKeyEnv',
    endpointKey: 'url',
    hasKey: 'hasApiKey',
    actionKey: 'apiKeyAction',
  },
  {
    name: 'vision',
    key: 'apiKey',
    originKey: 'apiKeyOrigin',
    envKey: 'apiKeyEnv',
    endpointKey: 'baseUrl',
    hasKey: 'hasApiKey',
    actionKey: 'apiKeyAction',
  },
  {
    name: 'knowledge',
    key: 'embeddingApiKey',
    originKey: 'embeddingApiKeyOrigin',
    envKey: 'embeddingApiKeyEnv',
    endpointKey: 'embeddingBaseUrl',
    hasKey: 'hasEmbeddingApiKey',
    actionKey: 'embeddingApiKeyAction',
  },
];

const NUMBER_LIMITS = {
  'llm.temperature': [0, 2],
  'llm.dedupWindowMs': [0, 120000],
  'llm.dedupSimilarity': [0.5, 1],
  'llm.maxContextChars': [500, 100000],
  'knowledge.qaMinSimilarity': [0.4, 1],
  'knowledge.ragTopK': [1, 8],
  'knowledge.ragMinScore': [0, 1],
  'knowledge.ragMaxChars': [300, 4000],
  'knowledge.embeddingTimeoutMs': [150, 10000],
  'audio.partialIntervalMs': [400, 3000],
  'audio.partialMinSeconds': [0.3, 10],
  'audio.partialWindowSeconds': [1, 30],
  'audio.vadThreshold': [0.001, 0.2],
  'audio.speechOnsetBlocks': [1, 10],
  'audio.silenceMs': [200, 10000],
  'audio.minSegmentSeconds': [0.2, 10],
  'audio.maxSegmentSeconds': [2, 60],
  'audio.maxQueueSize': [1, 16],
  'audio.answerCooldownMs': [0, 60000],
  'audio.manualAutoExitMs': [0, 600000],
  'asr.requestTimeoutMs': [1000, 120000],
  'asr.partialTimeoutMs': [500, 30000],
  'asr.mergeWindowMs': [0, 3000],
  'asr.mergeImmediateChars': [1, 30],
  'asr.maxSegmentAgeMs': [200, 120000],
  'asr.maxResultAgeMs': [200, 180000],
  'vision.maxImageWidth': [320, 4096],
  'history.maxEntries': [1, 1000],
  'recording.keepSessions': [1, 50],
  'recording.retentionDays': [0, 3650],
  'network.requestTimeoutMs': [1000, 300000],
  'network.maxResponseBytes': [65536, 67108864],
  'storage.screenshotRetentionDays': [0, 3650],
  'storage.maxScreenshots': [1, 10000],
  'storage.logRetentionDays': [0, 3650],
  'window.opacity': [0.3, 1],
  'window.answerFontSize': [12, 22],
};

let cached = null;
let cachedBeforeAppReady = false;
let secretStorageWarning = '';
const secretLoadFailures = new Set();

function isAppReadyForSecrets() {
  try {
    return typeof app?.isReady === 'function' ? app.isReady() : true;
  } catch {
    return true;
  }
}

export function configPath() {
  return path.join(app.getPath('userData'), 'config.json');
}

export function getConfig() {
  if (!cached || (cachedBeforeAppReady && isAppReadyForSecrets())) {
    cached = readConfig();
  }
  return cached;
}

function sectionEndpoint(config, service) {
  if (service.name === 'vision') {
    return String(config?.vision?.baseUrl || config?.llm?.baseUrl || '').trim();
  }
  return String(config?.[service.name]?.[service.endpointKey] || '').trim();
}

function sectionOrigin(config, service) {
  const endpoint = sectionEndpoint(config, service);
  if (!endpoint) return '';
  try {
    return endpointOrigin(endpoint);
  } catch {
    return '';
  }
}

const SERVICE_LABELS = {
  llm: 'LLM',
  asr: 'ASR',
  vision: '视觉模型',
  knowledge: '向量服务',
};

/**
 * 环境变量引用的状态（none / missing / pending / active）。
 * 只有 active 才会把环境变量里的 Key 读进内存。
 */
function envKeyInfo(config, service) {
  const rawName = String(config?.[service.name]?.[service.envKey] || '').trim();
  const state = envKeyState({ name: rawName, env: process.env });
  const name = state === 'none' ? '' : rawName;
  const value = state === 'active' ? String(process.env[name] || '').trim() : '';
  return { name, state, value };
}

/**
 * 配置了环境变量引用的服务，Key 只可能来自环境变量：
 * 已授权且变量存在 → 读入内存；否则为空（不会保留任何旧值）。
 */
function resolveEnvKeys(config) {
  for (const service of SECRET_SERVICES) {
    const section = config?.[service.name];
    if (!section) continue;
    const info = envKeyInfo(config, service);
    if (!info.name) continue;
    section[service.key] = info.value;
    section[service.originKey] = info.value ? sectionOrigin(config, service) : '';
  }
  return config;
}

function readStoredValue(raw, service) {
  const value = raw?.[service.name]?.[service.key];
  if (typeof value !== 'string' || !value) return { value: '', changed: false };
  if (!isEncryptedSecret(value)) {
    return { value, changed: true, legacyPlain: true };
  }
  try {
    return { value: decryptSecret(value), changed: false };
  } catch (error) {
    return { value: '', changed: false, error };
  }
}

function emptyServiceProfile(id = 'profile-1', name = '默认配置档') {
  return {
    id,
    name,
    network: { localOnly: false },
    llm: {
      baseUrl: DEFAULT_CONFIG.llm.baseUrl,
      model: DEFAULT_CONFIG.llm.model,
      temperature: DEFAULT_CONFIG.llm.temperature,
      apiKey: '',
      apiKeyOrigin: '',
    },
    asr: {
      protocol: DEFAULT_CONFIG.asr.protocol,
      url: DEFAULT_CONFIG.asr.url,
      model: DEFAULT_CONFIG.asr.model,
      language: DEFAULT_CONFIG.asr.language,
      prompt: DEFAULT_CONFIG.asr.prompt,
      autoStartLocal: DEFAULT_CONFIG.asr.autoStartLocal,
      autoStopLocal: DEFAULT_CONFIG.asr.autoStopLocal,
      apiKey: '',
      apiKeyOrigin: '',
    },
    vision: {
      mode: DEFAULT_CONFIG.vision.mode,
      baseUrl: '',
      model: '',
      reuseLlmKey: false,
      language: DEFAULT_CONFIG.vision.language,
      apiKey: '',
      apiKeyOrigin: '',
    },
  };
}

function sanitizeCandidatePresets(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length && out.length < 12; i += 1) {
    const item = value[i];
    if (!isPlainObject(item)) continue;
    let id = String(item.id || `preset-${out.length + 1}`)
      .trim()
      .replace(/[^\w-]/g, '-')
      .slice(0, 48);
    if (!id || seen.has(id)) id = `preset-${out.length + 1}`;
    seen.add(id);
    const name = String(item.name || '').trim().slice(0, 60) || `预设 ${out.length + 1}`;
    out.push({
      id,
      name,
      role: String(item.role || '').trim().slice(0, 120),
      resume: String(item.resume || '').slice(0, 8000),
      jobDescription: String(item.jobDescription || '').slice(0, 8000),
      asrPrompt: String(item.asrPrompt || '').slice(0, 4000),
    });
  }
  return out;
}

/**
 * 热词跟随「当前启用的画像预设」：预设里存 asrPrompt，asr.prompt 只是给 ASR 用的生效值。
 * 没有启用任何预设（或老配置里预设还没有 asrPrompt）时保留全局 asr.prompt。
 */
function syncAsrPrompt(config) {
  const activeId = String(config?.candidate?.activePresetId || '');
  const preset = (config?.candidate?.presets || []).find((item) => item?.id === activeId);
  if (!preset || typeof preset.asrPrompt !== 'string') return config;
  if (config.asr) config.asr.prompt = preset.asrPrompt.slice(0, 4000);
  return config;
}

function sanitizeServiceProfileItem(item, index) {
  const base = emptyServiceProfile(
    String(item?.id || `profile-${index + 1}`)
      .trim()
      .replace(/[^\w-]/g, '-')
      .slice(0, 48) || `profile-${index + 1}`,
    String(item?.name || '').trim().slice(0, 60) || `配置档 ${index + 1}`,
  );
  if (!isPlainObject(item)) return base;
  if (isPlainObject(item.network) && typeof item.network.localOnly === 'boolean') {
    base.network.localOnly = item.network.localOnly;
  }
  for (const sectionName of ['llm', 'asr', 'vision']) {
    const src = item[sectionName];
    if (!isPlainObject(src)) continue;
    for (const [field, templateVal] of Object.entries(base[sectionName])) {
      if (field === 'apiKey' || field === 'apiKeyOrigin') {
        if (typeof src[field] === 'string') base[sectionName][field] = src[field].slice(0, 4000);
        continue;
      }
      const sanitized = sanitizeValue(src[field], templateVal, `${sectionName}.${field}`);
      if (sanitized !== undefined) base[sectionName][field] = sanitized;
    }
    if (['keep', 'replace', 'clear'].includes(src.apiKeyAction)) {
      base[sectionName].apiKeyAction = src.apiKeyAction;
    }
  }
  return base;
}

function sanitizeServiceProfiles(value) {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set();
  const out = [];
  for (let i = 0; i < value.length && out.length < 12; i += 1) {
    if (!isPlainObject(value[i])) continue;
    const item = sanitizeServiceProfileItem(value[i], out.length);
    if (seen.has(item.id)) item.id = `profile-${out.length + 1}`;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

function reconcileContainerSecrets(container, rawContainer, { failurePrefix = '', labelPrefix = '' } = {}) {
  let migrated = false;
  let credentialWarning = '';
  for (const service of SECRET_SERVICES) {
    const stored = readStoredValue(rawContainer, service);
    if (!container[service.name]) continue;
    container[service.name][service.key] = stored.value;
    const failureKey = failurePrefix ? `${failurePrefix}:${service.name}` : service.name;
    if (stored.error) {
      secretLoadFailures.add(failureKey);
      continue;
    }
    const origin = sectionOrigin(container, service);
    const savedOrigin = String(container[service.name][service.originKey] || '').trim();
    if (stored.value && origin && !savedOrigin) {
      container[service.name][service.originKey] = origin;
      migrated = true;
    }
    if (stored.value && savedOrigin && origin && savedOrigin !== origin) {
      let compatible = false;
      if (service.name === 'asr') {
        try {
          assertCredentialOrigin({
            apiKey: stored.value,
            apiKeyOrigin: savedOrigin,
            endpoint: sectionEndpoint(container, service),
            allowWebSocket: true,
          });
          compatible = true;
        } catch {
          compatible = false;
        }
      }
      if (!compatible) {
        // Never silently move a stored credential to a different destination.
        // The old key must be re-entered for the new origin.
        container[service.name][service.key] = '';
        container[service.name][service.originKey] = '';
        migrated = true;
        credentialWarning =
          `${labelPrefix}${service.name.toUpperCase()} API Key 的目标地址已改变，旧 Key 已失效，请重新填写`;
      }
    }
    if (!stored.value && container[service.name][service.originKey]) {
      container[service.name][service.originKey] = '';
      migrated = true;
    }
    if (stored.changed) migrated = true;
  }
  return { migrated, credentialWarning };
}

function encryptContainerSecrets(container) {
  for (const service of SECRET_SERVICES) {
    if (!container[service.name]) continue;
    const value = String(container[service.name]?.[service.key] || '');
    container[service.name][service.key] = value ? encryptSecret(value) : '';
    delete container[service.name][service.actionKey];
    delete container[service.name][service.hasKey];
  }
}

function redactContainerSecrets(copy, source) {
  for (const service of SECRET_SERVICES) {
    const section = copy[service.name];
    if (!section) continue;
    section[service.hasKey] = Boolean(String(source?.[service.name]?.[service.key] || '').trim());
    section[service.key] = '';
    section[service.originKey] = source?.[service.name]?.[service.originKey] || '';
  }
}

function readStoredHeaders(raw) {
  const source = raw?.upload?.headers;
  if (!isPlainObject(source)) return { headers: {}, changed: false, failed: false };
  const headers = {};
  let changed = false;
  let failed = false;
  for (const [header, rawValue] of Object.entries(source)) {
    if (header.length > 200 || typeof rawValue !== 'string') continue;
    if (!rawValue) continue;
    if (!isEncryptedSecret(rawValue)) {
      headers[header] = rawValue.slice(0, 2048);
      changed = true;
      continue;
    }
    try {
      headers[header] = decryptSecret(rawValue).slice(0, 2048);
    } catch {
      failed = true;
    }
  }
  return { headers, changed, failed };
}

function readConfig() {
  const readyAtRead = isAppReadyForSecrets();
  secretLoadFailures.clear();
  secretStorageWarning = '';
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
  } catch {
    secretStorageWarning = '';
    cachedBeforeAppReady = !readyAtRead;
    return structuredClone(DEFAULT_CONFIG);
  }

  const next = syncAsrPrompt(mergeConfig(DEFAULT_CONFIG, sanitizePatch(raw)));
  const rawProfiles = Array.isArray(raw?.serviceProfiles?.items) ? raw.serviceProfiles.items : [];
  let migrated = false;
  let credentialWarning = '';

  const topSecret = reconcileContainerSecrets(next, raw);
  resolveEnvKeys(next);
  // 出厂默认模型迁移：没填 Key、也没改过接口地址时，把旧默认模型换成新的默认值
  if (
    next.llm?.model === LEGACY_DEFAULT_LLM_MODEL &&
    next.llm?.baseUrl === LEGACY_DEFAULT_LLM_BASE_URL &&
    !String(next.llm?.apiKey || '').trim() &&
    !String(next.llm?.apiKeyEnv || '').trim()
  ) {
    next.llm.model = DEFAULT_CONFIG.llm.model;
    migrated = true;
  }
  // 出厂默认接口地址迁移：没填 Key、也没指定环境变量时，把旧默认地址换成本机默认地址
  if (
    next.llm?.baseUrl === LEGACY_DEFAULT_LLM_BASE_URL &&
    !String(next.llm?.apiKey || '').trim() &&
    !String(next.llm?.apiKeyEnv || '').trim()
  ) {
    next.llm.baseUrl = DEFAULT_CONFIG.llm.baseUrl;
    migrated = true;
  }
  // 旧「录音总开关」迁移：没开录音的配置升级后仍然不录音（主页开关置为关），
  // 之后是否录音只看 recording.keepEnabled；audio 归一化为 true，避免下次启动重复迁移
  if (raw?.recording && raw.recording.audio !== true) {
    next.recording.keepEnabled = false;
    next.recording.audio = true;
    migrated = true;
  }
  if (topSecret.migrated) migrated = true;
  if (topSecret.credentialWarning) credentialWarning = topSecret.credentialWarning;

  for (const profile of next.serviceProfiles?.items || []) {
    const rawProfile = rawProfiles.find((item) => item?.id === profile.id) || {};
    const profileSecret = reconcileContainerSecrets(profile, rawProfile, {
      failurePrefix: `profile:${profile.id}`,
      labelPrefix: `配置档「${profile.name}」的 `,
    });
    if (profileSecret.migrated) migrated = true;
    if (profileSecret.credentialWarning && !credentialWarning) {
      credentialWarning = profileSecret.credentialWarning;
    }
  }

  const storedHeaders = readStoredHeaders(raw);
  next.upload.headers = storedHeaders.headers;
  if (storedHeaders.failed) {
    secretLoadFailures.add('upload');
  } else if (storedHeaders.changed) {
    migrated = true;
  }

  cached = next;
  cachedBeforeAppReady = !readyAtRead;
  if (secretLoadFailures.size) {
    const labels = [...secretLoadFailures]
      .map((name) => {
        if (name.startsWith('profile:')) {
          const [, id, svc] = name.split(':');
          return `${id}.${svc.toUpperCase()}`;
        }
        return name.toUpperCase();
      })
      .join('、');
    secretStorageWarning =
      `无法解密 ${labels} 凭据；为防止覆盖原凭据，配置文件未写回。` +
      '请在设置中重新填写或清除对应 Key。';
  }
  if (migrated && !secretLoadFailures.size) {
    try {
      writeConfig(next);
      secretStorageWarning = credentialWarning;
    } catch (error) {
      secretStorageWarning = error.message;
      // Keep the in-memory value usable, but never write a new plaintext
      // secret when the OS-backed encryption store is unavailable.
    }
  }
  return next;
}

function serializeConfig(config) {
  const disk = structuredClone(config);
  encryptContainerSecrets(disk);
  for (const service of SECRET_SERVICES) {
    const section = disk[service.name];
    if (!section) continue;
    const info = envKeyInfo(config, service);
    if (!info.name) continue;
    // 环境变量里的 Key 绝不落盘：磁盘上只保留变量名
    section[service.key] = '';
    section[service.originKey] = '';
  }
  for (const profile of disk.serviceProfiles?.items || []) {
    encryptContainerSecrets(profile);
  }
  if (isPlainObject(disk.upload?.headers)) {
    const encryptedHeaders = {};
    for (const [header, headerValue] of Object.entries(disk.upload.headers)) {
      const value = String(headerValue || '');
      if (value) encryptedHeaders[header] = encryptSecret(value);
    }
    disk.upload.headers = encryptedHeaders;
  }
  delete disk.upload?.hasHeaders;
  return disk;
}

function writeConfig(config) {
  const file = configPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(serializeConfig(config), null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function stripDerivedFields(patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const clean = structuredClone(patch);
  for (const service of SECRET_SERVICES) {
    if (clean[service.name] && typeof clean[service.name] === 'object') {
      delete clean[service.name][service.hasKey];
    }
  }
  if (Array.isArray(clean.serviceProfiles?.items)) {
    for (const profile of clean.serviceProfiles.items) {
      if (!isPlainObject(profile)) continue;
      for (const service of SECRET_SERVICES) {
        if (profile[service.name] && typeof profile[service.name] === 'object') {
          delete profile[service.name][service.hasKey];
        }
      }
    }
  }
  if (clean.upload && typeof clean.upload === 'object') delete clean.upload.hasHeaders;
  return clean;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeValue(value, template, key = '') {
  if (Array.isArray(template)) {
    if (!Array.isArray(value)) return undefined;
    if (key === 'candidate.presets') {
      return sanitizeCandidatePresets(value);
    }
    if (key === 'serviceProfiles.items') {
      return sanitizeServiceProfiles(value);
    }
    if (key === 'capture.regions') {
      return value
        .filter(isPlainObject)
        .slice(0, 16)
        .map((item) => ({
          displayId: String(item.displayId || '').slice(0, 80),
          x: Number(item.x) || 0,
          y: Number(item.y) || 0,
          width: Number(item.width) || 0,
          height: Number(item.height) || 0,
        }));
    }
    return undefined;
  }
  if (isPlainObject(template)) {
    if (!isPlainObject(value)) return undefined;
    const out = {};
    if (key === 'window.bounds') {
      for (const boundKey of ['x', 'y', 'width', 'height']) {
        const number = Number(value[boundKey]);
        if (Number.isFinite(number)) out[boundKey] = number;
      }
      return out;
    }
    if (key === 'upload.headers') {
      for (const [header, headerValue] of Object.entries(value)) {
        if (header.length > 200 || typeof headerValue !== 'string') continue;
        out[header] = headerValue.slice(0, 2048);
      }
      return out;
    }
    for (const [childKey, childValue] of Object.entries(value)) {
      if (!Object.hasOwn(template, childKey)) continue;
      const sanitized = sanitizeValue(childValue, template[childKey], `${key}.${childKey}`);
      if (sanitized !== undefined) out[childKey] = sanitized;
    }
    return out;
  }
  if (typeof template === 'number') {
    const number = Number(value);
    if (!Number.isFinite(number)) return undefined;
    const limits = NUMBER_LIMITS[key];
    const clamped = limits ? Math.min(limits[1], Math.max(limits[0], number)) : number;
    if (
      key === 'knowledge.ragTopK' ||
      key === 'knowledge.ragMaxChars' ||
      key === 'knowledge.embeddingTimeoutMs'
    ) {
      return Math.round(clamped);
    }
    return clamped;
  }
  if (typeof template === 'boolean') {
    return typeof value === 'boolean' ? value : undefined;
  }
  if (typeof template === 'string') {
    if (typeof value !== 'string') return undefined;
    if (key === 'upload.method') {
      return value.toUpperCase() === 'POST' ? 'POST' : 'PUT';
    }
    if (key === 'asr.protocol') {
      return [
        'auto',
        'whisper-http',
        'dashscope-realtime',
        'openai-realtime',
        'volcengine-realtime',
        'xfyun-realtime',
      ].includes(value)
        ? value
        : 'auto';
    }
    if (key === 'audio.source') {
      return ['loopback', 'microphone', 'mixed'].includes(value) ? value : 'loopback';
    }
    if (key === 'audio.interviewerSource') {
      return value === 'microphone' ? 'microphone' : 'loopback';
    }
    if (key === 'audio.captureMode') {
      return value === 'single-manual' ? 'single-manual' : 'channel';
    }
    if (key === 'audio.triggerMode') {
      return value === 'hold' ? 'hold' : 'toggle';
    }
    if (key === 'llm.answerMode') {
      return normalizeAnswerMode(value);
    }
    if (key === 'knowledge.ragMode') {
      return value === 'lexical' ? 'lexical' : 'hybrid';
    }
    if (key === 'modelPresets.activeId') {
      return isPresetId(value) ? value : PRESET_CUSTOM_ID;
    }
    if (key.endsWith('apiKeyEnv')) {
      const name = value.trim();
      return isEnvName(name) ? name : '';
    }
    const max = key === 'llm.systemPrompt' || key === 'vision.systemPrompt' ? 20000 : 4000;
    return value.slice(0, max);
  }
  return undefined;
}

function sanitizePatch(patch) {
  if (!isPlainObject(patch)) return {};
  const out = {};
  for (const [section, value] of Object.entries(patch)) {
    if (!Object.hasOwn(DEFAULT_CONFIG, section)) continue;
    if (section === 'shortcuts') {
      if (!isPlainObject(value)) continue;
      const shortcuts = {};
      for (const key of Object.keys(DEFAULT_CONFIG.shortcuts)) {
        if (typeof value[key] === 'string') shortcuts[key] = value[key].slice(0, 120);
      }
      out.shortcuts = shortcuts;
      continue;
    }
    if (!isPlainObject(value) || !isPlainObject(DEFAULT_CONFIG[section])) continue;
    const allowed = {};
    for (const [field, fieldValue] of Object.entries(value)) {
      if (field === 'apiKeyAction' || field === 'embeddingApiKeyAction') {
        if (['keep', 'replace', 'clear'].includes(fieldValue)) allowed[field] = fieldValue;
        continue;
      }
      if (!Object.hasOwn(DEFAULT_CONFIG[section], field)) continue;
      const sanitized = sanitizeValue(
        fieldValue,
        DEFAULT_CONFIG[section][field],
        `${section}.${field}`,
      );
      if (sanitized !== undefined) allowed[field] = sanitized;
    }
    if (Object.keys(allowed).length) out[section] = allowed;
  }
  return out;
}

function applySecretActions(current, next, actions, cleanPatch) {
  for (const service of SECRET_SERVICES) {
    if (!next[service.name]) continue;
    const label = SERVICE_LABELS[service.name] || service.name;
    const oldValue = String(current[service.name]?.[service.key] || '');
    const oldOrigin = current[service.name]?.[service.originKey] || '';
    const action = actions[service.name] || '';
    const patchSection = cleanPatch?.[service.name];
    const hasKeyField =
      Boolean(patchSection) && Object.prototype.hasOwnProperty.call(patchSection, service.key);
    const supplied = hasKeyField && String(patchSection[service.key] || '').trim();
    const hasEnvField =
      Boolean(patchSection) && Object.prototype.hasOwnProperty.call(patchSection, service.envKey);
    let envName = hasEnvField
      ? String(patchSection[service.envKey] || '').trim()
      : String(current[service.name]?.[service.envKey] || '').trim();
    if (envName && !isEnvName(envName)) {
      throw new Error(`${label} 的环境变量名不合法：${envName}`);
    }
    const nextOrigin = sectionOrigin(next, service);

    let value = oldValue;
    if (action === 'clear') {
      value = '';
      envName = '';
    } else if (supplied) {
      const typedEnv = parseEnvKeyInput(supplied);
      if (typedEnv) {
        // 在 Key 输入框里填了环境变量名：只记录引用，Key 本身不落盘
        if (!String(process.env[typedEnv] || '').trim()) {
          throw new Error(
            `未找到环境变量 ${typedEnv}，请先在系统中设置它，或直接填写 API Key`,
          );
        }
        envName = typedEnv;
        value = '';
      } else {
        value = String(supplied).trim();
        envName = '';
      }
    } else if (hasEnvField && !envName) {
      // 取消环境变量引用：环境变量里的 Key 不再使用，也不会落盘
      value = '';
    } else if (oldValue && oldOrigin && nextOrigin && oldOrigin !== nextOrigin) {
      let compatible = false;
      if (service.name === 'asr') {
        try {
          assertCredentialOrigin({
            apiKey: oldValue,
            apiKeyOrigin: oldOrigin,
            endpoint: sectionEndpoint(next, service),
            allowWebSocket: true,
          });
          compatible = true;
        } catch {
          compatible = false;
        }
      }
      if (!compatible) {
        // A credential is bound to its original service origin. Changing the
        // destination must not silently forward an old key to a new service.
        value = '';
      }
    }

    next[service.name][service.key] = value;
    next[service.name][service.originKey] = value ? nextOrigin : '';
    if (
      hasEnvField ||
      envName ||
      Object.prototype.hasOwnProperty.call(next[service.name], service.envKey)
    ) {
      next[service.name][service.envKey] = envName;
    }
    delete next[service.name][service.actionKey];
  }
}

function validateEndpointsFor(container, { requireAll = true, labelPrefix = '' } = {}) {
  const localOnly = container.network?.localOnly === true;
  const checks = [
    ['LLM', container.llm?.baseUrl, requireAll, false],
    ['ASR', container.asr?.url, requireAll, true],
    ['视觉服务', container.vision?.baseUrl, false, false],
    ['向量服务', container.knowledge?.embeddingBaseUrl, false, false],
  ];
  for (const [label, value, required, allowWebSocket] of checks) {
    if (!String(value || '').trim() && !required) continue;
    validateEndpoint(value, { localOnly, allowWebSocket, label: `${labelPrefix}${label}` });
  }
}

function validatePatchEndpoints(next) {
  validateEndpointsFor(next, { requireAll: true });
  const localOnly = next.network?.localOnly === true;
  if (next.upload?.mode === 'http') {
    validateEndpoint(next.upload.url, {
      localOnly,
      label: '上传服务',
      allowEmpty: false,
    });
  }
  for (const profile of next.serviceProfiles?.items || []) {
    validateEndpointsFor(profile, {
      requireAll: true,
      labelPrefix: `配置档「${profile.name}」`,
    });
  }
}

function assertSecretsWritable(unresolved = [...secretLoadFailures]) {
  if (!unresolved.length) return;
  const labels = unresolved
    .map((name) => {
      if (name.startsWith('profile:')) {
        const [, id, svc] = name.split(':');
        return `${id}.${svc.toUpperCase()}`;
      }
      return name.toUpperCase();
    })
    .join('、');
  throw new Error(
    `无法解密 ${labels} API Key，已保留原配置文件；` +
      '请重新填写或清除对应 Key 后再保存其他设置。',
  );
}

export function saveConfig(patch) {
  const current = getConfig();
  const cleanPatch = sanitizePatch(stripDerivedFields(patch));
  const actions = {};
  for (const service of SECRET_SERVICES) {
    const section = patch?.[service.name];
    if (section && typeof section === 'object') {
      if (section[service.actionKey] === 'clear') actions[service.name] = 'clear';
      else if (section[service.key] && String(section[service.key]).trim()) {
        actions[service.name] = 'replace';
      }
    }
  }
  const unresolved = [...secretLoadFailures].filter((name) => {
    if (name === 'upload') {
      return !(patch?.upload && Object.prototype.hasOwnProperty.call(patch.upload, 'headers'));
    }
    if (name.startsWith('profile:')) return true;
    return !['replace', 'clear'].includes(actions[name]);
  });
  assertSecretsWritable(unresolved);
  const next = mergeConfig(current, cleanPatch);
  // 旧版总开关 knowledge.enabled=false 迁移成两个独立开关；同一次 patch 里显式给出的键优先
  if (next.knowledge?.enabled === false) {
    const patchKb = cleanPatch.knowledge || {};
    next.knowledge = {
      ...next.knowledge,
      enabled: true,
      qaEnabled: patchKb.qaEnabled !== undefined ? patchKb.qaEnabled : false,
      ragEnabled: patchKb.ragEnabled !== undefined ? patchKb.ragEnabled : false,
    };
  }
  // 兼容「直接写 asr.prompt」的调用（导入配置、旧脚本）：同时写进当前启用的预设，两边保持一致
  if (
    isPlainObject(cleanPatch?.asr) &&
    Object.prototype.hasOwnProperty.call(cleanPatch.asr, 'prompt')
  ) {
    const activeId = String(next.candidate?.activePresetId || '');
    const preset = (next.candidate?.presets || []).find((item) => item?.id === activeId);
    if (preset) preset.asrPrompt = String(cleanPatch.asr.prompt || '').slice(0, 4000);
  }
  syncAsrPrompt(next);
  if (
    patch?.upload &&
    Object.prototype.hasOwnProperty.call(patch.upload, 'headers') &&
    isPlainObject(cleanPatch.upload?.headers)
  ) {
    next.upload.headers = { ...cleanPatch.upload.headers };
  }
  applySecretActions(current, next, actions, cleanPatch);
  for (const profile of next.serviceProfiles?.items || []) {
    const prevProfile = (current.serviceProfiles?.items || []).find((item) => item.id === profile.id) || profile;
    const rawProfilePatch = (cleanPatch.serviceProfiles?.items || []).find((item) => item.id === profile.id) || {};
    const profileActions = {};
    for (const service of SECRET_SERVICES) {
      const sec = rawProfilePatch?.[service.name];
      if (sec && typeof sec === 'object') {
        if (sec[service.actionKey] === 'clear') profileActions[service.name] = 'clear';
        else if (sec[service.key] && String(sec[service.key]).trim()) {
          profileActions[service.name] = 'replace';
        }
      }
    }
    applySecretActions(prevProfile, profile, profileActions, rawProfilePatch);
  }
  if (
    next.candidate?.activePresetId &&
    !(next.candidate.presets || []).some((item) => item.id === next.candidate.activePresetId)
  ) {
    next.candidate.activePresetId = '';
  }
  if (
    next.serviceProfiles?.activeProfileId &&
    !(next.serviceProfiles.items || []).some((item) => item.id === next.serviceProfiles.activeProfileId)
  ) {
    next.serviceProfiles.activeProfileId = '';
  }
  resolveEnvKeys(next);
  validatePatchEndpoints(next);
  writeConfig(next);
  cached = next;
  cachedBeforeAppReady = !isAppReadyForSecrets();
  secretLoadFailures.clear();
  secretStorageWarning = '';
  return next;
}

/**
 * 把一份模型预设写进当前配置（只覆盖四类模型的连接字段）。
 * secrets = { llm, asr, vision, knowledge }，值为明文 Key；省略的段保留原 Key（受来源绑定约束）。
 */
export function applyModelPresetValues(values, secrets = {}) {
  const preset = sanitizePresetValues(values);
  const patch = {};
  for (const [section, fields] of Object.entries(preset)) patch[section] = { ...fields };
  for (const [section, field] of Object.entries(PRESET_SECRET_FIELDS)) {
    const value = String(secrets?.[section] || '').trim();
    if (!value || !patch[section]) continue;
    patch[section][field] = value;
    patch[section][field === 'embeddingApiKey' ? 'embeddingApiKeyAction' : 'apiKeyAction'] = 'replace';
  }
  return saveConfig(patch);
}

export function saveServiceProfile({ id = '', name = '', fromCurrent = true } = {}) {
  const current = getConfig();
  assertSecretsWritable([...secretLoadFailures]);
  const next = structuredClone(current);
  const items = Array.isArray(next.serviceProfiles?.items) ? [...next.serviceProfiles.items] : [];
  const trimmedName = String(name || '').trim().slice(0, 60);
  const existingIndex = id ? items.findIndex((item) => item.id === String(id)) : -1;

  if (existingIndex === -1 && items.length >= 12) {
    throw new Error('最多只能保存 12 套服务配置档');
  }

  let profileId =
    existingIndex >= 0
      ? items[existingIndex].id
      : String(id || '')
          .trim()
          .replace(/[^\w-]/g, '-')
          .slice(0, 48);
  if (!profileId || (existingIndex === -1 && items.some((item) => item.id === profileId))) {
    let seq = items.length + 1;
    while (items.some((item) => item.id === `profile-${seq}`)) seq += 1;
    profileId = `profile-${seq}`;
  }

  const profileName =
    trimmedName ||
    (existingIndex >= 0 ? items[existingIndex].name : `配置档 ${items.length + 1}`);
  const source = fromCurrent ? current : items[existingIndex] || current;
  const savedProfile = {
    id: profileId,
    name: profileName,
    network: { localOnly: Boolean(source.network?.localOnly) },
    llm: {
      baseUrl: String(source.llm?.baseUrl || '').trim(),
      model: String(source.llm?.model || '').trim(),
      temperature: Number(source.llm?.temperature ?? 0.4),
      apiKey: String(source.llm?.apiKey || ''),
      apiKeyOrigin: String(source.llm?.apiKeyOrigin || ''),
    },
    asr: {
      protocol: source.asr?.protocol || 'auto',
      url: String(source.asr?.url || '').trim(),
      model: String(source.asr?.model || '').trim(),
      appId: String(source.asr?.appId || '').trim(),
      resourceId: String(source.asr?.resourceId || '').trim(),
      language: String(source.asr?.language || 'zh').trim(),
      prompt: String(source.asr?.prompt || '').slice(0, 4000),
      autoStartLocal: source.asr?.autoStartLocal !== false,
      autoStopLocal: source.asr?.autoStopLocal !== false,
      apiKey: String(source.asr?.apiKey || ''),
      apiKeyOrigin: String(source.asr?.apiKeyOrigin || ''),
    },
    vision: {
      mode: source.vision?.mode === 'vision' ? 'vision' : 'ocr',
      baseUrl: String(source.vision?.baseUrl || '').trim(),
      model: String(source.vision?.model || '').trim(),
      reuseLlmKey: source.vision?.reuseLlmKey === true,
      language: String(source.vision?.language || 'zh-Hans-CN').trim(),
      apiKey: String(source.vision?.apiKey || ''),
      apiKeyOrigin: String(source.vision?.apiKeyOrigin || ''),
    },
  };

  for (const service of SECRET_SERVICES) {
    if (!savedProfile[service.name]) continue;
    const origin = sectionOrigin(savedProfile, service);
    if (!savedProfile[service.name][service.key]) {
      savedProfile[service.name][service.originKey] = '';
    } else if (!savedProfile[service.name][service.originKey]) {
      savedProfile[service.name][service.originKey] = origin;
    }
  }

  if (existingIndex >= 0) items[existingIndex] = savedProfile;
  else items.push(savedProfile);
  next.serviceProfiles = {
    activeProfileId: savedProfile.id,
    items,
  };
  validatePatchEndpoints(next);
  writeConfig(next);
  cached = next;
  return { config: next, profile: redactProfile(savedProfile) };
}

export function applyServiceProfile(id) {
  const current = getConfig();
  const profileId = String(id || '').trim();
  const profile = (current.serviceProfiles?.items || []).find((item) => item.id === profileId);
  if (!profile) {
    throw new Error('未找到指定的服务配置档');
  }
  const unresolved = [...secretLoadFailures].filter(
    (name) => name === 'upload' || name.startsWith(`profile:${profile.id}:`),
  );
  assertSecretsWritable(unresolved);

  const next = structuredClone(current);
  next.network.localOnly = Boolean(profile.network?.localOnly);
  next.llm = {
    ...next.llm,
    baseUrl: profile.llm.baseUrl,
    model: profile.llm.model,
    temperature: profile.llm.temperature,
    apiKey: profile.llm.apiKey || '',
    apiKeyOrigin: profile.llm.apiKey ? profile.llm.apiKeyOrigin || sectionOrigin(profile, SECRET_SERVICES[0]) : '',
  };
  next.asr = {
    ...next.asr,
    protocol: profile.asr.protocol || 'auto',
    url: profile.asr.url,
    model: profile.asr.model,
    appId: profile.asr.appId || '',
    resourceId: profile.asr.resourceId || '',
    language: profile.asr.language,
    prompt: profile.asr.prompt || '',
    autoStartLocal: profile.asr.autoStartLocal !== false,
    autoStopLocal: profile.asr.autoStopLocal !== false,
    apiKey: profile.asr.apiKey || '',
    apiKeyOrigin: profile.asr.apiKey ? profile.asr.apiKeyOrigin || sectionOrigin(profile, SECRET_SERVICES[1]) : '',
  };
  next.vision = {
    ...next.vision,
    mode: profile.vision.mode === 'vision' ? 'vision' : 'ocr',
    baseUrl: profile.vision.baseUrl || '',
    model: profile.vision.model || '',
    reuseLlmKey: profile.vision.reuseLlmKey === true,
    language: profile.vision.language || 'zh-Hans-CN',
    apiKey: profile.vision.apiKey || '',
    apiKeyOrigin: profile.vision.apiKey ? profile.vision.apiKeyOrigin || sectionOrigin(profile, SECRET_SERVICES[2]) : '',
  };
  next.serviceProfiles.activeProfileId = profile.id;
  validatePatchEndpoints(next);
  writeConfig(next);
  cached = next;
  return next;
}

export function deleteServiceProfile(id) {
  const current = getConfig();
  assertSecretsWritable([...secretLoadFailures]);
  const next = structuredClone(current);
  const profileId = String(id || '').trim();
  const items = (next.serviceProfiles?.items || []).filter((item) => item.id !== profileId);
  next.serviceProfiles = {
    activeProfileId: next.serviceProfiles?.activeProfileId === profileId ? '' : (next.serviceProfiles?.activeProfileId || ''),
    items,
  };
  writeConfig(next);
  cached = next;
  return next;
}

function redactProfile(profile) {
  const copy = structuredClone(profile);
  redactContainerSecrets(copy, profile);
  return copy;
}

export function publicConfig(config = getConfig()) {
  const copy = structuredClone(config);
  redactContainerSecrets(copy, config);
  for (const service of SECRET_SERVICES) {
    const section = copy[service.name];
    if (!section) continue;
    const info = envKeyInfo(config, service);
    section[service.envKey] = info.name;
    section.apiKeyEnvState = info.state;
  }
  if (copy.modelPresets) {
    const activeId = String(config.modelPresets.activeId || PRESET_CUSTOM_ID);
    copy.modelPresets = { activeId: activeId === RETIRED_ALIYUN_PRESET_ID ? PRESET_CUSTOM_ID : activeId };
  }
  if (Array.isArray(copy.serviceProfiles?.items)) {
    copy.serviceProfiles.items = copy.serviceProfiles.items.map((profile, index) =>
      redactProfile(config.serviceProfiles.items[index] || profile),
    );
  }
  if (copy.upload) {
    copy.upload.hasHeaders = Boolean(
      config.upload?.headers && Object.keys(config.upload.headers).length,
    );
    copy.upload.headers = {};
  }
  return copy;
}

function scrubCredentialsFromContainer(container, { removeFields = false } = {}) {
  for (const service of SECRET_SERVICES) {
    if (!isPlainObject(container?.[service.name])) continue;
    if (removeFields) {
      delete container[service.name][service.key];
      delete container[service.name][service.originKey];
    } else {
      container[service.name][service.key] = '';
      container[service.name][service.originKey] = '';
    }
    delete container[service.name][service.hasKey];
    delete container[service.name][service.actionKey];
  }
}

export function exportSanitizedConfig(config = getConfig()) {
  const clean = publicConfig(config);
  scrubCredentialsFromContainer(clean);
  for (const profile of clean.serviceProfiles?.items || []) {
    scrubCredentialsFromContainer(profile);
  }
  if (clean.upload) {
    clean.upload.headers = {};
    delete clean.upload.hasHeaders;
  }
  return {
    _meta: {
      exportedAt: new Date().toISOString(),
      redactedSecrets: true,
      note: '已脱敏导出：所有 API Key、来源绑定与上传自定义请求头均已清空，请在新环境中重新填写凭据。',
    },
    ...clean,
  };
}

/**
 * Validates and applies an imported JSON configuration while stripping any
 * untrusted credentials, origins, or custom upload headers. Locally encrypted
 * keys are retained only when the target service origin remains unchanged.
 */
export function importSanitizedConfig(rawInput) {
  let parsed = rawInput;
  if (typeof rawInput === 'string') {
    try {
      parsed = JSON.parse(rawInput);
    } catch (error) {
      throw new Error('配置文件不是有效的 JSON 格式', { cause: error });
    }
  }
  if (!isPlainObject(parsed)) {
    throw new Error('配置文件格式无效：需要 JSON 对象');
  }
  const recognizedSections = Object.keys(DEFAULT_CONFIG).filter((key) =>
    Object.hasOwn(parsed, key),
  );
  if (!recognizedSections.length) {
    throw new Error('配置文件格式无效：未识别到有效配置节');
  }

  const current = getConfig();
  const clean = structuredClone(parsed);
  delete clean._meta;
  scrubCredentialsFromContainer(clean, { removeFields: true });
  for (const profile of clean.serviceProfiles?.items || []) {
    scrubCredentialsFromContainer(profile, { removeFields: true });
  }
  if (isPlainObject(clean.upload)) {
    delete clean.upload.hasHeaders;
    delete clean.upload.headers;
    const nextUploadUrl = typeof clean.upload.url === 'string' ? clean.upload.url.trim() : '';
    const prevUploadUrl = String(current.upload?.url || '').trim();
    const sameUploadOrigin = (() => {
      if (!nextUploadUrl && !prevUploadUrl) return true;
      try {
        return new URL(nextUploadUrl).origin === new URL(prevUploadUrl).origin;
      } catch {
        return false;
      }
    })();
    if (!sameUploadOrigin) {
      clean.upload.headers = {};
    }
  }
  return saveConfig(clean);
}

export function getSecretStorageWarning() {
  return secretStorageWarning;
}

export function isSecretStorageReady() {
  return isSecretStorageAvailable();
}

export function resetConfigCache() {
  cached = null;
  cachedBeforeAppReady = false;
  secretStorageWarning = '';
  secretLoadFailures.clear();
}
