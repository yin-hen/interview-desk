import { getConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import {
  assertCredentialOrigin,
  endpointOrigin,
  selectReusedKey,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';

const log = createLogger('embeddings');

const MAX_EMBEDDING_INPUT_CHARS = 2000;
const MAX_EMBEDDING_BATCH_SIZE = 16;

export function embeddingEndpoint(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('向量服务地址为空');
  if (/\/embeddings$/.test(base)) return base;
  if (/\/v\d+$/.test(base)) return `${base}/embeddings`;
  return `${base}/v1/embeddings`;
}

export function normalizeVector(values) {
  if (!Array.isArray(values) || !values.length) return [];
  let normSq = 0;
  for (let i = 0; i < values.length; i += 1) {
    const v = Number(values[i]);
    if (!Number.isFinite(v)) return [];
    normSq += v * v;
  }
  if (normSq <= 0) return [];
  const scale = 1 / Math.sqrt(normSq);
  const out = new Array(values.length);
  for (let i = 0; i < values.length; i += 1) {
    out[i] = Number((Number(values[i]) * scale).toFixed(6));
  }
  return out;
}

export function resolveEmbeddingTarget(config = getConfig(), override = {}) {
  const knowledge = { ...(config.knowledge || {}), ...(override || {}) };
  const llm = config.llm || {};
  const baseUrl = String(knowledge.embeddingBaseUrl || '').trim();
  const model = String(knowledge.embeddingModel || '').trim();
  const reuseLlmKey = knowledge.embeddingReuseLlmKey === true;
  const rawKey = String(knowledge.embeddingApiKey || '').trim();
  const localOnly = config.network?.localOnly === true;

  if (!baseUrl) {
    throw new Error('向量服务 Base URL 未配置');
  }
  if (!model) {
    throw new Error('向量模型名称不能为空');
  }

  const requestUrl = embeddingEndpoint(baseUrl);
  const parsedUrl = validateEndpoint(requestUrl, {
    localOnly,
    allowWebSocket: false,
    label: '向量服务',
  });

  const apiKey = String(
    selectReusedKey({
      targetBaseUrl: baseUrl,
      llmBaseUrl: llm.baseUrl,
      serviceKey: rawKey,
      llmKey: llm.apiKey,
      reuseLlmKey,
      label: '向量服务',
    }) || '',
  ).trim();

  const apiKeyOrigin = rawKey
    ? String(knowledge.embeddingApiKeyOrigin || '').trim()
    : reuseLlmKey && apiKey
      ? String(llm.apiKeyOrigin || '').trim()
      : '';

  if (apiKey) {
    assertCredentialOrigin({
      apiKey,
      apiKeyOrigin,
      endpoint: parsedUrl,
      label: '向量服务',
    });
  }

  return {
    baseUrl,
    requestUrl: parsedUrl.toString(),
    model,
    apiKey,
    timeoutMs: Math.min(10000, Math.max(150, Number(knowledge.embeddingTimeoutMs) || 800)),
  };
}

/**
 * Generates L2-normalized embedding vectors from an OpenAI-compatible or Ollama /v1/embeddings API.
 */
export async function embedTexts(
  texts,
  { config = getConfig(), override = {}, timeoutMs, signal } = {},
) {
  const list = Array.isArray(texts) ? texts.map((t) => String(t || '').trim()) : [];
  if (!list.length) return [];

  const target = resolveEmbeddingTarget(config, override);
  const effectiveTimeout = Math.max(150, Number(timeoutMs ?? target.timeoutMs) || 800);
  const maxBytes = config.network?.maxResponseBytes || 8 * 1024 * 1024;
  const headers = { 'content-type': 'application/json' };
  if (target.apiKey) headers.authorization = `Bearer ${target.apiKey}`;

  const vectors = [];
  for (let offset = 0; offset < list.length; offset += MAX_EMBEDDING_BATCH_SIZE) {
    const batch = list
      .slice(offset, offset + MAX_EMBEDDING_BATCH_SIZE)
      .map((item) => (item || ' ').slice(0, MAX_EMBEDDING_INPUT_CHARS));

    const response = await fetch(target.requestUrl, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: target.model,
        input: batch.length === 1 ? batch[0] : batch,
      }),
      signal: requestSignal(signal, effectiveTimeout),
      redirect: 'error',
    });

    const bodyText = await readTextLimited(response, maxBytes);
    if (!response.ok) {
      let detail = bodyText.slice(0, 200);
      try {
        const errJson = JSON.parse(bodyText);
        detail = errJson?.error?.message || errJson?.error || detail;
      } catch {
        // Use trimmed raw body when error is plain text.
      }
      throw new Error(`向量接口返回 ${response.status}: ${detail}`);
    }

    let parsed;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      throw new Error('向量接口返回了无效 JSON');
    }

    let batchVectors = [];
    if (Array.isArray(parsed?.data)) {
      const sorted = [...parsed.data].sort((a, b) => (Number(a?.index) || 0) - (Number(b?.index) || 0));
      batchVectors = sorted.map((item) => normalizeVector(item?.embedding));
    } else if (Array.isArray(parsed?.embedding)) {
      batchVectors = [normalizeVector(parsed.embedding)];
    }

    if (batchVectors.length !== batch.length || batchVectors.some((v) => !v.length)) {
      throw new Error('向量接口返回维度不匹配或为空');
    }
    vectors.push(...batchVectors);
  }

  return vectors;
}

export async function testEmbeddingService(draft = {}) {
  const {
    embeddingBaseUrl,
    embeddingModel,
    embeddingReuseLlmKey,
    embeddingTimeoutMs,
    embeddingApiKey,
  } = draft;
  const config = getConfig();
  const override = {};
  if (typeof embeddingBaseUrl === 'string') override.embeddingBaseUrl = embeddingBaseUrl;
  if (typeof embeddingModel === 'string') override.embeddingModel = embeddingModel;
  if (typeof embeddingReuseLlmKey === 'boolean') override.embeddingReuseLlmKey = embeddingReuseLlmKey;
  if (Number.isFinite(embeddingTimeoutMs)) override.embeddingTimeoutMs = embeddingTimeoutMs;
  if (typeof embeddingApiKey === 'string') {
    override.embeddingApiKey = embeddingApiKey.trim();
    if (override.embeddingApiKey) {
      const candidateBaseUrl = override.embeddingBaseUrl ?? config.knowledge?.embeddingBaseUrl;
      try {
        override.embeddingApiKeyOrigin = endpointOrigin(candidateBaseUrl);
      } catch {
        override.embeddingApiKeyOrigin = '';
      }
    } else {
      override.embeddingApiKeyOrigin = '';
    }
  }
  const startedAt = Date.now();
  const target = resolveEmbeddingTarget(config, override);
  const vectors = await embedTexts(['测试向量模型连通性与中英文混合检索 embedding test'], {
    config,
    override,
    timeoutMs: Math.max(4000, Number(target.timeoutMs) || 800),
  });
  const dimensions = vectors[0]?.length || 0;
  if (!dimensions) {
    throw new Error('未返回有效向量');
  }
  const latencyMs = Math.max(0, Date.now() - startedAt);
  log.info('embedding test succeeded', {
    model: target.model,
    dimensions,
    latencyMs,
  });
  return {
    ok: true,
    model: target.model,
    baseUrl: target.baseUrl,
    dimensions,
    latencyMs,
  };
}
