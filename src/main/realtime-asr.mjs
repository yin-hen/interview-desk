import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import { resolveAsrProtocol, validateRealtimeAsrSetup } from '../shared/asr-protocol.mjs';
import {
  assertCredentialOrigin,
  validateEndpoint,
} from '../shared/network-policy.mjs';
import { createRealtimeAsrAdapter } from './realtime-asr-adapters.mjs';

const log = createLogger('realtime-asr');
const IDLE_CLOSE_MS = 45000;
const CONNECT_TIMEOUT_MS = 10000;

function isNonRetryableAsrError(message = '') {
  return /401|403|404|unauthorized|invalid.*key|forbidden|model.*not|invalid_request|鉴权|来源绑定|地址无效|仅允许本机|HTTPS\/WSS|协议无效|缺少.*API Key|缺少 AppID|Whisper HTTP|Whisper 模型|illegal signa|illegal access/i.test(
    String(message),
  );
}

function createIo(socket) {
  return {
    sendJson(payload) {
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(payload));
    },
    sendBinary(buffer) {
      if (socket.readyState === WebSocket.OPEN) socket.send(buffer);
    },
  };
}

/**
 * Manages per-source Realtime ASR WebSocket connections for a single audio
 * capture session, serializing overlapping utterances on the same channel so
 * frames never interleave inside the remote audio buffer. The vendor specific
 * handshake / framing lives in realtime-asr-adapters.mjs.
 */
export function createRealtimeAsrManager({
  sessionId,
  signal,
  onPartial,
  onFinal,
  onError,
  onDiscard,
  asr: asrOverride = null,
} = {}) {
  const branches = new Map();
  let closed = false;

  function resolveRealtimeTarget(sampleRate) {
    const config = getConfig();
    const asr = asrOverride ? { ...config.asr, ...asrOverride } : { ...(config.asr || {}) };
    const setup = validateRealtimeAsrSetup(asr);
    if (!setup.ok) {
      const err = new Error(setup.error);
      err.hint = setup.hint;
      throw err;
    }

    const protocol = setup.protocol || resolveAsrProtocol(asr);
    const resolvedSampleRate = Number(sampleRate) || Number(config.audio?.sampleRate) || 16000;
    const adapter = createRealtimeAsrAdapter({
      protocol,
      asr,
      sampleRate: resolvedSampleRate,
      baseWsUrl: setup.wsUrl || '',
    });

    const endpoint = validateEndpoint(adapter.wsUrl, {
      localOnly: config.network?.localOnly === true,
      allowWebSocket: true,
      label: 'ASR',
    });
    assertCredentialOrigin({
      apiKey: asr.apiKey,
      apiKeyOrigin: asr.apiKeyOrigin,
      endpoint,
      allowWebSocket: true,
      label: 'ASR',
    });

    return {
      adapter,
      wsUrl: endpoint.toString(),
      headers: adapter.headers || {},
      requestTimeoutMs: Math.max(1000, Number(asr.requestTimeoutMs) || 15000),
    };
  }

  function createBranch(sourceKey) {
    let ws = null;
    let io = null;
    let adapter = null;
    let ready = false;
    let connecting = false;
    let connectTimer = null;
    let commitTimer = null;
    let idleTimer = null;
    let activeTurn = null;
    const queuedTurns = [];

    function clearIdleTimer() {
      clearTimeout(idleTimer);
      idleTimer = null;
    }

    function scheduleIdleClose() {
      clearIdleTimer();
      if (closed || activeTurn || queuedTurns.length || !ws) return;
      idleTimer = setTimeout(() => {
        if (!activeTurn && !queuedTurns.length) closeSocket('idle-timeout');
      }, IDLE_CLOSE_MS);
    }

    function closeSocket(reason = 'close') {
      clearIdleTimer();
      clearTimeout(connectTimer);
      connectTimer = null;
      clearTimeout(commitTimer);
      commitTimer = null;
      const socket = ws;
      const currentIo = io;
      const currentAdapter = adapter;
      ws = null;
      io = null;
      adapter = null;
      ready = false;
      connecting = false;
      if (!socket) {
        currentAdapter?.dispose?.();
        return;
      }
      try {
        if (reason !== 'error' && socket.readyState === WebSocket.OPEN) {
          currentAdapter?.finish?.(currentIo);
        }
        socket.close();
      } catch {
        /* ignore close failures */
      }
      currentAdapter?.dispose?.();
    }

    function markReady() {
      clearTimeout(connectTimer);
      connectTimer = null;
      connecting = false;
      ready = true;
      flushActiveTurn();
      scheduleIdleClose();
    }

    function sendCommitNow(turn) {
      clearTimeout(commitTimer);
      turn.committedAt = Date.now();
      const timeoutMs =
        (turn.requestTimeoutMs || 15000) + Math.max(0, Number(adapter?.commitDelayMs?.()) || 0);
      commitTimer = setTimeout(() => {
        if (activeTurn !== turn) return;
        const err = new Error('ASR Realtime 请求超时');
        failActiveTurn(err, { allowRetry: false });
      }, timeoutMs);
      adapter?.commit?.(io);
    }

    function flushActiveTurn() {
      if (!activeTurn || !ready || closed || !adapter || !io) return;
      while (activeTurn.unsentChunks.length) {
        const chunkBase64 = activeTurn.unsentChunks.shift();
        adapter.sendAudio(io, chunkBase64);
      }
      if (activeTurn.commitRequested && !activeTurn.committedAt) {
        sendCommitNow(activeTurn);
      }
    }

    function activateNextTurn() {
      if (closed || activeTurn || !queuedTurns.length) {
        scheduleIdleClose();
        return;
      }
      activeTurn = queuedTurns.shift();
      activeTurn.partialRevision = 0;
      activeTurn.unsentChunks = [...activeTurn.allChunks];
      ensureConnected();
      flushActiveTurn();
    }

    function failActiveTurn(error, { allowRetry = false } = {}) {
      const turn = activeTurn;
      clearTimeout(commitTimer);
      commitTimer = null;
      closeSocket('error');
      if (!turn || closed) return;

      const message = error?.message || String(error || 'Realtime ASR 失败');
      if (allowRetry && !turn.retried && !isNonRetryableAsrError(message)) {
        turn.retried = true;
        turn.committedAt = 0;
        turn.unsentChunks = [...turn.allChunks];
        log.warn('retrying realtime ASR turn after disconnect', {
          sessionId,
          source: sourceKey,
          utteranceId: turn.utteranceId,
          reason: message,
        });
        ensureConnected();
        flushActiveTurn();
        return;
      }

      activeTurn = null;
      onError?.(error instanceof Error ? error : new Error(message), {
        source: turn.source,
        utteranceId: turn.utteranceId,
        capturedAt: turn.capturedAt,
        durationMs: turn.durationMs,
        speechMs: turn.speechMs,
      });
      activateNextTurn();
    }

    function completeActiveTurn(parsed) {
      const turn = activeTurn;
      if (!turn) return;
      clearTimeout(commitTimer);
      commitTimer = null;
      activeTurn = null;
      const now = Date.now();
      const elapsedMs = turn.committedAt ? Math.max(0, now - turn.committedAt) : 0;
      const firstPartialMs = turn.firstPartialAt
        ? Math.max(0, turn.firstPartialAt - turn.startedAt)
        : null;
      const ageMs = Math.max(0, now - turn.capturedAt);
      turn.allChunks = [];
      turn.unsentChunks = [];
      if (adapter?.closeAfterTurn) closeSocket('turn-completed');
      onFinal?.({
        source: turn.source,
        utteranceId: turn.utteranceId,
        text: parsed.transcript || '',
        elapsedMs,
        firstPartialMs,
        queueWaitMs: 0,
        ageMs,
        capturedAt: turn.capturedAt,
        speechStartedAt: turn.speechStartedAt,
        speechEndedAt: turn.speechEndedAt,
        durationMs: turn.durationMs,
        speechMs: turn.speechMs,
        endReason: turn.endReason,
        rms: turn.rms,
        peak: turn.peak,
        clearRevision: turn.clearRevision,
        interviewerEpoch: turn.interviewerEpoch,
        usage: parsed.usage || null,
      });
      activateNextTurn();
    }

    function handleSocketMessage(raw) {
      if (closed || !adapter) return;
      let parsed;
      try {
        parsed = adapter.parseEvent(raw);
      } catch (error) {
        failActiveTurn(error, { allowRetry: false });
        return;
      }
      if (!parsed) return;

      if (parsed.kind === 'ready') {
        markReady();
        return;
      }

      if (parsed.kind === 'partial') {
        if (!activeTurn || !parsed.text) return;
        const now = Date.now();
        if (!activeTurn.firstPartialAt) activeTurn.firstPartialAt = now;
        activeTurn.partialRevision += 1;
        onPartial?.({
          source: activeTurn.source,
          utteranceId: activeTurn.utteranceId,
          revision: activeTurn.partialRevision,
          text: parsed.text,
          elapsedMs: now - activeTurn.startedAt,
          firstPartialMs: Math.max(0, activeTurn.firstPartialAt - activeTurn.startedAt),
          bufferedMs: activeTurn.durationMs,
          rms: activeTurn.rms,
          peak: activeTurn.peak,
          clearRevision: activeTurn.clearRevision,
        });
        return;
      }

      if (parsed.kind === 'completed') {
        completeActiveTurn(parsed);
        return;
      }

      if (parsed.kind === 'failed' || parsed.kind === 'error') {
        const err = new Error(parsed.message || 'Realtime ASR 服务返回错误');
        failActiveTurn(err, { allowRetry: false });
      }
    }

    function ensureConnected() {
      if (closed || ws || connecting) return;
      clearIdleTimer();
      let target;
      try {
        target = resolveRealtimeTarget(activeTurn?.sampleRate);
      } catch (error) {
        failActiveTurn(error, { allowRetry: false });
        return;
      }

      if (activeTurn) activeTurn.requestTimeoutMs = target.requestTimeoutMs;
      connecting = true;
      ready = false;
      adapter = target.adapter;

      let socket;
      try {
        socket = new WebSocket(target.wsUrl, { headers: target.headers });
        socket.binaryType = 'arraybuffer';
      } catch (error) {
        connecting = false;
        adapter?.dispose?.();
        adapter = null;
        failActiveTurn(error, { allowRetry: false });
        return;
      }
      ws = socket;
      io = createIo(socket);

      connectTimer = setTimeout(() => {
        if (ws !== socket) return;
        failActiveTurn(new Error('ASR Realtime 握手超时'), { allowRetry: false });
      }, CONNECT_TIMEOUT_MS);

      socket.addEventListener('open', () => {
        if (ws !== socket || closed) return;
        try {
          adapter?.onOpen?.(io);
        } catch (error) {
          failActiveTurn(error, { allowRetry: false });
          return;
        }
        if (adapter?.readyOnOpen) markReady();
      });

      socket.addEventListener('message', (event) => {
        if (ws !== socket) return;
        handleSocketMessage(event.data);
      });

      socket.addEventListener('error', (event) => {
        if (ws !== socket) return;
        const msg =
          event?.error?.message || event?.message || 'ASR Realtime WebSocket 连接失败';
        if (activeTurn) {
          failActiveTurn(new Error(msg), { allowRetry: true });
        } else {
          closeSocket('error');
        }
      });

      socket.addEventListener('close', (event) => {
        if (ws !== socket) return;
        const wasActive = Boolean(activeTurn);
        let finalEvent = null;
        try {
          finalEvent = adapter?.onClose?.(event) || null;
        } catch {
          finalEvent = null;
        }
        if (wasActive && !closed && finalEvent?.kind === 'completed') {
          const currentAdapter = adapter;
          ws = null;
          io = null;
          adapter = null;
          ready = false;
          connecting = false;
          clearTimeout(connectTimer);
          connectTimer = null;
          currentAdapter?.dispose?.();
          completeActiveTurn(finalEvent);
          return;
        }
        if (wasActive && !closed) {
          const reason = event.reason || `ASR Realtime 连接已关闭 (${event.code})`;
          failActiveTurn(new Error(reason), { allowRetry: true });
        } else {
          const currentAdapter = adapter;
          ws = null;
          io = null;
          adapter = null;
          ready = false;
          connecting = false;
          clearTimeout(connectTimer);
          connectTimer = null;
          currentAdapter?.dispose?.();
        }
      });
    }

    function findTurn(utteranceId) {
      if (activeTurn && activeTurn.utteranceId === utteranceId) return activeTurn;
      return queuedTurns.find((item) => item.utteranceId === utteranceId) || null;
    }

    function toPcmBuffer(pcm) {
      if (!pcm) return Buffer.alloc(0);
      if (Buffer.isBuffer(pcm)) return pcm;
      if (ArrayBuffer.isView(pcm)) {
        return Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength);
      }
      if (pcm instanceof ArrayBuffer || pcm?.byteLength > 0) {
        return Buffer.from(pcm);
      }
      return Buffer.alloc(0);
    }

    function pushStream(payload) {
      if (closed || signal?.aborted) return;
      clearIdleTimer();
      const pcmBuf = toPcmBuffer(payload?.pcm);
      const pcmBase64 = pcmBuf.length ? pcmBuf.toString('base64') : '';

      if (payload.kind === 'start') {
        const turn = {
          utteranceId: Number(payload.utteranceId) || 0,
          source: payload.source || '',
          sampleRate: Number(payload.sampleRate) || 16000,
          startedAt: Date.now(),
          capturedAt: Number(payload.capturedAt) || Date.now(),
          durationMs: Number(payload.durationMs) || 0,
          speechMs: Number(payload.speechMs) || 0,
          endReason: '',
          rms: Number(payload.rms) || 0,
          peak: Number(payload.peak) || 0,
          clearRevision: payload.clearRevision,
          interviewerEpoch: payload.interviewerEpoch,
          allChunks: pcmBase64 ? [pcmBase64] : [],
          unsentChunks: pcmBase64 ? [pcmBase64] : [],
          commitRequested: false,
          committedAt: 0,
          firstPartialAt: 0,
          partialRevision: 0,
          retried: false,
          requestTimeoutMs: 15000,
        };
        if (!activeTurn) {
          activeTurn = turn;
          ensureConnected();
          flushActiveTurn();
        } else {
          queuedTurns.push(turn);
        }
        return;
      }

      const turn = findTurn(Number(payload.utteranceId) || 0);
      if (!turn) return;
      if (Number(payload.durationMs)) turn.durationMs = Number(payload.durationMs);
      if (Number(payload.speechMs)) turn.speechMs = Number(payload.speechMs);
      if (Number(payload.capturedAt)) turn.capturedAt = Number(payload.capturedAt);

      if (pcmBase64) {
        turn.allChunks.push(pcmBase64);
        turn.unsentChunks.push(pcmBase64);
      }

      if (payload.kind === 'commit') {
        turn.commitRequested = true;
        turn.endReason = String(payload.endReason || 'silence');
        turn.speechStartedAt = Number(payload.speechStartedAt) || 0;
        turn.speechEndedAt = Number(payload.speechEndedAt) || 0;
        if (Number.isFinite(Number(payload.rms))) turn.rms = Number(payload.rms);
        if (Number.isFinite(Number(payload.peak))) turn.peak = Number(payload.peak);
      }

      if (turn === activeTurn) {
        flushActiveTurn();
      }
    }

    function dispose() {
      if (activeTurn) {
        onDiscard?.({
          sessionId,
          utteranceId: activeTurn.utteranceId,
          source: activeTurn.source,
          reason: 'session-stopped',
          queueWaitMs: 0,
          ageMs: Math.max(0, Date.now() - activeTurn.capturedAt),
        });
        activeTurn = null;
      }
      while (queuedTurns.length) {
        const dropped = queuedTurns.shift();
        onDiscard?.({
          sessionId,
          utteranceId: dropped.utteranceId,
          source: dropped.source,
          reason: 'session-stopped',
          queueWaitMs: Math.max(0, Date.now() - dropped.startedAt),
          ageMs: Math.max(0, Date.now() - dropped.capturedAt),
        });
      }
      closeSocket('dispose');
    }

    return {
      pushStream,
      dispose,
    };
  }

  function handleStream(payload) {
    if (closed || signal?.aborted) return;
    const key = payload?.source || 'default';
    let branch = branches.get(key);
    if (!branch) {
      branch = createBranch(key);
      branches.set(key, branch);
    }
    branch.pushStream(payload);
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const branch of branches.values()) {
      branch.dispose();
    }
    branches.clear();
  }

  signal?.addEventListener('abort', close, { once: true });

  return {
    handleStream,
    close,
  };
}
