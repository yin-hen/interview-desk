import { randomUUID } from 'node:crypto';
import {
  formatStageTimingSummary,
  normalizeStageTiming,
} from './latency-metrics.mjs';

export const DEFAULT_HISTORY_MAX_ENTRIES = 200;
export const LEGACY_SESSION_ID = 'default';

function trimText(value, maxLength) {
  return String(value ?? '').slice(0, maxLength);
}

function preview(value, maxLength = 160) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > maxLength ? `${text.slice(0, maxLength)}…` : text;
}

function sanitizeRagSources(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((item) => item && typeof item === 'object')
    .slice(0, 8)
    .map((item) => ({
      docId: trimText(item.docId, 80),
      docTitle: trimText(item.docTitle, 120),
      chunkTitle: trimText(item.chunkTitle, 160),
      category: trimText(item.category, 32),
      retrievalChannel: trimText(item.retrievalChannel || item.channel, 24),
      score: Number.isFinite(Number(item.score)) ? Number(Number(item.score).toFixed(3)) : 0,
      snippet: trimText(item.snippet || item.text, 240),
      text: trimText(item.text || item.snippet, 600),
    }));
}

function sanitizeQaMatch(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const question = trimText(raw.question, 300);
  if (!question && !raw.id) return null;
  return {
    id: trimText(raw.id, 64),
    question,
    score: Number.isFinite(Number(raw.score)) ? Number(Number(raw.score).toFixed(4)) : 0,
    matchType: trimText(raw.matchType, 24),
    positionId: trimText(raw.positionId, 48),
  };
}

export function createHistoryEntry(input = {}) {
  const kind = input.kind === 'screenshot' ? 'screenshot' : 'qa';
  const source = ['voice', 'manual', 'screenshot', 'tray'].includes(input.source)
    ? input.source
    : 'manual';
  const status = input.status === 'skipped' ? 'skipped' : 'ok';
  const knowledgeMode = [
    'qa-direct',
    'rag-llm',
    'qa-hint-llm',
    'llm',
    'local-recall',
    'local-empty',
    'profile-only',
  ].includes(input.knowledgeMode)
    ? input.knowledgeMode
    : '';
  return {
    id: String(input.id || randomUUID()),
    at: String(input.at || new Date().toISOString()),
    kind,
    source,
    status,
    question: trimText(input.question, 12000),
    answer: trimText(input.answer, 24000),
    template: trimText(input.template, 32),
    templateLabel: trimText(input.templateLabel, 32),
    visionMode: input.visionMode === 'vision' ? 'vision' : input.visionMode === 'ocr' ? 'ocr' : '',
    gateStatus: trimText(input.gateStatus, 32),
    gateScore: Number.isFinite(Number(input.gateScore)) ? Number(input.gateScore) : null,
    filePath: trimText(input.filePath, 1024),
    screenshotMissing: Boolean(input.screenshotMissing),
    ocrText: trimText(input.ocrText, 12000),
    message: trimText(input.message, 1200),
    starred: Boolean(input.starred),
    sessionId: trimText(input.sessionId, 80),
    sessionTitle: trimText(input.sessionTitle, 120),
    knowledgeMode,
    qaMatch: sanitizeQaMatch(input.qaMatch),
    ragSources: sanitizeRagSources(input.ragSources),
    timing: normalizeStageTiming(input.timing),
  };
}

export function summarizeHistoryEntry(entry) {
  return {
    id: entry.id,
    at: entry.at,
    kind: entry.kind,
    source: entry.source,
    status: entry.status,
    templateLabel: entry.templateLabel,
    questionPreview: preview(entry.question, 120),
    answerPreview: preview(entry.answer || entry.message, 180),
    answerChars: entry.answer.length,
    filePath: entry.filePath,
    screenshotMissing: Boolean(entry.screenshotMissing),
    starred: Boolean(entry.starred),
    sessionId: entry.sessionId || '',
    sessionTitle: entry.sessionTitle || '',
    knowledgeMode: entry.knowledgeMode || '',
    qaScore: entry.qaMatch?.score ?? null,
    ragSourceCount: Array.isArray(entry.ragSources) ? entry.ragSources.length : 0,
    timing: entry.timing || null,
    timingSummary: formatStageTimingSummary(entry.timing, { compact: true }),
  };
}

export function filterHistoryEntries(
  entries,
  { query = '', source = 'all', status = 'all', starredOnly = false, sessionId = 'all' } = {},
) {
  const list = Array.isArray(entries) ? entries : [];
  const keyword = String(query || '').trim().toLowerCase();
  const wantedSource = String(source || 'all').trim();
  const wantedStatus = String(status || 'all').trim();
  const wantedSession = String(sessionId || 'all').trim();

  return list.filter((entry) => {
    if (!entry) return false;
    if (starredOnly && !entry.starred) return false;
    if (wantedSource && wantedSource !== 'all' && entry.source !== wantedSource) return false;
    if (wantedStatus && wantedStatus !== 'all' && entry.status !== wantedStatus) return false;
    if (wantedSession && wantedSession !== 'all') {
      const entrySession = entry.sessionId || LEGACY_SESSION_ID;
      if (entrySession !== wantedSession) return false;
    }
    if (!keyword) return true;
    const haystack = [
      entry.question,
      entry.answer,
      entry.message,
      entry.templateLabel,
      entry.ocrText,
      entry.sessionTitle,
    ]
      .filter(Boolean)
      .join('\n')
      .toLowerCase();
    return haystack.includes(keyword);
  });
}

function normalizeObserverSnapshot(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const counts = raw.counts && typeof raw.counts === 'object' ? raw.counts : {};
  return {
    transcribed: Math.max(0, Number(counts.transcribed ?? raw.transcribed) || 0),
    merged: Math.max(0, Number(counts.merged ?? raw.merged) || 0),
    answered: Math.max(0, Number(counts.answered ?? raw.answered) || 0),
    qaDirectHits: Math.max(0, Number(counts.qaDirectHits ?? raw.qaDirectHits) || 0),
    ragHits: Math.max(0, Number(counts.ragHits ?? raw.ragHits) || 0),
    llmErrors: Math.max(0, Number(counts.llmErrors ?? raw.llmErrors) || 0),
    discardsTotal: Math.max(0, Number(counts.discardsTotal ?? raw.discardsTotal) || 0),
    filteredTotal: Math.max(0, Number(counts.filteredTotal ?? raw.filteredTotal) || 0),
    discardByReason:
      counts.discardByReason && typeof counts.discardByReason === 'object'
        ? { ...counts.discardByReason }
        : raw.discardByReason && typeof raw.discardByReason === 'object'
          ? { ...raw.discardByReason }
          : {},
    filterByReason:
      counts.filterByReason && typeof counts.filterByReason === 'object'
        ? { ...counts.filterByReason }
        : raw.filterByReason && typeof raw.filterByReason === 'object'
          ? { ...raw.filterByReason }
          : {},
  };
}

export function createSessionRecord(input = {}) {
  return {
    id: trimText(input.id || '', 80),
    title: trimText(input.title || '', 120),
    startedAt: trimText(input.startedAt || '', 64),
    endedAt: trimText(input.endedAt || '', 64),
    observer: normalizeObserverSnapshot(input.observer),
  };
}

export function normalizeHistorySessions(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && item.id)
    .map((item) => createSessionRecord(item));
}

function averageMetric(entries, key) {
  let sum = 0;
  let count = 0;
  for (const entry of entries) {
    const val = entry?.timing?.[key];
    if (val == null || !Number.isFinite(Number(val))) continue;
    sum += Number(val);
    count += 1;
  }
  return count ? Math.round(sum / count) : null;
}

export function summarizeHistorySessions(entries, storedSessions = []) {
  const metaById = new Map();
  for (const meta of normalizeHistorySessions(storedSessions)) {
    metaById.set(meta.id, meta);
  }
  const groups = new Map();
  for (const entry of Array.isArray(entries) ? entries : []) {
    if (!entry) continue;
    const key = entry.sessionId || LEGACY_SESSION_ID;
    let group = groups.get(key);
    if (!group) {
      group = [];
      groups.set(key, group);
    }
    group.push(entry);
  }

  const summaries = [];
  for (const [id, list] of groups.entries()) {
    const meta = metaById.get(id);
    const asc = [...list].sort((a, b) => String(a.at).localeCompare(String(b.at)));
    const firstAt = meta?.startedAt || asc[0]?.at || '';
    const lastEntryAt = asc[asc.length - 1]?.at || '';
    const endedAt = meta?.endedAt || lastEntryAt;
    const title =
      meta?.title ||
      asc.find((item) => item.sessionTitle)?.sessionTitle ||
      (id === LEGACY_SESSION_ID ? '未分场次 / 默认记录' : `面试场次 ${id.slice(0, 8)}`);
    const averages = normalizeStageTiming({
      vadMs: averageMetric(asc, 'vadMs'),
      queueWaitMs: averageMetric(asc, 'queueWaitMs'),
      asrFirstPartialMs: averageMetric(asc, 'asrFirstPartialMs'),
      asrMs: averageMetric(asc, 'asrMs'),
      mergeWaitMs: averageMetric(asc, 'mergeWaitMs'),
      ragMs: averageMetric(asc, 'ragMs'),
      ocrMs: averageMetric(asc, 'ocrMs'),
      llmTtftMs: averageMetric(asc, 'llmTtftMs'),
      llmTotalMs: averageMetric(asc, 'llmTotalMs'),
      totalMs: averageMetric(asc, 'totalMs'),
    });
    summaries.push({
      id,
      title,
      startedAt: firstAt,
      endedAt,
      lastAt: lastEntryAt,
      qaCount: asc.length,
      okCount: asc.filter((item) => item.status === 'ok').length,
      skippedCount: asc.filter((item) => item.status === 'skipped').length,
      starredCount: asc.filter((item) => item.starred).length,
      averages,
      timingSummary: formatStageTimingSummary(averages, { compact: false }),
      observer: meta?.observer || null,
    });
  }

  summaries.sort((a, b) => String(b.lastAt || b.startedAt).localeCompare(String(a.lastAt || a.startedAt)));
  return summaries;
}

export function serializeHistoryMarkdown(
  entries,
  { title = '面试助手 问答复盘笔记', session = null } = {},
) {
  const SOURCE_LABELS = {
    voice: '语音',
    manual: '手动',
    screenshot: '截图',
    tray: '托盘',
  };
  const STATUS_LABELS = {
    ok: '已回答',
    skipped: '未识别题目',
  };
  const list = Array.isArray(entries) ? entries : [];
  const lines = [
    `# ${session?.title ? `${title} · ${session.title}` : title}`,
    '',
    `导出时间：${new Date().toISOString()} · 共 ${list.length} 条记录`,
  ];
  if (session) {
    lines.push(
      `场次时间：${session.startedAt || '-'} ~ ${session.endedAt || session.lastAt || '进行中'}`,
    );
    if (session.timingSummary) {
      lines.push(`平均阶段耗时：${session.timingSummary}`);
    }
    if (session.observer) {
      const obs = session.observer;
      lines.push(
        `管线统计：转写 ${obs.transcribed} 次 · 拼接 ${obs.merged} 次 · 作答 ${obs.answered} 题 · 丢弃 ${obs.discardsTotal} 次 · 过滤 ${obs.filteredTotal} 次`,
      );
    }
  }
  lines.push('');
  list.forEach((entry, index) => {
    const sourceLabel = SOURCE_LABELS[entry.source] || entry.source || '未知';
    const statusLabel = STATUS_LABELS[entry.status] || entry.status || '';
    const starTag = entry.starred ? ' ★已收藏' : '';
    const templateTag = entry.templateLabel ? ` · ${entry.templateLabel}` : '';
    const knowledgeTag =
      entry.knowledgeMode === 'qa-direct'
        ? ` · 题库直出${entry.qaMatch?.score ? `(${Math.round(entry.qaMatch.score * 100)}%)` : ''}`
        : Array.isArray(entry.ragSources) && entry.ragSources.length
          ? ` · 本地RAG(${entry.ragSources.length})`
          : '';
    lines.push(`## ${index + 1}. ${entry.at} · ${sourceLabel} · ${statusLabel}${templateTag}${knowledgeTag}${starTag}`);
    const timingSummary = formatStageTimingSummary(entry.timing, { includeVad: true });
    if (timingSummary) {
      lines.push('');
      lines.push(`*阶段耗时：${timingSummary}*`);
    }
    if (Array.isArray(entry.ragSources) && entry.ragSources.length) {
      lines.push('');
      lines.push('*参考来源：*');
      entry.ragSources.forEach((src, srcIdx) => {
        const sec = src.chunkTitle && src.chunkTitle !== src.docTitle ? ` · ${src.chunkTitle}` : '';
        lines.push(`- [${srcIdx + 1}] 《${src.docTitle}》${sec}（相关度 ${Number(src.score || 0).toFixed(2)}）`);
      });
    }
    lines.push('');
    lines.push('### 问题');
    lines.push('');
    lines.push(String(entry.question || '（无问题）').trim());
    lines.push('');
    lines.push('### 答案');
    lines.push('');
    lines.push(String(entry.answer || entry.message || '（未生成答案）').trim());
    lines.push('');
    lines.push('---');
    lines.push('');
  });
  return lines.join('\n');
}

export function appendHistoryEntry(entries, entry, { maxEntries } = {}) {
  const limit = Math.max(
    1,
    Math.min(
      1000,
      Number.isFinite(Number(maxEntries))
        ? Number(maxEntries)
        : DEFAULT_HISTORY_MAX_ENTRIES,
    ),
  );
  return [entry, ...entries.filter((item) => item?.id !== entry.id)].slice(0, limit);
}

export function normalizeHistoryEntries(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item) => item && typeof item === 'object' && item.id && item.at)
    .map((item) => createHistoryEntry(item));
}

/**
 * 只导出问答题（问题 + 回答），按面试先后顺序排列，不带耗时 / 来源等复盘信息。
 */
export function serializeSessionQaMarkdown(entries, { session = null } = {}) {
  const list = (Array.isArray(entries) ? [...entries] : []).sort((a, b) =>
    String(a?.at || '').localeCompare(String(b?.at || '')),
  );
  const lines = [
    `# ${session?.title ? `面试问答 · ${session.title}` : '面试问答'}`,
    '',
    `导出时间：${new Date().toISOString()} · 共 ${list.length} 题`,
  ];
  if (session?.startedAt) {
    lines.push(`场次时间：${session.startedAt} ~ ${session.endedAt || session.lastAt || '进行中'}`);
  }
  lines.push('');
  list.forEach((entry, index) => {
    lines.push(`## 第 ${index + 1} 题`);
    lines.push('');
    lines.push('**问：**');
    lines.push('');
    lines.push(String(entry?.question || entry?.questionPreview || '（无问题）').trim());
    lines.push('');
    lines.push('**答：**');
    lines.push('');
    lines.push(String(entry?.answer || entry?.message || '（没有答案）').trim());
    lines.push('');
  });
  return lines.join('\n');
}
