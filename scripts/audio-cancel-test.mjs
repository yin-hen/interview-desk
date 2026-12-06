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
    const result = spawnSync(electron, [root, '--audio-cancel-test', '--disable-gpu'], {
      env: { ...process.env, INTERVIEW_ASSISTANT_AUDIO_TEST_PROFILE: profile },
      stdio: 'inherit',
      timeout: 30_000,
    });
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (path.relative(tempRoot, path.dirname(profile)) === '' && fs.realpathSync(profile) === profile) {
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

async function waitFor(check, label, timeout = 3000) {
  const deadline = performance.now() + timeout;
  while (performance.now() < deadline) {
    if (await check()) return;
    await delay(20);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function prepareWindow(win) {
  await waitFor(() => !win.webContents.isLoadingMainFrame(), 'audio page');
  await win.webContents.executeJavaScript(`(() => {
    const context = new AudioContext();
    const pending = [];
    const tracks = [];
    const mockMedia = () => new Promise(resolve => pending.push(resolve));
    for (const name of ['getDisplayMedia', 'getUserMedia']) {
      Object.defineProperty(navigator.mediaDevices, name, { value: mockMedia });
    }
    window.audioTest = {
      pending: () => pending.length,
      trackState: index => tracks[index].readyState,
      release(sessionId) {
        const stream = context.createMediaStreamDestination().stream;
        const [track] = stream.getAudioTracks();
        tracks.push(track);
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop();
          window.audioBridge.status({ state: 'test-track-ended', sessionId, trackState: track.readyState });
        };
        pending.shift()(stream);
      },
      segment(sessionId) {
        window.audioBridge.segment(new Int16Array(16000).fill(1000), 16000, 1000, {
          sessionId, rms: 0.05, peak: 0.05,
        });
      },
      close: () => context.close(),
    };
  })()`);
  return (expression) => win.webContents.executeJavaScript(`window.audioTest.${expression}`);
}

async function verifyAnswerConcurrency({
  mainWindow, answerScreenshot, shortcuts, llmRequests, embeddingRequests, saveConfig, endpoint, transcribe,
}) {
  await waitFor(() => !mainWindow.webContents.isLoadingMainFrame(), 'main page');
  const run = (script) => mainWindow.webContents.executeJavaScript(script);
  await run(`(() => {
    window.answerTest = { starts: [] };
    window.api.onAnswerStart(event => window.answerTest.starts.push(event));
  })()`);
  const startAsk = (question) => run(`void (window.answerTest.result = window.api.ask(${JSON.stringify(question)}))`);
  const waitForRequest = (count) => waitFor(() => llmRequests.length >= count, `LLM request ${count}`);
  const finish = (index) => llmRequests[index].response.end('data: [DONE]\n\n');
  const readStatus = () => run('document.getElementById("statusText").textContent');
  const assertAutoSkipped = async (question, requestCount) => {
    const subtitleCount = () => run(`Array.from(document.querySelectorAll('.qitem')).filter(item =>
      item.dataset.text === ${JSON.stringify(question)} && item.querySelector('[data-action="ask"]')).length`);
    const previous = await subtitleCount();
    await transcribe(question);
    await waitFor(async () => (await subtitleCount()) === previous + 1, 'voice subtitle and answer button');
    assert.equal(await run('window.answerTest.starts.length'), requestCount, 'voice must not start while answering');
    assert.equal(llmRequests.length, requestCount);
    assert.equal(await readStatus(), '思考中');
  };

  await startAsk('正在手动作答的问题');
  await waitForRequest(1);
  await assertAutoSkipped('请解释一下数据库索引是如何工作的', 1);
  finish(0);
  assert.equal((await run('window.answerTest.result')).ok, true);

  shortcuts.reaskLast();
  await waitForRequest(2);
  assert.equal(llmRequests[1].messages.at(-1).content, '正在手动作答的问题');
  finish(1);
  await waitFor(async () => (await readStatus()) === '收音中', 'retry to finish');

  const screenshot = answerScreenshot({ filePath: fileURLToPath(new URL('../assets/icon.png', import.meta.url)) });
  await waitForRequest(3);
  assert.ok(Array.isArray(llmRequests[2].messages.at(-1).content));
  await assertAutoSkipped('请解释一下分布式锁如何实现', 3);
  finish(2);
  assert.equal((await screenshot).ok, true);

  const voiceQuestion = '请解释一下如何处理缓存穿透';
  await transcribe(voiceQuestion);
  await waitForRequest(4);
  await assertAutoSkipped(voiceQuestion, 4);
  shortcuts.reaskLast();
  await waitForRequest(5);
  assert.equal(llmRequests[4].messages.at(-1).content, voiceQuestion);
  await waitFor(() => llmRequests[3].response.destroyed, 'automatic answer to be cancelled by retry');

  await startAsk('清空前的在途问题');
  await waitForRequest(6);
  await run('document.getElementById("btnClear").click()');
  await waitFor(() => run('document.getElementById("answerBody").textContent.includes("等待下一个问题")'), 'answer to clear');
  finish(5);
  assert.equal((await run('window.answerTest.result')).aborted, true);
  let history = await run('window.api.listHistory()');
  assert.deepEqual(history.entries.map((entry) => entry.source).sort(), ['manual', 'screenshot']);

  await startAsk('模拟断流的问题');
  await waitForRequest(7);
  assert.equal(llmRequests[6].messages.length, 2, 'cleared answers must not return to the model context');
  llmRequests[6].response.end();
  assert.equal((await run('window.answerTest.result')).ok, false);
  await waitFor(() => run('document.getElementById("answerHint").textContent === "回答未完成"'), 'incomplete answer label');
  assert.match(await run('document.getElementById("answerBody").textContent'), /模拟回答/);
  history = await run('window.api.listHistory()');
  assert.equal(history.total, 2, 'interrupted stream must not be saved as successful');

  await startAsk('断流后重新提问');
  await waitForRequest(8);
  assert.equal(llmRequests[7].messages.length, 2, 'partial answers must not enter the model context');
  finish(7);
  assert.equal((await run('window.answerTest.result')).ok, true);
  assert.equal((await run('window.api.listHistory()')).total, 3);

  const archived = (await run('window.api.listHistory()')).entries.find((item) => item.source === 'screenshot');
  await startAsk('载入历史前的在途问题');
  await waitForRequest(9);
  await run(`window.api.loadHistoryContext(${JSON.stringify(archived.id)})`);
  finish(8);
  assert.equal((await run('window.answerTest.result')).aborted, true);
  assert.equal((await run('window.api.listHistory()')).total, 3);

  saveConfig({
    knowledge: { embeddingEnabled: true, embeddingBaseUrl: `${endpoint}/v1`, embeddingTimeoutMs: 3000 },
  });
  await run(`window.api.addRagDoc({ title: 'Redis', content: 'Redis 慢查询与事务原理' })`);
  const olderQuestion = '请解释 Redis 事务为什么不支持回滚';
  await transcribe(olderQuestion);
  await waitFor(() => embeddingRequests.has(olderQuestion), 'older voice question in embedding lookup');
  const olderResponse = embeddingRequests.get(olderQuestion);
  await startAsk('现在的手动题优先');
  await waitForRequest(10);
  await waitFor(() => olderResponse.destroyed, 'older voice embedding request to abort');
  assert.equal(llmRequests[9].messages.at(-1).content, '现在的手动题优先');
  assert.doesNotMatch(JSON.stringify(llmRequests[9].messages), /载入历史前的在途问题/);
  assert.equal(await run('window.answerTest.starts.length'), 10);
  finish(9);
  assert.equal((await run('window.answerTest.result')).ok, true);
}

export async function runAudioCancelTest({
  mainWindow, ensureWindow, answerScreenshot, shortcuts,
  setActive, getAudio, getSegmentCount, events, finals, saveConfig,
}) {
  let requests = 0;
  let disconnected = 0;
  let transcript;
  const llmRequests = [];
  const embeddingRequests = new Map();
  const server = http.createServer((request, response) => {
    if (request.method === 'POST' && request.url.endsWith('/chat/completions')) {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const { messages } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '模拟回答' } }] })}\n\n`);
        llmRequests.push({ messages, response });
      });
      return;
    }
    if (request.method === 'POST' && request.url === '/v1/embeddings') {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        const { input } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (typeof input === 'string' && input.includes('为什么不支持回滚')) {
          embeddingRequests.set(input, response);
          return;
        }
        const inputs = Array.isArray(input) ? input : [input];
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: [1, 1] })) }));
      });
      return;
    }
    request.resume();
    if (request.method !== 'POST' || request.url !== '/inference') {
      response.writeHead(404).end();
      return;
    }
    requests += 1;
    if (transcript) {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ text: transcript }));
    } else {
      response.on('close', () => { disconnected += 1; });
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  try {
    const endpoint = `http://127.0.0.1:${server.address().port}`;
    saveConfig({
      audio: { source: 'mixed' },
      network: { localOnly: true },
      asr: { url: `${endpoint}/inference`, autoStartLocal: false },
      llm: { baseUrl: `${endpoint}/v1`, autoAnswer: false },
    });
    const win = ensureWindow();
    const probe = await prepareWindow(win);
    const startPending = async (mediaProbe) => {
      setActive(true);
      const { sessionId } = getAudio();
      assert.ok(sessionId);
      await waitFor(async () => (await mediaProbe('pending()')) === 1, 'pending media');
      return sessionId;
    };
    const assertReleased = (sessionId) => {
      const statuses = events.filter((event) => event.sessionId === sessionId);
      const ended = statuses.findIndex((event) => event.state === 'test-track-ended' && event.trackState === 'ended');
      const stopped = statuses.findIndex((event) => event.state === 'stopped' && event.released);
      assert.ok(ended >= 0 && stopped > ended, 'release must be confirmed after the track ends');
    };

    const cancelled = await startPending(probe);
    await probe(`release(${cancelled})`);
    await waitFor(async () => (await probe('pending()')) === 1, 'the second mixed input');
    assert.equal(await probe('trackState(0)'), 'live');
    setActive(false);
    setActive(true);
    assert.equal(getAudio().restartPending, true);
    setActive(false);
    assert.equal(getAudio().restartPending, false);
    await waitFor(async () => (await probe('trackState(0)')) === 'ended', 'already open track to end');
    assert.equal(getAudio().state, 'stopping');
    await probe(`release(${cancelled})`);
    await waitFor(() => getAudio().state === 'stopped', 'cancelled start to stop');
    assertReleased(cancelled);
    assert.equal(await probe('trackState(1)'), 'ended');
    assert.equal(await probe('pending()'), 0, 'cancelled restart must not open a new source');
    assert.ok(!events.some((event) => event.sessionId === cancelled && event.state === 'started'));

    saveConfig({ audio: { source: 'microphone' } });
    const restarting = await startPending(probe);
    setActive(false);
    setActive(true);
    assert.equal(getAudio().state, 'stopping', 'restart must wait for the old session');
    assert.equal(getAudio().sessionId, restarting);
    await probe(`release(${restarting})`);
    await waitFor(async () => (await probe('pending()')) === 1, 'queued restart to start');
    assertReleased(restarting);
    const restarted = getAudio().sessionId;
    assert.ok(restarted > restarting);
    await probe(`release(${restarted})`);
    await waitFor(() => getAudio().state === 'capturing', 'restarted audio to capture');
    assert.equal(await probe('trackState(3)'), 'live');
    assert.equal(requests, 0, 'cancelled starts must not send audio');

    await probe(`segment(${restarted})`);
    await waitFor(() => requests === 1, 'mock ASR request');
    await probe(`segment(${restarted})`);
    await waitFor(() => getSegmentCount() === 2, 'second segment to queue');
    setActive(false);
    await probe(`segment(${restarted})`);
    await waitFor(() => getAudio().state === 'stopped' && disconnected === 1, 'capture and ASR request to stop');
    assertReleased(restarted);
    assert.equal(getSegmentCount(), 2, 'stale segments must be rejected before queuing');
    assert.equal(requests, 1, 'queued and stale segments must not send requests after stop');
    assert.equal(finals.length, 0, 'stopped sessions must not publish final text');
    await probe('close()');

    await startPending(probe);
    setActive(false);
    await waitFor(() => win.isDestroyed() && getAudio().state === 'stopped', 'stop timeout to destroy window', 8000);
    const replacement = ensureWindow();
    assert.notEqual(replacement, win);
    const replacementProbe = await prepareWindow(replacement);
    const recovered = await startPending(replacementProbe);
    await replacementProbe(`release(${recovered})`);
    await waitFor(() => getAudio().state === 'capturing', 'capture to recover after timeout');
    assert.equal(await replacementProbe('trackState(0)'), 'live');
    assert.equal(requests, 1);
    saveConfig({
      llm: { autoAnswer: true },
      vision: { mode: 'vision', questionGate: false, model: 'test-vision' },
    });
    await verifyAnswerConcurrency({
      mainWindow, answerScreenshot, shortcuts, llmRequests, embeddingRequests, saveConfig, endpoint,
      async transcribe(question) {
        const count = finals.length;
        transcript = question;
        await replacementProbe(`segment(${recovered})`);
        await waitFor(() => finals.length === count + 1, `transcript for ${question}`);
      },
    });

    setActive(false);
    await waitFor(() => getAudio().state === 'stopped', 'replacement to stop');
    assertReleased(recovered);
    await replacementProbe('close()');
    return {
      cancelledStart: true, queuedRestart: true, abortedAsr: true, timeoutRecovery: true,
      answerPriority: true, clearDuringAnswer: true, streamFailure: true,
      historyCancelsPendingAnswer: true, manualCancelsVoiceLookup: true,
    };
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
}
