import { PRACTICE_MAX_SECONDS, PRACTICE_SAMPLE_RATE } from '../../shared/practice.mjs';

export async function capturePracticeAudio({ deviceId, signal, onLimit }) {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, ...(deviceId ? { deviceId: { exact: deviceId } } : {}) },
    video: false,
  });
  let context;
  let processor;
  let stopped = false;
  const samples = new Int16Array(PRACTICE_SAMPLE_RATE * PRACTICE_MAX_SECONDS);
  let length = 0;

  function stop() {
    if (!stopped) {
      stopped = true;
      signal.removeEventListener('abort', stop);
      for (const track of stream.getTracks()) track.stop();
      if (processor) processor.onaudioprocess = null;
      if (context) void context.close().catch(() => {});
    }
    return samples.buffer.slice(0, length * 2);
  }

  try {
    signal.throwIfAborted();
    context = new AudioContext({ sampleRate: PRACTICE_SAMPLE_RATE });
    const input = context.createMediaStreamSource(stream);
    processor = context.createScriptProcessor(2048, 1, 1);
    input.connect(processor);
    // ScriptProcessor 输出通道保持静音，麦克风仅用于采集。
    processor.connect(context.destination);
    signal.addEventListener('abort', stop, { once: true });
    await context.resume();
    signal.throwIfAborted();
    processor.onaudioprocess = ({ inputBuffer }) => {
      const inputSamples = inputBuffer.getChannelData(0);
      const count = Math.min(inputSamples.length, samples.length - length);
      for (let index = 0; index < count; index += 1) {
        const sample = Math.max(-1, Math.min(1, inputSamples[index]));
        samples[length + index] = Math.round(sample * 32767);
      }
      length += count;
      if (length === samples.length) onLimit();
    };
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
