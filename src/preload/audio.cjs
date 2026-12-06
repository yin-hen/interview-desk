const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('audioBridge', {
  segment: (pcm, sampleRate, durationMs, meta = {}) =>
    ipcRenderer.send('audio:segment', {
      sessionId: meta.sessionId,
      pcm: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
      sampleRate,
      durationMs,
      ...meta,
    }),
  partial: (pcm, sampleRate, durationMs, meta = {}) =>
    ipcRenderer.send('audio:partial', {
      sessionId: meta.sessionId,
      pcm: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
      sampleRate,
      durationMs,
      ...meta,
    }),
  stream: (payload) => {
    const pcm = payload?.pcm;
    const buffer = pcm
      ? pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength)
      : new ArrayBuffer(0);
    ipcRenderer.send('audio:stream', {
      ...payload,
      pcm: buffer,
    });
  },
  discarded: (payload) => ipcRenderer.send('audio:discarded', payload),
  level: (value, sessionId, channels = null, timing = {}) =>
    ipcRenderer.send('audio:level', { sessionId, value, channels, ...timing }),
  record: (pcm, sampleRate, meta = {}) =>
    ipcRenderer.send('audio:record', {
      sessionId: meta.sessionId,
      source: meta.source,
      sampleRate,
      pcm: pcm.buffer.slice(pcm.byteOffset, pcm.byteOffset + pcm.byteLength),
    }),
  status: (payload) => ipcRenderer.send('audio:status', payload),
  devices: (payload) => ipcRenderer.send('audio:devices', payload),
  onStart: (handler) => ipcRenderer.on('audio:start', (_event, payload) => handler(payload)),
  onInterviewerBoundary: (handler) =>
    ipcRenderer.on('audio:interviewer-boundary', (_event, payload) => handler(payload)),
  onStop: (handler) => ipcRenderer.on('audio:stop', (_event, payload) => handler(payload || {})),
  onListDevices: (handler) =>
    ipcRenderer.on('audio:list-devices', (_event, payload) => handler(payload)),
});
