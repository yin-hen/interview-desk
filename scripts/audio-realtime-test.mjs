import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app, BrowserWindow, ipcMain } from 'electron';

import { buildVolcengineFrame, parseVolcengineFrame } from '../src/main/realtime-asr-adapters.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tempRoot = fs.realpathSync(os.tmpdir());
const tempProfile = fs.mkdtempSync(path.join(tempRoot, 'interview-assistant-realtime-test-'));
app.setPath('userData', tempProfile);

function encodeWsFrame(opcode, payload = Buffer.alloc(0)) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, buf]);
}

function createMockRealtimeServer() {
  let connSeq = 0;
  let forceDropTurnOnce = false;
  let firstVolcTurnConnection = 0;
  const connections = [];
  const sockets = new Set();

  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key) {
      socket.destroy();
      return;
    }
    const accept = crypto
      .createHash('sha1')
      .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');
    socket.write(
      [
        'HTTP/1.1 101 Switching Protocols',
        'Upgrade: websocket',
        'Connection: Upgrade',
        `Sec-WebSocket-Accept: ${accept}`,
        '',
        '',
      ].join('\r\n'),
    );

    sockets.add(socket);
    const conn = {
      id: ++connSeq,
      url: req.url,
      headers: req.headers,
      sessionUpdates: [],
      audioBytes: 0,
      commits: 0,
      finished: false,
    };
    connections.push(conn);

    const sendJson = (obj) => {
      if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    };

    const volcengine = req.url === '/api/v3/sauc/bigmodel';
    if (!volcengine) sendJson({ type: 'session.created', session: { id: `sess_${conn.id}` } });

    function handleClientBinary(buffer) {
      if (!volcengine) return;
      const frame = parseVolcengineFrame(buffer);
      const sendResult = (result, flags = 0) => socket.write(encodeWsFrame(0x2, buildVolcengineFrame({
        messageType: 9,
        serialization: 1,
        flags,
        payload: Buffer.from(JSON.stringify({ result })),
      })));
      if (frame.messageType === 1) {
        conn.sessionUpdates.push(frame.json);
        sendResult({});
      }
      if (frame.messageType === 2 && frame.isLast) {
        conn.commits += 1;
        if (!firstVolcTurnConnection) firstVolcTurnConnection = conn.id;
        if (conn.commits === 1) sendResult({ text: conn.id === firstVolcTurnConnection ? '第一轮' : '' }, 2);
      }
    }

    let recvBuf = Buffer.alloc(0);
    let fragOpcode = 0;
    let fragChunks = [];

    function handleClientText(text) {
      const msg = JSON.parse(text);
      if (msg.type === 'session.update') {
        conn.sessionUpdates.push(msg.session);
        sendJson({ type: 'session.updated', session: msg.session });
        return;
      }
      if (msg.type === 'input_audio_buffer.append') {
        const pcmBytes = Buffer.from(msg.audio || '', 'base64').length;
        conn.audioBytes += pcmBytes;
        if (forceDropTurnOnce && conn.audioBytes > 6400) {
          forceDropTurnOnce = false;
          socket.destroy();
          return;
        }
        const isMicConn = conn.id >= 3;
        sendJson({
          type: 'conversation.item.input_audio_transcription.text',
          item_id: `item_${conn.id}_${conn.commits + 1}`,
          text: isMicConn ? '我在上家公司负责' : '请介绍下 Redis ',
          stash: isMicConn ? '微服务架构' : '持久化方案',
          language: 'zh',
        });
        return;
      }
      if (msg.type === 'input_audio_buffer.commit') {
        conn.commits += 1;
        const isMicConn = conn.id >= 3;
        sendJson({ type: 'input_audio_buffer.committed', item_id: `item_${conn.id}_${conn.commits}` });
        sendJson({
          type: 'conversation.item.input_audio_transcription.completed',
          item_id: `item_${conn.id}_${conn.commits}`,
          transcript: isMicConn
            ? '我在上家公司负责微服务架构落地'
            : '请介绍下 Redis 持久化方案如何选型？',
          language: 'zh',
          usage: { seconds: 2 },
        });
        return;
      }
      if (msg.type === 'session.finish') {
        conn.finished = true;
        sendJson({ type: 'session.finished' });
        if (!socket.destroyed) socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
      }
    }

    socket.on('data', (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 2) {
        const b0 = recvBuf[0];
        const b1 = recvBuf[1];
        const fin = (b0 & 0x80) !== 0;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let offset = 2;
        let payloadLen = b1 & 0x7f;
        if (payloadLen === 126) {
          if (recvBuf.length < offset + 2) return;
          payloadLen = recvBuf.readUInt16BE(offset);
          offset += 2;
        } else if (payloadLen === 127) {
          if (recvBuf.length < offset + 8) return;
          payloadLen = Number(recvBuf.readBigUInt64BE(offset));
          offset += 8;
        }
        const maskLen = masked ? 4 : 0;
        if (recvBuf.length < offset + maskLen + payloadLen) return;
        const mask = masked ? recvBuf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const data = Buffer.from(recvBuf.subarray(offset, offset + payloadLen));
        recvBuf = recvBuf.subarray(offset + payloadLen);

        if (mask) {
          for (let i = 0; i < data.length; i += 1) data[i] ^= mask[i % 4];
        }

        if (opcode === 0x8) {
          if (!socket.destroyed) {
            socket.write(encodeWsFrame(0x8, Buffer.alloc(0)));
            socket.end();
          }
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xA, data));
          continue;
        }
        if (opcode !== 0x0) {
          fragOpcode = opcode;
          fragChunks = [data];
        } else {
          fragChunks.push(data);
        }
        if (fin) {
          const message = Buffer.concat(fragChunks);
          fragChunks = [];
          if (fragOpcode === 0x1) handleClientText(message.toString('utf8'));
          if (fragOpcode === 0x2) handleClientBinary(message);
        }
      }
    });

    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => sockets.delete(socket));
  });

  return {
    server,
    connections,
    enableSingleDrop() {
      forceDropTurnOnce = true;
    },
    async listen() {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      return server.address().port;
    },
    async close() {
      for (const s of sockets) s.destroy();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

async function waitFor(predicate, label, timeoutMs = 6000) {
  const deadline = performance.now() + timeoutMs;
  while (performance.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

app.whenReady().then(async () => {
  let audioWin = null;
  const mock = createMockRealtimeServer();
  let exitCode = 1;
  const partials = [];
  const finals = [];
  const discards = [];
  const errors = [];
  const streams = [];

  try {
    const { getConfig, resetConfigCache, saveConfig } = await import('../src/main/config.mjs');
    const { verifyAsrService } = await import('../src/main/services.mjs');
    const { ensureLocalAsr } = await import('../src/main/local-asr.mjs');
    const { createRealtimeAsrManager } = await import('../src/main/realtime-asr.mjs');

    resetConfigCache();
    const port = await mock.listen();

    // 0. Verify misconfigured realtime setup (pointing at local Whisper /inference + missing key) diagnoses cleanly and skips local ASR
    saveConfig({
      asr: {
        protocol: 'dashscope-realtime',
        url: 'http://127.0.0.1:8080/inference',
        model: 'large-v3-turbo',
        apiKey: '',
        apiKeyAction: 'clear',
      },
    });
    const misconfiguredVerify = await verifyAsrService(getConfig());
    assert.equal(misconfiguredVerify.ok, false);
    assert.equal(misconfiguredVerify.reachability, 'config');
    assert.match(misconfiguredVerify.error, /Whisper HTTP/);
    const skippedLocal = await ensureLocalAsr();
    assert.equal(skippedLocal.skipped, true);
    assert.equal(skippedLocal.reason, 'realtime-protocol');

  // 1. Save DashScope-compatible HTTP base URL + key and verify credential origin binding
  saveConfig({
    asr: {
      protocol: 'auto',
      url: `http://127.0.0.1:${port}/compatible-mode/v1`,
      model: 'qwen3-asr-flash-realtime',
      language: 'zh',
      prompt: 'Redis,Electron',
      apiKey: 'rt-secret-123',
      apiKeyAction: 'replace',
    },
    audio: {
      source: 'mixed',
      partialTranscription: true,
      vadThreshold: 0.012,
      minSegmentSeconds: 0.7,
    },
  });

  const cfg = getConfig();
  assert.equal(cfg.asr.protocol, 'auto');
  assert.equal(cfg.asr.prompt, 'Redis,Electron');
  assert.equal(cfg.asr.apiKey, 'rt-secret-123');
  assert.equal(cfg.asr.apiKeyOrigin, `http://127.0.0.1:${port}`);

  // 2. Verify services.verifyAsrService runs real WebSocket handshake against local mock
  const verified = await verifyAsrService(getConfig());
  assert.equal(verified.ok, true, verified.message);
  assert.equal(verified.verified, true);
  await waitFor(() => mock.connections[0]?.finished === true, 'verify handshake session.finish');
  assert.equal(mock.connections.length, 1);
  assert.equal(mock.connections[0].url, '/api-ws/v1/realtime?model=qwen3-asr-flash-realtime');
  assert.equal(mock.connections[0].headers.authorization, 'Bearer rt-secret-123');
  assert.equal(mock.connections[0].headers['openai-beta'], 'realtime=v1');
  assert.equal(mock.connections[0].finished, true);

  // 3. Spin up real hidden audio.html + preload/audio.cjs + WebAudio pipeline driving createRealtimeAsrManager
  const sessionController = new AbortController();

  const realtime = createRealtimeAsrManager({
    sessionId: 1,
    signal: sessionController.signal,
    onPartial: (p) => partials.push(p),
    onFinal: (f) => finals.push(f),
    onError: (err, info) => errors.push({ message: err.message, ...info }),
    onDiscard: (d) => discards.push(d),
  });

  ipcMain.on('audio:stream', (_event, payload) => {
    streams.push({
      kind: payload.kind,
      source: payload.source,
      bytes: payload.pcm?.byteLength ?? payload.pcm?.length ?? 0,
    });
    realtime.handleStream({ ...payload, clearRevision: 1, interviewerEpoch: 1 });
  });
  ipcMain.on('audio:discarded', (_event, payload) => discards.push(payload));

  audioWin = new BrowserWindow({
    show: false,
    webPreferences: {
      preload: path.join(root, 'src', 'preload', 'audio.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });
  await audioWin.loadFile(path.join(root, 'src', 'renderer', 'audio.html'));

  await audioWin.webContents.executeJavaScript(`(async () => {
    const ctx = new AudioContext({ sampleRate: 16000 });
    await ctx.resume();
    const createSource = (freq) => {
      const osc = ctx.createOscillator();
      osc.frequency.value = freq;
      const gain = ctx.createGain();
      gain.gain.value = 0;
      osc.connect(gain);
      osc.start();
      return {
        gain,
        openStream() {
          const dest = ctx.createMediaStreamDestination();
          gain.connect(dest);
          return dest.stream;
        },
      };
    };
    const loopback = createSource(440);
    const mic = createSource(660);
    window.__rtDriver = {
      setLoopbackGain(v) { loopback.gain.gain.setValueAtTime(v, ctx.currentTime); },
      setMicGain(v) { mic.gain.gain.setValueAtTime(v, ctx.currentTime); },
    };
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => loopback.openStream(),
    });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async () => mic.openStream(),
    });
  })()`);

  let startedStatus = null;
  let stoppedStatus = null;
  ipcMain.on('audio:status', (_event, status) => {
    if (status.state === 'started') startedStatus = status;
    else if (status.state === 'stopped') stoppedStatus = status;
    else if (status.state === 'error') {
      errors.push({ message: status.message || 'audio window error', source: status.branch || '' });
    }
  });

  audioWin.webContents.send('audio:start', {
    sessionId: 1,
    settings: {
      source: 'mixed',
      sampleRate: 16000,
      vadThreshold: 0.012,
      minSegmentSeconds: 0.7,
      silenceMs: 450,
      maxSegmentSeconds: 15,
      partialTranscription: true,
      partialIntervalMs: 600,
      echoCancellation: false,
      streamRealtime: true,
    },
  });
  await waitFor(() => Boolean(startedStatus) || errors.length > 0, 'audio window started status', 6000);
  assert.equal(errors.length, 0, JSON.stringify(errors));

  // 3a. Short burst (~460ms -> 2 blocks = 512ms < 700ms) must discard locally without opening a WS connection
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setLoopbackGain(0.25)');
  await delay(460);
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setLoopbackGain(0)');
  await waitFor(
    () => discards.some((d) => d.reason === 'below-min-segment'),
    'short burst discard in streamRealtime mode',
  );
  assert.equal(mock.connections.length, 1);

  // 3b. Dual-channel speech (loopback + microphone) with mid-turn socket drop & retry on mic
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setLoopbackGain(0.25)');
  await delay(1100);
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setLoopbackGain(0)');
  await waitFor(() => finals.some((f) => f.source === 'loopback'), 'loopback realtime final');

  mock.enableSingleDrop();
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setMicGain(0.25)');
  await delay(1100);
  await audioWin.webContents.executeJavaScript('window.__rtDriver.setMicGain(0)');
  await waitFor(() => finals.some((f) => f.source === 'microphone'), 'microphone realtime final after retry');

  audioWin.webContents.send('audio:stop', { sessionId: 1 });
  await waitFor(() => Boolean(stoppedStatus), 'audio window stopped status', 6000);

  assert.equal(errors.length, 0, JSON.stringify(errors));
  assert.ok(partials.some((p) => p.source === 'loopback' && p.text.includes('Redis 持久化方案')));
  assert.ok(partials.some((p) => p.source === 'microphone' && p.text.includes('微服务架构')));
  assert.ok(streams.some((s) => s.kind === 'start' && s.source === 'loopback'));
  assert.ok(streams.some((s) => s.kind === 'chunk' && s.source === 'loopback'));
  assert.ok(streams.some((s) => s.kind === 'commit' && s.source === 'loopback'));

  const loopbackFinal = finals.find((f) => f.source === 'loopback');
  const micFinal = finals.find((f) => f.source === 'microphone');
  assert.equal(loopbackFinal.text, '请介绍下 Redis 持久化方案如何选型？');
  assert.equal(micFinal.text, '我在上家公司负责微服务架构落地');
  for (const final of [loopbackFinal, micFinal]) {
    assert.ok(final.speechStartedAt > 0 && final.speechEndedAt > final.speechStartedAt);
    assert.ok(final.capturedAt - final.speechEndedAt >= 400, 'Realtime final preserves trailing silence separately');
  }
  assert.ok(mock.connections[1].audioBytes > 16000);
  assert.equal(mock.connections[1].sessionUpdates[0]?.turn_detection, null);
  assert.equal(mock.connections[1].sessionUpdates[0]?.input_audio_transcription?.language, 'zh');
  assert.equal(
    mock.connections[1].sessionUpdates[0]?.input_audio_transcription?.corpus?.text,
    'Redis,Electron',
  );

  // At least 1 verify conn + 1 loopback conn + 2 mic conns (initial drop + retry)
  assert.ok(mock.connections.length >= 4);

  realtime.close();
  await delay(80);

  // Binary handshake and two queued utterances through the actual WebSocket client.
  const volcAsr = {
    protocol: 'volcengine-realtime', url: `ws://127.0.0.1:${port}/api/v3/sauc/bigmodel`,
    model: 'bigmodel', apiKey: 'local-volc-test-key', apiKeyAction: 'replace', requestTimeoutMs: 1000,
  };
  saveConfig({ asr: volcAsr });
  const volcVerified = await verifyAsrService(getConfig());
  assert.equal(volcVerified.ok, true, volcVerified.error);
  const volcFinals = [];
  const volcErrors = [];
  const volc = createRealtimeAsrManager({
    onFinal: ({ text }) => volcFinals.push(text),
    onError: (error) => volcErrors.push(error.message),
  });
  try {
    for (const utteranceId of [101, 102]) {
      const turn = { source: 'loopback', utteranceId, sampleRate: 16000, durationMs: 200 };
      volc.handleStream({ ...turn, kind: 'start', pcm: Buffer.alloc(6400) });
      volc.handleStream({ ...turn, kind: 'commit' });
    }
    await waitFor(() => volcFinals.length === 2 || volcErrors.length, 'two binary finals');
    assert.deepEqual(volcErrors, []);
    assert.deepEqual(volcFinals, ['第一轮', '']);
    assert.deepEqual(mock.connections.filter((c) => c.url === '/api/v3/sauc/bigmodel').map((c) => c.commits), [0, 1, 1]);
  } finally {
    volc.close();
  }
  console.log(
    'AUDIO_REALTIME_TEST',
    JSON.stringify({
      ok: true,
      verifiedMs: verified.latencyMs,
      connections: mock.connections.length,
      streamEvents: streams.length,
      partials: partials.length,
      finals: finals.map((f) => ({ source: f.source, text: f.text })),
      discards: discards.map((d) => ({ source: d.source, reason: d.reason })),
    }),
  );
  exitCode = 0;
} catch (error) {
  console.error(
    'AUDIO_REALTIME_TEST_FAILED',
    error,
    JSON.stringify({
      partials,
      finals,
      streams,
      discards,
      conns: mock.connections.map((c) => ({
        id: c.id,
        bytes: c.audioBytes,
        commits: c.commits,
        updates: c.sessionUpdates.length,
      })),
    }),
  );
  exitCode = 1;
} finally {
  if (audioWin && !audioWin.isDestroyed()) audioWin.destroy();
  await mock.close();
  try {
    if (path.relative(tempRoot, path.dirname(tempProfile)) === '' && fs.realpathSync(tempProfile) === tempProfile) {
      fs.rmSync(tempProfile, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
    }
  } catch {
    /* Chromium handles may outlive process */
  }
  app.exit(exitCode);
}
});
