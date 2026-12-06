import crypto from 'node:crypto';
import { normalizeQuestionText, sequenceSimilarity } from './question-dedup.mjs';

const DEFAULT_MAX_QA_ITEMS = 2000;
const MIN_DIRECT_CONTAINMENT_CHARS = 6;
const MIN_CONTAINMENT_COVERAGE = 0.48;

function makeQaId(seed = '') {
  const hash = crypto
    .createHash('sha1')
    .update(String(seed || `${Date.now()}-${Math.random()}`))
    .digest('hex')
    .slice(0, 12);
  return `qa-${hash}`;
}

function normalizeAliases(rawAliases) {
  if (Array.isArray(rawAliases)) {
    return rawAliases
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  if (typeof rawAliases === 'string') {
    return rawAliases
      .split(/[;\n|]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 20);
  }
  return [];
}

function normalizeTags(rawTags) {
  if (Array.isArray(rawTags)) {
    return rawTags
      .map((item) => String(item || '').trim())
      .filter(Boolean)
      .slice(0, 16);
  }
  if (typeof rawTags === 'string') {
    return rawTags
      .split(/[,，;；]/)
      .map((item) => item.trim())
      .filter(Boolean)
      .slice(0, 16);
  }
  return [];
}

function extractQuestionAliases(cleanedQuestion, existingAliases = []) {
  const seen = new Set(existingAliases.map((s) => String(s || '').trim()).filter(Boolean));
  const rawClauses = String(cleanedQuestion || '')
    .split(/[？?]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (rawClauses.length > 1) {
    for (const clause of rawClauses) {
      if (clause.length >= 10) seen.add(clause);
    }
  }
  return [...seen].slice(0, 20);
}

export function normalizeQaItem(input, fallback = {}) {
  if (!input || typeof input !== 'object') return null;
  const rawQuestion = String(
    input.question ?? input.q ?? input.title ?? input.prompt ?? '',
  )
    .trim()
    .slice(0, 800);
  const question =
    rawQuestion.replace(/^(?:Q\d*|问\d*)\s*[：:.、｜|]+\s*/i, '').trim() || rawQuestion;
  const answer = String(
    input.answer ?? input.a ?? input.response ?? input.content ?? '',
  )
    .trim()
    .slice(0, 12000);
  if (!question || !answer) return null;

  const rawPos =
    input.positionId ??
    input.position_id ??
    input.presetId ??
    input.preset_id ??
    input.role ??
    fallback.positionId ??
    '';
  const positionId =
    String(rawPos || '').trim().toLowerCase() === 'all'
      ? ''
      : String(rawPos || '').trim().slice(0, 48);

  const aliases = extractQuestionAliases(
    question,
    normalizeAliases(input.aliases ?? input.variants ?? input.keywords),
  );
  const tags = normalizeTags(input.tags ?? input.category);
  const sourceName = String(input.sourceName || fallback.sourceName || '手动添加')
    .trim()
    .slice(0, 120);
  const id =
    String(input.id || '').trim().slice(0, 64) ||
    makeQaId(`${positionId}::${normalizeQuestionText(question) || question}`);

  return {
    id,
    question,
    aliases,
    answer,
    positionId,
    tags,
    sourceName,
    updatedAt: String(input.updatedAt || fallback.updatedAt || new Date().toISOString()),
  };
}

export function parseQaMarkdown(text, { positionId = '', sourceName = '导入题库' } = {}) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const items = [];
  let currentQuestion = '';
  let answerLines = [];
  let pendingH1 = '';

  const flush = () => {
    const q = String(currentQuestion || '').trim();
    const a = answerLines.join('\n').trim();
    if (q && a) {
      const normalized = normalizeQaItem(
        { question: q, answer: a, positionId, sourceName },
        { positionId, sourceName },
      );
      if (normalized) items.push(normalized);
    }
    currentQuestion = '';
    answerLines = [];
  };

  for (const line of lines) {
    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const title = headingMatch[2].trim();
      if (level === 1 && !currentQuestion && !items.length && !answerLines.length) {
        pendingH1 = title;
        continue;
      }
      flush();
      pendingH1 = '';
      currentQuestion =
        title.replace(/^(?:Q\d*|问\d*)\s*[：:.、｜|]+\s*/i, '').trim() || title;
      continue;
    }

    const qaPrefixMatch = /^\s*(?:Q\d*|问\d*)\s*[：:｜|]\s*(.+)$/i.exec(line);
    if (qaPrefixMatch) {
      flush();
      pendingH1 = '';
      currentQuestion = qaPrefixMatch[1].trim();
      continue;
    }

    const ansPrefixMatch = /^\s*(?:A\d*|答\d*)\s*[：:]\s*(.*)$/i.exec(line);
    if (ansPrefixMatch && currentQuestion) {
      if (ansPrefixMatch[1].trim()) answerLines.push(ansPrefixMatch[1]);
      continue;
    }

    if (/^\s*---+\s*$/.test(line) && currentQuestion && answerLines.length) {
      flush();
      continue;
    }

    if (pendingH1 && line.trim()) {
      currentQuestion = pendingH1;
      pendingH1 = '';
    }
    if (currentQuestion) {
      answerLines.push(line);
    }
  }
  flush();
  return items;
}

export function parseQaImport(rawInput, options = {}) {
  const { filename = '', positionId = '', sourceName = '' } = options;
  const effectiveSource = sourceName || filename || '导入题库';
  if (typeof rawInput !== 'string') {
    const list = Array.isArray(rawInput)
      ? rawInput
      : rawInput?.items || rawInput?.qa || rawInput?.questions || [];
    if (!Array.isArray(list)) {
      throw new Error('题库 JSON 格式无效：需要数组或包含 items 字段的对象');
    }
    return list
      .map((item) => normalizeQaItem(item, { positionId, sourceName: effectiveSource }))
      .filter(Boolean);
  }

  const trimmed = rawInput.trim();
  if (!trimmed) return [];

  const ext = String(filename || '').toLowerCase();
  const looksJson = ext.endsWith('.json') || trimmed.startsWith('[') || trimmed.startsWith('{');
  if (looksJson) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      if (ext.endsWith('.json')) {
        throw new Error('题库 JSON 解析失败', { cause: error });
      }
      parsed = null;
    }
    if (parsed !== null) {
      return parseQaImport(parsed, options);
    }
  }

  return parseQaMarkdown(trimmed, { positionId, sourceName: effectiveSource });
}

export function mergeQaItems(existing = [], incoming = [], { maxItems = DEFAULT_MAX_QA_ITEMS } = {}) {
  const byKey = new Map();
  for (const raw of existing) {
    const item = normalizeQaItem(raw);
    if (!item) continue;
    const key = `${item.positionId}::${normalizeQuestionText(item.question) || item.id}`;
    byKey.set(key, item);
  }

  let added = 0;
  let updated = 0;
  for (const raw of incoming) {
    const item = normalizeQaItem(raw);
    if (!item) continue;
    const key = `${item.positionId}::${normalizeQuestionText(item.question) || item.id}`;
    if (byKey.has(key)) {
      const prev = byKey.get(key);
      byKey.set(key, {
        ...prev,
        ...item,
        id: prev.id,
        updatedAt: new Date().toISOString(),
      });
      updated += 1;
    } else {
      if (byKey.size >= maxItems) {
        throw new Error(`题库最多可保存 ${maxItems} 道题，请先删除部分旧题或减少新增题目`);
      }
      byKey.set(key, item);
      added += 1;
    }
  }

  return { items: [...byKey.values()], added, updated };
}

function scoreSinglePhrase(normQuery, rawCandidate) {
  const normCandidate = normalizeQuestionText(rawCandidate);
  if (!normQuery || !normCandidate) return { score: 0, matchType: 'none' };
  if (normQuery === normCandidate) return { score: 1, matchType: 'exact' };

  const seqScore = sequenceSimilarity(normQuery, normCandidate);
  let containScore = 0;
  if (normCandidate.length >= MIN_DIRECT_CONTAINMENT_CHARS && normQuery.includes(normCandidate)) {
    const coverage = normCandidate.length / Math.max(1, normQuery.length);
    if (coverage >= MIN_CONTAINMENT_COVERAGE) {
      containScore = Math.min(0.95, 0.74 + 0.21 * coverage);
    }
  } else if (normQuery.length >= MIN_DIRECT_CONTAINMENT_CHARS && normCandidate.includes(normQuery)) {
    const coverage = normQuery.length / Math.max(1, normCandidate.length);
    if (coverage >= 0.65) {
      containScore = Math.min(0.92, 0.72 + 0.2 * coverage);
    }
  }

  const best = Math.max(seqScore, containScore);
  return {
    score: Number(best.toFixed(4)),
    matchType: containScore > seqScore ? 'containment' : 'fuzzy',
  };
}

/**
 * Matches a spoken/typed/OCR question against the local high-frequency QA bank.
 * Entries scoped to a specific positionId are checked only when matching the
 * active candidate preset; generic entries (empty positionId) always apply.
 */
export function matchQaBank(
  query,
  items = [],
  { positionId = '', minSimilarity = 0.72, maxCandidates = 3 } = {},
) {
  const normQuery = normalizeQuestionText(query);
  const threshold = Math.min(1, Math.max(0.4, Number(minSimilarity) || 0.72));
  const activePos = String(positionId || '').trim();
  if (!normQuery || !Array.isArray(items) || !items.length) {
    return {
      hit: false,
      score: 0,
      matchType: 'none',
      item: null,
      candidates: [],
      threshold,
    };
  }

  const scored = [];
  for (const raw of items) {
    const item = raw && typeof raw === 'object' ? raw : null;
    if (!item?.question || !item?.answer) continue;
    const itemPos = String(item.positionId || '').trim();
    if (itemPos && activePos && itemPos !== activePos) continue;

    const phrases = [item.question, ...(Array.isArray(item.aliases) ? item.aliases : [])];
    let bestPhraseScore = 0;
    let bestMatchType = 'none';
    for (const phrase of phrases) {
      const res = scoreSinglePhrase(normQuery, phrase);
      if (res.score > bestPhraseScore) {
        bestPhraseScore = res.score;
        bestMatchType = res.matchType;
      }
    }
    if (bestPhraseScore <= 0) continue;

    const posMatch = Boolean(activePos && itemPos && itemPos === activePos);
    const rankScore = Math.min(1, bestPhraseScore + (posMatch ? 0.01 : 0));
    scored.push({
      item,
      score: Number(bestPhraseScore.toFixed(4)),
      rankScore,
      matchType: bestMatchType,
      positionMatched: posMatch,
    });
  }

  scored.sort((a, b) => b.rankScore - a.rankScore || b.score - a.score);
  const top = scored[0] || null;
  const hit = Boolean(top && top.score >= threshold);

  return {
    hit,
    score: top ? top.score : 0,
    matchType: top ? top.matchType : 'none',
    item: hit ? top.item : null,
    candidates: scored.slice(0, Math.max(1, maxCandidates)).map((entry) => ({
      id: entry.item.id,
      question: entry.item.question,
      answer: entry.item.answer,
      positionId: entry.item.positionId || '',
      score: entry.score,
      matchType: entry.matchType,
    })),
    threshold,
  };
}
