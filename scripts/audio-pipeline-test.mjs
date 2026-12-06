import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

if (!process.versions.electron) {
  const electron = createRequire(import.meta.url)('electron');
  const tempRoot = fs.realpathSync(os.tmpdir());
  const profile = fs.mkdtempSync(path.join(tempRoot, 'interview-assistant-audio-test-'));
  try {
    const root = fileURLToPath(new URL('../', import.meta.url));
    const result = spawnSync(electron, [root, '--audio-pipeline-test', '--disable-gpu'], {
      env: { ...process.env, INTERVIEW_ASSISTANT_AUDIO_TEST_PROFILE: profile },
      stdio: 'inherit',
      timeout: 45_000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (path.relative(tempRoot, path.dirname(profile)) === '' && fs.realpathSync(profile) === profile) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

async function waitFor(check, label, timeout = 5000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(25);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function installSyntheticMediaDriver(win) {
  await waitFor(() => !win.webContents.isLoadingMainFrame(), 'audio window page');
  await win.webContents.executeJavaScript(`(() => {
    const ctx = new AudioContext({ sampleRate: 16000 });
    const createBranch = (freq) => {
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
    const loopbackBranch = createBranch(440);
    const micBranch = createBranch(660);
    window.__audioDriver = {
      failLoopback: false,
      failMic: false,
      setLoopbackGain(v) { loopbackBranch.gain.gain.setValueAtTime(v, ctx.currentTime); },
      setMicGain(v) { micBranch.gain.gain.setValueAtTime(v, ctx.currentTime); },
      emitSegment(meta) {
        window.audioBridge.segment(new Int16Array(16000).fill(1200), 16000, 1000, meta);
      },
      emitPartial(meta) {
        window.audioBridge.partial(new Int16Array(16000).fill(1200), 16000, 1000, meta);
      },
      async close() { await ctx.close(); },
    };
    Object.defineProperty(navigator.mediaDevices, 'getDisplayMedia', {
      value: async () => {
        if (window.__audioDriver.failLoopback) throw new Error('mock loopback unavailable');
        return loopbackBranch.openStream();
      },
    });
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', {
      value: async () => {
        if (window.__audioDriver.failMic) throw new Error('mock mic unavailable');
        return micBranch.openStream();
      },
    });
  })()`);
  return (expr) => win.webContents.executeJavaScript(`window.__audioDriver.${expr}`);
}

export async function runAudioPipelineTest({
  mainWindow,
  ensureWindow,
  setActive,
  getAudio,
  telemetry,
  saveConfig,
  shortcuts,
}) {
  await waitFor(() => !mainWindow.webContents.isLoadingMainFrame(), 'main window page');
  const runUi = (script) => mainWindow.webContents.executeJavaScript(script);

  const asrQueue = [];
  const llmRequests = [];
  let asrHits = 0;
  let asrAborted = 0;

  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
      const chunks = [];
      req.on('data', (chunk) => chunks.push(chunk));
      req.on('end', () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        llmRequests.push(payload);
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '测试作答完成' } }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      });
      return;
    }

    req.resume();
    if (req.method !== 'POST' || req.url !== '/inference') {
      res.writeHead(404).end();
      return;
    }

    asrHits += 1;
    const handler = asrQueue.shift();
    if (!handler) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ text: '默认问题是什么？' }));
      return;
    }
    if (typeof handler === 'function') {
      handler(req, res, { onClose: (cb) => res.on('close', cb) });
      return;
    }
    const {
      delayMs = 0,
      status = 200,
      contentType = 'application/json',
      body = '{"text":"默认问题是什么？"}',
      hang = false,
    } = handler;
    if (hang) {
      res.on('close', () => {
        asrAborted += 1;
      });
      return;
    }
    setTimeout(() => {
      if (res.writableEnded || res.destroyed) return;
      res.writeHead(status, { 'content-type': contentType });
      res.end(body);
    }, delayMs);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    const audioWin = ensureWindow();
    const drive = await installSyntheticMediaDriver(audioWin);

    const stopAndWait = async () => {
      setActive(false);
      await waitFor(() => getAudio().state === 'stopped', 'audio to stop');
    };

    // 1. Real Web Audio VAD: reject 1.4s speech when minSegmentSeconds=10; split max-duration at 1.5s
    saveConfig({
      network: { localOnly: true },
      asr: {
        url: `${endpoint}/inference`,
        autoStartLocal: false,
        hallucinationFilter: false,
        maxSegmentAgeMs: 10000,
        maxResultAgeMs: 20000,
      },
      llm: { baseUrl: `${endpoint}/v1`, autoAnswer: false },
      audio: {
        source: 'loopback',
        interviewerSource: 'loopback',
        minSegmentSeconds: 10,
        maxSegmentSeconds: 15,
        silenceMs: 700,
        vadThreshold: 0.01,
        speechOnsetBlocks: 2,
        partialTranscription: true,
        partialIntervalMs: 400,
        partialMinSeconds: 0.5,
      },
    });
    asrQueue.push({ body: JSON.stringify({ text: '临时片段' }) });
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'session 1 capturing');
    await drive('setLoopbackGain(0.25)');
    await delay(1550);
    await drive('setLoopbackGain(0)');
    await waitFor(
      () => telemetry.discards.some((d) => d.reason === 'below-min-segment'),
      'short segment below minSegmentSeconds to be discarded',
    );
    assert.equal(telemetry.segments, 0, '1.5s synthetic speech must not submit when minSegmentSeconds=10');
    await waitFor(
      () => runUi('document.querySelectorAll("#transcriptList .qitem.partial").length === 0'),
      'partial bubble cleared after short segment discard',
    );
    await stopAndWait();

    // 1b. Continuous speech triggers max-duration split, then silence flushes
    asrQueue.length = 0;
    asrQueue.push({ body: JSON.stringify({ text: '分段一：请解释 Redis 持久化？' }) });
    asrQueue.push({ body: JSON.stringify({ text: '分段二补充说明' }) });
    saveConfig({
      audio: {
        source: 'loopback',
        minSegmentSeconds: 0.6,
        maxSegmentSeconds: 1.5,
        silenceMs: 700,
        partialTranscription: false,
      },
    });
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'session 2 capturing');
    await drive('setLoopbackGain(0.25)');
    await delay(2100);
    await drive('setLoopbackGain(0)');
    await waitFor(() => telemetry.finals.length >= 1, 'max-duration segment transcribed');
    assert.equal(telemetry.finals[0].source, 'loopback');
    assert.equal(telemetry.finals[0].endReason, 'max-duration');
    await stopAndWait();

    // 2. ASR response validation: valid JSON, result JSON, plain text, bad field type JSON, malformed JSON
    const sessionId2 = await (async () => {
      setActive(true);
      await waitFor(() => getAudio().state === 'capturing', 'session 3 capturing');
      return getAudio().sessionId;
    })();

    const countFinals = () => telemetry.finals.length;
    const countErrors = () => telemetry.errors.length;
    asrQueue.length = 0;

    const cases = [
      { expected: 'final', cfg: { contentType: 'application/json', body: JSON.stringify({ text: '请解释事务隔离级别？' }) } },
      { expected: 'final', cfg: { contentType: 'application/json', body: JSON.stringify({ result: '什么是 CAP 定理？' }) } },
      { expected: 'final', cfg: { contentType: 'text/plain; charset=utf-8', body: '请介绍一下索引优化' } },
      { expected: 'error', cfg: { contentType: 'application/json', body: JSON.stringify({ text: 12345 }) } },
      { expected: 'error', cfg: { contentType: 'application/json', body: '{"text": "broken' } },
      { expected: 'error', cfg: { contentType: 'text/plain', body: '{"text": "broken-plain' } },
    ];
    for (let i = 0; i < cases.length; i += 1) {
      const f0 = countFinals();
      const e0 = countErrors();
      asrQueue.push(cases[i].cfg);
      await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId2, source: 'loopback', utteranceId: 101 + i, capturedAt: Date.now() })})`);
      if (cases[i].expected === 'final') {
        await waitFor(() => countFinals() === f0 + 1, `ASR valid case ${i + 1}`);
      } else {
        await waitFor(() => countErrors() === e0 + 1, `ASR error case ${i + 1}`);
      }
    }
    await waitFor(
      () =>
        runUi(
          'document.querySelectorAll("#transcriptList .qitem:not(.partial)").length >= 4',
        ),
      'valid transcripts rendered in UI',
    );
    const transcriptTexts = await runUi('Array.from(document.querySelectorAll("#transcriptList .qitem")).map(el => el.dataset.text)');
    assert.ok(transcriptTexts.includes('请解释事务隔离级别'));
    assert.ok(transcriptTexts.includes('什么是 CAP 定理'));
    assert.ok(transcriptTexts.includes('请介绍一下索引优化'));
    assert.ok(!transcriptTexts.some((t) => /12345|broken/.test(t)), 'invalid/corrupted JSON must never appear in subtitles');
    await stopAndWait();

    // 3. Slow ASR: queue overflow drop-oldest, stale-in-queue, stale-after-asr, and stop-while-slow
    saveConfig({
      audio: { source: 'loopback', maxQueueSize: 4, partialTranscription: false },
      asr: { maxSegmentAgeMs: 5000, maxResultAgeMs: 10000 },
    });
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'session 4 capturing');
    const sessionId4 = getAudio().sessionId;
    asrQueue.length = 0;
    asrQueue.push(
      { delayMs: 260, body: JSON.stringify({ text: '队列1' }) },
      { delayMs: 20, body: JSON.stringify({ text: '队列3' }) },
      { delayMs: 20, body: JSON.stringify({ text: '队列4' }) },
      { delayMs: 20, body: JSON.stringify({ text: '队列5' }) },
    );
    const fBeforeOverflow = telemetry.finals.length;
    const dBeforeOverflow = telemetry.discards.length;
    for (let i = 1; i <= 5; i += 1) {
      await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 200 + i, capturedAt: Date.now() })})`);
    }
    await waitFor(
      () => telemetry.finals.length === fBeforeOverflow + 4 && telemetry.discards.length >= dBeforeOverflow + 1,
      'overflow eviction and newest completion',
    );
    const overflowTexts = telemetry.finals.slice(fBeforeOverflow).map((f) => f.text);
    assert.deepEqual(overflowTexts, ['队列1', '队列3', '队列4', '队列5']);
    assert.ok(telemetry.discards.slice(dBeforeOverflow).some((d) => d.utteranceId === 202 && d.reason === 'queue-overflow'));

    // 3b. Stale-in-queue + stale-after-asr
    saveConfig({
      asr: { maxSegmentAgeMs: 250, maxResultAgeMs: 700 },
    });
    const hitsBeforeStale = asrHits;
    const dBeforeStale = telemetry.discards.length;
    asrQueue.length = 0;
    asrQueue.push({ delayMs: 360, body: JSON.stringify({ text: '未超总时限' }) });
    const fBeforeStale = telemetry.finals.length;
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 301, capturedAt: Date.now() })})`);
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 302, capturedAt: Date.now() })})`);
    await waitFor(() => telemetry.finals.length === fBeforeStale + 1, 'first segment completes');
    await waitFor(
      () => telemetry.discards.slice(dBeforeStale).some((d) => d.utteranceId === 302 && d.reason === 'stale-in-queue'),
      'second segment expired in queue',
    );
    assert.equal(asrHits, hitsBeforeStale + 1, 'stale-in-queue segment must skip HTTP ASR');
    const final301 = telemetry.finals.at(-1);
    assert.ok(final301.elapsedMs >= 300 && final301.queueWaitMs >= 0 && final301.ageMs >= 300);

    // stale-after-asr
    saveConfig({ asr: { maxSegmentAgeMs: 5000, maxResultAgeMs: 220 } });
    asrQueue.push({ delayMs: 320, body: JSON.stringify({ text: '返回已过期' }) });
    const dBeforeAfter = telemetry.discards.length;
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 303, capturedAt: Date.now() })})`);
    await waitFor(
      () => telemetry.discards.slice(dBeforeAfter).some((d) => d.utteranceId === 303 && d.reason === 'stale-after-asr'),
      'stale-after-asr discard',
    );

    // 3c. Stop while slow ASR hanging + late segment
    saveConfig({ asr: { maxSegmentAgeMs: 5000, maxResultAgeMs: 10000 } });
    asrQueue.push({ hang: true });
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 304, capturedAt: Date.now() })})`);
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 305, capturedAt: Date.now() })})`);
    await waitFor(() => asrHits >= hitsBeforeStale + 3, 'hanging ASR request started');
    await stopAndWait();
    await waitFor(() => asrAborted >= 1, 'in-flight ASR aborted on stop');
    await drive(`emitSegment(${JSON.stringify({ sessionId: sessionId4, source: 'loopback', utteranceId: 306, capturedAt: Date.now() })})`);
    await waitFor(
      () => telemetry.discards.some((d) => d.utteranceId === 306 && d.reason === 'session-inactive'),
      'late post-stop segment rejected',
    );

    // 4. Dual-channel simultaneous audio, runtime interviewer switch, late pre-switch segment, and fallback
    saveConfig({
      audio: {
        source: 'mixed',
        interviewerSource: 'loopback',
        partialTranscription: true,
        minSegmentSeconds: 0.6,
        maxSegmentSeconds: 15,
      },
      llm: { autoAnswer: true, answerOnlyQuestions: true },
      asr: { maxSegmentAgeMs: 8000, maxResultAgeMs: 15000 },
    });
    await drive('setLoopbackGain(0)');
    await drive('setMicGain(0)');
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'dual-channel session capturing');
    const dualSessionId = getAudio().sessionId;
    assert.deepEqual(getAudio().actualSources, ['loopback', 'microphone']);
    const dualUi = await runUi(`({
      loopbackVisible: !document.getElementById('chLoopback').hidden,
      micVisible: !document.getElementById('chMic').hidden,
      switchVisible: !document.getElementById('btnSwitchInterviewer').hidden,
      switchText: document.getElementById('btnSwitchInterviewer').textContent
    })`);
    assert.equal(dualUi.loopbackVisible, true);
    assert.equal(dualUi.micVisible, true);
    assert.equal(dualUi.switchVisible, true);
    assert.match(dualUi.switchText, /系统声/);

    // Simultaneous partials on both branches stay independent
    asrQueue.length = 0;
    asrQueue.push(
      { body: JSON.stringify({ text: '系统声实时字幕' }) },
      { body: JSON.stringify({ text: '麦克风实时字幕' }) },
    );
    await drive(`emitPartial(${JSON.stringify({ sessionId: dualSessionId, source: 'loopback', utteranceId: 401, revision: 1 })})`);
    await waitFor(
      () => runUi('document.querySelectorAll("#transcriptList .qitem.partial").length === 1'),
      'loopback partial bubble displayed',
    );
    await drive(`emitPartial(${JSON.stringify({ sessionId: dualSessionId, source: 'microphone', utteranceId: 402, revision: 1 })})`);
    await waitFor(
      () => runUi('document.querySelectorAll("#transcriptList .qitem.partial").length === 2'),
      'both loopback and mic partial bubbles displayed concurrently',
    );

    // Simultaneous final speech: mic filtered as non-interviewer, loopback triggers LLM
    const llmBeforeDual = llmRequests.length;
    asrQueue.push(
      { body: JSON.stringify({ text: '为什么要用缓存呢' }) },
      { body: JSON.stringify({ text: 'Redis 持久化有哪些方式？' }) },
    );
    await drive(`emitSegment(${JSON.stringify({ sessionId: dualSessionId, source: 'microphone', utteranceId: 402, capturedAt: Date.now() })})`);
    await drive(`emitSegment(${JSON.stringify({ sessionId: dualSessionId, source: 'loopback', utteranceId: 401, capturedAt: Date.now() })})`);
    await waitFor(() => llmRequests.length === llmBeforeDual + 1, 'only interviewer channel triggers LLM');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, 'Redis 持久化有哪些方式');

    const dualTranscriptUi = await runUi(`({
      micTag: document.querySelector('.qitem[data-source="microphone"] .meta.src')?.textContent || '',
      micFiltered: document.querySelector('.qitem[data-source="microphone"] .meta.filtered')?.textContent || '',
      loopbackTag: document.querySelector('.qitem[data-source="loopback"] .meta.src')?.textContent || ''
    })`);
    assert.equal(dualTranscriptUi.micTag, '麦克风');
    assert.equal(dualTranscriptUi.micFiltered, '非面试官');
    assert.equal(dualTranscriptUi.loopbackTag, '系统声');

    // Runtime switch to microphone without restarting session; late pre-switch segment does not auto-answer
    let releaseLatePreSwitch;
    const lateGate = new Promise((resolve) => {
      releaseLatePreSwitch = resolve;
    });
    asrQueue.push((_req, res) => {
      void lateGate.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: '请介绍一下切换前的麦克风项目' }));
      });
    });
    const hitsBeforeSwitch = asrHits;
    const fBeforeSwitch = telemetry.finals.length;
    await drive(`emitSegment(${JSON.stringify({ sessionId: dualSessionId, source: 'microphone', utteranceId: 403, capturedAt: Date.now() })})`);
    await waitFor(() => asrHits === hitsBeforeSwitch + 1, 'pre-switch segment in flight');
    await delay(50);

    await runUi('document.getElementById("btnSwitchInterviewer").click()');
    await waitFor(() => getAudio().interviewerSource === 'microphone', 'runtime interviewer switch');
    assert.equal(getAudio().sessionId, dualSessionId, 'runtime switch must not restart audio session');
    releaseLatePreSwitch();
    await waitFor(() => telemetry.finals.length === fBeforeSwitch + 1, 'late pre-switch segment finishes');
    assert.equal(telemetry.finals.at(-1).filterReason, 'interviewer-switched');
    assert.equal(llmRequests.length, llmBeforeDual + 1, 'pre-switch late segment must not auto-answer');

    // Post-switch microphone question DOES auto-answer; loopback question is filtered
    asrQueue.push(
      { body: JSON.stringify({ text: '请讲讲线程池核心参数？' }) },
      { body: JSON.stringify({ text: '什么是死锁？' }) },
    );
    await drive(`emitSegment(${JSON.stringify({ sessionId: dualSessionId, source: 'microphone', utteranceId: 404, capturedAt: Date.now() + 20 })})`);
    await drive(`emitSegment(${JSON.stringify({ sessionId: dualSessionId, source: 'loopback', utteranceId: 405, capturedAt: Date.now() + 30 })})`);
    await waitFor(() => llmRequests.length === llmBeforeDual + 2, 'post-switch mic triggers LLM');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, '请讲讲线程池核心参数');
    await waitFor(() => telemetry.finals.at(-1)?.text === '什么是死锁', 'post-switch loopback transcribed');
    assert.equal(telemetry.finals.at(-1).filterReason, 'non-interviewer-source');
    assert.equal(llmRequests.length, llmBeforeDual + 2);
    await stopAndWait();

    // 4c. Device degradation: request loopback, loopback fails -> falls back to microphone
    saveConfig({
      audio: { source: 'loopback', interviewerSource: 'loopback', partialTranscription: false },
    });
    await drive('failLoopback = true');
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'degraded session capturing');
    const degradedAudio = getAudio();
    assert.equal(degradedAudio.degraded, true);
    assert.deepEqual(degradedAudio.actualSources, ['microphone']);
    const degradedUi = await runUi(`({
      loopbackHidden: document.getElementById('chLoopback').hidden,
      micVisible: !document.getElementById('chMic').hidden,
      degradedVisible: !document.getElementById('audioDegradedTag').hidden,
      degradedText: document.getElementById('audioDegradedTag').textContent
    })`);
    assert.equal(degradedUi.loopbackHidden, true);
    assert.equal(degradedUi.micVisible, true);
    assert.equal(degradedUi.degradedVisible, true);
    assert.match(degradedUi.degradedText, /降级仅麦克风/);

    asrQueue.length = 0;
    asrQueue.push({ body: JSON.stringify({ text: '降级后单路如何工作？' }) });
    const llmBeforeDegraded = llmRequests.length;
    await drive('setMicGain(0.25)');
    await delay(1000);
    await drive('setMicGain(0)');
    await waitFor(() => llmRequests.length === llmBeforeDegraded + 1, 'degraded single-channel answers');
    assert.equal(telemetry.finals.at(-1).source, 'microphone');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, '降级后单路如何工作');

    await stopAndWait();

    // 5. Short-segment merge buffer & global 30s dedup (P2.1)
    await drive('failLoopback = false');
    saveConfig({
      audio: { source: 'mixed', interviewerSource: 'loopback', partialTranscription: false },
      asr: { mergeShortSegments: true, mergeWindowMs: 500, mergeImmediateChars: 6 },
      llm: {
        autoAnswer: true,
        answerOnlyQuestions: true,
        dedupEnabled: true,
        dedupWindowMs: 30000,
        dedupSimilarity: 0.85,
      },
    });
    shortcuts.clearContext();
    telemetry.merges.length = 0;
    asrQueue.length = 0;
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'phase 5 mixed session capturing');
    const mergeSessionId = getAudio().sessionId;
    const llmBeforeMerge = llmRequests.length;

    // 5a: short interviewer fragment buffers -> non-interviewer channel is rejected BEFORE merge ->
    // second interviewer fragment merges and triggers ONE combined LLM request.
    asrQueue.push(
      { body: JSON.stringify({ text: '什么是' }) },
      { body: JSON.stringify({ text: '可以吗' }) },
      { body: JSON.stringify({ text: '缓存穿透' }) },
    );
    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 501, capturedAt: Date.now() })})`);
    await waitFor(
      () => runUi('Boolean(document.querySelector(\'.qitem[data-utterance-id="501"] .meta.merging\'))'),
      'first short fragment shows 待拼接 badge',
    );
    assert.equal(llmRequests.length, llmBeforeMerge, 'buffered short fragment must not trigger LLM');

    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'microphone', utteranceId: 502, capturedAt: Date.now() + 5 })})`);
    await waitFor(
      () => telemetry.finals.some((f) => f.utteranceId === 502),
      'non-interviewer short fragment bypasses merge buffer',
    );
    const micFinal = telemetry.finals.find((f) => f.utteranceId === 502);
    assert.equal(micFinal.filterReason, 'non-interviewer-source');

    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 503, capturedAt: Date.now() + 10 })})`);
    await waitFor(() => llmRequests.length === llmBeforeMerge + 1, 'merged question triggers single LLM request');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, '什么是缓存穿透');
    assert.equal(telemetry.merges.at(-1).mergedCount, 2);
    assert.equal(telemetry.merges.at(-1).flushReason, 'merged');
    const mergeUi = await runUi(`({
      mergedText: document.querySelector('.qitem[data-utterance-id="501"]')?.dataset?.text || '',
      hasMergedBadge: Boolean(document.querySelector('.qitem[data-utterance-id="501"] .meta.merged')),
      hasMergingBadge: Boolean(document.querySelector('.qitem[data-utterance-id="501"] .meta.merging')),
      extraNodeCount: document.querySelectorAll('.qitem[data-utterance-id="503"]').length
    })`);
    assert.equal(mergeUi.mergedText, '什么是缓存穿透');
    assert.equal(mergeUi.hasMergedBadge, true);
    assert.equal(mergeUi.hasMergingBadge, false);
    assert.equal(mergeUi.extraNodeCount, 0);

    // 5b: Wait for LLM idle -> filler skipped before merge -> near-duplicate skipped with manual override intact
    await waitFor(() => runUi('document.getElementById("btnStopAnswer").hidden'), 'llm idle after merge');
    asrQueue.push(
      { body: JSON.stringify({ text: '嗯' }) },
      { body: JSON.stringify({ text: '什么是缓存穿透？' }) },
    );
    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 504, capturedAt: Date.now() + 20 })})`);
    await waitFor(() => telemetry.finals.some((f) => f.utteranceId === 504), 'filler recorded');
    assert.equal(telemetry.finals.find((f) => f.utteranceId === 504).merging, false);

    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 505, capturedAt: Date.now() + 25 })})`);
    await waitFor(() => telemetry.finals.some((f) => f.utteranceId === 505), 'duplicate question transcribed');
    const dupFinal = telemetry.finals.find((f) => f.utteranceId === 505);
    assert.equal(dupFinal.filterReason, 'duplicate-question');
    assert.equal(dupFinal.shouldAnswer, false);
    assert.equal(llmRequests.length, llmBeforeMerge + 1, 'duplicate question must not auto-trigger LLM');
    const dupTag = await runUi(`document.querySelector('.qitem[data-utterance-id="505"] .meta.filtered')?.textContent || ''`);
    assert.equal(dupTag, '重复跳过');

    // Manual button click still overrides dedup
    await runUi(`document.querySelector('.qitem[data-utterance-id="505"] button[data-action="ask"]').click()`);
    await waitFor(() => llmRequests.length === llmBeforeMerge + 2, 'manual ask bypasses dedup');

    // 5c: Clear conversation resets dedup -> same question answers again -> timeout exit flushes single short question
    await waitFor(() => runUi('document.getElementById("btnStopAnswer").hidden'), 'llm idle before clear');
    shortcuts.clearContext();
    asrQueue.push(
      { body: JSON.stringify({ text: '什么是缓存穿透' }) },
      { body: JSON.stringify({ text: '讲讲GC' }) },
    );
    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 506, capturedAt: Date.now() + 30 })})`);
    await waitFor(() => llmRequests.length === llmBeforeMerge + 3, 'clear resets dedup window');

    await waitFor(() => runUi('document.getElementById("btnStopAnswer").hidden'), 'llm idle before timeout merge test');
    await drive(`emitSegment(${JSON.stringify({ sessionId: mergeSessionId, source: 'loopback', utteranceId: 507, capturedAt: Date.now() + 40 })})`);
    await waitFor(() => telemetry.merges.some((m) => m.utteranceId === 507 && m.flushReason === 'timeout'), 'timeout merge flushes single short question');
    await waitFor(() => llmRequests.length === llmBeforeMerge + 4, 'timeout flushed question answers');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, '讲讲GC');

    await waitFor(() => runUi('document.getElementById("btnStopAnswer").hidden'), 'llm idle for telemetry check');
    const stageTelemetry = await runUi(`(async () => ({
      hintText: document.getElementById('answerHint')?.textContent || '',
      hintTitle: document.getElementById('answerHint')?.title || '',
      observer: await window.api.getTelemetry()
    }))()`);
    assert.match(stageTelemetry.hintText, /首字 \d+ms/);
    assert.match(stageTelemetry.hintTitle, /合并 \d+ms/);
    assert.ok(stageTelemetry.observer.counts.transcribed >= 7);
    assert.ok(stageTelemetry.observer.counts.merged >= 1);
    assert.ok(stageTelemetry.observer.counts.answered >= 4);
    assert.ok(stageTelemetry.observer.counts.filteredTotal >= 3);
    assert.ok(stageTelemetry.observer.averages.llmTtftMs >= 0);

    await stopAndWait();

    // Releasing after the voice ends must keep the question even though VAD is still waiting for silence.
    saveConfig({
      audio: { source: 'microphone', captureMode: 'single-manual', answerCooldownMs: 3000 },
      asr: { mergeShortSegments: false },
    });
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'manual-gate capture');
    const setInterviewer = (active) => runUi(`window.api.setInterviewerWindow(${active})`);
    const manualRequestCount = llmRequests.length;
    assert.equal(await setInterviewer(true), true);
    asrQueue.push({ body: JSON.stringify({ text: 'How does a priority queue work?' }) });
    await drive('setMicGain(0.25)');
    await delay(1000);
    await drive('setMicGain(0)');
    await delay(150);
    assert.equal(await setInterviewer(false), true);
    asrQueue.push({ body: JSON.stringify({ text: 'How does quicksort work?' }) });
    await drive('setMicGain(0.12)');
    await delay(900);
    await drive('setMicGain(0)');
    await waitFor(() => llmRequests.length === manualRequestCount + 1, 'question survives immediate reply after release');
    await waitFor(() => telemetry.finals.some((item) => item.text === 'How does quicksort work' &&
      item.filterReason === 'interviewer-window-closed'), 'quick reply remains a separate subtitle');
    assert.equal(llmRequests.at(-1).messages.at(-1).content, 'How does a priority queue work');
    assert.equal(await setInterviewer(true), false, 'cooldown blocks a new window');
    await runUi('window.api.clearConversation()');
    assert.equal(getAudio().interviewerCooldownUntil, 0);

    let releaseManualAsr;
    const manualAsrDelay = new Promise((resolve) => { releaseManualAsr = resolve; });
    asrQueue.push((_req, res) => {
      void manualAsrDelay.then(() => {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ text: 'How does garbage collection work?' }));
      });
    });
    const manualAsrHits = asrHits;
    const emitManual = (utteranceId, capturedAt = Date.now()) => drive(`emitSegment(${JSON.stringify({
      sessionId: getAudio().sessionId, source: 'microphone', utteranceId, capturedAt,
    })})`);
    assert.equal(await setInterviewer(true), true);
    await emitManual(601);
    await waitFor(() => asrHits > manualAsrHits, 'prior question in ASR');
    assert.equal(await setInterviewer(false), true);
    await delay(25);
    assert.equal(await setInterviewer(true), true);
    const nextWindowAt = getAudio().interviewerWindow.openedAt;
    releaseManualAsr();
    await waitFor(() => llmRequests.length === manualRequestCount + 2, 'prior window question survives reopening');
    assert.equal(getAudio().interviewerWindow.openedAt, nextWindowAt);
    assert.equal(getAudio().interviewerWindow.active, true, 'prior answer leaves the newer window open');
    await runUi('window.api.newInterviewSession({ title: "Manual gate test" })');
    assert.equal(getAudio().interviewerWindow.active, false);
    assert.equal(getAudio().interviewerCooldownUntil, 0);

    await stopAndWait();
    saveConfig({ audio: { manualAutoExitMs: 1100 } });
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'manual auto-exit capture');
    assert.equal(await setInterviewer(true), true);
    await drive('setMicGain(0.25)');
    await delay(1450);
    assert.equal(getAudio().interviewerWindow.active, true, 'keep window open during sustained speech');
    asrQueue.push({ body: JSON.stringify({ text: 'Spectrogram sample' }) });
    await drive('setMicGain(0)');
    await waitFor(() => !getAudio().interviewerWindow.active, 'window closes after silence');
    await stopAndWait();

    // A profile change must rebuild the transport when moving between HTTP and WebSocket.
    const httpProfile = await runUi('window.api.saveServiceProfile({ name: "HTTP test" })');
    saveConfig({
      asr: {
        protocol: 'dashscope-realtime',
        url: `ws://127.0.0.1:${server.address().port}/api-ws/v1/realtime`,
        model: 'qwen3-asr-flash-realtime',
        apiKey: 'test-key',
      },
    });
    const realtimeProfile = await runUi('window.api.saveServiceProfile({ name: "Realtime test" })');
    const applyProfile = (id) => runUi(`window.api.applyServiceProfile(${JSON.stringify(id)})`);
    await applyProfile(httpProfile.profile.id);
    setActive(true);
    await waitFor(() => getAudio().state === 'capturing', 'HTTP before profile switch');
    const httpSession = getAudio().sessionId;
    assert.equal(getAudio().asrProtocol, 'whisper-http');
    await applyProfile(realtimeProfile.profile.id);
    await waitFor(() => getAudio().state === 'capturing' && getAudio().asrProtocol === 'dashscope-realtime', 'Realtime after profile switch');
    const realtimeSession = getAudio().sessionId;
    assert.notEqual(realtimeSession, httpSession);
    await applyProfile(httpProfile.profile.id);
    await waitFor(() => getAudio().state === 'capturing' && getAudio().asrProtocol === 'whisper-http', 'HTTP after profile switch');
    assert.notEqual(getAudio().sessionId, realtimeSession);
    await stopAndWait();
    await drive('close()');
    return {
      vadThresholds: true,
      asrResponseValidation: true,
      slowAsrQueueAndStale: true,
      dualChannelAndFallback: true,
      mergeBufferAndQuestionDedup: true,
      stageTelemetryObserved: true,
      manualGateAndProfileSwitch: true,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
