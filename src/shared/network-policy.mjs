const LOOPBACK_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  '::1',
  '[::1]',
  '0:0:0:0:0:0:0:1',
]);

function normalizedHost(hostname) {
  return String(hostname || '').trim().toLowerCase();
}

export function isLoopbackHost(hostname) {
  const host = normalizedHost(hostname);
  if (LOOPBACK_HOSTS.has(host)) return true;
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!ipv4) return false;
  const octets = ipv4.slice(1).map(Number);
  return octets.every((part) => part >= 0 && part <= 255) && octets[0] === 127;
}

export function endpointOrigin(rawUrl) {
  return new URL(String(rawUrl || '').trim()).origin;
}

function normalizedOriginForComparison(rawUrl, { allowWebSocket = false } = {}) {
  const parsed = new URL(String(rawUrl || '').trim());
  if (!allowWebSocket) return parsed.origin;
  const protocol =
    parsed.protocol === 'wss:'
      ? 'https:'
      : parsed.protocol === 'ws:'
        ? 'http:'
        : parsed.protocol;
  return `${protocol}//${parsed.host}`;
}

export function validateEndpoint(
  rawUrl,
  { localOnly, allowWebSocket = false, label = '服务', allowEmpty = false } = {},
) {
  if (typeof localOnly !== 'boolean') {
    throw new Error('缺少网络模式');
  }
  const value = String(rawUrl || '').trim();
  if (!value) {
    if (allowEmpty) return null;
    throw new Error(`${label}地址为空`);
  }

  let endpoint;
  try {
    endpoint = new URL(value);
  } catch {
    throw new Error(`${label}地址格式无效`);
  }
  const allowedProtocols = allowWebSocket
    ? ['http:', 'https:', 'ws:', 'wss:']
    : ['http:', 'https:'];
  if (!allowedProtocols.includes(endpoint.protocol)) {
    throw new Error(allowWebSocket ? `${label}只支持 HTTP/HTTPS/WS/WSS` : `${label}只支持 HTTP/HTTPS`);
  }
  if (endpoint.username || endpoint.password || endpoint.hash) {
    throw new Error(`${label}地址不能包含账号、密码或片段`);
  }

  const loopback = isLoopbackHost(endpoint.hostname);
  if (localOnly && !loopback) {
    throw new Error(`${label}仅允许本机回环地址（127.0.0.1/localhost/::1）`);
  }
  const secureProtocols = allowWebSocket ? ['https:', 'wss:'] : ['https:'];
  if (!loopback && !secureProtocols.includes(endpoint.protocol)) {
    throw new Error(
      allowWebSocket ? `${label}在外发模式下必须使用 HTTPS/WSS` : `${label}在外发模式下必须使用 HTTPS`,
    );
  }
  return endpoint;
}

export function assertCredentialOrigin({
  apiKey,
  apiKeyOrigin,
  endpoint,
  allowWebSocket = false,
  label = '服务',
}) {
  if (!apiKey) return;
  if (!apiKeyOrigin) {
    throw new Error(`${label}的 API Key 缺少目标来源绑定，请重新填写 Key`);
  }
  let origin;
  let comparableTarget;
  let comparableSaved;
  try {
    origin = endpointOrigin(endpoint);
    comparableTarget = normalizedOriginForComparison(endpoint, { allowWebSocket });
    comparableSaved = normalizedOriginForComparison(apiKeyOrigin, { allowWebSocket });
  } catch {
    throw new Error(`${label}地址无效，无法校验 API Key 来源`);
  }
  const targetScheme = new URL(String(endpoint).trim()).protocol;
  const savedScheme = new URL(String(apiKeyOrigin).trim()).protocol;
  const bothSecure =
    (targetScheme === 'https:' || targetScheme === 'wss:') &&
    (savedScheme === 'https:' || savedScheme === 'wss:');
  const bothPlain =
    (targetScheme === 'http:' || targetScheme === 'ws:') &&
    (savedScheme === 'http:' || savedScheme === 'ws:');
  const compatible = allowWebSocket
    ? comparableTarget === comparableSaved && (bothSecure || bothPlain)
    : origin === apiKeyOrigin;
  if (!compatible) {
    throw new Error(
      `${label}的 API Key 已绑定到 ${apiKeyOrigin}，当前目标是 ${origin}；请重新填写 Key`,
    );
  }
}

export function selectReusedKey({
  targetBaseUrl,
  llmBaseUrl,
  serviceKey,
  llmKey,
  reuseLlmKey,
  label = '服务',
}) {
  if (serviceKey) return serviceKey;
  if (!reuseLlmKey) return '';
  if (!llmKey) return '';
  const targetOrigin = endpointOrigin(targetBaseUrl);
  const llmOrigin = endpointOrigin(llmBaseUrl);
  if (targetOrigin !== llmOrigin) {
    throw new Error(`${label}与 LLM 不同源，不能沿用 LLM API Key`);
  }
  return llmKey;
}

export function selectVisionKey({
  visionBaseUrl,
  llmBaseUrl,
  visionKey,
  llmKey,
  reuseLlmKey,
}) {
  return selectReusedKey({
    targetBaseUrl: visionBaseUrl,
    llmBaseUrl,
    serviceKey: visionKey,
    llmKey,
    reuseLlmKey,
    label: '视觉服务',
  });
}
