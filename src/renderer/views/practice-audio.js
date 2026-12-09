import { PRACTICE_MAX_SECONDS, PRACTICE_SAMPLE_RATE } from '../../shared/practice.mjs';

// AudioWorklet 采集：音频线程只负责把样本块 post 给主线程，主线程做 PCM 打包与上限判断。
// 模块放在同目录的 practice-capture-worklet.js：页面 CSP 的 script-src 只允许 'self'，
// 用 Blob URL 动态生成模块会被拦截并留下 CSP 违规记录。
// addModule 失败时由调用方退回 ScriptProcessor，行为一致。
const WORKLET_MODULE_URL = new URL('./practice-capture-worklet.js', import.meta.url);

async function createCaptureNode(context, onChunk) {
  if (!context.audioWorklet || typeof AudioWorkletNode === 'undefined') return null;
  await context.audioWorklet.addModule(WORKLET_MODULE_URL.href);
  const node = new AudioWorkletNode(context, 'practice-capture', {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: 'explicit',
  });
  node.port.onmessage = ({ data }) => onChunk(data);
  // 输出保持静音：麦克风只用于采集，不回放。
  const silence = context.createGain();
  silence.gain.value = 0;
  node.connect(silence).connect(context.destination);
  return node;
}

export async function capturePracticeAudio({ deviceId, signal, onLimit, onProgress }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
    video: false,
  });
  let context;
  let node = null;
  let processor = null;
  let stopped = false;
  const samples = new Int16Array(PRACTICE_SAMPLE_RATE * PRACTICE_MAX_SECONDS);
  let length = 0;

  function append(inputSamples) {
    if (stopped || length >= samples.length) return;
    const count = Math.min(inputSamples.length, samples.length - length);
    for (let index = 0; index < count; index += 1) {
      const sample = Math.max(-1, Math.min(1, inputSamples[index]));
      samples[length + index] = Math.round(sample * 32767);
    }
    length += count;
    if (length >= samples.length) onLimit?.();
    else onProgress?.(length / PRACTICE_SAMPLE_RATE);
  }

  function stop() {
    if (!stopped) {
      stopped = true;
      signal.removeEventListener('abort', stop);
      for (const track of stream.getTracks()) track.stop();
      if (node) {
        node.port.onmessage = null;
        try {
          node.disconnect();
        } catch {
          /* 已断开 */
        }
      }
      if (processor) processor.onaudioprocess = null;
      if (context) void context.close().catch(() => {});
    }
    return samples.buffer.slice(0, length * 2);
  }

  try {
    signal.throwIfAborted();
    context = new AudioContext({ sampleRate: PRACTICE_SAMPLE_RATE });
    const input = context.createMediaStreamSource(stream);
    signal.addEventListener('abort', stop, { once: true });
    try {
      node = await createCaptureNode(context, append);
    } catch {
      node = null;
    }
    if (node) {
      input.connect(node);
    } else {
      processor = context.createScriptProcessor(2048, 1, 1);
      processor.onaudioprocess = ({ inputBuffer }) => append(inputBuffer.getChannelData(0));
      input.connect(processor);
      // ScriptProcessor 输出通道保持静音，麦克风仅用于采集。
      processor.connect(context.destination);
    }
    await context.resume();
    signal.throwIfAborted();
    return { stop };
  } catch (error) {
    stop();
    throw error;
  }
}

export function playPracticeAudio(pcm, onEnd) {
  const context = new AudioContext({ sampleRate: PRACTICE_SAMPLE_RATE });
  const samples = new Int16Array(pcm);
  const buffer = context.createBuffer(1, samples.length, PRACTICE_SAMPLE_RATE);
  const channel = buffer.getChannelData(0);
  for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index] / 32768;
  const source = context.createBufferSource();
  source.buffer = buffer;
  source.connect(context.destination);
  const stop = () => {
    source.onended = null;
    if (context.state !== 'closed') void context.close().catch(() => {});
  };
  source.onended = () => { stop(); onEnd(); };
  source.start();
  void context.resume().catch(() => { stop(); onEnd(); });
  return stop;
}
