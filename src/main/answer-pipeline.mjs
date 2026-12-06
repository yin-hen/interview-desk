import {
  formatRecallFallbackMarkdown,
  normalizeAnswerMode,
} from '../shared/answer-modes.mjs';

/**
 * Decouples the three answering modes:
 * 1) `profile-llm`: candidate resume/JD + conversation prior directly to LLM.
 * 2) `local-recall`: local QA bank + hybrid RAG recall without invoking LLM.
 * 3) `rag-llm`: local recall first (for immediate UI preview & error fallback), then LLM polish.
 */
export function createAnswerPipeline({
  getConfig,
  getConversationPrior,
  lookupKnowledge,
  buildMessages,
  buildScreenshotMessages,
  emitDirectAnswer,
  runLlmCompletion,
}) {
  async function executeProfileLlm({ question, meta = {}, signal }) {
    const prior = getConversationPrior();
    return runLlmCompletion({
      question,
      signal,
      messages: buildMessages(question, prior, { ragContext: '' }),
      meta: {
        ...meta,
        answerMode: 'profile-llm',
        ragMs: 0,
        knowledgeMode: 'profile-only',
        ragChannel: '',
        ragFallbackReason: '',
        qaMatch: null,
        qaHintAnswer: '',
        ragSources: [],
      },
    });
  }

  async function executeLocalRecall({ question, meta = {}, signal }) {
    const config = getConfig();
    const knowledge = await lookupKnowledge(question, {
      positionId: config.candidate?.activePresetId || '',
      knowledgeConfig: { ...(config.knowledge || {}) },
      localOnly: true,
      signal,
      allowQaDirect: meta.bypassQaBank !== true,
    });
    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }

    if (knowledge.knowledgeMode === 'qa-direct' && knowledge.qaDirectAnswer) {
      return emitDirectAnswer({
        question,
        answer: knowledge.qaDirectAnswer,
        meta: {
          ...meta,
          answerMode: 'local-recall',
          ragMs: knowledge.ragMs,
          knowledgeMode: 'qa-direct',
          ragChannel: 'qa-bank',
          ragFallbackReason: '',
          qaMatch: knowledge.qaMatch,
          qaHintAnswer: knowledge.qaHintAnswer || knowledge.qaDirectAnswer,
          ragSources: [],
        },
      });
    }

    if (knowledge.ragHits.length > 0 || knowledge.qaHintAnswer) {
      const answerText = formatRecallFallbackMarkdown(knowledge.ragHits, knowledge.qaMatch, {
        qaHintAnswer: knowledge.qaHintAnswer,
      });
      return emitDirectAnswer({
        question,
        answer: answerText,
        meta: {
          ...meta,
          answerMode: 'local-recall',
          ragMs: knowledge.ragMs,
          knowledgeMode: 'local-recall',
          ragChannel: knowledge.ragChannel || 'lexical',
          ragFallbackReason: knowledge.ragFallbackReason || '',
          qaMatch: knowledge.qaMatch,
          qaHintAnswer: knowledge.qaHintAnswer || '',
          ragSources: knowledge.ragHits,
        },
      });
    }

    return emitDirectAnswer({
      question,
      answer:
        '本地知识库暂未召回匹配内容（当前为纯本地召回模式，未调用大模型）。可点击上方「改用 LLM 作答」或切换为「召回 + 润色」。',
      meta: {
        ...meta,
        answerMode: 'local-recall',
        ragMs: knowledge.ragMs,
        knowledgeMode: 'local-empty',
        ragChannel: knowledge.ragChannel || 'lexical',
        ragFallbackReason: knowledge.ragFallbackReason || '',
        qaMatch: null,
        qaHintAnswer: '',
        ragSources: [],
      },
    });
  }

  async function executeRagLlm({ question, meta = {}, signal }) {
    const config = getConfig();
    const knowledge = await lookupKnowledge(question, {
      positionId: config.candidate?.activePresetId || '',
      knowledgeConfig: config.knowledge,
      signal,
      allowQaDirect: meta.bypassQaBank !== true,
    });
    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }

    if (knowledge.knowledgeMode === 'qa-direct' && knowledge.qaDirectAnswer) {
      return emitDirectAnswer({
        question,
        answer: knowledge.qaDirectAnswer,
        meta: {
          ...meta,
          answerMode: 'rag-llm',
          ragMs: knowledge.ragMs,
          knowledgeMode: 'qa-direct',
          ragChannel: 'qa-bank',
          ragFallbackReason: '',
          qaMatch: knowledge.qaMatch,
          qaHintAnswer: knowledge.qaHintAnswer || knowledge.qaDirectAnswer,
          ragSources: [],
        },
      });
    }

    const prior = getConversationPrior();
    return runLlmCompletion({
      question,
      signal,
      messages: buildMessages(question, prior, { ragContext: knowledge.ragContext }),
      meta: {
        ...meta,
        answerMode: 'rag-llm',
        ragMs: knowledge.ragMs,
        knowledgeMode: knowledge.knowledgeMode,
        ragChannel: knowledge.ragChannel || 'lexical',
        ragFallbackReason: knowledge.ragFallbackReason || '',
        qaMatch: knowledge.qaMatch,
        qaHintAnswer: knowledge.qaHintAnswer || '',
        ragSources: knowledge.ragHits,
      },
    });
  }

  const TEXT_STRATEGIES = {
    'profile-llm': executeProfileLlm,
    'local-recall': executeLocalRecall,
    'rag-llm': executeRagLlm,
  };

  async function answerText(question, meta = {}, signal) {
    const config = getConfig();
    const answerMode = normalizeAnswerMode(meta.answerMode ?? config.llm?.answerMode);
    const strategy = TEXT_STRATEGIES[answerMode] || executeRagLlm;
    return strategy({ question, meta: { ...meta, answerMode }, signal });
  }

  async function answerScreenshot({
    prepared,
    question,
    streamOptions = {},
    meta = {},
    signal,
  }) {
    const config = getConfig();
    const answerMode = normalizeAnswerMode(meta.answerMode ?? config.llm?.answerMode);
    const useRag =
      answerMode !== 'profile-llm' &&
      (prepared.mode !== 'vision' || answerMode === 'local-recall') &&
      Boolean(prepared.ocrText?.trim());

    const knowledge = useRag
      ? await lookupKnowledge(prepared.ocrText.slice(0, 1200), {
          positionId: config.candidate?.activePresetId || '',
          knowledgeConfig: config.knowledge,
          localOnly: answerMode === 'local-recall',
          signal,
          allowQaDirect: false,
        })
      : {
          knowledgeMode: answerMode === 'profile-llm' ? 'profile-only' : '',
          ragChannel: '',
          ragFallbackReason: '',
          qaMatch: null,
          qaHintAnswer: '',
          ragHits: [],
          ragContext: '',
          ragMs: 0,
        };

    if (signal?.aborted) {
      return { ok: false, aborted: true };
    }

    if (answerMode === 'local-recall') {
      const hasHits = knowledge.ragHits.length > 0 || Boolean(knowledge.qaHintAnswer);
      const localText = hasHits
        ? formatRecallFallbackMarkdown(knowledge.ragHits, knowledge.qaMatch, {
            qaHintAnswer: knowledge.qaHintAnswer,
          })
        : '本地知识库暂未召回与截图内容匹配的文档（当前为纯本地召回模式）。可点击「改用 LLM 作答」。';
      return emitDirectAnswer({
        question,
        answer: localText,
        meta: {
          ...meta,
          answerMode,
          ragMs: knowledge.ragMs,
          knowledgeMode: hasHits ? 'local-recall' : 'local-empty',
          ragChannel: knowledge.ragChannel || 'lexical',
          ragFallbackReason: knowledge.ragFallbackReason || '',
          qaMatch: knowledge.qaMatch,
          qaHintAnswer: knowledge.qaHintAnswer || '',
          ragSources: knowledge.ragHits,
        },
      });
    }

    const prior = getConversationPrior();
    return runLlmCompletion({
      question,
      signal,
      messages: buildScreenshotMessages(prepared, prior, { ragContext: knowledge.ragContext }),
      streamOptions,
      meta: {
        ...meta,
        answerMode,
        ragMs: knowledge.ragMs,
        knowledgeMode: knowledge.knowledgeMode,
        ragChannel: knowledge.ragChannel || '',
        ragFallbackReason: knowledge.ragFallbackReason || '',
        qaMatch: knowledge.qaMatch,
        qaHintAnswer: knowledge.qaHintAnswer || '',
        ragSources: knowledge.ragHits,
      },
    });
  }

  return {
    answerText,
    answerScreenshot,
  };
}
