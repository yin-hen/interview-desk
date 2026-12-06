import { LlmStreamError } from './sse.mjs';
import { AsrResponseError } from './asr-response.mjs';

const SERVICE_LABELS = {
  asr: 'ASR 语音转写',
  llm: 'LLM 回答',
};

function serviceName(service) {
  return SERVICE_LABELS[service] || '服务';
}

export function describeServiceError(service, error, { url = '' } = {}) {
  const raw = String(error?.message || error || '未知错误').trim();
  const lower = raw.toLowerCase();
  const label = serviceName(service);
  const endpoint = url ? `（${url}）` : '';

  if (error instanceof LlmStreamError) {
    return {
      service,
      message: raw,
      hint: '请重试，若持续出现请检查模型或代理的流式响应。',
      detail: raw,
    };
  }

  if (error instanceof AsrResponseError) {
    return {
      service,
      message: raw,
      hint: '请检查 ASR 接口返回格式是否兼容 Whisper JSON 或纯文本，并查看服务日志。',
      detail: raw,
    };
  }

  if (
    /缺少.*API Key|Whisper HTTP 接口|Whisper 模型|接口地址为空|ASR 接口地址格式无效/i.test(
      raw,
    )
  ) {
    return {
      service,
      message: raw,
      hint:
        String(error?.hint || '').trim() ||
        '请前往设置 -> 语音音频完善百炼实时接口地址、API Key 与模型（qwen3-asr-flash-realtime）并保存。',
      detail: raw,
    };
  }

  if (/realtime|websocket|握手/.test(lower)) {
    return {
      service,
      message: raw.startsWith(label) ? raw : `${label}：${raw}`,
      hint:
        String(error?.hint || '').trim() ||
        '请检查转写协议、百炼接口地址（/compatible-mode/v1 或 wss://）、API Key、模型名（qwen3-asr-flash-realtime）及网络设置。',
      detail: raw,
    };
  }

  if (
    /econnrefused|fetch failed|failed to fetch|network|enotfound|connect|socket|端口|拒绝/.test(
      lower,
    )
  ) {
    return {
      service,
      message: `${label}服务不可达${endpoint}`,
      hint:
        service === 'asr'
          ? '本地 ASR 未启动或端口不通：运行 npm run asr:start，或在设置中点击“启动本地 ASR”。'
          : '检查 LLM Base URL、API Key 和本地代理是否启动（例如 127.0.0.1:3425）。',
      detail: raw,
    };
  }

  if (/\b401\b|unauthorized|invalid.*key|api key|鉴权|认证/.test(lower)) {
    return {
      service,
      message: `${label}鉴权失败`,
      hint: '检查 API Key 是否填写正确、是否过期，以及该 Key 是否有对应模型权限。',
      detail: raw,
    };
  }

  if (/\b403\b|forbidden|无权限/.test(lower)) {
    return {
      service,
      message: `${label}没有权限`,
      hint: '检查账号权限、模型访问权限或服务端鉴权配置。',
      detail: raw,
    };
  }

  if (/\b404\b|not found|模型.*不存在|接口.*不存在/.test(lower)) {
    return {
      service,
      message: `${label}接口或模型不存在`,
      hint:
        service === 'asr'
          ? '检查 ASR URL 是否为 /inference 或 OpenAI 兼容接口，以及模型名是否正确。'
          : '检查 Base URL 是否包含正确的 /v1 路径，以及模型名是否可用。',
      detail: raw,
    };
  }

  if (/\b429\b|rate limit|quota|too many requests|限流|额度/.test(lower)) {
    return {
      service,
      message: `${label}被限流或额度不足`,
      hint: '稍后重试、降低请求频率，或更换模型/账号。',
      detail: raw,
    };
  }

  if (/\b5\d\d\b|internal server|bad gateway|service unavailable|服务端错误/.test(lower)) {
    return {
      service,
      message: `${label}服务端错误`,
      hint: '服务暂时异常，先确认目标服务日志，再重试；本地服务可重新启动。',
      detail: raw,
    };
  }

  if (/abort|timeout|timed out|超时/.test(lower)) {
    return {
      service,
      message: `${label}请求超时`,
      hint: '检查服务负载和网络；本地模型可适当调低上下文或重试。',
      detail: raw,
    };
  }

  return {
    service,
    message: `${label}请求失败`,
    hint: '检查设置中的服务地址、模型名和 API Key，并查看应用日志获取详细信息。',
    detail: raw,
  };
}
