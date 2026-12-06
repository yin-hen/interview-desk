import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import {
  assertCredentialOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';
import { createSseParser, LlmStreamError } from '../shared/sse.mjs';

const log = createLogger('llm');

function endpoint(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('LLM baseUrl is not configured');
  if (/\/chat\/completions$/.test(base)) return base;
  if (/\/v\d+$/.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

export async function streamChat({
  messages,
  onDelta,
  onMetrics,
  signal,
  baseUrl,
  apiKey,
  apiKeyOrigin,
  model,
  temperature,
}) {
  const config = getConfig();
  const { llm } = config;
  const resolvedBaseUrl = String(baseUrl ?? llm.baseUrl).trim();
  const resolvedApiKey = String(apiKey ?? llm.apiKey).trim();
  const resolvedModel = String(model ?? llm.model).trim();
  if (!resolvedModel) throw new Error('LLM model is empty');

  const requestUrl = endpoint(resolvedBaseUrl);
  const parsed = validateEndpoint(requestUrl, {
    localOnly: config.network?.localOnly === true,
    label: 'LLM',
  });
  assertCredentialOrigin({
    apiKey: resolvedApiKey,
    apiKeyOrigin: apiKeyOrigin ?? llm.apiKeyOrigin,
    endpoint: parsed,
    label: 'LLM',
  });

  const headers = { 'content-type': 'application/json' };
  if (resolvedApiKey) headers.authorization = `Bearer ${resolvedApiKey}`;

  const startedAt = Date.now();
  let firstTokenAt = 0;

  const response = await fetch(parsed, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: resolvedModel,
      stream: true,
      temperature: Number(temperature ?? llm.temperature),
      messages,
    }),
    signal: requestSignal(signal, config.network?.requestTimeoutMs),
    redirect: 'error',
  });

  if (!response.ok) {
    await readTextLimited(response, 64 * 1024).catch(() => '');
    throw new Error(`LLM ${response.status}`);
  }

  if (!response.body) throw new LlmStreamError('模型没有返回答案正文');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parser = createSseParser((delta) => {
    if (!firstTokenAt && delta) firstTokenAt = Date.now();
    onDelta?.(delta);
  });
  const maxBytes = Math.max(
    64 * 1024,
    Number(config.network?.maxResponseBytes) || 8 * 1024 * 1024,
  );
  let receivedBytes = 0;

  let reachedEof = false;
  try {
    while (!parser.done) {
      const chunk = await reader.read();
      if (chunk.done) {
        reachedEof = true;
        break;
      }
      receivedBytes += chunk.value.byteLength;
      if (receivedBytes > maxBytes) {
        throw new LlmStreamError(`模型响应超过上限（${maxBytes} 字节）`);
      }
      parser.push(decoder.decode(chunk.value, { stream: true }));
    }

    parser.push(decoder.decode());
    const full = parser.flush();
    const totalMs = Math.max(0, Date.now() - startedAt);
    const ttftMs = firstTokenAt ? Math.max(0, firstTokenAt - startedAt) : totalMs;
    const metrics = {
      ttftMs,
      totalMs,
      chars: full.length,
      bytes: receivedBytes,
    };
    onMetrics?.(metrics);
    log.info('completion finished', { chars: full.length, ttftMs, totalMs });
    return full;
  } finally {
    if (!reachedEof) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
