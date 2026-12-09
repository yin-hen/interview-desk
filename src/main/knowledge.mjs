import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { getConfig } from './config.mjs';
import { embedTexts, embeddingEndpoint } from './embeddings.mjs';
import { createLogger } from './logger.mjs';
import { isLoopbackHost } from '../shared/network-policy.mjs';
import { resolveKnowledgeToggles } from '../shared/knowledge-toggles.mjs';
import { parseDocxBufferToMarkdown } from '../shared/docx-parser.mjs';
import {
  matchQaBank,
  mergeQaItems,
  normalizeQaItem,
  parseQaImport,
} from '../shared/qa-bank.mjs';
import {
  buildRagIndex,
  chunkContentHash,
  chunkDocumentText,
  normalizeRagDocument,
  normalizeRagImportContent,
  queryRagIndex,
  RAG_CATEGORY_LABELS,
} from '../shared/local-rag.mjs';

const log = createLogger('knowledge');

const KNOWLEDGE_VERSION = 1;
const VECTOR_STORE_VERSION = 2;
const MAX_RAG_DOCS = 200;

let cachedStore = null;
let cachedIndex = null;
let cachedVectorStore = null;
let syncInFlight = null;

export function knowledgePath() {
  return path.join(app.getPath('userData'), 'knowledge-base.json');
}

export function vectorsPath() {
  return path.join(app.getPath('userData'), 'knowledge-vectors.json');
}

function emptyStore() {
  return {
    version: KNOWLEDGE_VERSION,
    qaItems: [],
    ragDocs: [],
  };
}

function emptyVectorStore() {
  return {
    version: VECTOR_STORE_VERSION,
    vectors: {},
  };
}

function summarizeRagDoc(doc, chunkCount) {
  const clean = String(doc.content || '').replace(/\s+/g, ' ').trim();
  return {
    id: doc.id,
    title: doc.title,
    category: doc.category,
    positionId: doc.positionId || '',
    sourceName: doc.sourceName || doc.title,
    sourcePath: doc.sourcePath || '',
    updatedAt: doc.updatedAt,
    charCount: doc.content.length,
    chunkCount: Number(chunkCount) || 0,
    preview: clean.length > 140 ? `${clean.slice(0, 140)}…` : clean,
  };
}

function rebuildRagIndex(store) {
  cachedIndex = buildRagIndex(store.ragDocs);
  return cachedIndex;
}

function readStore() {
  if (cachedStore) return cachedStore;
  const fallback = emptyStore();
  let next = fallback;
  try {
    const raw = JSON.parse(fs.readFileSync(knowledgePath(), 'utf8'));
    const qaItems = Array.isArray(raw?.qaItems)
      ? raw.qaItems
          .map((item) => normalizeQaItem(item))
          .filter(Boolean)
      : [];
    const ragDocs = Array.isArray(raw?.ragDocs)
      ? raw.ragDocs.map((doc) => normalizeRagDocument(doc)).filter(Boolean).slice(0, MAX_RAG_DOCS)
      : [];
    next = {
      version: KNOWLEDGE_VERSION,
      qaItems,
      ragDocs,
    };
  } catch {
    next = fallback;
  }
  cachedStore = next;
  rebuildRagIndex(cachedStore);
  return cachedStore;
}

function writeStore(store) {
  const file = knowledgePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function readVectorStore() {
  if (cachedVectorStore) return cachedVectorStore;
  const fallback = emptyVectorStore();
  let next = fallback;
  try {
    const raw = JSON.parse(fs.readFileSync(vectorsPath(), 'utf8'));
    if (raw?.version === VECTOR_STORE_VERSION && raw.vectors && typeof raw.vectors === 'object') {
      const cleaned = {};
      for (const [key, val] of Object.entries(raw.vectors)) {
        if (Array.isArray(val) && val.length > 0) cleaned[key] = val;
      }
      next = {
        version: VECTOR_STORE_VERSION,
        vectors: cleaned,
      };
    }
  } catch {
    next = fallback;
  }
  cachedVectorStore = next;
  return cachedVectorStore;
}

function writeVectorStore(store) {
  const file = vectorsPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(store), 'utf8');
  fs.renameSync(tmp, file);
}

function embeddingCacheNamespace(knowledge) {
  const model = String(knowledge?.embeddingModel || '').trim();
  if (!model) return '';
  try {
    const endpoint = new URL(embeddingEndpoint(String(knowledge?.embeddingBaseUrl || '').trim()));
    return createHash('sha256').update(JSON.stringify([endpoint.href, model])).digest('hex');
  } catch {
    return '';
  }
}

function vectorCacheKey(namespace, chunkHash) {
  return `${namespace}::${chunkHash}`;
}

function getVectorMap(namespace, entries) {
  const store = readVectorStore();
  const map = new Map();
  if (!namespace) return map;
  for (const entry of entries) {
    const hash = entry.chunkHash || chunkContentHash(entry);
    const vec = store.vectors[vectorCacheKey(namespace, hash)];
    if (Array.isArray(vec) && vec.length > 0) {
      map.set(hash, vec);
    }
  }
  return map;
}

function chunkHashFromVectorKey(key) {
  const sep = String(key || '').lastIndexOf('::');
  return sep >= 0 ? key.slice(sep + 2) : String(key || '');
}

function pruneVectorsForMissingChunks(index) {
  const vStore = readVectorStore();
  const activeHashes = new Set(
    (index?.entries || []).map((entry) => entry.chunkHash || chunkContentHash(entry)),
  );
  let changed = false;
  for (const key of Object.keys(vStore.vectors)) {
    if (!activeHashes.has(chunkHashFromVectorKey(key))) {
      delete vStore.vectors[key];
      changed = true;
    }
  }
  if (changed) writeVectorStore(vStore);
}

function chunkCountsByDocId(index) {
  const counts = new Map();
  for (const entry of index?.entries || []) {
    counts.set(entry.docId, (counts.get(entry.docId) || 0) + 1);
  }
  return counts;
}

export function resetKnowledgeCache() {
  cachedStore = null;
  cachedIndex = null;
  cachedVectorStore = null;
  syncInFlight = null;
}

export function listPracticeMaterials() {
  return readStore().ragDocs.map(({ id, title, category, content }) => ({
    id, title, categoryLabel: RAG_CATEGORY_LABELS[category], charCount: content.length,
  }));
}

export function getPracticeMaterials(ids) {
  const { ragDocs } = readStore();
  return ids.map((id) => ragDocs.find((doc) => doc.id === id));
}

export function getKnowledgeSnapshot({ query = '', positionId = '' } = {}) {
  const store = readStore();
  const index = cachedIndex || rebuildRagIndex(store);
  const counts = chunkCountsByDocId(index);
  const cfg = getConfig();
  const embeddingModel = String(cfg.knowledge?.embeddingModel || '').trim();
  const vectorMap = getVectorMap(embeddingCacheNamespace(cfg.knowledge), index.entries);
  const kw = String(query || '').trim().toLowerCase();
  const posFilter = String(positionId || '').trim();

  const qaItems = store.qaItems.filter((item) => {
    if (posFilter && item.positionId && item.positionId !== posFilter) return false;
    if (!kw) return true;
    return `${item.question}\n${item.answer}\n${item.aliases.join(' ')}`
      .toLowerCase()
      .includes(kw);
  });

  const ragDocs = store.ragDocs
    .filter((doc) => {
      if (posFilter && doc.positionId && doc.positionId !== posFilter) return false;
      if (!kw) return true;
      return `${doc.title}\n${doc.sourceName}\n${doc.content}`.toLowerCase().includes(kw);
    })
    .map((doc) => summarizeRagDoc(doc, counts.get(doc.id) ?? chunkDocumentText(doc).length));

  return {
    path: knowledgePath(),
    stats: {
      qaCount: store.qaItems.length,
      docCount: store.ragDocs.length,
      chunkCount: index.chunkCount,
      embeddedCount: index.entries.filter((entry) => vectorMap.has(entry.chunkHash)).length,
      embeddingModel,
      ragMode: cfg.knowledge?.ragMode || 'hybrid',
      embeddingEnabled: cfg.knowledge?.embeddingEnabled !== false,
    },
    qaItems,
    ragDocs,
  };
}

/**
 * Synchronizes vectors for the active endpoint and model, with optional full rebuild.
 * Safe to invoke cleanly even if local Ollama or remote embedding API is offline.
 */
export async function syncRagVectors({ timeoutMs = 15000, config, force = false, signal } = {}) {
  while (syncInFlight) await syncInFlight.catch(() => {});
  if (signal?.aborted) {
    return { ok: false, aborted: true, embedded: 0, cached: 0, totalChunks: 0, model: '', error: 'aborted' };
  }
  config ??= getConfig();

  syncInFlight = (async () => {
    const store = readStore();
    const index = cachedIndex || rebuildRagIndex(store);
    const kb = config.knowledge || {};
    const model = String(kb.embeddingModel || '').trim();
    const namespace = embeddingCacheNamespace(kb);

    // 停用文档 RAG 只影响面试时的检索：索引照常同步，恢复启用时不必重建
    if (kb.ragMode === 'lexical' || kb.embeddingEnabled === false || !namespace) {
      return {
        ok: false,
        skipped: true,
        embedded: 0,
        cached: 0,
        totalChunks: index.chunkCount,
        model,
        error: '向量检索未启用或未配置模型',
      };
    }

    pruneVectorsForMissingChunks(index);
    const vStore = readVectorStore();

    const pending = [];
    const seenHash = new Set();
    let existingCount = 0;
    for (const entry of index.entries) {
      const hash = entry.chunkHash || chunkContentHash(entry);
      const key = vectorCacheKey(namespace, hash);
      if (Array.isArray(vStore.vectors[key]) && vStore.vectors[key].length > 0) {
        existingCount += 1;
        if (!force) continue;
      }
      if (seenHash.has(hash)) continue;
      seenHash.add(hash);
      pending.push({
        hash,
        key,
        text: `${entry.docTitle}\n${entry.chunkTitle}\n${entry.text}`.trim(),
      });
    }

    if (!pending.length) {
      return {
        ok: true,
        embedded: 0,
        cached: index.chunkCount,
        totalChunks: index.chunkCount,
        model,
      };
    }

    if (signal?.aborted) {
      return {
        ok: false,
        aborted: true,
        embedded: 0,
        cached: existingCount,
        totalChunks: index.chunkCount,
        model,
        error: 'aborted',
      };
    }

    try {
      const vectors = await embedTexts(
        pending.map((item) => item.text),
        { config, timeoutMs, signal },
      );
      const liveIndex = cachedIndex || rebuildRagIndex(readStore());
      const activeHashes = new Set(liveIndex.entries.map((entry) => entry.chunkHash));
      // Re-read after await so concurrent delete/clear calls cannot have stale entries resurrected.
      const latestStore = readVectorStore();
      const nextVectors = {};
      for (const [key, val] of Object.entries(latestStore.vectors)) {
        if (activeHashes.has(chunkHashFromVectorKey(key))) {
          nextVectors[key] = val;
        }
      }
      const nextStore = { ...latestStore, vectors: nextVectors };
      let embedded = 0;
      for (let i = 0; i < pending.length; i += 1) {
        if (!activeHashes.has(pending[i].hash)) continue;
        nextStore.vectors[pending[i].key] = vectors[i];
        embedded += 1;
      }
      writeVectorStore(nextStore);
      cachedVectorStore = nextStore;
      const cached = liveIndex.entries.filter((entry) =>
        nextStore.vectors[vectorCacheKey(namespace, entry.chunkHash)],
      ).length;
      return {
        ok: true,
        embedded,
        cached,
        totalChunks: liveIndex.chunkCount,
        model,
      };
    } catch (error) {
      if (signal?.aborted) {
        return {
          ok: false,
          aborted: true,
          embedded: 0,
          cached: existingCount,
          totalChunks: index.chunkCount,
          model,
          error: error.message,
        };
      }
      log.warn('rag vector sync skipped', { model, error: error.message });
      return {
        ok: false,
        embedded: 0,
        cached: existingCount,
        totalChunks: index.chunkCount,
        model,
        error: error.message,
      };
    }
  })().finally(() => {
    syncInFlight = null;
  });

  return syncInFlight;
}

export function upsertQaItem(input) {
  const store = readStore();
  const normalized = normalizeQaItem(input);
  if (!normalized) throw new Error('请填写有效的题目和标准答案');
  const merged = mergeQaItems(store.qaItems, [normalized]);
  store.qaItems = merged.items;
  writeStore(store);
  return {
    item: normalized,
    added: merged.added,
    updated: merged.updated,
    snapshot: getKnowledgeSnapshot(),
  };
}

/** 单次批量操作的上限：渲染层一次最多传这么多条，避免异常输入拖垮主进程。 */
const MAX_BATCH_ITEMS = 1000;

/** 批量入库：一次合并 + 一次写盘；无效条目会被跳过并计数。 */
export function upsertQaItems(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new Error('没有可入库的题目');
  if (list.length > MAX_BATCH_ITEMS) throw new Error(`一次最多入库 ${MAX_BATCH_ITEMS} 题，请分批操作`);
  const valid = list.map((item) => normalizeQaItem(item)).filter(Boolean);
  if (!valid.length) throw new Error('请填写有效的题目和标准答案');
  const store = readStore();
  const merged = mergeQaItems(store.qaItems, valid);
  store.qaItems = merged.items;
  writeStore(store);
  return {
    total: valid.length,
    skipped: list.length - valid.length,
    added: merged.added,
    updated: merged.updated,
    snapshot: getKnowledgeSnapshot(),
  };
}

export function deleteQaItem(id) {
  const store = readStore();
  const targetId = String(id || '').trim();
  const prevLen = store.qaItems.length;
  store.qaItems = store.qaItems.filter((item) => item.id !== targetId);
  const deleted = store.qaItems.length !== prevLen;
  if (deleted) writeStore(store);
  return { deleted, snapshot: getKnowledgeSnapshot() };
}

/** 批量删除：一次写盘，返回实际删除条数。 */
export function deleteQaItems(ids) {
  if (Array.isArray(ids) && ids.length > MAX_BATCH_ITEMS) {
    throw new Error(`一次最多删除 ${MAX_BATCH_ITEMS} 题，请分批操作`);
  }
  const store = readStore();
  const targets = new Set(
    (Array.isArray(ids) ? ids : []).map((id) => String(id || '').trim()).filter(Boolean),
  );
  if (!targets.size) return { deleted: 0, snapshot: getKnowledgeSnapshot() };
  const prevLen = store.qaItems.length;
  store.qaItems = store.qaItems.filter((item) => !targets.has(item.id));
  const deleted = prevLen - store.qaItems.length;
  if (deleted) writeStore(store);
  return { deleted, snapshot: getKnowledgeSnapshot() };
}

export function clearQaItems() {
  const store = readStore();
  store.qaItems = [];
  writeStore(store);
  return getKnowledgeSnapshot();
}

export function importQaFromText({ content, filename = '', positionId = '' } = {}) {
  const store = readStore();
  const parsed = parseQaImport(content, { filename, positionId });
  if (!parsed.length) {
    throw new Error('未识别到有效的 Q/A 题库条目，请检查 JSON / Markdown / DOCX 格式');
  }
  const merged = mergeQaItems(store.qaItems, parsed);
  store.qaItems = merged.items;
  writeStore(store);
  return {
    imported: parsed.length,
    added: merged.added,
    updated: merged.updated,
    snapshot: getKnowledgeSnapshot(),
  };
}

export function importQaFromBuffer({ buffer, filename = '', positionId = '' } = {}) {
  const ext = String(filename || '').toLowerCase();
  const content = ext.endsWith('.docx')
    ? parseDocxBufferToMarkdown(buffer)
    : Buffer.from(buffer).toString('utf8');
  return importQaFromText({
    content,
    filename: ext.endsWith('.docx') ? filename.replace(/\.docx$/i, '.md') : filename,
    positionId,
  });
}

/** 导入前预览：只解析并统计「新增 / 覆盖更新」，不写盘。content 原样带回，确认后再导入。 */
export function previewQaImport({ content = '', filename = '', positionId = '' } = {}) {
  const store = readStore();
  const parsed = parseQaImport(content, { filename, positionId });
  const merged = mergeQaItems(store.qaItems, parsed);
  return {
    total: parsed.length,
    added: merged.added,
    updated: merged.updated,
    samples: parsed.slice(0, 5).map((item) => String(item.question || '').slice(0, 60)),
    content,
    filename,
  };
}

export function previewQaImportFromBuffer({ buffer, filename = '', positionId = '' } = {}) {
  const ext = String(filename || '').toLowerCase();
  const content = ext.endsWith('.docx')
    ? parseDocxBufferToMarkdown(buffer)
    : Buffer.from(buffer).toString('utf8');
  const normalizedName = ext.endsWith('.docx') ? filename.replace(/\.docx$/i, '.md') : filename;
  return previewQaImport({ content, filename: normalizedName, positionId });
}

export function exportQaItemsJson({ positionId = '' } = {}) {
  const store = readStore();
  const posFilter = String(positionId || '').trim();
  const items = store.qaItems.filter((item) => {
    if (posFilter && item.positionId && item.positionId !== posFilter) return false;
    return true;
  });
  return {
    count: items.length,
    json: JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        version: KNOWLEDGE_VERSION,
        items,
      },
      null,
      2,
    ),
  };
}

export async function upsertRagDoc(input, { syncVectors = true } = {}) {
  const store = readStore();
  const normalized = normalizeRagDocument(input);
  if (!normalized) throw new Error('请填写文档标题和有效正文内容');
  const idx = store.ragDocs.findIndex((doc) => doc.id === normalized.id);
  const updated = idx >= 0;
  if (updated) store.ragDocs[idx] = normalized;
  else store.ragDocs = [...store.ragDocs, normalized].slice(-MAX_RAG_DOCS);
  const index = rebuildRagIndex(store);
  writeStore(store);
  pruneVectorsForMissingChunks(index);
  const vectorSync = syncVectors ? await syncRagVectors({ timeoutMs: 12000 }) : null;
  return {
    doc: normalized,
    updated,
    vectorSync,
    snapshot: getKnowledgeSnapshot(),
  };
}

export function deleteRagDoc(id) {
  const store = readStore();
  const targetId = String(id || '').trim();
  const prevLen = store.ragDocs.length;
  store.ragDocs = store.ragDocs.filter((doc) => doc.id !== targetId);
  const deleted = store.ragDocs.length !== prevLen;
  if (deleted) {
    const index = rebuildRagIndex(store);
    writeStore(store);
    pruneVectorsForMissingChunks(index);
  }
  return { deleted, snapshot: getKnowledgeSnapshot() };
}

/** 读取单篇文档的完整内容（「预览」用）。 */
export function getRagDoc(id) {
  const store = readStore();
  const targetId = String(id || '').trim();
  const doc = store.ragDocs.find((item) => item.id === targetId);
  if (!doc) return null;
  return { ...doc, sourcePath: doc.sourcePath || '' };
}

/** 只改文档的分类 / 岗位预设 / 标题，不动正文；索引会按新岗位重建。 */
export function updateRagDocMeta(id, patch = {}) {
  const store = readStore();
  const targetId = String(id || '').trim();
  const idx = store.ragDocs.findIndex((item) => item.id === targetId);
  if (idx < 0) throw new Error('文档不存在或已删除');
  const doc = store.ragDocs[idx];
  const next = normalizeRagDocument({
    ...doc,
    title: patch.title ?? doc.title,
    category: patch.category ?? doc.category,
    positionId: patch.positionId ?? doc.positionId,
    updatedAt: new Date().toISOString(),
  });
  if (!next) throw new Error('文档标题不能为空');
  store.ragDocs[idx] = next;
  const index = rebuildRagIndex(store);
  writeStore(store);
  pruneVectorsForMissingChunks(index);
  return { doc: next, snapshot: getKnowledgeSnapshot() };
}

/** 用新内容覆盖已有文档（保持 id 与分类 / 岗位预设），并重新同步向量。 */
export async function replaceRagDoc(
  id,
  { content = '', filename = '', sourcePath = '', title = '' } = {},
) {
  const store = readStore();
  const targetId = String(id || '').trim();
  const idx = store.ragDocs.findIndex((item) => item.id === targetId);
  if (idx < 0) throw new Error('文档不存在或已删除');
  const doc = store.ragDocs[idx];
  const normalizedContent = normalizeRagImportContent(content, filename);
  if (!normalizedContent) throw new Error('文档内容为空，无法更新');
  const next = normalizeRagDocument({
    ...doc,
    title: String(title || '').trim() || doc.title,
    sourceName: String(filename || '').trim() || doc.sourceName,
    sourcePath: String(sourcePath || '').trim() || doc.sourcePath || '',
    content: normalizedContent,
    updatedAt: new Date().toISOString(),
  });
  store.ragDocs[idx] = next;
  const index = rebuildRagIndex(store);
  writeStore(store);
  pruneVectorsForMissingChunks(index);
  const vectorSync = await syncRagVectors({ timeoutMs: 12000 });
  return { doc: next, vectorSync, snapshot: getKnowledgeSnapshot() };
}

export async function replaceRagDocFromBuffer(id, { buffer, filename = '', sourcePath = '' } = {}) {
  const ext = String(filename || '').toLowerCase();
  const isDocx = ext.endsWith('.docx');
  const content = isDocx
    ? parseDocxBufferToMarkdown(buffer)
    : Buffer.from(buffer).toString('utf8');
  return replaceRagDoc(id, {
    content,
    filename: isDocx ? filename.replace(/\.docx$/i, '.md') : filename,
    sourcePath,
  });
}

export function clearRagDocs() {
  const store = readStore();
  store.ragDocs = [];
  const index = rebuildRagIndex(store);
  writeStore(store);
  pruneVectorsForMissingChunks(index);
  return getKnowledgeSnapshot();
}

export async function importRagFromText({
  content,
  filename = '',
  title = '',
  category = 'notes',
  positionId = '',
  sourcePath = '',
  syncVectors = true,
} = {}) {
  const normalizedContent = normalizeRagImportContent(content, filename);
  if (!normalizedContent) {
    throw new Error('文档内容为空，无法导入');
  }
  const fallbackTitle = filename ? path.basename(filename, path.extname(filename)) : '导入文档';
  return upsertRagDoc(
    {
      title: String(title || '').trim() || fallbackTitle,
      category,
      positionId,
      sourceName: filename || title || fallbackTitle,
      sourcePath,
      content: normalizedContent,
    },
    { syncVectors },
  );
}

export async function importRagFromBuffer({
  buffer,
  filename = '',
  title = '',
  category = 'notes',
  positionId = '',
  sourcePath = '',
  syncVectors = true,
} = {}) {
  const ext = String(filename || '').toLowerCase();
  const isDocx = ext.endsWith('.docx');
  const content = isDocx
    ? parseDocxBufferToMarkdown(buffer)
    : Buffer.from(buffer).toString('utf8');
  return importRagFromText({
    content,
    filename: isDocx ? filename.replace(/\.docx$/i, '.md') : filename,
    title:
      String(title || '').trim() ||
      (filename ? path.basename(filename, path.extname(filename)) : ''),
    category,
    positionId,
    sourcePath,
    syncVectors,
  });
}

export async function queryKnowledgeRag(query, options = {}) {
  if (options.signal?.aborted) {
    throw new DOMException('Aborted', 'AbortError');
  }
  const startedAt = Date.now();
  const store = readStore();
  const index = cachedIndex || rebuildRagIndex(store);
  const savedConfig = getConfig();
  const kb = { ...(savedConfig.knowledge || {}), ...(options.knowledgeConfig || {}) };
  const localOnly = options.localOnly === true || savedConfig.network?.localOnly === true;
  const config = { ...savedConfig, network: { ...savedConfig.network, localOnly }, knowledge: kb };
  const ragMode = options.ragMode || kb.ragMode || 'hybrid';
  const namespace = embeddingCacheNamespace(kb);
  let localEndpoint = false;
  try {
    localEndpoint = isLoopbackHost(new URL(kb.embeddingBaseUrl).hostname);
  } catch {
    // An empty or invalid endpoint leaves lexical search available.
  }

  let queryVector = null;
  let vectorMap = null;
  let ragFallbackReason = '';

  if (
    ragMode !== 'lexical' &&
    kb.embeddingEnabled !== false &&
    namespace &&
    (!localOnly || localEndpoint) &&
    index.entries.length > 0 &&
    !options.signal?.aborted
  ) {
    vectorMap = getVectorMap(namespace, index.entries);

    if (index.entries.some((entry) => !vectorMap.has(entry.chunkHash)) && !syncInFlight) {
      if (index.entries.length <= 24) {
        await syncRagVectors({
          timeoutMs: Math.min(4000, Number(kb.embeddingTimeoutMs) || 800),
          config,
          signal: options.signal,
        });
        if (options.signal?.aborted) {
          throw new DOMException('Aborted', 'AbortError');
        }
        vectorMap = getVectorMap(namespace, index.entries);
      } else {
        void syncRagVectors({ timeoutMs: 20000, config }).catch((error) => {
          log.warn('rag vector sync skipped', { error: error.message });
        });
      }
    }

    if (vectorMap.size > 0 && !options.signal?.aborted) {
      try {
        const vectors = await embedTexts([query], {
          config,
          timeoutMs: options.embeddingTimeoutMs ?? kb.embeddingTimeoutMs ?? 800,
          signal: options.signal,
        });
        queryVector = vectors[0] || null;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        ragFallbackReason = error.message;
        log.warn('rag query embedding failed, falling back to lexical bm25', {
          error: error.message,
        });
      }
    }
  }

  const result = queryRagIndex(index, query, {
    positionId: options.positionId,
    topK: options.topK ?? kb.ragTopK ?? 3,
    minScore: options.minScore ?? kb.ragMinScore ?? 0.15,
    maxChars: options.maxChars ?? kb.ragMaxChars ?? 1400,
    queryVector,
    vectorMap,
    ragMode,
  });

  return {
    ...result,
    ragMs: Math.max(0, Date.now() - startedAt),
    ragFallbackReason,
  };
}

/**
 * Resolves local QA bank direct match and hybrid/lexical offline RAG chunks for an incoming question.
 */
export async function lookupAnswerKnowledge(
  query,
  {
    positionId = '',
    knowledgeConfig = {},
    allowQaDirect = true,
    localOnly = false,
    signal,
  } = {},
) {
  const { qaEnabled, ragEnabled } = resolveKnowledgeToggles(knowledgeConfig);
  if (!qaEnabled && !ragEnabled) {
    return {
      knowledgeMode: '',
      ragChannel: '',
      qaMatch: null,
      qaDirectAnswer: '',
      qaHintAnswer: '',
      ragHits: [],
      ragContext: '',
      ragMs: 0,
      ragFallbackReason: '',
    };
  }

  const startedAt = Date.now();
  const store = readStore();
  const qaResult = qaEnabled
    ? matchQaBank(query, store.qaItems, {
        positionId,
        minSimilarity: knowledgeConfig?.qaMinSimilarity ?? 0.72,
      })
    : { hit: false, score: 0, matchType: 'none', item: null, candidates: [] };

  if (qaResult.hit && allowQaDirect && knowledgeConfig?.qaDirectHit !== false) {
    return {
      knowledgeMode: 'qa-direct',
      ragChannel: 'qa-bank',
      qaMatch: {
        id: qaResult.item.id,
        question: qaResult.item.question,
        score: qaResult.score,
        matchType: qaResult.matchType,
        positionId: qaResult.item.positionId || '',
        sourceName: qaResult.item.sourceName || '高频题库',
      },
      qaDirectAnswer: qaResult.item.answer,
      qaHintAnswer: qaResult.item.answer,
      ragHits: [],
      ragContext: '',
      ragMs: Math.max(0, Date.now() - startedAt),
      ragFallbackReason: '',
    };
  }

  const ragResult = ragEnabled
    ? await queryKnowledgeRag(query, {
        positionId,
        knowledgeConfig,
        localOnly,
        signal,
        topK: knowledgeConfig?.ragTopK ?? 3,
        minScore: knowledgeConfig?.ragMinScore ?? 0.15,
        maxChars: knowledgeConfig?.ragMaxChars ?? 1400,
      })
    : { hits: [], contextText: '', ragMs: 0, ragChannel: 'lexical', ragFallbackReason: '' };

  let ragContext = ragResult.contextText || '';
  const qaHintAnswer =
    qaResult.hit && qaResult.item?.answer ? qaResult.item.answer.slice(0, 1200) : '';
  if (qaHintAnswer) {
    const qaHintBlock =
      `【高频题库高相似参考（相似度 ${Math.round(qaResult.score * 100)}%，题目：${qaResult.item.question}）】\n` +
      qaHintAnswer.slice(0, 800);
    ragContext = ragContext ? `${qaHintBlock}\n\n${ragContext}` : qaHintBlock;
  }

  const knowledgeMode =
    ragResult.hits.length > 0
      ? 'rag-llm'
      : qaResult.hit
        ? 'qa-hint-llm'
        : '';

  return {
    knowledgeMode,
    ragChannel: ragResult.ragChannel || 'lexical',
    ragFallbackReason: ragResult.ragFallbackReason || '',
    qaMatch: qaResult.hit
      ? {
          id: qaResult.item.id,
          question: qaResult.item.question,
          score: qaResult.score,
          matchType: qaResult.matchType,
          positionId: qaResult.item.positionId || '',
          sourceName: qaResult.item.sourceName || '高频题库',
        }
      : null,
    qaDirectAnswer: '',
    qaHintAnswer,
    ragHits: ragResult.hits.map((hit) => ({
      docId: hit.docId,
      docTitle: hit.docTitle,
      chunkTitle: hit.chunkTitle,
      category: hit.category,
      score: hit.score,
      lexScore: hit.lexScore,
      vecScore: hit.vecScore,
      retrievalChannel: hit.retrievalChannel,
      snippet: hit.snippet,
      text: String(hit.text || hit.snippet || '').slice(0, 1200),
    })),
    ragContext,
    ragMs: Math.max(0, Date.now() - startedAt),
  };
}
