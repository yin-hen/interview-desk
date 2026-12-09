import net from 'node:net';
import { getConfig } from './config.mjs';
import { describeServiceError } from '../shared/service-errors.mjs';
import {
  isRealtimeAsrConfig,
  resolveAsrProtocol,
  validateRealtimeAsrSetup,
} from '../shared/asr-protocol.mjs';
import { createRealtimeAsrAdapter } from './realtime-asr-adapters.mjs';
import {
  assertCredentialOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';
import { parseEnvKeyInput } from '../shared/model-presets.mjs';
import { filterModelsByPurpose } from '../shared/service-providers.mjs';

const DEFAULT_TIMEOUT_MS = 1800;
const VERIFY_TIMEOUT_MS = 8000;

function parseEndpoint(rawUrl) {
  try {
    const url = new URL(String(rawUrl || '').trim());
    if (!url.hostname) return null;
    const host = url.hostname.replace(/^\[|\]$/g, '');
    const port = Number(
      url.port || (url.protocol === 'https:' || url.protocol === 'wss:' ? 443 : 80),
    );
    return {
      host,
      port,
      origin: url.origin,
      protocol: url.protocol,
    };
  } catch {
    return null;
  }
}

export function probePort(host, port, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = new net.Socket();
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve({
        ...result,
        latencyMs: Date.now() - started,
      });
    };
    const timer = setTimeout(() => {
      finish({ ok: false, error: '连接超时' });
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      finish({ ok: true });
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      finish({ ok: false, error: error.message });
    });
    socket.connect(Number(port), host);
  });
}

async function checkEndpoint(
  service,
  rawUrl,
  emptyMessage,
  { localOnly = false, allowWebSocket = false } = {},
) {
  let endpoint = null;
  try {
    const parsed = validateEndpoint(rawUrl, {
      localOnly,
      allowWebSocket,
      label: service === 'asr' ? 'ASR' : 'LLM',
      allowEmpty: true,
    });
    endpoint = parsed ? parseEndpoint(parsed.href) : null;
  } catch (error) {
    return {
      service,
      ok: false,
      state: 'down',
      endpoint: String(rawUrl || ''),
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: error.message,
      hint:
        localOnly
          ? '当前开启了“仅本机回环”，请改为本机服务或关闭该限制。'
          : '请检查接口地址格式和协议。',
    };
  }
  if (!endpoint) {
    return {
      service,
      ok: false,
      state: 'down',
      endpoint: String(rawUrl || ''),
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: emptyMessage,
      hint: service === 'asr' ? '请填写 ASR 接口地址。' : '请填写 LLM Base URL。',
    };
  }

  const probe = await probePort(endpoint.host, endpoint.port);
  if (probe.ok) {
    return {
      service,
      ok: true,
      state: 'up',
      reachability: 'tcp',
      verified: false,
      endpoint: endpoint.origin,
      latencyMs: probe.latencyMs,
      checkedAt: new Date().toISOString(),
    };
  }

  const friendly = describeServiceError(service, new Error(probe.error || '连接失败'), {
    url: endpoint.origin,
  });
  return {
    service,
    ok: false,
    state: 'down',
    endpoint: endpoint.origin,
    latencyMs: probe.latencyMs,
    checkedAt: new Date().toISOString(),
    error: friendly.message,
    hint: friendly.hint,
  };
}

export async function checkAsrHealth() {
  const config = getConfig();
  const setup = validateRealtimeAsrSetup(config.asr);
  if (!setup.ok) {
    return {
      service: 'asr',
      ok: false,
      state: 'down',
      verified: false,
      reachability: 'config',
      endpoint: String(config.asr?.url || ''),
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: setup.error,
      hint: setup.hint,
    };
  }
  return checkEndpoint('asr', config.asr.url, 'ASR 地址为空', {
    localOnly: config.network?.localOnly === true,
    allowWebSocket: true,
  });
}

export async function checkLlmHealth() {
  const config = getConfig();
  return checkEndpoint('llm', config.llm.baseUrl, 'LLM Base URL 为空', {
    localOnly: config.network?.localOnly === true,
  });
}

function withConfiguredModel(result, model) {
  if (!result) return result;
  const name = String(model || '').trim();
  return name ? { ...result, model: name } : result;
}

export async function checkServices() {
  const config = getConfig();
  const [asr, llm] = await Promise.all([checkAsrHealth(), checkLlmHealth()]);
  return {
    asr: withConfiguredModel(asr, config.asr?.model),
    llm: withConfiguredModel(llm, config.llm?.model),
    checkedAt: new Date().toISOString(),
  };
}

function buildLlmModelsUrl(baseUrl) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  if (/\/chat\/completions$/.test(base)) {
    return base.replace(/\/chat\/completions$/, '/models');
  }
  if (/\/v\d+$/.test(base)) return `${base}/models`;
  return `${base}/v1/models`;
}

const MODEL_SERVICE_MAP = {
  llm: { section: 'llm', key: 'apiKey', originKey: 'apiKeyOrigin', purpose: 'llm', label: 'LLM' },
  asr: { section: 'asr', key: 'apiKey', originKey: 'apiKeyOrigin', purpose: 'asr', label: '语音识别' },
  vision: {
    section: 'vision',
    key: 'apiKey',
    originKey: 'apiKeyOrigin',
    purpose: 'vision',
    label: '视觉模型',
  },
  embedding: {
    section: 'knowledge',
    key: 'embeddingApiKey',
    originKey: 'embeddingApiKeyOrigin',
    purpose: 'embedding',
    label: '向量服务',
  },
};

/** ASR 的地址可能是完整转写端点，也可能是兼容模式的 Base URL */
function buildModelsUrl(service, rawUrl) {
  if (service === 'asr') {
    const url = new URL(String(rawUrl || '').trim());
    if (/\/audio\/transcriptions$/i.test(url.pathname || '')) {
      return `${url.origin}${url.pathname.replace(/\/audio\/transcriptions$/i, '/models')}`;
    }
  }
  return buildLlmModelsUrl(rawUrl);
}

/**
 * 拉取某个服务当前可用的模型列表（用户点「获取可用模型」时调用）。
 *
 * 地址与 Key 都可以来自还没保存的表单：
 *   - 填了明文 Key → 用它；
 *   - 填了环境变量名 → 从本机环境变量读；
 *   - 留空 → 用已保存的 Key（环境变量引用也在配置里解析好了）。
 * 已保存的 Key 绑定在原来的地址上：要发到别的地址时先返回 needsConfirm，
 * 由界面确认后再带 confirmed=true 重试（保存时的来源绑定保护不受影响）。
 * 返回值里只有模型名与状态，绝不回传 Key。
 */
export async function listServiceModels({
  service = 'llm',
  baseUrl = '',
  apiKey = '',
  confirmed = false,
} = {}) {
  const target = MODEL_SERVICE_MAP[service];
  if (!target) return { ok: false, error: '未知的服务类型' };
  const config = getConfig();
  const localOnly = config.network?.localOnly === true;
  const timeoutMs = config.network?.requestTimeoutMs;
  const section = config[target.section] || {};

  let rawBaseUrl = String(baseUrl || '').trim();
  if (!rawBaseUrl && service === 'vision') rawBaseUrl = String(config.llm?.baseUrl || '').trim();
  if (!rawBaseUrl) return { ok: false, error: `${target.label}地址为空` };

  let endpoint;
  let modelsUrl;
  let allowWebSocketOrigin = false;
  try {
    endpoint = validateEndpoint(rawBaseUrl, { localOnly, allowWebSocket: service === 'asr', label: target.label });
    if (endpoint.protocol === 'ws:' || endpoint.protocol === 'wss:') {
      if (endpoint.hostname === 'api.openai.com' && endpoint.pathname === '/v1/realtime') {
        rawBaseUrl = `https://${endpoint.host}/v1`;
      } else if (endpoint.hostname === 'dashscope.aliyuncs.com' && endpoint.pathname === '/api-ws/v1/realtime') {
        rawBaseUrl = `https://${endpoint.host}/compatible-mode/v1`;
      } else {
        return { ok: false, error: '该实时语音接口不提供模型列表，请手动填写模型名' };
      }
      endpoint = validateEndpoint(rawBaseUrl, { localOnly, label: target.label });
      allowWebSocketOrigin = true;
    }
    modelsUrl = buildModelsUrl(service, rawBaseUrl);
  } catch (error) {
    return { ok: false, error: error.message };
  }
  const origin = endpoint.origin;

  const typed = String(apiKey || '').trim();
  let key = '';
  let keyOrigin = '';
  let keySource = 'none';
  if (typed) {
    const envName = parseEnvKeyInput(typed);
    if (envName) {
      key = String(process.env[envName] || '').trim();
      if (!key) return { ok: false, error: `未找到环境变量 ${envName}` };
      keySource = 'env';
    } else {
      key = typed;
      keySource = 'typed';
    }
  } else {
    const reuseLlm =
      (service === 'vision' && section.reuseLlmKey) ||
      (service === 'embedding' && section.embeddingReuseLlmKey);
    const source = reuseLlm && !String(section[target.key] || '').trim() ? config.llm : section;
    const sourceKey = reuseLlm && source === config.llm ? 'apiKey' : target.key;
    const sourceOrigin = reuseLlm && source === config.llm ? 'apiKeyOrigin' : target.originKey;
    key = String(source?.[sourceKey] || '').trim();
    keyOrigin = String(source?.[sourceOrigin] || '').trim();
    keySource = key ? 'saved' : 'none';
  }

  if (key && keySource === 'saved' && keyOrigin && !confirmed) {
    try {
      assertCredentialOrigin({ apiKey: key, apiKeyOrigin: keyOrigin, endpoint, allowWebSocket: allowWebSocketOrigin, label: target.label });
    } catch {
      return {
        ok: false,
        needsConfirm: true,
        endpoint: origin,
        keyOrigin,
        error: `这会把已保存的 API Key 发送到 ${origin}（它当前绑定在 ${keyOrigin}）`,
      };
    }
  }

  let probe;
  try {
    probe = await fetchEndpointProbe(modelsUrl, {
      localOnly,
      label: target.label,
      apiKey: key,
      apiKeyOrigin: '',
      timeoutMs,
      enforceOrigin: false,
    });
  } catch (error) {
    const friendly = describeServiceError(service, error, { url: origin });
    return { ok: false, error: friendly.message, hint: friendly.hint };
  }

  const { response, body } = probe;
  if (response.status === 401 || response.status === 403) {
    return {
      ok: false,
      statusCode: response.status,
      error: `${target.label} API Key 无效或没有权限（HTTP ${response.status}）`,
    };
  }
  if (response.status === 404 || response.status === 405) {
    return {
      ok: false,
      statusCode: response.status,
      error: `${target.label}接口没有提供 /models，请手动填写模型名`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      statusCode: response.status,
      error: `${target.label}接口返回 HTTP ${response.status}`,
    };
  }

  let ids = [];
  try {
    const json = JSON.parse(body || '{}');
    const rows = Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.models)
        ? json.models
        : [];
    ids = rows
      .map((item) => String(item?.id || item?.name || item || '').trim())
      .filter(Boolean);
  } catch {
    ids = [];
  }
  if (!ids.length) {
    return { ok: false, error: `${target.label}接口没有返回模型列表，请手动填写模型名` };
  }

  const result = filterModelsByPurpose(ids, target.purpose);
  return {
    ok: true,
    service,
    purpose: target.purpose,
    endpoint: origin,
    models: result.models,
    total: result.total,
    matched: result.matched,
    filtered: result.filtered,
    truncated: result.truncated,
    keySource,
  };
}

function buildAsrVerifyUrls(rawUrl) {
  const url = new URL(String(rawUrl || '').trim());
  const pathName = url.pathname || '';
  if (/\/audio\/transcriptions$/i.test(pathName) || /^\/v\d+(\/|$)/i.test(pathName)) {
    const modelsPath = /\/audio\/transcriptions$/i.test(pathName)
      ? pathName.replace(/\/audio\/transcriptions$/i, '/models')
      : '/v1/models';
    return [
      { url: `${url.origin}${modelsPath}`, kind: 'models', sendAuth: true },
      { url: `${url.origin}/health`, kind: 'health', sendAuth: false },
    ];
  }
  return [
    { url: `${url.origin}/health`, kind: 'health', sendAuth: false },
    { url: `${url.origin}/`, kind: 'root', sendAuth: false },
  ];
}

async function fetchEndpointProbe(
  targetUrl,
  { localOnly, label, apiKey, apiKeyOrigin, timeoutMs, enforceOrigin = true },
) {
  const parsed = validateEndpoint(targetUrl, { localOnly, label });
  if (apiKey && enforceOrigin) {
    assertCredentialOrigin({ apiKey, apiKeyOrigin, endpoint: parsed, label });
  }
  const headers = { accept: 'application/json, text/plain, */*' };
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;
  const started = Date.now();
  const response = await fetch(parsed, {
    method: 'GET',
    headers,
    signal: requestSignal(undefined, Math.min(VERIFY_TIMEOUT_MS, Number(timeoutMs) || VERIFY_TIMEOUT_MS)),
    redirect: 'error',
  });
  const body = await readTextLimited(response, 512 * 1024).catch(() => '');
  return {
    parsed,
    response,
    body,
    latencyMs: Date.now() - started,
  };
}

function buildHttpErrorResult(service, origin, latencyMs, statusCode, message) {
  const friendly = describeServiceError(service, new Error(message), { url: origin });
  return {
    service,
    ok: false,
    state: 'down',
    verified: false,
    reachability: 'http',
    statusCode,
    endpoint: origin,
    latencyMs,
    checkedAt: new Date().toISOString(),
    error: friendly.message,
    hint: friendly.hint,
  };
}

export async function verifyLlmService(config = getConfig()) {
  const localOnly = config.network?.localOnly === true;
  const timeoutMs = config.network?.requestTimeoutMs;
  const rawBaseUrl = String(config.llm?.baseUrl || '').trim();
  if (!rawBaseUrl) {
    return await checkEndpoint('llm', '', 'LLM Base URL 为空', { localOnly });
  }
  let modelsUrl = '';
  try {
    validateEndpoint(rawBaseUrl, { localOnly, label: 'LLM' });
    modelsUrl = buildLlmModelsUrl(rawBaseUrl);
    const probe = await fetchEndpointProbe(modelsUrl, {
      localOnly,
      label: 'LLM',
      apiKey: String(config.llm?.apiKey || '').trim(),
      apiKeyOrigin: config.llm?.apiKeyOrigin || '',
      timeoutMs,
    });
    const { parsed, response, body, latencyMs } = probe;
    if (response.status === 401 || response.status === 403) {
      return buildHttpErrorResult('llm', parsed.origin, latencyMs, response.status, `LLM ${response.status}`);
    }
    if (response.status === 404 || response.status === 405) {
      const host = parsed.hostname.replace(/^\[|\]$/g, '');
      const port = Number(parsed.port || (parsed.protocol === 'https:' ? 443 : 80));
      const tcp = await probePort(host, port);
      if (tcp.ok) {
        return {
          service: 'llm',
          ok: true,
          state: 'up',
          verified: false,
          reachability: 'tcp',
          statusCode: response.status,
          endpoint: parsed.origin,
          latencyMs: tcp.latencyMs,
          checkedAt: new Date().toISOString(),
          hint: `接口未提供 /models（HTTP ${response.status}），仅确认端口可达；请核对 Base URL 是否包含 /v1。`,
        };
      }
      return buildHttpErrorResult('llm', parsed.origin, latencyMs, response.status, `LLM ${response.status}`);
    }
    if (!response.ok) {
      return buildHttpErrorResult('llm', parsed.origin, latencyMs, response.status, `LLM ${response.status}`);
    }

    let modelIds = null;
    try {
      const json = JSON.parse(body || '{}');
      const rows = Array.isArray(json?.data)
        ? json.data
        : Array.isArray(json?.models)
          ? json.models
          : null;
      if (rows) {
        modelIds = rows
          .map((item) => String(item?.id || item?.name || '').trim())
          .filter(Boolean);
      }
    } catch {
      modelIds = null;
    }

    const wantedModel = String(config.llm?.model || '').trim();
    if (!wantedModel) {
      return {
        service: 'llm',
        ok: false,
        state: 'down',
        verified: false,
        reachability: 'http',
        statusCode: response.status,
        endpoint: parsed.origin,
        latencyMs,
        checkedAt: new Date().toISOString(),
        error: 'LLM 模型名为空',
        hint: '接口连通正常，请在设置中填写要使用的模型名。',
        modelsCount: modelIds?.length || 0,
      };
    }
    if (Array.isArray(modelIds) && modelIds.length > 0 && !modelIds.includes(wantedModel)) {
      const sample = modelIds.slice(0, 3).join('、');
      return {
        service: 'llm',
        ok: false,
        state: 'down',
        verified: false,
        reachability: 'http',
        statusCode: response.status,
        endpoint: parsed.origin,
        latencyMs,
        checkedAt: new Date().toISOString(),
        error: `模型不存在（${wantedModel}）`,
        hint: `/models 返回了 ${modelIds.length} 个模型（如 ${sample}），请核对设置中的模型名。`,
        modelsCount: modelIds.length,
      };
    }

    return {
      service: 'llm',
      ok: true,
      state: 'up',
      verified: true,
      reachability: 'http',
      statusCode: response.status,
      endpoint: parsed.origin,
      latencyMs,
      checkedAt: new Date().toISOString(),
      modelsCount: modelIds?.length || 0,
      modelMatched: Boolean(Array.isArray(modelIds) && modelIds.includes(wantedModel)),
    };
  } catch (error) {
    const endpoint = modelsUrl || rawBaseUrl;
    let origin = endpoint;
    try {
      origin = new URL(endpoint).origin;
    } catch {
      origin = endpoint;
    }
    if (/缺少目标来源绑定|已绑定到|仅允许本机回环|外发模式下必须使用 HTTPS|格式无效/.test(error.message)) {
      return {
        service: 'llm',
        ok: false,
        state: 'down',
        verified: false,
        endpoint: origin,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        error: error.message,
        hint: '请检查地址格式、本机回环策略或重新填写与当前地址匹配的 API Key。',
      };
    }
    return buildHttpErrorResult('llm', origin, 0, 0, error.message);
  }
}

async function probeRealtimeAsrService(config, { localOnly, apiKey, apiKeyOrigin, timeoutMs }) {
  const asr = { ...(config.asr || {}), apiKey: apiKey || config.asr?.apiKey || '' };
  const setup = validateRealtimeAsrSetup(asr);
  if (!setup.ok) {
    return {
      service: 'asr',
      ok: false,
      state: 'down',
      verified: false,
      reachability: 'config',
      statusCode: 0,
      endpoint: String(config.asr?.url || ''),
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: setup.error,
      hint: setup.hint,
    };
  }

  const protocol = setup.protocol || resolveAsrProtocol(asr);
  let adapter;
  try {
    adapter = createRealtimeAsrAdapter({
      protocol,
      asr,
      sampleRate: Number(config.audio?.sampleRate) || 16000,
      baseWsUrl: setup.wsUrl || '',
    });
  } catch (error) {
    return buildHttpErrorResult('asr', String(config.asr?.url || ''), 0, 0, error.message);
  }

  let parsed;
  try {
    parsed = validateEndpoint(adapter.wsUrl, {
      localOnly,
      allowWebSocket: true,
      label: 'ASR',
    });
    if (apiKey) {
      assertCredentialOrigin({
        apiKey,
        apiKeyOrigin,
        endpoint: parsed,
        allowWebSocket: true,
        label: 'ASR',
      });
    }
  } catch (error) {
    adapter.dispose?.();
    return {
      service: 'asr',
      ok: false,
      state: 'down',
      verified: false,
      reachability: 'config',
      statusCode: 0,
      endpoint: String(config.asr?.url || ''),
      latencyMs: 0,
      checkedAt: new Date().toISOString(),
      error: error.message,
      hint: '请检查地址格式、本机回环策略或重新填写与当前地址匹配的 API Key。',
    };
  }

  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let lastWsError = '';
    const io = {
      sendJson(payload) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(payload));
      },
      sendBinary(buffer) {
        if (ws && ws.readyState === WebSocket.OPEN) ws.send(buffer);
      },
    };
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && ws.readyState === WebSocket.OPEN) adapter.finish?.(io);
        ws?.close();
      } catch {
        /* ignore close errors */
      }
      try {
        adapter.dispose?.();
      } catch {
        /* ignore dispose errors */
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish(
        buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, 'ASR Realtime 连接超时'),
      );
    }, Math.min(VERIFY_TIMEOUT_MS, Number(timeoutMs) || VERIFY_TIMEOUT_MS));

    try {
      ws = new WebSocket(parsed.toString(), { headers: adapter.headers || {} });
      ws.binaryType = 'arraybuffer';
    } catch (error) {
      finish(buildHttpErrorResult('asr', parsed.origin, 0, 0, error.message));
      return;
    }

    ws.addEventListener('open', () => {
      try {
        adapter.onOpen?.(io);
      } catch (error) {
        finish(buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, error.message));
      }
    });

    ws.addEventListener('message', (event) => {
      let evt;
      try {
        evt = adapter.parseEvent(event.data);
      } catch (error) {
        finish(buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, error.message));
        return;
      }
      if (!evt) return;
      if (evt.kind === 'ready' || evt.kind === 'partial' || evt.kind === 'completed') {
        finish({
          service: 'asr',
          ok: true,
          state: 'up',
          verified: true,
          reachability: 'websocket',
          statusCode: 101,
          endpoint: parsed.origin,
          latencyMs: Date.now() - started,
          checkedAt: new Date().toISOString(),
        });
        return;
      }
      if (evt.kind === 'error' || evt.kind === 'failed') {
        finish(
          buildHttpErrorResult(
            'asr',
            parsed.origin,
            Date.now() - started,
            0,
            evt.message || 'ASR Realtime 鉴权或模型校验失败',
          ),
        );
      }
    });

    ws.addEventListener('error', (event) => {
      lastWsError =
        event?.error?.message ||
        event?.message ||
        'ASR Realtime WebSocket 握手或连接失败';
    });

    ws.addEventListener('close', (event) => {
      if (!settled) {
        const reason =
          lastWsError ||
          (event.reason
            ? `ASR Realtime 连接被关闭：${event.reason} (${event.code})`
            : `ASR Realtime WebSocket 连接失败 (${event.code})`);
        finish(buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, reason));
      }
    });
  });
}

export async function verifyAsrService(config = getConfig()) {
  const localOnly = config.network?.localOnly === true;
  const timeoutMs = config.network?.requestTimeoutMs;
  const rawUrl = String(config.asr?.url || '').trim();
  if (!rawUrl) {
    return await checkEndpoint('asr', '', 'ASR 地址为空', { localOnly, allowWebSocket: true });
  }
  let primaryParsed = null;
  try {
    primaryParsed = validateEndpoint(rawUrl, { localOnly, allowWebSocket: true, label: 'ASR' });
    const apiKey = String(config.asr?.apiKey || '').trim();
    const apiKeyOrigin = config.asr?.apiKeyOrigin || '';
    if (apiKey) {
      assertCredentialOrigin({
        apiKey,
        apiKeyOrigin,
        endpoint: primaryParsed,
        allowWebSocket: true,
        label: 'ASR',
      });
    }
    if (isRealtimeAsrConfig(config.asr)) {
      return await probeRealtimeAsrService(config, {
        localOnly,
        apiKey,
        apiKeyOrigin,
        timeoutMs,
      });
    }
    const candidates = buildAsrVerifyUrls(rawUrl);
    let lastFallbackStatus = 0;
    for (const candidate of candidates) {
      const probe = await fetchEndpointProbe(candidate.url, {
        localOnly,
        label: 'ASR',
        apiKey: candidate.sendAuth ? apiKey : '',
        apiKeyOrigin: candidate.sendAuth ? apiKeyOrigin : '',
        timeoutMs,
      });
      const { response, latencyMs, parsed } = probe;
      if (response.status === 401 || response.status === 403) {
        return buildHttpErrorResult('asr', parsed.origin, latencyMs, response.status, `ASR ${response.status}`);
      }
      if (response.ok) {
        return {
          service: 'asr',
          ok: true,
          state: 'up',
          verified: true,
          reachability: 'http',
          statusCode: response.status,
          endpoint: parsed.origin,
          latencyMs,
          checkedAt: new Date().toISOString(),
        };
      }
      if (response.status === 404 || response.status === 405) {
        lastFallbackStatus = response.status;
        continue;
      }
      return buildHttpErrorResult('asr', parsed.origin, latencyMs, response.status, `ASR ${response.status}`);
    }

    const endpoint = parseEndpoint(rawUrl);
    const tcp = endpoint ? await probePort(endpoint.host, endpoint.port) : { ok: false, latencyMs: 0 };
    if (tcp.ok) {
      return {
        service: 'asr',
        ok: true,
        state: 'up',
        verified: false,
        reachability: 'tcp',
        statusCode: lastFallbackStatus,
        endpoint: primaryParsed.origin,
        latencyMs: tcp.latencyMs,
        checkedAt: new Date().toISOString(),
        hint: `ASR 服务未提供 /health 或 /models（HTTP ${lastFallbackStatus}），仅确认端口可达。`,
      };
    }
    return buildHttpErrorResult('asr', primaryParsed.origin, 0, lastFallbackStatus, `ASR ${lastFallbackStatus || '连接失败'}`);
  } catch (error) {
    const origin = primaryParsed?.origin || rawUrl;
    if (/缺少目标来源绑定|已绑定到|仅允许本机回环|外发模式下必须使用 HTTPS|格式无效/.test(error.message)) {
      return {
        service: 'asr',
        ok: false,
        state: 'down',
        verified: false,
        endpoint: origin,
        latencyMs: 0,
        checkedAt: new Date().toISOString(),
        error: error.message,
        hint: '请检查 ASR 地址、本机回环策略或重新填写与当前地址匹配的 API Key。',
      };
    }
    return buildHttpErrorResult('asr', origin, 0, 0, error.message);
  }
}

export async function verifyServices(config = getConfig()) {
  const [asr, llm] = await Promise.all([verifyAsrService(config), verifyLlmService(config)]);
  return {
    asr: withConfiguredModel(asr, config.asr?.model),
    llm: withConfiguredModel(llm, config.llm?.model),
    checkedAt: new Date().toISOString(),
  };
}
