export class AsrResponseError extends Error {}

const JSON_MIME_RE = /^(?:application|text)\/json$|^[a-z0-9.+-]+\/[a-z0-9.+-]+\+json$/i;
const PLAIN_TEXT_MIME_RE = /^text\/plain$/i;
const JSON_ARRAY_PREFIX_RE = /^\[\s*(?:\{|\[|"|true\b|false\b|null\b|-?\d|\]|$)/;
const HTML_BODY_RE = /^<(?:!doctype\s+html|html\b)/i;

function normalizeMediaType(contentType) {
  return String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function looksLikeJson(trimmed) {
  return trimmed.startsWith('{') || JSON_ARRAY_PREFIX_RE.test(trimmed);
}

function extractErrorMessage(errorValue) {
  if (typeof errorValue === 'string') return errorValue.trim();
  if (isPlainObject(errorValue) && typeof errorValue.message === 'string') {
    return errorValue.message.trim();
  }
  return '';
}

/**
 * Validates and extracts transcript text from Whisper-compatible JSON or plain-text ASR responses.
 * Rejects malformed JSON, non-object JSON payloads, invalid text/result field types, and HTML pages.
 */
export function parseAsrResponse(text, contentType = '') {
  const raw = String(text ?? '');
  const trimmed = raw.trim();
  const mediaType = normalizeMediaType(contentType);
  const isJsonMime = JSON_MIME_RE.test(mediaType);
  const isPlainMime = !mediaType || PLAIN_TEXT_MIME_RE.test(mediaType);

  if (!isJsonMime && !isPlainMime) {
    throw new AsrResponseError(`ASR 返回了不支持的响应类型（${mediaType}）`);
  }

  if (isJsonMime || looksLikeJson(trimmed)) {
    let payload;
    try {
      payload = JSON.parse(trimmed);
    } catch (error) {
      throw new AsrResponseError('ASR 返回了损坏的 JSON 响应', { cause: error });
    }

    if (!isPlainObject(payload)) {
      throw new AsrResponseError('ASR 返回的 JSON 顶层结构无效');
    }

    if (payload.error != null) {
      const detail = extractErrorMessage(payload.error);
      throw new AsrResponseError(detail ? `ASR 服务返回错误：${detail}` : 'ASR 服务返回错误');
    }

    if (Object.hasOwn(payload, 'text')) {
      if (typeof payload.text !== 'string') {
        throw new AsrResponseError('ASR 响应 JSON 的 text 字段类型无效');
      }
      return payload.text.trim();
    }

    if (Object.hasOwn(payload, 'result')) {
      if (typeof payload.result !== 'string') {
        throw new AsrResponseError('ASR 响应 JSON 的 result 字段类型无效');
      }
      return payload.result.trim();
    }

    throw new AsrResponseError('ASR 响应 JSON 缺少 text 字段');
  }

  if (HTML_BODY_RE.test(trimmed)) {
    throw new AsrResponseError('ASR 返回了网页内容而非转写文本');
  }

  return trimmed;
}
