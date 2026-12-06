import crypto from 'node:crypto';

const DEFAULT_CHUNK_MAX_CHARS = 420;
const DEFAULT_CHUNK_OVERLAP_CHARS = 60;
const DEFAULT_RAG_TOP_K = 3;
const DEFAULT_RAG_MIN_SCORE = 0.15;
const DEFAULT_RAG_MAX_CHARS = 1400;

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'what',
  'how',
  'why',
  'when',
  'where',
  'which',
  'are',
  'is',
  'was',
  'were',
  'can',
  'could',
  'would',
  'should',
  'you',
  'your',
  '的',
  '了',
  '在',
  '是',
  '我',
  '你',
  '他',
  '她',
  '它',
  '们',
  '这',
  '那',
  '有',
  '和',
  '与',
  '或',
  '吗',
  '呢',
  '吧',
  '啊',
  '呀',
  '请',
  '请问',
  '一下',
  '什么',
  '怎么',
  '如何',
  '为什么',
  '说说',
  '讲讲',
  '介绍',
  '了解',
  '知道',
  '一个',
  '一些',
  '以及',
  '如果',
  '因为',
  '所以',
]);

function makeDocId(seed = '') {
  const hash = crypto
    .createHash('sha1')
    .update(String(seed || `${Date.now()}-${Math.random()}`))
    .digest('hex')
    .slice(0, 12);
  return `doc-${hash}`;
}

export function normalizeDocCategory(value) {
  const val = String(value || '').trim().toLowerCase();
  if (['resume', 'notes', 'jd', 'other'].includes(val)) return val;
  return 'notes';
}

export const RAG_CATEGORY_LABELS = {
  resume: '简历/项目',
  notes: '面经/八股',
  jd: '岗位JD',
  other: '其他资料',
};

/**
 * Tokenizes mixed CJK + technical ASCII text into weighted index/query terms.
 * Emits normalized ASCII/numeric keywords alongside overlapping CJK bigrams
 * and fallback CJK unigrams so offline lexical retrieval works cleanly without
 * an external word segmenter or embedding API.
 */
export function tokenizeText(text) {
  const raw = String(text || '').toLowerCase();
  if (!raw.trim()) return [];

  const tokens = [];
  const asciiMatches = raw.match(/[a-z0-9][a-z0-9_+#.-]{0,40}/g) || [];
  for (const token of asciiMatches) {
    const clean = token.replace(/^[._-]+|[._-]+$/g, '');
    if (!clean || (clean.length === 1 && /^[0-9]$/.test(clean))) continue;
    if (STOP_WORDS.has(clean)) continue;
    tokens.push(clean);
  }

  const cjkRuns = raw.match(/[\u4e00-\u9fff\u3400-\u4dbf]+/g) || [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!STOP_WORDS.has(run)) tokens.push(run);
      continue;
    }
    let emittedBigram = false;
    for (let i = 0; i < run.length - 1; i += 1) {
      const bigram = run.slice(i, i + 2);
      if (STOP_WORDS.has(bigram)) continue;
      tokens.push(bigram);
      emittedBigram = true;
    }
    if (!emittedBigram) {
      for (const ch of run) {
        if (!STOP_WORDS.has(ch)) tokens.push(ch);
      }
    }
  }
  return tokens;
}

function splitLongSection(text, maxChars, overlapChars) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= maxChars) return [normalized];

  const blocks = normalized
    .split(/\n{2,}|(?<=[。！？.!?\n])\s*/g)
    .map((part) => part.trim())
    .filter(Boolean);

  const chunks = [];
  let current = '';

  const pushCurrent = () => {
    if (current.trim()) chunks.push(current.trim());
    current = '';
  };

  for (const block of blocks) {
    if (block.length > maxChars) {
      pushCurrent();
      const step = Math.max(80, maxChars - Math.min(overlapChars, Math.floor(maxChars / 3)));
      for (let start = 0; start < block.length; start += step) {
        const piece = block.slice(start, start + maxChars).trim();
        if (piece) chunks.push(piece);
        if (start + maxChars >= block.length) break;
      }
      continue;
    }

    const candidate = current ? `${current}\n${block}` : block;
    if (candidate.length <= maxChars) {
      current = candidate;
      continue;
    }

    const prev = current;
    pushCurrent();
    if (overlapChars > 0 && prev) {
      const tail = prev.slice(-overlapChars).trim();
      const overlapped = tail ? `${tail}\n${block}` : block;
      current = overlapped.length <= maxChars ? overlapped : block;
    } else {
      current = block;
    }
  }

  pushCurrent();
  return chunks;
}

export function normalizeRagImportContent(rawInput, filename = '') {
  if (typeof rawInput !== 'string') {
    return JSON.stringify(rawInput, null, 2);
  }
  const trimmed = rawInput.trim();
  if (!trimmed) return '';
  const lower = String(filename || '').toLowerCase();
  if (lower.endsWith('.json') || (trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed
          .map((item, idx) => {
            if (typeof item === 'string') return item;
            if (!item || typeof item !== 'object') return '';
            const title = item.title || item.question || item.q || `条目 ${idx + 1}`;
            const body = item.content || item.answer || item.a || item.text || JSON.stringify(item);
            return `## ${title}\n${body}`;
          })
          .filter(Boolean)
          .join('\n\n');
      }
      if (parsed && typeof parsed === 'object') {
        const list = parsed.items || parsed.docs || parsed.sections;
        if (Array.isArray(list)) return normalizeRagImportContent(list, '.json');
        if (typeof parsed.content === 'string') return parsed.content;
      }
    } catch {
      // Fallback to raw plain text when file is not valid JSON.
    }
  }
  return trimmed;
}

export function normalizeRagDocument(input, fallback = {}) {
  if (!input || typeof input !== 'object') return null;
  const content = String(input.content ?? input.text ?? '').replace(/\r\n/g, '\n').trim().slice(0, 300000);
  if (!content) return null;

  const title = String(input.title ?? fallback.title ?? input.sourceName ?? '未命名文档')
    .trim()
    .slice(0, 120);
  const category = normalizeDocCategory(input.category ?? fallback.category);
  const rawPos = input.positionId ?? input.position_id ?? input.presetId ?? fallback.positionId ?? '';
  const positionId =
    String(rawPos || '').trim().toLowerCase() === 'all'
      ? ''
      : String(rawPos || '').trim().slice(0, 48);
  const sourceName = String(input.sourceName ?? fallback.sourceName ?? title)
    .trim()
    .slice(0, 120);
  // 导入时记录的原文件绝对路径（「打开原文件」用）；粘贴正文导入的文档为空
  const sourcePath = String(input.sourcePath ?? fallback.sourcePath ?? '')
    .trim()
    .slice(0, 512);
  const id = String(input.id || '').trim().slice(0, 64) || makeDocId(`${positionId}::${title}::${category}`);

  return {
    id,
    title,
    category,
    positionId,
    sourceName,
    sourcePath,
    content,
    updatedAt: String(input.updatedAt || fallback.updatedAt || new Date().toISOString()),
  };
}

/**
 * Splits a Markdown/plain document into heading-aware overlapping chunks.
 */
export function chunkDocumentText(doc, { maxChars = DEFAULT_CHUNK_MAX_CHARS, overlapChars = DEFAULT_CHUNK_OVERLAP_CHARS } = {}) {
  const normalizedDoc = normalizeRagDocument(doc);
  if (!normalizedDoc) return [];

  const lines = normalizedDoc.content.split('\n');
  const headingStack = [];
  const sections = [];
  let currentLines = [];

  const currentHeadingPath = () => headingStack.map((item) => item.text).join(' > ');

  const flushSection = () => {
    const body = currentLines.join('\n').trim();
    currentLines = [];
    if (!body) return;
    sections.push({
      chunkTitle: currentHeadingPath() || normalizedDoc.title,
      body,
    });
  };

  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      flushSection();
      const level = headingMatch[1].length;
      const text = headingMatch[2].trim();
      while (headingStack.length && headingStack[headingStack.length - 1].level >= level) {
        headingStack.pop();
      }
      headingStack.push({ level, text });
      continue;
    }
    currentLines.push(line);
  }
  flushSection();

  if (!sections.length) {
    sections.push({ chunkTitle: normalizedDoc.title, body: normalizedDoc.content });
  }

  const chunks = [];
  const safeMax = Math.max(150, Number(maxChars) || DEFAULT_CHUNK_MAX_CHARS);
  const safeOverlap = Math.max(0, Math.min(Math.floor(safeMax / 2), Number(overlapChars) || DEFAULT_CHUNK_OVERLAP_CHARS));

  for (const section of sections) {
    const pieces = splitLongSection(section.body, safeMax, safeOverlap);
    for (const piece of pieces) {
      if (
        chunks.length &&
        piece.length < 18 &&
        chunks[chunks.length - 1].docId === normalizedDoc.id &&
        chunks[chunks.length - 1].chunkTitle === section.chunkTitle &&
        chunks[chunks.length - 1].text.length + piece.length + 1 <= safeMax
      ) {
        chunks[chunks.length - 1].text = `${chunks[chunks.length - 1].text}\n${piece}`;
        continue;
      }
      chunks.push({
        docId: normalizedDoc.id,
        docTitle: normalizedDoc.title,
        chunkId: `${normalizedDoc.id}#${chunks.length + 1}`,
        chunkTitle: section.chunkTitle,
        category: normalizedDoc.category,
        positionId: normalizedDoc.positionId,
        sourceName: normalizedDoc.sourceName,
        text: piece,
      });
    }
  }

  return chunks;
}

export function chunkContentHash(chunk) {
  return crypto
    .createHash('sha1')
    .update(`${chunk?.docTitle || ''}\n${chunk?.chunkTitle || ''}\n${chunk?.text || ''}`)
    .digest('hex')
    .slice(0, 16);
}

export function cosineSimilarity(vecA, vecB) {
  if (!Array.isArray(vecA) || !Array.isArray(vecB) || !vecA.length || vecA.length !== vecB.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < vecA.length; i += 1) {
    const a = Number(vecA[i]) || 0;
    const b = Number(vecB[i]) || 0;
    dot += a * b;
    normA += a * a;
    normB += b * b;
  }
  if (normA <= 0 || normB <= 0) return 0;
  const sim = dot / Math.sqrt(normA * normB);
  return Math.max(0, Math.min(1, sim));
}

function countTermFreq(tokens) {
  const tf = new Map();
  for (const token of tokens) {
    tf.set(token, (tf.get(token) || 0) + 1);
  }
  return tf;
}

export function buildRagIndex(docs = [], chunkOptions = {}) {
  const entries = [];
  const df = new Map();
  let totalLength = 0;

  for (const rawDoc of Array.isArray(docs) ? docs : []) {
    const doc = normalizeRagDocument(rawDoc);
    if (!doc) continue;
    const docChunks = chunkDocumentText(doc, chunkOptions);
    for (const chunk of docChunks) {
      const bodyTokens = tokenizeText(chunk.text);
      const titleTokens = tokenizeText(`${chunk.docTitle} ${chunk.chunkTitle}`);
      const allTokens = [...bodyTokens, ...titleTokens];
      if (!allTokens.length) continue;

      const bodyTf = countTermFreq(bodyTokens);
      const titleSet = new Set(titleTokens);
      const uniqueTerms = new Set(allTokens);
      for (const term of uniqueTerms) {
        df.set(term, (df.get(term) || 0) + 1);
      }

      const dl = Math.max(1, bodyTokens.length);
      totalLength += dl;
      entries.push({
        ...chunk,
        chunkHash: chunkContentHash(chunk),
        bodyTf,
        titleSet,
        dl,
        lowerText: chunk.text.toLowerCase(),
        lowerTitle: `${chunk.docTitle} ${chunk.chunkTitle}`.toLowerCase(),
      });
    }
  }

  return {
    entries,
    df,
    docCount: Array.isArray(docs) ? docs.length : 0,
    chunkCount: entries.length,
    avgDl: entries.length ? totalLength / entries.length : 1,
  };
}

function buildSnippet(text, matchedTerms = [], maxLen = 140) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const lower = clean.toLowerCase();
  let anchor = -1;
  for (const term of matchedTerms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (anchor === -1 || idx < anchor)) anchor = idx;
  }
  if (anchor <= 24) return `${clean.slice(0, maxLen)}…`;
  const start = Math.max(0, anchor - 24);
  const end = Math.min(clean.length, start + maxLen);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < clean.length ? '…' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

/**
 * Formats retrieved RAG chunks into a bounded prompt reference block.
 */
export function formatRagContextBlock(hits = [], { maxChars = DEFAULT_RAG_MAX_CHARS } = {}) {
  if (!Array.isArray(hits) || !hits.length) return '';
  const budget = Math.max(300, Number(maxChars) || DEFAULT_RAG_MAX_CHARS);
  const lines = [
    '【离线简历与面经参考片段（仅作事实与思路依据；优先引用真实项目细节，严禁编造未提及内容）】',
  ];
  let used = lines[0].length;

  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    const catLabel = RAG_CATEGORY_LABELS[hit.category] || '资料';
    const sectionTag =
      hit.chunkTitle && hit.chunkTitle !== hit.docTitle ? ` · ${hit.chunkTitle}` : '';
    const header = `[参考${i + 1}] 《${hit.docTitle}》(${catLabel}${sectionTag}，相关度 ${hit.score.toFixed(2)})`;
    const bodyBudget = budget - used - header.length - 12;
    if (bodyBudget < 60) break;
    const body =
      hit.text.length > bodyBudget ? `${hit.text.slice(0, bodyBudget).trim()}…` : hit.text;
    const block = `${header}\n${body}`;
    lines.push(block);
    used += block.length + 2;
  }

  return lines.length > 1 ? lines.join('\n\n') : '';
}

/**
 * Queries a prebuilt RAG index using BM25 + title-match + exact keyword overlap,
 * optionally fused with dense cosine vector similarity via Reciprocal Rank Fusion (RRF).
 */
export function queryRagIndex(
  index,
  query,
  {
    positionId = '',
    topK = DEFAULT_RAG_TOP_K,
    minScore = DEFAULT_RAG_MIN_SCORE,
    maxChars = DEFAULT_RAG_MAX_CHARS,
    queryVector = null,
    vectorMap = null,
    ragMode = 'hybrid',
    rrfK = 60,
  } = {},
) {
  const startedAt = Date.now();
  const entries = Array.isArray(index?.entries) ? index.entries : [];
  const rawQuery = String(query || '').trim();
  const queryTokens = [...new Set(tokenizeText(rawQuery))];
  const hasDenseVectors =
    ragMode !== 'lexical' &&
    Array.isArray(queryVector) &&
    queryVector.length > 0 &&
    vectorMap &&
    typeof vectorMap.get === 'function';

  if (!entries.length || (!queryTokens.length && !hasDenseVectors)) {
    return {
      hits: [],
      contextText: '',
      ragMs: Math.max(0, Date.now() - startedAt),
      ragChannel: 'lexical',
    };
  }

  const activePos = String(positionId || '').trim();
  const N = Math.max(1, entries.length);
  const avgDl = Math.max(1, index.avgDl || 1);
  const k1 = 1.4;
  const b = 0.65;
  const threshold = Math.min(
    1,
    Math.max(0, Number.isFinite(Number(minScore)) && minScore !== '' && minScore !== null ? Number(minScore) : DEFAULT_RAG_MIN_SCORE),
  );
  const limit = Math.min(8, Math.max(1, Math.round(Number(topK) || DEFAULT_RAG_TOP_K)));
  const lexCandidateThreshold = hasDenseVectors ? Math.min(threshold, 0.08) : threshold;

  const maxPossibleBm25 = queryTokens.reduce((acc, term) => {
    const dfVal = index.df?.get(term) || 0;
    const idf = Math.log(1 + (N - dfVal + 0.5) / (dfVal + 0.5));
    return acc + idf * (k1 + 1);
  }, 0);

  const exactKeywords = (rawQuery.toLowerCase().match(/[a-z0-9_+#.-]{2,}|[\u4e00-\u9fff]{2,6}/g) || [])
    .filter((term) => !STOP_WORDS.has(term) && (CJK_RE.test(term) ? term.length >= 2 : term.length >= 2));

  const lexicalScored = [];
  const vectorScored = [];

  for (const entry of entries) {
    const docPos = String(entry.positionId || '').trim();
    if (docPos && activePos && docPos !== activePos) continue;

    if (queryTokens.length) {
      let bm25 = 0;
      const matchedTerms = [];
      for (const term of queryTokens) {
        const tf = entry.bodyTf.get(term) || 0;
        const inTitle = entry.titleSet.has(term);
        if (!tf && !inTitle) continue;
        matchedTerms.push(term);
        const dfVal = index.df?.get(term) || 1;
        const idf = Math.log(1 + (N - dfVal + 0.5) / (dfVal + 0.5));
        const normTf = tf
          ? (tf * (k1 + 1)) / (tf + k1 * (1 - b + b * (entry.dl / avgDl)))
          : 0;
        const titleBoost = inTitle ? 0.65 : 0;
        bm25 += idf * (normTf + titleBoost);
      }

      if (matchedTerms.length) {
        const coverage = matchedTerms.length / queryTokens.length;
        const normalizedBm25 =
          maxPossibleBm25 > 0 ? Math.min(1, bm25 / (maxPossibleBm25 * 0.55 + 1.2)) : 0;
        let exactBonus = 0;
        for (const kw of exactKeywords.slice(0, 6)) {
          if (entry.lowerTitle.includes(kw)) exactBonus += 0.08;
          else if (entry.lowerText.includes(kw)) exactBonus += 0.04;
        }
        const posBoost = activePos && docPos === activePos ? 0.04 : 0;
        const combinedScore = Math.min(
          1,
          normalizedBm25 * 0.68 + coverage * 0.24 + Math.min(0.16, exactBonus) + posBoost,
        );
        if (combinedScore >= lexCandidateThreshold) {
          lexicalScored.push({
            entry,
            lexScore: Number(combinedScore.toFixed(3)),
            matchedTerms: matchedTerms.slice(0, 8),
          });
        }
      }
    }

    if (hasDenseVectors) {
      const vec = vectorMap.get(entry.chunkHash || chunkContentHash(entry));
      if (Array.isArray(vec) && vec.length === queryVector.length) {
        const sim = cosineSimilarity(queryVector, vec);
        if (sim >= 0.3) {
          vectorScored.push({
            entry,
            vecScore: Number(sim.toFixed(4)),
          });
        }
      }
    }
  }

  lexicalScored.sort(
    (a, b) => b.lexScore - a.lexScore || b.matchedTerms.length - a.matchedTerms.length,
  );
  vectorScored.sort((a, b) => b.vecScore - a.vecScore);

  const usedHybrid = hasDenseVectors && vectorScored.length > 0;
  let fused = [];

  if (!usedHybrid) {
    fused = lexicalScored.map((item) => ({
      entry: item.entry,
      score: item.lexScore,
      lexScore: item.lexScore,
      vecScore: null,
      matchedTerms: item.matchedTerms,
      retrievalChannel: 'lexical',
    }));
  } else {
    const byChunk = new Map();
    lexicalScored.forEach((item, idx) => {
      byChunk.set(item.entry.chunkId, {
        entry: item.entry,
        lexRank: idx + 1,
        lexScore: item.lexScore,
        matchedTerms: item.matchedTerms,
        vecRank: 0,
        vecScore: 0,
      });
    });

    const maxVecPool = Math.max(24, limit * 6);
    vectorScored.slice(0, maxVecPool).forEach((item, idx) => {
      const existing = byChunk.get(item.entry.chunkId);
      if (existing) {
        existing.vecRank = idx + 1;
        existing.vecScore = item.vecScore;
      } else {
        byChunk.set(item.entry.chunkId, {
          entry: item.entry,
          lexRank: 0,
          lexScore: 0,
          matchedTerms: [],
          vecRank: idx + 1,
          vecScore: item.vecScore,
        });
      }
    });

    const safeRrfK = Math.max(10, Number(rrfK) || 60);
    const rrfMax = 1 / (safeRrfK + 1) + 1.15 / (safeRrfK + 1);
    for (const item of byChunk.values()) {
      const rrfRaw =
        (item.lexRank ? 1 / (safeRrfK + item.lexRank) : 0) +
        (item.vecRank ? 1.15 / (safeRrfK + item.vecRank) : 0);
      const rrfNorm = Math.min(1, rrfRaw / rrfMax);
      const maxChan = Math.max(item.lexScore, item.vecScore);
      const bothBonus = item.lexRank && item.vecRank ? 0.06 : 0;
      const hybridScore = Math.min(1, rrfNorm * 0.52 + maxChan * 0.48 + bothBonus);
      if (hybridScore < threshold) continue;

      const retrievalChannel =
        item.lexRank && item.vecRank ? 'hybrid' : item.vecRank ? 'semantic' : 'lexical';
      fused.push({
        entry: item.entry,
        score: Number(hybridScore.toFixed(3)),
        lexScore: item.lexScore ? Number(item.lexScore.toFixed(3)) : 0,
        vecScore: item.vecScore ? Number(item.vecScore.toFixed(3)) : 0,
        matchedTerms: item.matchedTerms,
        retrievalChannel,
      });
    }
    fused.sort(
      (a, b) =>
        b.score - a.score ||
        (b.vecScore || 0) - (a.vecScore || 0) ||
        b.matchedTerms.length - a.matchedTerms.length,
    );
  }

  // Prefer diversity across distinct documents before taking multiple chunks from one doc.
  const uniqueDocCount = new Set(fused.map((item) => item.entry.docId)).size;
  const perDocCap = uniqueDocCount > 1 ? 2 : limit;
  const docCounts = new Map();
  const hits = [];
  for (const item of fused) {
    if (hits.length >= limit) break;
    const count = docCounts.get(item.entry.docId) || 0;
    if (count >= perDocCap) continue;
    docCounts.set(item.entry.docId, count + 1);
    hits.push({
      docId: item.entry.docId,
      docTitle: item.entry.docTitle,
      chunkId: item.entry.chunkId,
      chunkTitle: item.entry.chunkTitle,
      category: item.entry.category,
      positionId: item.entry.positionId || '',
      score: item.score,
      lexScore: item.lexScore,
      vecScore: item.vecScore,
      retrievalChannel: item.retrievalChannel,
      matchedTerms: item.matchedTerms,
      text: item.entry.text,
      snippet: buildSnippet(item.entry.text, item.matchedTerms),
    });
  }

  const contextText = formatRagContextBlock(hits, { maxChars });
  return {
    hits,
    contextText,
    ragMs: Math.max(0, Date.now() - startedAt),
    ragChannel: usedHybrid ? 'hybrid' : 'lexical',
  };
}
