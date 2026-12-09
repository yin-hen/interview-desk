// 练习录音的 AudioWorklet 采集模块。
// 必须作为独立脚本文件加载：页面 CSP 的 script-src 只允许 'self'，blob: 模块会被拦截
// （控制台会记 CSP 违规），所以不用 Blob URL 动态生成。
class PracticeCaptureProcessor extends AudioWorkletProcessor {
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && channel.length) this.port.postMessage(channel.slice(0));
    return true;
  }
}

registerProcessor('practice-capture', PracticeCaptureProcessor);
