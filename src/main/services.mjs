import net from 'node:net';
import { getConfig } from './config.mjs';
import { describeServiceError } from '../shared/service-errors.mjs';
import {
  buildRealtimeAsrUrl,
  isRealtimeAsrConfig,
  parseRealtimeServerEvent,
  validateRealtimeAsrSetup,
} from '../shared/asr-protocol.mjs';
import {
  assertCredentialOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';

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

async function fetchEndpointProbe(targetUrl, { localOnly, label, apiKey, apiKeyOrigin, timeoutMs }) {
  const parsed = validateEndpoint(targetUrl, { localOnly, label });
  if (apiKey) {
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
  const setup = validateRealtimeAsrSetup({ ...config.asr, apiKey });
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
  const wsUrl = setup.wsUrl || buildRealtimeAsrUrl(config.asr.url, config.asr.model);
  const parsed = validateEndpoint(wsUrl, {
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
  const headers = { 'OpenAI-Beta': 'realtime=v1' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const started = Date.now();
  return new Promise((resolve) => {
    let settled = false;
    let ws = null;
    let lastWsError = '';
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        if (ws && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'session.finish' }));
        }
        ws?.close();
      } catch {
        /* ignore close errors */
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      finish(
        buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, 'ASR Realtime 连接超时'),
      );
    }, Math.min(VERIFY_TIMEOUT_MS, Number(timeoutMs) || VERIFY_TIMEOUT_MS));

    try {
      ws = new WebSocket(parsed.toString(), { headers });
    } catch (error) {
      finish(buildHttpErrorResult('asr', parsed.origin, 0, 0, error.message));
      return;
    }

    ws.addEventListener('message', (event) => {
      try {
        const parsedEvent = parseRealtimeServerEvent(event.data);
        if (parsedEvent.kind === 'session-created' || parsedEvent.kind === 'session-updated') {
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
        if (parsedEvent.kind === 'error') {
          finish(
            buildHttpErrorResult(
              'asr',
              parsed.origin,
              Date.now() - started,
              0,
              parsedEvent.message || 'ASR Realtime 鉴权或模型校验失败',
            ),
          );
        }
      } catch (error) {
        finish(buildHttpErrorResult('asr', parsed.origin, Date.now() - started, 0, error.message));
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
