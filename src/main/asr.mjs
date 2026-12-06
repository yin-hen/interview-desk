import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import { pcm16ToWav } from '../shared/wav.mjs';
import {
  assertCredentialOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';
import { parseAsrResponse } from '../shared/asr-response.mjs';

const log = createLogger('asr');

export async function transcribePcm(
  pcm,
  sampleRate,
  { signal = null, purpose = 'final', source = '', asr: asrOverride = null } = {},
) {
  const config = getConfig();
  const asr = asrOverride ? { ...config.asr, ...asrOverride } : config.asr;
  if (!asr.url) throw new Error('ASR url is not configured');
  const endpoint = validateEndpoint(asr.url, {
    localOnly: config.network?.localOnly === true,
    label: 'ASR',
  });
  assertCredentialOrigin({
    apiKey: asr.apiKey,
    apiKeyOrigin: asr.apiKeyOrigin,
    endpoint,
    label: 'ASR',
  });

  const wav = pcm16ToWav(pcm, sampleRate);
  const form = new FormData();
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'chunk.wav');
  form.append('model', asr.model || 'whisper-1');
  if (asr.language) form.append('language', asr.language);
  if (asr.prompt) form.append('prompt', asr.prompt);
  form.append('response_format', 'json');

  const headers = {};
  if (asr.apiKey) headers.authorization = `Bearer ${asr.apiKey}`;

  const timeoutMs =
    purpose === 'partial'
      ? Number(asr.partialTimeoutMs) || 4000
      : Number(asr.requestTimeoutMs) || 15000;

  const started = Date.now();
  const response = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: form,
    signal: requestSignal(signal, timeoutMs),
    redirect: 'error',
  });
  const text = await readTextLimited(
    response,
    Math.max(64 * 1024, Number(config.network?.maxResponseBytes) || 2 * 1024 * 1024),
  );
  const elapsedMs = Date.now() - started;

  if (!response.ok) {
    throw new Error(`ASR ${response.status}`);
  }

  const transcript = parseAsrResponse(text, response.headers.get('content-type') || '');

  log.info('transcribed', {
    purpose,
    source: source || undefined,
    elapsedMs,
    chars: transcript.length,
  });
  return { text: transcript, elapsedMs, bytes: wav.length, purpose, source };
}
