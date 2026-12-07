export const DEFAULT_ANSWER_MODE = 'rag-llm';

export const ANSWER_MODES = {
  'profile-llm': {
    id: 'profile-llm',
    shortLabel: '仅简历LLM',
    description: '只携带个人简历、目标 JD 与会话历史直接由大模型作答，不检索本地题库或文档。',
    usesKnowledgeRecall: false,
    usesLlmPolish: true,
    fallbackToRecallOnLlmError: false,
  },
  'local-recall': {
    id: 'local-recall',
    shortLabel: '纯本地召回',
    description: '使用本地题库和 BM25 检索原文，仅在向量服务位于本机时使用混合检索。截图使用 Windows OCR。',
    usesKnowledgeRecall: true,
    usesLlmPolish: false,
    fallbackToRecallOnLlmError: false,
  },
  'rag-llm': {
    id: 'rag-llm',
    shortLabel: '召回+润色',
    description:
      '先在召回小框秒级展示本地完整召回片段，再交由大模型结合简历润色；网络波动时自动用召回原文兜底。',
    usesKnowledgeRecall: true,
    usesLlmPolish: true,
    fallbackToRecallOnLlmError: true,
  },
};

export const ANSWER_MODE_IDS = [DEFAULT_ANSWER_MODE, ...Object.keys(ANSWER_MODES).filter((id) => id !== DEFAULT_ANSWER_MODE)];

export function answerModeOptionLabel(id) {
  const mode = normalizeAnswerMode(id);
  return ANSWER_MODES[mode].shortLabel + (mode === DEFAULT_ANSWER_MODE ? '（推荐）' : '');
}

export function normalizeAnswerMode(value) {
  const key = String(value || '').trim().toLowerCase();
  return ANSWER_MODES[key] ? key : DEFAULT_ANSWER_MODE;
}

/**
 * Formats recalled QA hints and local RAG chunks into structured Markdown
 * readable directly by the candidate during local-only recall or LLM fallback.
 */
export function formatRecallFallbackMarkdown(
  ragSources = [],
  qaMatch = null,
  { qaHintAnswer = '', prefixNotice = '' } = {},
) {
  const parts = [];
  if (prefixNotice) parts.push(prefixNotice.trim());

  const hintBody = String(qaHintAnswer || '').trim();
  if (hintBody) {
    const scoreTag = qaMatch?.score
      ? `（相似度 ${Math.round(Number(qaMatch.score) * 100)}%）`
      : '';
    const qTitle = qaMatch?.question ? `：${qaMatch.question}` : '';
    parts.push(`#### 高频题库参考${scoreTag}${qTitle}\n${hintBody}`);
  }

  const list = Array.isArray(ragSources) ? ragSources : [];
  list.forEach((src, index) => {
    const body = String(src?.text || src?.snippet || '').trim();
    if (!body) return;
    const sec =
      src?.chunkTitle && src.chunkTitle !== src.docTitle ? ` · ${src.chunkTitle}` : '';
    const chLabel =
      src?.retrievalChannel === 'hybrid'
        ? ' · 混合'
        : src?.retrievalChannel === 'semantic'
          ? ' · 语义'
          : '';
    const score = Number.isFinite(Number(src?.score)) ? Number(src.score).toFixed(2) : '';
    const meta = score ? `（相关度 ${score}${chLabel}）` : '';
    parts.push(`#### [${index + 1}] 《${src?.docTitle || '本地文档'}》${sec}${meta}\n${body}`);
  });

  return parts.join('\n\n').trim();
}
