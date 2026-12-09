// 用户级模型预设存储。
//
// 用户数据保护约定：
//   1. 预设存在 userData/model-presets.json，与 config.json 分离，升级 / 重装都不会覆盖；
//   2. 写入一律「临时文件 + 备份 + 原子改名」，中途断电最多丢掉本次修改；
//   3. 文件解析失败时把原文件改名为 model-presets.broken-<时间戳>.json 保留，绝不静默覆盖；
//   4. 明文 API Key 用 safeStorage 加密后存放（enc:v1: 前缀），环境变量里的 Key 永不落盘；
//   5. 写入时保留文件里的未知字段，避免新版写的数据被旧版抹掉。
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import {
  ALIYUN_ENV_KEYS,
  PRESET_CUSTOM_ID,
  PRESET_CUSTOM_NAME,
  PRESET_FIELDS,
  PRESET_SECRET_FIELDS,
  PRESET_SECTIONS,
  RETIRED_ALIYUN_PRESET_ID,
  applyEnvGate,
  describePreset,
  detectEnvCandidates,
  findBuiltinPreset,
  gatedEnvNames,
  isPresetId,
  listBuiltinPresets,
  sanitizePresetValues,
} from '../shared/model-presets.mjs';
import { applyModelPresetValues, getConfig, saveConfig } from './config.mjs';
import { decryptSecret, encryptSecret, isEncryptedSecret } from './secrets.mjs';

const STORE_VERSION = 1;
const MAX_USER_PRESETS = 12;

let cache = null;

export function modelPresetsPath() {
  return path.join(app.getPath('userData'), 'model-presets.json');
}

function emptyStore() {
  return {
    version: STORE_VERSION,
    activeId: PRESET_CUSTOM_ID,
    items: [],
    secrets: {},
    envConsent: {},
  };
}

/** 环境变量授权：{ [presetId]: { [变量名]: 'granted' } }；「暂不」不留任何状态 */
function normalizeEnvConsent(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [presetId, entries] of Object.entries(raw)) {
    if (!isPresetId(presetId) || !entries || typeof entries !== 'object' || Array.isArray(entries)) {
      continue;
    }
    const target = {};
    for (const [name, decision] of Object.entries(entries)) {
      if (!ALIYUN_ENV_KEYS.includes(name) || decision !== 'granted') continue;
      target[name] = 'granted';
    }
    if (Object.keys(target).length) out[presetId] = target;
  }
  return out;
}

function envConsentOf(store, presetId) {
  const entry = store?.envConsent?.[presetId];
  return entry && typeof entry === 'object' ? { ...entry } : {};
}

/** 用户已授权的变量名（可能不是预设原本引用的那个，例如选了 ALI_API_KEY） */
function grantedEnvName(consent) {
  return (
    Object.keys(consent || {}).find(
      (name) => consent[name] === 'granted' && ALIYUN_ENV_KEYS.includes(name),
    ) || ''
  );
}

/** 某个预设的环境变量授权状态（只回传变量名与决定，不回传值） */
function describeEnv(store, target) {
  const consent = envConsentOf(store, target.id);
  const gated = gatedEnvNames(target.values);
  const candidates = detectEnvCandidates();
  const granted = grantedEnvName(consent);
  return {
    gated,
    granted: granted ? [granted] : [],
    candidates,
    consent,
    // 没发现候选变量就不提示；已授权也不再提示（只在切换预设时问一次）
    needsConsent: !granted && candidates.some((name) => gated.includes(name)),
  };
}

/** 只改环境变量引用的 patch：授权了某个变量 → 写成它；否则显式清空 */
function envRefPatch(values, { override = '' } = {}) {
  const preset = sanitizePresetValues(values);
  const chosen = override && ALIYUN_ENV_KEYS.includes(override) ? override : '';
  const patch = {};
  for (const section of PRESET_SECTIONS) {
    const fields = preset[section];
    if (!fields) continue;
    for (const field of PRESET_FIELDS[section]) {
      if (field !== 'apiKeyEnv' && field !== 'embeddingApiKeyEnv') continue;
      const ref = String(fields[field] || '').trim();
      if (!ref || !ALIYUN_ENV_KEYS.includes(ref)) continue;
      patch[section] = { ...(patch[section] || {}), [field]: chosen };
    }
  }
  return Object.keys(patch).length ? patch : null;
}

function normalizeItems(rawItems) {
  if (!Array.isArray(rawItems)) return [];
  const items = [];
  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') continue;
    const id = String(raw.id || '').trim();
    if (!isPresetId(id) || id === RETIRED_ALIYUN_PRESET_ID) continue;
    if (items.some((item) => item.id === id)) continue;
    items.push({
      id,
      name: String(raw.name || id).trim().slice(0, 60) || id,
      values: sanitizePresetValues(raw.values),
    });
  }
  return items;
}

function normalizeSecrets(rawSecrets) {
  const secrets = {};
  if (!rawSecrets || typeof rawSecrets !== 'object') return secrets;
  for (const [presetId, sections] of Object.entries(rawSecrets)) {
    if (!isPresetId(presetId) || !sections || typeof sections !== 'object') continue;
    const entry = {};
    for (const [section, value] of Object.entries(sections)) {
      if (!PRESET_SECRET_FIELDS[section] || typeof value !== 'string' || !value) continue;
      entry[section] = value;
    }
    if (Object.keys(entry).length) secrets[presetId] = entry;
  }
  return secrets;
}

function readStore() {
  const file = modelPresetsPath();
  let stat = null;
  try {
    stat = fs.statSync(file);
  } catch {
    cache = null;
    return { store: emptyStore(), warning: '' };
  }
  if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) {
    return { store: cache.store, warning: cache.warning };
  }
  let warning = '';
  let raw = null;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('不是 JSON 对象');
    }
  } catch (error) {
    // 解析失败：保留原文件内容，另存一份后按空预设继续
    const broken = path.join(path.dirname(file), `model-presets.broken-${Date.now()}.json`);
    let preserved = false;
    try {
      fs.renameSync(file, broken);
      preserved = true;
    } catch {
      try {
        fs.copyFileSync(file, broken);
        preserved = true;
      } catch {
        preserved = false;
      }
    }
    warning = preserved
      ? `模型预设文件无法解析（${error.message}），已另存为 ${path.basename(broken)}；当前按空预设继续。`
      : `模型预设文件无法解析（${error.message}），且无法另存备份；为保护用户数据，本次不会写入预设文件。`;
    const store = emptyStore();
    cache = { mtimeMs: stat.mtimeMs, size: stat.size, store, warning, readOnly: !preserved };
    return { store, warning };
  }

  const store = {
    ...raw,
    version: STORE_VERSION,
    activeId: isPresetId(raw.activeId) ? raw.activeId : PRESET_CUSTOM_ID,
    items: normalizeItems(raw.items),
    secrets: normalizeSecrets(raw.secrets),
    envConsent: normalizeEnvConsent(raw.envConsent),
  };
  cache = { mtimeMs: stat.mtimeMs, size: stat.size, store, warning: '', readOnly: false };
  return { store, warning };
}

function writeStore(store) {
  if (cache?.readOnly) {
    throw new Error('模型预设文件无法解析且无法备份，已拒绝写入以保护用户数据');
  }
  const file = modelPresetsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
  try {
    if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`);
  } catch {
    // 备份失败不阻断写入（临时文件 + 原子改名仍然安全）
  }
  fs.renameSync(tmp, file);
  cache = null;
}

function liveValues() {
  const config = getConfig();
  return sanitizePresetValues({
    llm: {
      baseUrl: config.llm?.baseUrl,
      model: config.llm?.model,
      apiKeyEnv: config.llm?.apiKeyEnv,
    },
    asr: {
      protocol: config.asr?.protocol,
      url: config.asr?.url,
      model: config.asr?.model,
      language: config.asr?.language,
      apiKeyEnv: config.asr?.apiKeyEnv,
    },
    knowledge: {
      embeddingEnabled: config.knowledge?.embeddingEnabled,
      embeddingBaseUrl: config.knowledge?.embeddingBaseUrl,
      embeddingModel: config.knowledge?.embeddingModel,
      embeddingReuseLlmKey: config.knowledge?.embeddingReuseLlmKey,
      embeddingApiKeyEnv: config.knowledge?.embeddingApiKeyEnv,
      ragMode: config.knowledge?.ragMode,
    },
    vision: {
      mode: config.vision?.mode,
      baseUrl: config.vision?.baseUrl,
      model: config.vision?.model,
      reuseLlmKey: config.vision?.reuseLlmKey,
      apiKeyEnv: config.vision?.apiKeyEnv,
    },
  });
}

function envFieldOf(section) {
  return PRESET_SECRET_FIELDS[section] === 'embeddingApiKey' ? 'embeddingApiKeyEnv' : 'apiKeyEnv';
}

/** 当前生效的明文 Key（环境变量提供的不保存） */
function liveSecrets() {
  const config = getConfig();
  const secrets = {};
  for (const [section, field] of Object.entries(PRESET_SECRET_FIELDS)) {
    if (String(config[section]?.[envFieldOf(section)] || '').trim()) continue;
    const value = String(config[section]?.[field] || '').trim();
    if (value) secrets[section] = value;
  }
  return secrets;
}

function encryptSecrets(secrets) {
  const entry = {};
  for (const [section, value] of Object.entries(secrets || {})) {
    const text = String(value || '').trim();
    if (!text || !PRESET_SECRET_FIELDS[section]) continue;
    entry[section] = encryptSecret(text);
  }
  return entry;
}

function decryptSecrets(entry) {
  const secrets = {};
  const warnings = [];
  for (const [section, value] of Object.entries(entry || {})) {
    if (!PRESET_SECRET_FIELDS[section] || typeof value !== 'string' || !value) continue;
    if (!isEncryptedSecret(value)) {
      secrets[section] = value;
      continue;
    }
    try {
      secrets[section] = decryptSecret(value);
    } catch {
      warnings.push(`${section.toUpperCase()} 的 Key 无法解密，已跳过`);
    }
  }
  return { secrets, warnings };
}

function secretFlags(store, presetId) {
  const entry = store.secrets?.[presetId] || {};
  const flags = {};
  for (const section of Object.keys(PRESET_SECRET_FIELDS)) {
    flags[section] = Boolean(entry[section]);
  }
  return flags;
}

function userPresetCount(store) {
  return store.items.filter(
    (item) => item.id !== PRESET_CUSTOM_ID && !findBuiltinPreset(item.id),
  ).length;
}

function upsertItem(store, entry) {
  const index = store.items.findIndex((item) => item.id === entry.id);
  if (index >= 0) store.items[index] = { ...store.items[index], ...entry };
  else store.items.push(entry);
}

function resolvePreset(store, id) {
  const presetId = String(id || '').trim();
  if (presetId === PRESET_CUSTOM_ID) {
    const item = store.items.find((entry) => entry.id === PRESET_CUSTOM_ID);
    const { secrets, warnings } = decryptSecrets(store.secrets?.[PRESET_CUSTOM_ID]);
    return {
      id: PRESET_CUSTOM_ID,
      name: PRESET_CUSTOM_NAME,
      builtin: false,
      values: item?.values || {},
      secrets,
      warnings,
    };
  }
  const builtin = findBuiltinPreset(presetId);
  if (builtin) {
    const { secrets, warnings } = decryptSecrets(store.secrets?.[builtin.id]);
    return {
      id: builtin.id,
      name: builtin.name,
      builtin: true,
      values: sanitizePresetValues(builtin.values),
      secrets,
      warnings,
    };
  }
  const item = store.items.find((entry) => entry.id === presetId);
  if (!item) return null;
  const { secrets, warnings } = decryptSecrets(store.secrets?.[item.id]);
  return { id: item.id, name: item.name, builtin: false, values: item.values, secrets, warnings };
}

export function listModelPresets() {
  const { store, warning } = readStore();
  const config = getConfig();
  const items = [];
  const custom = store.items.find((item) => item.id === PRESET_CUSTOM_ID);
  items.push({
    id: PRESET_CUSTOM_ID,
    name: PRESET_CUSTOM_NAME,
    builtin: false,
    desc: '手动配置，不跟随任何预设',
    values: custom?.values || null,
    summary: custom ? describePreset(custom.values) : '还没有保存过自定义配置',
    hasSecret: secretFlags(store, PRESET_CUSTOM_ID),
    envGated: gatedEnvNames(custom?.values || {}),
    envConsent: envConsentOf(store, PRESET_CUSTOM_ID),
  });
  for (const builtin of listBuiltinPresets()) {
    items.push({
      id: builtin.id,
      name: builtin.name,
      builtin: true,
      desc: builtin.desc,
      values: builtin.values,
      summary: describePreset(builtin.values),
      hasSecret: secretFlags(store, builtin.id),
      envGated: gatedEnvNames(builtin.values),
      envConsent: envConsentOf(store, builtin.id),
    });
  }
  for (const item of store.items) {
    if (item.id === PRESET_CUSTOM_ID || findBuiltinPreset(item.id)) continue;
    items.push({
      id: item.id,
      name: item.name,
      builtin: false,
      desc: '',
      values: item.values,
      summary: describePreset(item.values),
      hasSecret: secretFlags(store, item.id),
      envGated: gatedEnvNames(item.values),
      envConsent: envConsentOf(store, item.id),
    });
  }
  const activeId = String(config.modelPresets?.activeId || PRESET_CUSTOM_ID);
  return {
    activeId: items.some((item) => item.id === activeId) ? activeId : PRESET_CUSTOM_ID,
    items,
    warning,
    path: modelPresetsPath(),
    maxUserPresets: MAX_USER_PRESETS,
    envCandidates: detectEnvCandidates(),
  };
}

/** 把当前配置存成预设：id 为空 / 冲突时新建；id = custom 时更新「自定义」 */
export function saveModelPreset({ id = '', name = '' } = {}) {
  const { store } = readStore();
  const targetId = String(id || '').trim();
  const values = liveValues();
  const secrets = liveSecrets();
  const trimmedName = String(name || '').trim().slice(0, 60);

  if (targetId === PRESET_CUSTOM_ID) {
    upsertItem(store, { id: PRESET_CUSTOM_ID, name: PRESET_CUSTOM_NAME, values });
    store.secrets[PRESET_CUSTOM_ID] = encryptSecrets(secrets);
    writeStore(store);
    return { ok: true, id: PRESET_CUSTOM_ID, name: PRESET_CUSTOM_NAME };
  }
  if (targetId === RETIRED_ALIYUN_PRESET_ID) throw new Error('该内置模型预设已移除');
  if (findBuiltinPreset(targetId)) {
    throw new Error('内置预设不可修改，请另存为新的自定义预设');
  }

  const existing = store.items.find((item) => item.id === targetId);
  if (!existing && userPresetCount(store) >= MAX_USER_PRESETS) {
    throw new Error(`最多只能保存 ${MAX_USER_PRESETS} 套自定义预设`);
  }
  let presetId = targetId;
  if (!isPresetId(presetId) || (!existing && store.items.some((item) => item.id === presetId))) {
    let seq = userPresetCount(store) + 1;
    while (store.items.some((item) => item.id === `preset-${seq}`)) seq += 1;
    presetId = `preset-${seq}`;
  }
  const presetName =
    trimmedName || (existing ? existing.name : `自定义预设 ${userPresetCount(store) + 1}`);
  upsertItem(store, { id: presetId, name: presetName, values });
  store.secrets[presetId] = encryptSecrets(secrets);
  writeStore(store);
  return { ok: true, id: presetId, name: presetName, created: !existing };
}

/**
 * 一键切换：先把当前配置快照进「当前活动预设」，再把目标预设写进配置。失败时回滚预设文件。
 * 当前活动预设是内置预设或已移除的内置预设时不做快照，转存到「自定义」会覆盖用户自己的配置，
 * 属于用户数据丢失；此时改动留在当前配置里，用户可显式「另存为预设」或「更新到当前预设」。
 */
export function applyModelPreset(id) {
  const targetId = String(id || '').trim();
  const { store } = readStore();
  const config = getConfig();
  const previousActiveId = String(config.modelPresets?.activeId || PRESET_CUSTOM_ID);
  const target = resolvePreset(store, targetId);
  if (!target) throw new Error('未找到指定的模型预设');

  const rollback = JSON.stringify(store);
  const skipSnapshot = previousActiveId === RETIRED_ALIYUN_PRESET_ID || Boolean(findBuiltinPreset(previousActiveId));
  const snapshotTarget = skipSnapshot ? '' : previousActiveId;
  if (snapshotTarget) {
    const snapshotName =
      snapshotTarget === PRESET_CUSTOM_ID
        ? PRESET_CUSTOM_NAME
        : store.items.find((item) => item.id === snapshotTarget)?.name || snapshotTarget;
    upsertItem(store, { id: snapshotTarget, name: snapshotName, values: liveValues() });
    store.secrets[snapshotTarget] = encryptSecrets(liveSecrets());
  }
  store.activeId = target.id;
  writeStore(store);

  // 环境变量引用要先得到用户授权：未授权的引用显式清空，Key 不会被悄悄用上；
  // 已授权的（可能是名单里的另一个变量）则统一写成用户选定的那个
  const envChosen = grantedEnvName(envConsentOf(store, target.id));
  const gatedValues = applyEnvGate(target.values, {
    granted: envChosen ? [envChosen] : [],
    override: envChosen,
  });

  try {
    applyModelPresetValues(gatedValues, target.secrets);
    saveConfig({ modelPresets: { activeId: target.id } });
  } catch (error) {
    try {
      writeStore(JSON.parse(rollback));
    } catch {
      // 回滚失败时保留现场，交给上层报错
    }
    throw error;
  }

  return {
    ok: true,
    id: target.id,
    name: target.name,
    builtin: target.builtin,
    snapshotSavedTo: snapshotTarget || null,
    snapshotSkipped: skipSnapshot,
    warnings: target.warnings,
    env: describeEnv(store, target),
  };
}

/**
 * 记录用户对环境变量的决定，并同步当前配置里的引用：
 *   granted = true  → 只把变量名写进配置（Key 运行时从环境变量读，不落盘）；
 *   granted = false → 不留任何状态、引用清空；下次切换到该预设时会再问一次。
 */
export function setModelPresetEnvConsent({ presetId = '', envName = '', granted = false } = {}) {
  const { store } = readStore();
  const target = resolvePreset(store, presetId);
  if (!target) throw new Error('未找到指定的模型预设');
  const gated = gatedEnvNames(target.values);
  if (!gated.length) throw new Error(`预设「${target.name}」没有引用需要授权的环境变量`);
  const wanted = String(envName || '').trim();
  let consent = {};
  if (granted) {
    if (!ALIYUN_ENV_KEYS.includes(wanted)) throw new Error('这个环境变量不在允许授权的名单里');
    if (!detectEnvCandidates({ names: [wanted] }).length) {
      throw new Error(`未找到环境变量 ${wanted}，请先在系统中设置它`);
    }
    consent = { [wanted]: 'granted' };
  }
  const next = { ...(store.envConsent || {}) };
  if (Object.keys(consent).length) next[target.id] = consent;
  else delete next[target.id];
  store.envConsent = next;
  writeStore(store);
  const patch = envRefPatch(target.values, { override: granted ? wanted : '' });
  if (patch) saveConfig(patch);
  return {
    ok: true,
    presetId: target.id,
    envName: wanted,
    granted: Boolean(granted),
    env: describeEnv(store, target),
    presets: listModelPresets(),
  };
}

/** 取消授权：清掉决定并把当前配置里的环境变量引用清空（之后可重新授权） */
export function revokeModelPresetEnv({ presetId = '' } = {}) {
  const { store } = readStore();
  const target = resolvePreset(store, presetId);
  if (!target) throw new Error('未找到指定的模型预设');
  const next = { ...(store.envConsent || {}) };
  delete next[target.id];
  store.envConsent = next;
  writeStore(store);
  const patch = envRefPatch(target.values, {});
  if (patch) saveConfig(patch);
  return {
    ok: true,
    presetId: target.id,
    env: describeEnv(store, target),
    presets: listModelPresets(),
  };
}

export function deleteModelPreset(id) {
  const presetId = String(id || '').trim();
  if (presetId === PRESET_CUSTOM_ID) throw new Error('「自定义」预设不能删除');
  if (findBuiltinPreset(presetId)) throw new Error('内置预设不能删除');
  const { store } = readStore();
  if (!store.items.some((item) => item.id === presetId)) {
    throw new Error('未找到指定的模型预设');
  }
  store.items = store.items.filter((item) => item.id !== presetId);
  delete store.secrets[presetId];
  const config = getConfig();
  if (String(config.modelPresets?.activeId || '') === presetId) {
    store.activeId = PRESET_CUSTOM_ID;
    saveConfig({ modelPresets: { activeId: PRESET_CUSTOM_ID } });
  }
  writeStore(store);
  return { ok: true, id: presetId };
}

export function resolveModelPresetAsr(id) {
  const presetId = String(id || '').trim();
  if (!presetId) return null;
  const { store } = readStore();
  const resolved = resolvePreset(store, presetId);
  if (!resolved?.values?.asr || typeof resolved.values.asr !== 'object') return null;
  const asrValues = resolved.values.asr;
  if (!String(asrValues.url || '').trim()) return null;
  const consent = envConsentOf(store, presetId);
  const { values } = applyEnvConsentToValues({ asr: asrValues }, consent);
  const asr = { ...(values.asr || asrValues) };
  if (resolved.secrets?.asr) asr.apiKey = resolved.secrets.asr;
  return { id: resolved.id, name: resolved.name, asr };
}

export function listModelPresetAsrCandidates() {
  const { items } = listModelPresets();
  const out = [];
  for (const item of items) {
    if (!item?.id || !item?.values?.asr?.url) continue;
    const resolved = resolveModelPresetAsr(item.id);
    if (resolved) out.push(resolved);
  }
  return out;
}

