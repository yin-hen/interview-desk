import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

// 与 logger.mjs 相同的兜底：控制台管道已关闭时不要让 EPIPE 变成主进程弹窗。
for (const target of [process.stdout, process.stderr]) {
  if (target && typeof target.on === 'function') target.on('error', () => {});
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cleanupIsolatedDir(dir) {
  if (!dir) return;
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    /* Chromium cache handles may outlive this process */
  }
}

export function detectTestModes(argv = process.argv) {
  const isSmoke = argv.includes('--smoke');
  const isCaptureTest = argv.includes('--capture-test');
  const isUiShot = argv.includes('--ui-shot');
  const isNetTest = argv.includes('--net-test');
  const isAudioTest = argv.includes('--audio-test');
  const isAudioCancelTest = argv.includes('--audio-cancel-test');
  const isAudioPipelineTest = argv.includes('--audio-pipeline-test');
  const isVisionUiTest = argv.includes('--vision-ui-test');
  const isVisionGateTest = argv.includes('--vision-gate-test');
  const isCaptureAllTest = argv.includes('--capture-all-test');
  const isRegionTest = argv.includes('--region-test');
  const isSettingsUiShot = argv.includes('--settings-ui-shot');
  const isSettingsSaveTest = argv.includes('--settings-save-test');
  const isHistoryUiTest = argv.includes('--history-ui-test');
  const isWorkspaceUiTest = argv.includes('--workspace-ui-test');
  const isStartupUiTest = argv.includes('--startup-ui-test');
  const isDev = argv.includes('--dev');
  const isAutomatedTest =
    isSmoke ||
    isCaptureTest ||
    isUiShot ||
    isNetTest ||
    isAudioTest ||
    isAudioCancelTest ||
    isAudioPipelineTest ||
    isVisionUiTest ||
    isVisionGateTest ||
    isCaptureAllTest ||
    isRegionTest ||
    isSettingsUiShot ||
    isSettingsSaveTest ||
    isHistoryUiTest ||
    isWorkspaceUiTest ||
    isStartupUiTest;
  const skipSingleInstanceLock =
    isAudioTest ||
    isAudioCancelTest ||
    isAudioPipelineTest ||
    isVisionUiTest ||
    isVisionGateTest ||
    isCaptureAllTest ||
    isRegionTest ||
    isSettingsUiShot ||
    isSettingsSaveTest ||
    isHistoryUiTest ||
    isWorkspaceUiTest ||
    isStartupUiTest;

  return {
    isSmoke,
    isCaptureTest,
    isUiShot,
    isNetTest,
    isAudioTest,
    isAudioCancelTest,
    isAudioPipelineTest,
    isVisionUiTest,
    isVisionGateTest,
    isCaptureAllTest,
    isRegionTest,
    isSettingsUiShot,
    isSettingsSaveTest,
    isHistoryUiTest,
    isWorkspaceUiTest,
    isStartupUiTest,
    isDev,
    isAutomatedTest,
    skipSingleInstanceLock,
  };
}

export function prepareTestUserData(app, modes) {
  if (modes.isAudioCancelTest || modes.isAudioPipelineTest) {
    const profile = process.env.INTERVIEW_ASSISTANT_AUDIO_TEST_PROFILE;
    const tempRoot = fs.realpathSync(app.getPath('temp'));
    if (
      !profile ||
      !path.basename(profile).startsWith('interview-assistant-audio-test-') ||
      path.relative(tempRoot, path.dirname(profile)) !== '' ||
      fs.realpathSync(profile) !== profile ||
      !fs.statSync(profile).isDirectory()
    ) {
      throw new Error('Run the isolated audio test via npm run audio:cancel-test or audio:pipeline-test');
    }
    app.setPath('userData', profile);
    app.setPath('sessionData', profile);
    return { isolatedDir: '' };
  }

  let isolatedName = '';
  if (modes.isWorkspaceUiTest) isolatedName = 'interview-assistant-workspace-ui-test';
  else if (modes.isStartupUiTest) isolatedName = 'interview-assistant-startup-ui-test';
  else if (modes.isHistoryUiTest) isolatedName = 'interview-assistant-history-ui-test';
  else if (modes.isSettingsSaveTest) isolatedName = 'interview-assistant-settings-save-test';
  else if (modes.isRegionTest) isolatedName = 'interview-assistant-region-test';
  else if (modes.isVisionGateTest) isolatedName = 'interview-assistant-vision-gate-test';

  if (!isolatedName) return { isolatedDir: '' };

  const isolatedDir = path.join(app.getPath('temp'), isolatedName);
  fs.rmSync(isolatedDir, { recursive: true, force: true });
  fs.mkdirSync(isolatedDir, { recursive: true });
  app.setPath('userData', isolatedDir);
  // sessionData（localStorage / 缓存）默认跟随启动时的 userData，不会随 setPath('userData') 一起变；
  // 不一起改的话，测试会读到真实应用留下的 localStorage（面板比例、已关闭的说明等）
  app.setPath('sessionData', isolatedDir);

  if (modes.isSettingsSaveTest) {
    fs.writeFileSync(
      path.join(isolatedDir, 'config.json'),
      JSON.stringify(
        {
          llm: { baseUrl: 'http://127.0.0.1:1/v1', model: 'test-model' },
          asr: { url: 'http://127.0.0.1:2/inference', autoStartLocal: false },
          network: { localOnly: false },
        },
        null,
        2,
      ),
      'utf8',
    );
  }
  return { isolatedDir };
}

export function createTestTelemetry() {
  return {
    maxLevel: 0,
    segments: 0,
    partials: [],
    finals: [],
    merges: [],
    discards: [],
    errors: [],
    statuses: [],
  };
}

export async function runTestMode({
  modes,
  telemetry,
  isolatedDir = '',
  app,
  BrowserWindow,
  screen,
  mainWindow,
  ensureAudioWindow,
  setAudioActive,
  getState,
  pushState,
  captureScreenshot,
  answerScreenshot,
  ask,
  transcribePcm,
  getConfig,
  saveConfig,
  appendHistory,
  registerShortcuts,
  shortcutHandlers,
  captureAllDisplays,
  saveScreenshotImage,
  closeRegionSelector,
  closeLogger,
  openWorkspace,
  getWorkspaceWindow,
  log,
}) {
  if (modes.isStartupUiTest) {
    let exitCode = 0;
    try {
      const { runStartupUiTest } = await import('../../scripts/startup-ui-test.mjs');
      const result = await runStartupUiTest({ app, mainWindow, getWorkspaceWindow, pushState });
      console.log('STARTUP_UI_TEST_OK', JSON.stringify(result));
    } catch (error) {
      console.error('STARTUP_UI_TEST_FAIL', error.stack || error.message);
      exitCode = 1;
    }
    cleanupIsolatedDir(isolatedDir);
    app.exit(exitCode);
    return true;
  }

  if (modes.isWorkspaceUiTest) {
    let exitCode = 0;
    try {
      const { runWorkspaceUiTest } = await import('../../scripts/workspace-ui-test.mjs');
      const result = await runWorkspaceUiTest({
        app,
        openWorkspace,
        getWorkspaceWindow,
        mainWindow,
      });
      console.log('WORKSPACE_UI_TEST_OK', JSON.stringify(result));
    } catch (error) {
      console.error('WORKSPACE_UI_TEST_FAIL', error.stack || error.message);
      exitCode = 1;
    }
    cleanupIsolatedDir(isolatedDir);
    app.exit(exitCode);
    return true;
  }

  if (modes.isAudioCancelTest) {
    try {
      const { runAudioCancelTest } = await import('../../scripts/audio-cancel-test.mjs');
      const result = await runAudioCancelTest({
        mainWindow,
        ensureWindow: ensureAudioWindow,
        answerScreenshot,
        shortcuts: shortcutHandlers(),
        setActive: setAudioActive,
        getAudio: () => getState().audio,
        getSegmentCount: () => telemetry.segments,
        events: telemetry.statuses,
        partials: telemetry.partials,
        finals: telemetry.finals,
        discards: telemetry.discards,
        errors: telemetry.errors,
        saveConfig,
      });
      console.log('AUDIO_CANCEL_TEST_OK', JSON.stringify(result));
      app.exit(0);
    } catch (error) {
      console.error('AUDIO_CANCEL_TEST_FAIL', error.stack || error.message);
      app.exit(1);
    }
    return true;
  }

  if (modes.isAudioPipelineTest) {
    try {
      const { runAudioPipelineTest } = await import('../../scripts/audio-pipeline-test.mjs');
      const result = await runAudioPipelineTest({
        mainWindow,
        ensureWindow: ensureAudioWindow,
        setActive: setAudioActive,
        getAudio: () => getState().audio,
        telemetry,
        saveConfig,
        shortcuts: shortcutHandlers(),
      });
      console.log('AUDIO_PIPELINE_TEST_OK', JSON.stringify(result));
      app.exit(0);
    } catch (error) {
      console.error('AUDIO_PIPELINE_TEST_FAIL', error.stack || error.message);
      app.exit(1);
    }
    return true;
  }

  if (modes.isSmoke) {
    setTimeout(() => {
      try {
        fs.writeFileSync(
          path.join(app.getPath('userData'), 'smoke-ok.json'),
          JSON.stringify({
            at: new Date().toISOString(),
            windows: mainWindow ? mainWindow.getBounds() : null,
          }),
        );
      } catch (error) {
        log.error('smoke marker failed', { error: error.message });
      }
      console.log('SMOKE_OK');
      app.quit();
    }, 6000);
  }

  if (modes.isCaptureTest) {
    try {
      const result = await captureScreenshot('capture-test', {
        analyze: false,
        scope: 'display',
      });
      if (!result?.ok) throw new Error(result?.error || 'screenshot failed');
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'capture-test.json'),
        JSON.stringify(result, null, 2),
      );
      console.log('CAPTURE_OK', result.filePath, result.bytes);
    } catch (error) {
      log.error('capture test failed', { error: error.message });
      console.log('CAPTURE_FAIL', error.message);
      process.exitCode = 1;
    }
    app.quit();
  }

  if (modes.isUiShot) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          mainWindow.showInactive();
          await delay(350);
          const image = await mainWindow.webContents.capturePage();
          const file = path.join(app.getPath('userData'), 'ui-shot.png');
          fs.writeFileSync(file, image.toPNG());
          console.log('UI_OK', file);
        } catch (error) {
          console.log('UI_FAIL', error.message);
          process.exitCode = 1;
        }
        app.quit();
      }, 1500);
    });
  }

  if (modes.isNetTest) {
    const result = {};
    try {
      result.llm = await ask('请做一个自我介绍', {
        source: 'manual',
        recordHistory: false,
      });
    } catch (error) {
      result.llmError = error.message;
    }
    try {
      result.asr = await transcribePcm(Buffer.alloc(16000), 16000);
    } catch (error) {
      result.asrError = error.message;
    }
    fs.writeFileSync(
      path.join(app.getPath('userData'), 'net-test.json'),
      JSON.stringify(result, null, 2),
    );
    console.log('NET_TEST', JSON.stringify(result).slice(0, 400));
    app.quit();
  }

  if (modes.isAudioTest) {
    const duration = Math.max(3000, Number(process.env.AUDIO_TEST_MS) || 12000);
    setTimeout(() => setAudioActive(true), 1200);
    setTimeout(() => {
      const result = {
        source: getConfig().audio.source,
        maxLevel: telemetry.maxLevel,
        segments: telemetry.segments,
        partials: telemetry.partials,
        finals: telemetry.finals,
        discards: telemetry.discards,
        statuses: telemetry.statuses,
      };
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'audio-test.json'),
        JSON.stringify(result, null, 2),
      );
      console.log('AUDIO_TEST', JSON.stringify(result).slice(0, 800));
      setAudioActive(false);
      setTimeout(() => app.quit(), 800);
    }, duration + 1200);
  }

  if (modes.isVisionUiTest) {
    let testWindow = null;
    try {
      const bounds = screen.getPrimaryDisplay().bounds;
      testWindow = new BrowserWindow({
        ...bounds,
        frame: false,
        backgroundColor: '#ffffff',
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
      });
      const html = `<!doctype html><html><body style="margin:0;background:#fff;color:#111;font-family:'Microsoft YaHei'">
        <main style="padding:70px 90px">
          <h1 style="font-size:44px">面试题：JavaScript 事件循环</h1>
          <p style="font-size:34px">1. 宏任务和微任务有什么区别？</p>
          <p style="font-size:34px">2. 写出 Promise 与 async/await 的执行顺序。</p>
          <p style="font-size:34px">3. 如何避免长时间阻塞主线程？</p>
        </main>
      </body></html>`;
      await testWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      testWindow.setAlwaysOnTop(true, 'screen-saver');
      testWindow.showInactive();
      await delay(1200);

      let outcome = null;
      const result = await captureScreenshot('vision-ui-test', {
        analyze: true,
        scope: 'display',
        recordHistory: false,
        onAnswer: async (answer) => {
          outcome = answer;
          await delay(400);
        },
      });
      const uiShot = await mainWindow.webContents.capturePage();
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'vision-ui-shot.png'),
        uiShot.toPNG(),
      );
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'vision-ui-test.json'),
        JSON.stringify({ result, outcome }, null, 2),
      );
      const structured =
        outcome?.ok &&
        outcome.answer?.includes('## 题目识别') &&
        outcome.answer?.includes('## 可直接作答');
      console.log(
        'VISION_UI_TEST',
        JSON.stringify({ ok: Boolean(structured), chars: outcome?.answer?.length || 0 }),
      );
      if (!structured) process.exitCode = 1;
    } catch (error) {
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'vision-ui-test.json'),
        JSON.stringify({ ok: false, error: error.stack || error.message }, null, 2),
      );
      console.error('VISION_UI_TEST_FAIL', error.message);
      process.exitCode = 1;
    } finally {
      if (testWindow && !testWindow.isDestroyed()) testWindow.destroy();
      setTimeout(() => app.quit(), 500);
    }
  }

  if (modes.isVisionGateTest) {
    let testWindow = null;
    let mockServer = null;
    const llmRequests = [];
    try {
      if (mainWindow.webContents.isLoading()) {
        await new Promise((resolve) => mainWindow.webContents.once('did-finish-load', resolve));
      }
      mockServer = http.createServer((req, res) => {
        if (req.method === 'POST' && req.url?.endsWith('/chat/completions')) {
          const chunks = [];
          req.on('data', (chunk) => chunks.push(chunk));
          req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            let parsed = null;
            try {
              parsed = JSON.parse(raw);
            } catch {
              parsed = null;
            }
            llmRequests.push(parsed);
            res.writeHead(200, {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache',
            });
            res.write(
              `data: ${JSON.stringify({
                choices: [{ delta: { content: '## 题目分析\n测试答案内容' } }],
              })}\n\n`,
            );
            res.write('data: [DONE]\n\n');
            res.end();
          });
          return;
        }
        res.writeHead(404);
        res.end();
      });
      await new Promise((resolve, reject) => {
        mockServer.once('error', reject);
        mockServer.listen(0, '127.0.0.1', resolve);
      });
      const address = mockServer.address();
      const port = typeof address === 'object' && address ? address.port : 0;

      saveConfig({
        vision: { mode: 'ocr', questionGate: true },
        capture: { display: 'primary' },
        asr: { url: 'http://127.0.0.1:2/inference', autoStartLocal: false },
        network: { localOnly: true },
        llm: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'mock-llm',
          apiKey: 'mock-key',
        },
      });
      const bounds = screen.getPrimaryDisplay().workArea;
      testWindow = new BrowserWindow({
        x: bounds.x + 40,
        y: bounds.y + 40,
        width: 960,
        height: 620,
        frame: false,
        backgroundColor: '#ffffff',
        skipTaskbar: true,
        alwaysOnTop: true,
        show: true,
      });
      const html = `<!doctype html><html><body style="margin:0;background:#fff;color:#111;font-family:'Microsoft YaHei'">
        <main style="padding:80px 100px">
          <h1 style="font-size:48px;margin-bottom:44px">设置</h1>
          <p style="font-size:38px;line-height:1.9">账户　通用　快捷键　通知　隐私</p>
          <p style="font-size:38px;line-height:1.9">消息　聊天　通讯录　搜索　筛选</p>
          <p style="font-size:38px;line-height:1.9">保存　取消　关闭　刷新</p>
        </main>
      </body></html>`;
      await testWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
      testWindow.setAlwaysOnTop(true, 'screen-saver');
      testWindow.showInactive();
      await delay(700);

      const image = await testWindow.webContents.capturePage();
      const imagePath = path.join(app.getPath('userData'), 'vision-gate-test.jpg');
      fs.writeFileSync(imagePath, image.toJPEG(92));
      const result = {
        ok: true,
        filePath: imagePath,
        persisted: true,
        scope: 'test',
      };
      const outcome = await answerScreenshot(result, { recordHistory: false });
      await delay(200);
      const bypassUiBefore = await mainWindow.webContents.executeJavaScript(`(() => {
        document.getElementById('btnAnswerMore').click();
        const result = {
          hasBypassBtn: Boolean(document.getElementById('btnBypassGate')),
          hasVisionSource: document.getElementById('btnVisionSource').getClientRects().length > 0
        };
        document.getElementById('answerMoreMenu').hidePopover();
        return result;
      })()`);

      await mainWindow.webContents.executeJavaScript(`(() => {
        document.getElementById('btnBypassGate')?.click();
        return true;
      })()`);
      for (let i = 0; i < 30; i += 1) {
        if (llmRequests.length >= 1) break;
        await delay(100);
      }
      await delay(200);
      const bypassAnswerText = await mainWindow.webContents.executeJavaScript(
        `document.getElementById('answerBody')?.textContent || ''`,
      );

      await mainWindow.webContents.executeJavaScript(`(() => {
        document.getElementById('btnAnswerMore').click();
        document.getElementById('btnVisionSource')?.click();
        return true;
      })()`);
      await delay(150);
      const modalUi = await mainWindow.webContents.executeJavaScript(`(() => {
        const area = document.getElementById('visionText');
        const opened = !document.getElementById('visionModal').hidden;
        const isTextarea = area?.tagName === 'TEXTAREA';
        if (area) area.value = '请解释 Event Loop 中的微任务队列';
        document.getElementById('btnVisionReask')?.click();
        return { opened, isTextarea };
      })()`);
      for (let i = 0; i < 30; i += 1) {
        if (llmRequests.length >= 2) break;
        await delay(100);
      }
      await delay(200);
      const reaskDone = await mainWindow.webContents.executeJavaScript(`({
        modalHidden: document.getElementById('visionModal').hidden,
        answerText: document.getElementById('answerBody')?.textContent || ''
      })`);

      saveConfig({
        llm: { answerMode: 'local-recall' },
        vision: { mode: 'vision', model: 'mock-vision', questionGate: false },
        knowledge: { ragMode: 'lexical' },
      });
      const localOutcome = await answerScreenshot(result, { recordHistory: false });
      const localScreenshot = await mainWindow.webContents.executeJavaScript(`(() => {
        document.getElementById('btnAnswerMore').click();
        document.getElementById('btnVisionSource')?.click();
        return document.getElementById('visionText')?.value || '';
      })()`);
      const localScreenshotOk = localOutcome?.ok && /快捷键/.test(localScreenshot);

      const secondPrompt = JSON.stringify(llmRequests[1]?.messages || []);
      const ok = Boolean(
        result?.ok &&
          outcome?.skipped &&
          outcome.status === 'not-question' &&
          outcome.reason &&
          bypassUiBefore.hasBypassBtn &&
          bypassUiBefore.hasVisionSource &&
          llmRequests.length === 2 &&
          bypassAnswerText.includes('测试答案内容') &&
          modalUi.opened &&
          modalUi.isTextarea &&
          reaskDone.modalHidden &&
          reaskDone.answerText.includes('测试答案内容') &&
          secondPrompt.includes('微任务队列') &&
          localScreenshotOk,
      );
      console.log(
        'VISION_GATE_TEST',
        JSON.stringify({
          ok,
          status: outcome?.status,
          reason: outcome?.reason,
          score: outcome?.score,
          message: outcome?.message,
          bypassUiBefore,
          modalUi,
          requestCount: llmRequests.length,
          editedPromptMatched: secondPrompt.includes('微任务队列'),
          localScreenshotOk,
        }),
      );
      if (!ok) process.exitCode = 1;
    } catch (error) {
      console.error('VISION_GATE_TEST_FAIL', error.message);
      process.exitCode = 1;
    } finally {
      if (mockServer) {
        await new Promise((resolve) => mockServer.close(() => resolve()));
      }
      if (testWindow && !testWindow.isDestroyed()) testWindow.destroy();
      await closeLogger();
      cleanupIsolatedDir(isolatedDir);
      app.exit(process.exitCode || 0);
    }
  }

  if (modes.isCaptureAllTest) {
    let exitCode = 0;
    try {
      const captures = await captureAllDisplays();
      const results = [];
      for (const capture of captures) {
        const saved = await saveScreenshotImage(capture.image, { display: capture.display });
        results.push({
          ...saved,
          displayId: capture.display.id,
          sourceName: capture.sourceName,
          matchedBy: capture.matchedBy,
        });
      }
      fs.writeFileSync(
        path.join(app.getPath('userData'), 'capture-all-test.json'),
        JSON.stringify(results, null, 2),
      );
      console.log(
        'CAPTURE_ALL_OK',
        JSON.stringify(
          results.map((item) => ({
            displayId: item.displayId,
            size: `${item.width}x${item.height}`,
            bytes: item.bytes,
            matchedBy: item.matchedBy,
          })),
        ),
      );
    } catch (error) {
      exitCode = 1;
      log.error('capture all test failed', { error: error.stack || error.message });
      console.error('CAPTURE_ALL_FAIL', error.message);
    }
    process.exitCode = exitCode;
    app.quit();
  }

  if (modes.isRegionTest) {
    let exitCode = 0;
    let pendingRestore = null;
    try {
      await delay(1200);
      saveConfig({
        capture: {
          rememberRegion: true,
          regions: [],
        },
      });
      const result = await captureScreenshot('region-test', {
        scope: 'region',
        analyze: false,
        persistRegion: true,
        recordHistory: false,
        testRect: { x: 80, y: 80, width: 420, height: 260 },
      });
      if (!result?.ok) {
        throw new Error(result?.error || 'region capture failed');
      }
      const storedRegions = getConfig().capture?.regions || [];
      const selectedDisplay = screen
        .getAllDisplays()
        .find((display) => String(display.id) === String(result?.displayId));

      pendingRestore = captureScreenshot('region-memory-test', {
        scope: 'region',
        analyze: false,
        persistRegion: false,
        recordHistory: false,
      });

      let regionWindow = null;
      for (let index = 0; index < 30 && !regionWindow; index += 1) {
        await delay(100);
        regionWindow = BrowserWindow.getAllWindows().find(
          (win) =>
            !win.isDestroyed() &&
            String(win.webContents.getURL() || '').includes('/region.html'),
        );
      }
      if (!regionWindow) throw new Error('选区恢复窗口未打开');

      let restoredUi = null;
      for (let index = 0; index < 20; index += 1) {
        await delay(100);
        restoredUi = await regionWindow.webContents.executeJavaScript(`(() => {
          const selection = document.getElementById('selection');
          const rect = selection.getBoundingClientRect();
          return {
            hidden: selection.hidden,
            width: Math.round(rect.width),
            height: Math.round(rect.height),
            hint: document.querySelector('#hint strong')?.textContent || '',
            hintVisible: !document.getElementById('hint').hidden,
            toolbarVisible: !document.getElementById('toolbar').hidden
          };
        })()`);
        if (restoredUi.hint === '已恢复上次选区') break;
      }

      closeRegionSelector();
      const cancelled = await pendingRestore;
      pendingRestore = null;
      const memoryResult = {
        ok:
          storedRegions.length === 1 &&
          Boolean(selectedDisplay) &&
          Math.abs(
            Number(storedRegions[0].width) - 420 / selectedDisplay.bounds.width,
          ) < 0.002 &&
          cancelled?.cancelled === true &&
          restoredUi?.hidden === false &&
          Math.abs(Number(restoredUi.width) - 420) <= 1 &&
          Math.abs(Number(restoredUi.height) - 260) <= 1 &&
          restoredUi?.hint === '已恢复上次选区' &&
          restoredUi?.hintVisible === true &&
          restoredUi?.toolbarVisible === true,
        storedRegions,
        restoredUi,
        cancelled,
      };
      const ok =
        result?.ok &&
        result.scope === 'region' &&
        result.width > 0 &&
        result.height > 0 &&
        result.rect?.width === 420 &&
        result.rect?.height === 260 &&
        memoryResult.ok;
      if (!ok) exitCode = 1;
      console.log('REGION_TEST', JSON.stringify({ ok, result, memory: memoryResult }));
    } catch (error) {
      exitCode = 1;
      log.error('region test failed', { error: error.stack || error.message });
      console.error('REGION_TEST_FAIL', error.message);
    } finally {
      if (pendingRestore) {
        closeRegionSelector();
        await pendingRestore.catch(() => null);
      }
      await closeLogger();
      cleanupIsolatedDir(isolatedDir);
    }
    app.exit(exitCode);
  }

  if (modes.isSettingsUiShot) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        let exitCode = 0;
        try {
          mainWindow.showInactive();
          await mainWindow.webContents.executeJavaScript(
            "window.__ID_OVERLAY__.openSettings(); true",
          );
          await delay(1300);
          const showFieldsetScript = (id, block = 'center') =>
            `(() => { const el = document.getElementById(${JSON.stringify(id)}); const fs = el?.closest('fieldset'); const tab = fs?.dataset?.settingsTab; if (tab) document.querySelector('#settingsTabs .settings-tab[data-tab-target="' + tab + '"]')?.click(); fs?.scrollIntoView({ block: ${JSON.stringify(block)} }); return true; })()`;
          const top = await mainWindow.webContents.capturePage();
          const topFile = path.join(app.getPath('userData'), 'settings-ui-shot.png');
          fs.writeFileSync(topFile, top.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('llmHealth', 'center'),
          );
          await delay(250);
          const services = await mainWindow.webContents.capturePage();
          const servicesFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-services.png',
          );
          fs.writeFileSync(servicesFile, services.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('audioSource', 'start'),
          );
          await delay(250);
          const audio = await mainWindow.webContents.capturePage();
          const audioFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-audio.png',
          );
          fs.writeFileSync(audioFile, audio.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('captureScope', 'center'),
          );
          await delay(250);
          const capture = await mainWindow.webContents.capturePage();
          const captureFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-capture.png',
          );
          fs.writeFileSync(captureFile, capture.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('visionQuestionGate', 'center'),
          );
          await delay(250);
          const vision = await mainWindow.webContents.capturePage();
          const visionFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-vision.png',
          );
          fs.writeFileSync(visionFile, vision.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('historyEnabled', 'center'),
          );
          await delay(250);
          const historySettings = await mainWindow.webContents.capturePage();
          const historySettingsFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-history.png',
          );
          fs.writeFileSync(historySettingsFile, historySettings.toPNG());

          await mainWindow.webContents.executeJavaScript(
            showFieldsetScript('networkLocalOnly', 'center'),
          );
          await delay(250);
          const security = await mainWindow.webContents.capturePage();
          const securityFile = path.join(
            app.getPath('userData'),
            'settings-ui-shot-security.png',
          );
          fs.writeFileSync(securityFile, security.toPNG());

          await mainWindow.webContents.executeJavaScript(
            "document.querySelector('#settingsTabs .settings-tab[data-tab-target=\"system\"]')?.click(); const body=document.querySelector('#settings .modal-body'); body.scrollTop=body.scrollHeight; true",
          );
          await delay(250);
          const bottom = await mainWindow.webContents.capturePage();
          const bottomFile = path.join(app.getPath('userData'), 'settings-ui-shot-bottom.png');
          fs.writeFileSync(bottomFile, bottom.toPNG());

          await mainWindow.webContents.executeJavaScript(
            "document.getElementById('btnCloseSettings').click(); document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click(); true",
          );
          await delay(350);
          const historyModal = await mainWindow.webContents.capturePage();
          const historyModalFile = path.join(
            app.getPath('userData'),
            'history-ui-shot.png',
          );
          fs.writeFileSync(historyModalFile, historyModal.toPNG());
          console.log(
            'SETTINGS_UI_OK',
            topFile,
            servicesFile,
            audioFile,
            captureFile,
            visionFile,
            historySettingsFile,
            securityFile,
            historyModalFile,
            bottomFile,
          );
        } catch (error) {
          exitCode = 1;
          console.error('SETTINGS_UI_FAIL', error.message);
        }
        process.exitCode = exitCode;
        app.quit();
      }, 1500);
    });
  }

  if (modes.isSettingsSaveTest) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        let exitCode = 0;
        let originalShortcuts = null;
        const originalAnswerTemplate = getConfig().llm.answerTemplate || 'auto';
        const originalQuestionGate = getConfig().vision.questionGate !== false;
        const originalAsrAutoStart = getConfig().asr.autoStartLocal !== false;
        const originalAsrAutoStop = getConfig().asr.autoStopLocal !== false;
        const originalRememberRegion = getConfig().capture.rememberRegion !== false;
        const originalUploadAnswerScreenshots =
          getConfig().capture.uploadAnswerScreenshots === true;
        const originalHistoryEnabled = getConfig().history.enabled !== false;
        try {
          originalShortcuts = { ...getConfig().shortcuts };
          mainWindow.showInactive();
          await mainWindow.webContents.executeJavaScript(
            "window.__ID_OVERLAY__.openSettings(); true",
          );
          await delay(1300);
          const deviceUi = await mainWindow.webContents.executeJavaScript(`({
            options: document.querySelectorAll('#audioDevice option').length,
            hint: document.getElementById('audioDeviceHint').textContent,
            partial: document.getElementById('audioPartial').checked,
            echo: document.getElementById('audioEcho').checked,
            hallucination: document.getElementById('asrHallucinationFilter').checked,
            answerTemplate: document.getElementById('llmAnswerTemplate').value,
            questionGate: document.getElementById('visionQuestionGate').checked,
            asrAutoStart: document.getElementById('asrAutoStartLocal').checked,
            asrAutoStop: document.getElementById('asrAutoStopLocal').checked,
            rememberRegion: document.getElementById('captureRememberRegion').checked,
            saveScreenshots: document.getElementById('captureSaveScreenshots').checked,
            uploadAnswerScreenshots: document.getElementById('captureUploadAnswerScreenshots').checked,
            historyEnabled: document.getElementById('historyEnabled').checked,
            networkLocalOnly: document.getElementById('networkLocalOnly').checked,
            visionReuseLlmKey: document.getElementById('visionReuseLlmKey').checked,
            storageScreenshotDays: document.getElementById('storageScreenshotDays').value,
            storageMaxScreenshots: document.getElementById('storageMaxScreenshots').value,
            storageLogDays: document.getElementById('storageLogDays').value
          })`);
          const selectedDevice = await mainWindow.webContents.executeJavaScript(`(() => {
            const select = document.getElementById('audioDevice');
            select.selectedIndex = Math.max(0, select.options.length - 1);
            return select.value;
          })()`);
          await mainWindow.webContents.executeJavaScript(`(() => {
            const inputs = [...document.querySelectorAll('.shortcut-input')];
            window.__shortcutRestore = inputs[1].value;
            inputs[1].value = inputs[0].value;
            return true;
          })()`);
          await mainWindow.webContents.executeJavaScript(
            "document.getElementById('btnSaveSettings').click(); true",
          );
          await delay(250);
          const validation = await mainWindow.webContents.executeJavaScript(`({
            settingsVisible: !document.getElementById('settings').hidden,
            errorVisible: !document.getElementById('settingsError').hidden,
            invalidCount: document.querySelectorAll('.shortcut-input.invalid').length
          })`);
          if (!validation.settingsVisible || !validation.errorVisible || validation.invalidCount < 2) {
            throw new Error(`shortcut duplicate validation failed: ${JSON.stringify(validation)}`);
          }
          await mainWindow.webContents.executeJavaScript(`(() => {
            const inputs = [...document.querySelectorAll('.shortcut-input')];
            inputs[1].value = window.__shortcutRestore;
            return true;
          })()`);
          const testShortcuts = await mainWindow.webContents.executeJavaScript(`(() => {
            const inputs = [...document.querySelectorAll('.shortcut-input')];
            const values = [
              'CommandOrControl+Alt+Shift+1',
              'CommandOrControl+Alt+Shift+2',
              'CommandOrControl+Alt+Shift+3',
              'CommandOrControl+Alt+Shift+4',
              'CommandOrControl+Alt+Shift+5',
              'CommandOrControl+Alt+Shift+6',
              'CommandOrControl+Alt+Shift+7',
              'CommandOrControl+Alt+Shift+8',
              'CommandOrControl+Alt+Shift+9',
              'CommandOrControl+Alt+Shift+0'
            ];
            inputs.forEach((input, index) => {
              input.value = values[index] || '';
            });
            return Object.fromEntries(
              inputs.map((input) => [input.dataset.shortcutKey, input.value])
            );
          })()`);
          await mainWindow.webContents.executeJavaScript(`(() => {
            document.getElementById('llmAnswerTemplate').value = 'star';
            document.getElementById('visionQuestionGate').checked = false;
            document.getElementById('asrAutoStartLocal').checked = false;
            document.getElementById('asrAutoStopLocal').checked = false;
            document.getElementById('captureRememberRegion').checked = false;
            document.getElementById('captureSaveScreenshots').checked = false;
            document.getElementById('captureUploadAnswerScreenshots').checked = true;
            document.getElementById('historyEnabled').checked = false;
            document.getElementById('networkLocalOnly').checked = true;
            document.getElementById('visionReuseLlmKey').checked = true;
            document.getElementById('storageScreenshotDays').value = '3';
            document.getElementById('storageMaxScreenshots').value = '17';
            document.getElementById('storageLogDays').value = '5';
            document.getElementById('fontSizeRange').value = '18';
            document.getElementById('fontSizeRange').dispatchEvent(new Event('input'));
            document.getElementById('candidatePresetRole').value = '高并发后端工程师';
            document.getElementById('candidateResume').value = '负责 Go 网关与 Redis 集群优化';
            document.getElementById('candidateJd').value = '熟悉微服务治理';
            document.getElementById('candidateUsePreset').checked = true;
            return true;
          })()`);
          await mainWindow.webContents.executeJavaScript(
            "document.getElementById('btnSaveSettings').click(); true",
          );
          await delay(1200);
          const ui = await mainWindow.webContents.executeJavaScript(`({
            hidden: document.getElementById('settings').hidden,
            error: document.getElementById('settingsError').hidden
              ? ''
              : document.getElementById('settingsError').textContent
          })`);
          await mainWindow.webContents.executeJavaScript(
            "window.__ID_OVERLAY__.openSettings(); true",
          );
          await delay(250);
          const savedUi = await mainWindow.webContents.executeJavaScript(`({
            answerTemplate: document.getElementById('llmAnswerTemplate').value,
            questionGate: document.getElementById('visionQuestionGate').checked,
            asrAutoStart: document.getElementById('asrAutoStartLocal').checked,
            asrAutoStop: document.getElementById('asrAutoStopLocal').checked,
            rememberRegion: document.getElementById('captureRememberRegion').checked,
            saveScreenshots: document.getElementById('captureSaveScreenshots').checked,
            uploadAnswerScreenshots: document.getElementById('captureUploadAnswerScreenshots').checked,
            historyEnabled: document.getElementById('historyEnabled').checked,
            networkLocalOnly: document.getElementById('networkLocalOnly').checked,
            visionReuseLlmKey: document.getElementById('visionReuseLlmKey').checked,
            storageScreenshotDays: document.getElementById('storageScreenshotDays').value,
            storageMaxScreenshots: document.getElementById('storageMaxScreenshots').value,
            storageLogDays: document.getElementById('storageLogDays').value,
            fontSizeRange: document.getElementById('fontSizeRange').value,
            fontSizeValue: document.getElementById('fontSizeValue').textContent,
            answerCssFontSize: getComputedStyle(document.documentElement)
              .getPropertyValue('--answer-font-size')
              .trim(),
            candidateRole: document.getElementById('candidatePresetRole').value,
            candidateResume: document.getElementById('candidateResume').value,
            candidateUsePreset: document.getElementById('candidateUsePreset').checked,
            serviceAsr: document.getElementById('asrHealth').textContent,
            serviceLlm: document.getElementById('llmHealth').textContent
          })`);
          const closeHit = await mainWindow.webContents.executeJavaScript(`(() => {
            const button = document.getElementById('btnCloseSettings');
            const rect = button.getBoundingClientRect();
            const x = Math.round(rect.left + rect.width / 2);
            const y = Math.round(rect.top + rect.height / 2);
            const hit = document.elementFromPoint(x, y);
            return {
              x,
              y,
              width: rect.width,
              height: rect.height,
              hitId: hit?.closest('button')?.id || hit?.id || ''
            };
          })()`);
          mainWindow.webContents.sendInputEvent({
            type: 'mouseDown',
            x: closeHit.x,
            y: closeHit.y,
            button: 'left',
            clickCount: 1,
          });
          mainWindow.webContents.sendInputEvent({
            type: 'mouseUp',
            x: closeHit.x,
            y: closeHit.y,
            button: 'left',
            clickCount: 1,
          });
          await delay(300);
          const closeClickWorked = await mainWindow.webContents.executeJavaScript(
            "document.getElementById('settings').hidden",
          );
          mainWindow.webContents.send('service:status', {
            asr: {
              service: 'asr',
              state: 'up',
              ok: true,
              verified: false,
              reachability: 'tcp',
              latencyMs: 12,
            },
            llm: {
              service: 'llm',
              state: 'down',
              ok: false,
              error: '测试不可达',
              hint: '检查 LLM 端口',
            },
          });
          await delay(120);
          const serviceUi = await mainWindow.webContents.executeJavaScript(`({
            asr: document.getElementById('asrHealth').textContent,
            asrClass: document.getElementById('asrHealth').className,
            llm: document.getElementById('llmHealth').textContent,
            llmClass: document.getElementById('llmHealth').className,
            hint: document.getElementById('serviceHint').textContent
          })`);
          mainWindow.webContents.send('service:alert', {
            kind: 'asr',
            message: '测试服务不可达',
            hint: '检查 ASR 端口',
          });
          await delay(120);
          const serviceAlertUi = await mainWindow.webContents.executeJavaScript(`({
            toast: document.getElementById('toast').textContent,
            visible: document.getElementById('toast').classList.contains('show'),
            hint: document.getElementById('serviceHint').textContent,
            barVisible: !document.getElementById('alertBar').hidden,
            barText: document.getElementById('alertText').textContent,
            barClass: document.getElementById('alertBar').className,
            pillVisible: !document.getElementById('serviceHealthPill').hidden,
            pillLabel: document.getElementById('serviceHealthLabel').textContent,
            pillClass: document.getElementById('serviceHealthPill').className,
            pillTitle: document.getElementById('serviceHealthPill').title
          })`);
          const historyUi = await mainWindow.webContents.executeJavaScript(`(async () => {
            document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            const opened = !document.getElementById('historyModal').hidden;
            const count = document.getElementById('historyCount').textContent;
            const path = document.getElementById('historyPath').textContent;
            document.getElementById('btnCloseHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 80));
            return {
              opened,
              closed: document.getElementById('historyModal').hidden,
              count,
              path
            };
          })()`);
          mainWindow.webContents.send('asr:partial', {
            text: '请介绍一下',
            elapsedMs: 480,
            utteranceId: 9,
            revision: 1,
          });
          await delay(150);
          const partialUi = await mainWindow.webContents.executeJavaScript(`({
            count: document.querySelectorAll('#transcriptList .qitem.partial').length,
            liveTag: document.querySelector('#transcriptList .qitem.partial .meta.live')?.textContent || ''
          })`);
          mainWindow.webContents.send('asr:final', {
            text: '嗯，好的',
            elapsedMs: 320,
            filtered: true,
            filterReason: 'not-a-question',
            utteranceId: 8,
          });
          mainWindow.webContents.send('asr:final', {
            text: '请介绍一下你的项目经验',
            elapsedMs: 860,
            filtered: false,
            filterReason: 'detected-question',
            utteranceId: 9,
          });
          await delay(200);
          const transcriptUi = await mainWindow.webContents.executeJavaScript(`({
            total: document.querySelectorAll('#transcriptList .qitem').length,
            filtered: document.querySelectorAll('#transcriptList .qitem.filtered').length,
            filteredTag: document.querySelector('#transcriptList .qitem.filtered .meta.filtered')?.textContent || '',
            partialAfterFinal: document.querySelectorAll('#transcriptList .qitem.partial').length,
            quickAskCount: document.querySelectorAll('#transcriptList .qitem-btn[data-action="ask"]').length,
            quickAppendCount: document.querySelectorAll('#transcriptList .qitem-btn[data-action="append"]').length
          })`);
          await mainWindow.webContents.executeJavaScript(`(() => {
            document.querySelector('#transcriptList .qitem.filtered .qitem-btn.append')?.click();
            return true;
          })()`);
          const appendedInput = await mainWindow.webContents.executeJavaScript(`(() => {
            const val = document.getElementById('questionInput').value;
            document.getElementById('questionInput').value = '';
            return val;
          })()`);
          await mainWindow.webContents.executeJavaScript(
            "document.getElementById('btnPromptMode').click(); true",
          );
          await delay(150);
          const promptOnUi = await mainWindow.webContents.executeJavaScript(`({
            shellClass: document.querySelector('.shell')?.className || '',
            btnText: document.querySelector('#btnPromptMode .tool-label')?.textContent.trim() || '',
            pressed: document.getElementById('btnPromptMode').getAttribute('aria-pressed')
          })`);
          const teleprompterConfigOn = getConfig().window.teleprompter === true;
          await mainWindow.webContents.executeJavaScript(
            "document.getElementById('btnPromptMode').click(); true",
          );
          await delay(150);
          const throughOnUi = await mainWindow.webContents.executeJavaScript(`(async () => {
            await window.api.setFlags({ clickThrough: true });
            await new Promise((resolve) => setTimeout(resolve, 120));
            const tagShown = !document.getElementById('throughTag').hidden;
            const shellThrough = document.querySelector('.shell')?.classList.contains('click-through');
            await window.api.setFlags({ clickThrough: false });
            await new Promise((resolve) => setTimeout(resolve, 120));
            return {
              tagShown,
              shellThrough,
              tagHiddenAfter: document.getElementById('throughTag').hidden
            };
          })()`);
          const answerIdleUi = await mainWindow.webContents.executeJavaScript(`({
            stopHidden: getComputedStyle(document.getElementById('btnStopAnswer')).display === 'none',
            copyHidden: getComputedStyle(document.getElementById('btnCopyAnswer')).display === 'none',
            sourceHidden: getComputedStyle(document.getElementById('btnVisionSource')).display === 'none'
          })`);
          mainWindow.webContents.send('llm:start', {
            id: 77,
            question: '测试问题',
            source: 'manual',
            templateLabel: 'STAR',
          });
          mainWindow.webContents.send('llm:delta', {
            id: 77,
            delta: '示例回答\n```js\nconst ok = true;\n```',
          });
          await delay(120);
          const answerLiveUi = await mainWindow.webContents.executeJavaScript(`({
            stopVisible: getComputedStyle(document.getElementById('btnStopAnswer')).display !== 'none',
            copyVisible: getComputedStyle(document.getElementById('btnCopyAnswer')).display !== 'none',
            current: Array.from(document.querySelectorAll('#transcriptList .qitem.current')).map((item) => item.dataset.text),
            codeCopyCount: document.querySelectorAll('#answerBody .code-copy').length,
            hasCopyBridge: typeof window.api.copyText === 'function',
            hasAbortBridge: typeof window.api.abortAnswer === 'function'
          })`);
          mainWindow.webContents.send('llm:aborted', { id: 77, answer: '示例回答' });
          await delay(100);
          const answerStoppedUi = await mainWindow.webContents.executeJavaScript(`({
            stopHidden: getComputedStyle(document.getElementById('btnStopAnswer')).display === 'none',
            copyVisible: getComputedStyle(document.getElementById('btnCopyAnswer')).display !== 'none'
          })`);
          const config = getConfig();
          let verifyServer = null;
          let lastChatBody = null;
          let chatRequestCount = 0;
          let failNextChatRequests = 0;
          let tier2Ui = null;
          let tier3Ui = null;
          let hotwordsUi = null;
          try {
            verifyServer = http.createServer((req, res) => {
              const reqPath = (req.url || '').split('?')[0];
              if (req.method === 'GET' && reqPath === '/v1/models') {
                if (req.headers.authorization !== 'Bearer mock-profile-key') {
                  res.writeHead(401, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ error: { message: 'unauthorized' } }));
                  return;
                }
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-gpt' }] }));
                return;
              }
              if (req.method === 'GET' && reqPath === '/health') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ status: 'ok' }));
                return;
              }
              if (req.method === 'POST' && reqPath === '/v1/embeddings') {
                const chunks = [];
                req.on('data', (chunk) => chunks.push(chunk));
                req.on('end', () => {
                  const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                  const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
                  const data = inputs.map((item, idx) => ({
                    object: 'embedding',
                    index: idx,
                    embedding: String(item || '').includes('Kafka') || String(item || '').includes('消息')
                      ? [0.95, 0.31, 0]
                      : [0.1, 0.99, 0],
                  }));
                  res.writeHead(200, { 'content-type': 'application/json' });
                  res.end(JSON.stringify({ object: 'list', data, model: parsed.model }));
                });
                return;
              }
              if (req.method === 'POST' && reqPath === '/v1/chat/completions') {
                const chunks = [];
                req.on('data', (chunk) => chunks.push(chunk));
                req.on('end', () => {
                  let chatBody = null;
                  try {
                    chatBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
                  } catch {
                    /* Leave an invalid request body empty. */
                  }
                  if (chatBody?.messages?.[0]?.content?.includes('术语提取器')) {
                    const delta = { choices: [{ delta: { content: '2PC，3DES，802.1X，1. Kafka，2、Redis' } }] };
                    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
                    res.end(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`);
                    return;
                  }
                  chatRequestCount += 1;
                  lastChatBody = chatBody;
                  if (failNextChatRequests > 0) {
                    failNextChatRequests -= 1;
                    res.writeHead(500, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({ error: { message: 'mock gateway timeout' } }));
                    return;
                  }
                  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
                  res.write('data: {"choices":[{"delta":{"content":"收到画像"}}]}\n\n');
                  res.write('data: [DONE]\n\n');
                  res.end();
                });
                return;
              }
              res.writeHead(404).end('not found');
            });
            await new Promise((resolve, reject) => {
              verifyServer.once('error', reject);
              verifyServer.listen(0, '127.0.0.1', resolve);
            });
            const verifyPort = verifyServer.address().port;

            tier2Ui = await mainWindow.webContents.executeJavaScript(`(async () => {
              const select = document.getElementById('candidateSelect');
              const initialCandidate = select.value;
              select.value = '';
              select.dispatchEvent(new Event('change'));
              await new Promise((r) => setTimeout(r, 150));
              select.value = initialCandidate;
              select.dispatchEvent(new Event('change'));
              await new Promise((r) => setTimeout(r, 150));

              window.__ID_OVERLAY__.openSettings();
              await new Promise((r) => setTimeout(r, 250));

              document.getElementById('llmBaseUrl').value = 'https://api.openai.com/v1';
              document.getElementById('asrUrl').value = 'https://api.openai.com/v1/audio/transcriptions';
              document.getElementById('networkLocalOnly').checked = false;
              document.getElementById('btnLocalPreset').click();
              const presetFill = {
                llmBaseUrl: document.getElementById('llmBaseUrl').value,
                asrUrl: document.getElementById('asrUrl').value,
                localOnly: document.getElementById('networkLocalOnly').checked
              };

              document.getElementById('llmBaseUrl').value = 'http://127.0.0.1:${verifyPort}/v1';
              document.getElementById('llmModel').value = 'mock-gpt';
              document.getElementById('llmApiKey').value = 'mock-profile-key';
              document.getElementById('asrUrl').value = 'http://127.0.0.1:${verifyPort}/inference';
              document.getElementById('serviceProfileName').value = '本地联调档';
              document.getElementById('btnSaveServiceProfile').click();
              for (let i = 0; i < 30; i += 1) {
                if (document.querySelectorAll('#serviceProfileSelect option').length >= 2) break;
                await new Promise((r) => setTimeout(r, 80));
              }
              const profileOptionsCount = document.querySelectorAll('#serviceProfileSelect option').length;

              document.getElementById('btnVerifyServices').click();
              for (let i = 0; i < 40; i += 1) {
                if (!document.getElementById('btnVerifyServices').disabled) break;
                await new Promise((r) => setTimeout(r, 80));
              }
              const verifiedHealth = {
                llm: document.getElementById('llmHealth').textContent,
                llmClass: document.getElementById('llmHealth').className,
                asr: document.getElementById('asrHealth').textContent,
                asrClass: document.getElementById('asrHealth').className
              };

              document.getElementById('llmModel').value = 'wrong-model';
              document.getElementById('btnSaveSettings').click();
              await new Promise((r) => setTimeout(r, 300));
              window.__ID_OVERLAY__.openSettings();
              await new Promise((r) => setTimeout(r, 250));
              document.getElementById('btnVerifyServices').click();
              for (let i = 0; i < 40; i += 1) {
                if (!document.getElementById('btnVerifyServices').disabled) break;
                await new Promise((r) => setTimeout(r, 80));
              }
              const badModelHealth = {
                llm: document.getElementById('llmHealth').textContent,
                llmClass: document.getElementById('llmHealth').className
              };

              const firstProfileOption = [...document.querySelectorAll('#serviceProfileSelect option')].find((o) => o.value);
              if (firstProfileOption) {
                document.getElementById('serviceProfileSelect').value = firstProfileOption.value;
              }
              document.getElementById('btnApplyServiceProfile').click();
              await new Promise((r) => setTimeout(r, 250));
              const restoredModel = document.getElementById('llmModel').value;

              // Tier 3: shortcut keybinding recorder & sanitized export
              const clearInput = document.querySelector('.shortcut-input[data-shortcut-key="clearContext"]');
              const clearControl = clearInput.closest('.shortcut-control');
              clearControl.querySelector('.shortcut-record').click();
              const startedRecording = clearInput.classList.contains('recording');
              clearInput.dispatchEvent(new KeyboardEvent('keydown', {
                key: 'x',
                code: 'KeyX',
                ctrlKey: true,
                shiftKey: true,
                bubbles: true,
                cancelable: true
              }));
              const recordedShortcut = clearInput.value;
              const stoppedAfterRecord = !clearInput.classList.contains('recording');
              clearControl.querySelector('.shortcut-clear').click();
              const clearedShortcut = clearInput.value;
              clearInput.value = 'CommandOrControl+Alt+Shift+9';

              const exported = await window.api.exportSanitizedConfig({ saveToFile: false });
              const exportedSafe = Boolean(
                exported?.ok &&
                  exported?.config?._meta?.redactedSecrets &&
                  exported.config.llm.apiKey === '' &&
                  !String(exported.json || '').includes('mock-profile-key')
              );

              document.getElementById('btnCloseSettings').click();
              return {
                initialCandidate,
                presetFill,
                profileOptionsCount,
                verifiedHealth,
                badModelHealth,
                restoredModel,
                startedRecording,
                recordedShortcut,
                stoppedAfterRecord,
                clearedShortcut,
                exportedSafe
              };
            })()`);
            await ask('请聊聊缓存设计');
            await delay(150);
            shortcutHandlers().reaskLast();
            for (let i = 0; i < 30 && chatRequestCount < 2; i += 1) {
              await delay(80);
            }
            mainWindow.webContents.send('audio:status', {
              state: 'started',
              sources: ['loopback', 'microphone'],
            });
            mainWindow.webContents.send('audio:level', {
              total: 0.14,
              loopback: 0.18,
              microphone: 0.05,
              sources: ['loopback', 'microphone'],
            });
            await delay(100);
            const dualMeterUi = await mainWindow.webContents.executeJavaScript(`({
              channelsVisible: !document.getElementById('audioChannels').hidden,
              loopbackVisible: !document.getElementById('chLoopback').hidden,
              micVisible: !document.getElementById('chMic').hidden,
              loopbackWidth: document.getElementById('levelLoopback').style.width,
              micWidth: document.getElementById('levelMic').style.width
            })`);
            mainWindow.webContents.send('audio:status', {
              state: 'error',
              reason: 'track-ended',
              message: '麦克风输入已断开或停止',
            });
            await delay(100);
            const reconnectVisible = await mainWindow.webContents.executeJavaScript(
              `!document.getElementById('btnReconnectAudio').hidden && document.getElementById('btnReconnectAudio').textContent.includes('已断开')`,
            );
            shortcutHandlers().clearContext();
            await delay(120);
            const clearedUi = await mainWindow.webContents.executeJavaScript(
              `document.getElementById('transcriptList').textContent.includes('已清空上下文')`,
            );

            hotwordsUi = await mainWindow.webContents.executeJavaScript(`(async () => {
              await window.__ID_OVERLAY__.openSettings();
              const byId = (id) => document.getElementById(id);
              const select = byId('candidatePresetSelect');
              const original = select.value;
              byId('btnAddCandidatePreset').click();
              const second = select.value;
              const setPreset = (id) => {
                select.value = id;
                select.dispatchEvent(new Event('change'));
              };
              const waitForResult = async () => {
                for (let i = 0; i < 60 && byId('btnGenHotwords').disabled; i += 1) {
                  await new Promise((resolve) => setTimeout(resolve, 50));
                }
              };
              byId('candidateAsrPrompt').value = '第二套画像原有热词';
              setPreset(original);
              byId('btnGenHotwords').click();
              setPreset(second);
              const stayedBusy = byId('btnGenHotwords').disabled;
              await waitForResult();
              const unchanged = byId('candidateAsrPrompt').value === '第二套画像原有热词';
              setPreset(original);
              byId('btnGenHotwords').click();
              await waitForResult();
              return { stayedBusy, unchanged, terms: byId('candidateAsrPrompt').value };
            })()`);

            // P2.3: QA bank direct hit (skips LLM) -> force LLM reask -> local RAG injection & citation UI
            const chatCountBeforeKb = chatRequestCount;
            const kbTabOk = await mainWindow.webContents.executeJavaScript(`(async () => {
              window.__ID_OVERLAY__.openSettings();
              await new Promise((r) => setTimeout(r, 200));
              document.querySelector('#settingsTabs .settings-tab[data-tab-target="knowledge"]')?.click();
              await new Promise((r) => setTimeout(r, 120));
              document.getElementById('knowledgeRagMode').value = 'hybrid';
              document.getElementById('knowledgeEmbeddingEnabled').checked = true;
              document.getElementById('knowledgeEmbeddingBaseUrl').value = 'http://127.0.0.1:${verifyPort}/v1';
              document.getElementById('knowledgeEmbeddingModel').value = 'mock-bge-m3';
              document.getElementById('btnTestEmbedding').click();
              for (let i = 0; i < 30; i += 1) {
                if ((document.getElementById('embeddingTestHint')?.textContent || '').includes('向量接口可用')) break;
                await new Promise((r) => setTimeout(r, 60));
              }
              const embeddingTestOk = (document.getElementById('embeddingTestHint')?.textContent || '').includes('向量接口可用');
              document.getElementById('btnSaveSettings').click();
              await new Promise((r) => setTimeout(r, 250));
              window.__ID_OVERLAY__.openSettings();
              await new Promise((r) => setTimeout(r, 200));
              document.querySelector('#settingsTabs .settings-tab[data-tab-target="knowledge"]')?.click();
              await new Promise((r) => setTimeout(r, 120));
              document.getElementById('qaQuestionInput').value = '请讲讲缓存穿透怎么解决';
              document.getElementById('qaAnswerInput').value = '使用布隆过滤器与空值缓存。';
              document.getElementById('btnAddQaItem').click();
              for (let i = 0; i < 20; i += 1) {
                if (document.querySelectorAll('#qaItemList .knowledge-row').length >= 1) break;
                await new Promise((r) => setTimeout(r, 60));
              }
              document.getElementById('ragDocTitleInput').value = '系统设计笔记';
              document.getElementById('ragDocContentInput').value = '## 消息队列可靠性\\nKafka 通过 acks=all 和幂等生产者防止消息丢失。同时配置 min.insync.replicas=2 并禁用 unclean.leader.election.enable，在消费端关闭自动提交并结合业务唯一键幂等表保证端到端不丢不重（完整召回全文验证标记-OVER140）。';
              document.getElementById('btnAddRagDoc').click();
              for (let i = 0; i < 40; i += 1) {
                if (document.querySelectorAll('#ragDocList .knowledge-row').length >= 1) break;
                await new Promise((r) => setTimeout(r, 80));
              }
              document.getElementById('ragTestQueryInput').value = 'Kafka 如何防止消息丢失';
              document.getElementById('btnTestRag').click();
              for (let i = 0; i < 30; i += 1) {
                if (!document.getElementById('ragTestOutput').hidden) break;
                await new Promise((r) => setTimeout(r, 60));
              }
              const testHitText = document.getElementById('ragTestOutput').textContent || '';
              document.getElementById('btnSaveSettings').click();
              await new Promise((r) => setTimeout(r, 250));
              return {
                embeddingTestOk,
                qaRows: document.querySelectorAll('#qaItemList .knowledge-row').length,
                ragRows: document.querySelectorAll('#ragDocList .knowledge-row').length,
                testHitOk: testHitText.includes('系统设计笔记')
              };
            })()`);

            const directRes = await mainWindow.webContents.executeJavaScript(`(async () => {
              await window.api.ask('请讲讲缓存穿透怎么解决？');
              await new Promise((r) => setTimeout(r, 140));
              return {
                badge: document.getElementById('answerKnowledgeBadge')?.textContent || '',
                answer: document.getElementById('answerBody')?.textContent || '',
                forceVisible: !document.getElementById('btnForceLlmReask').hidden
              };
            })()`);
            const countAfterDirect = chatRequestCount;

            await mainWindow.webContents.executeJavaScript(
              `document.getElementById('btnForceLlmReask').click(); true`,
            );
            for (let i = 0; i < 30 && chatRequestCount < chatCountBeforeKb + 1; i += 1) {
              await delay(80);
            }
            const countAfterForce = chatRequestCount;

            await mainWindow.webContents.executeJavaScript(
              `window.api.ask('Kafka 如何防止消息丢失？')`,
            );
            for (let i = 0; i < 30 && chatRequestCount < chatCountBeforeKb + 2; i += 1) {
              await delay(80);
            }
            await delay(120);
            const ragPromptInjected = Boolean(
              Array.isArray(lastChatBody?.messages) &&
                lastChatBody.messages.some(
                  (msg) =>
                    String(msg.content || '').includes('<local_knowledge_rag>') &&
                    String(msg.content || '').includes('acks=all'),
                ),
            );
            const ragCitationUi = await mainWindow.webContents.executeJavaScript(`({
              badge: document.getElementById('answerKnowledgeBadge')?.textContent || '',
              citationsVisible: !document.getElementById('answerCitations').hidden,
              citationsOpen: Boolean(document.getElementById('answerCitations')?.open),
              recallStatus: document.getElementById('recallStatusText')?.textContent || '',
              modeValue: document.getElementById('answerModeSelect')?.value || '',
              citationsList: document.getElementById('answerCitationsList')?.textContent || ''
            })`);

            const toggleRes = await mainWindow.webContents.executeJavaScript(`(() => {
              const btn = document.getElementById('btnToggleRecallBox');
              const details = document.getElementById('answerCitations');
              btn.click();
              const expanded = details.open && btn.textContent.includes('收起');
              btn.click();
              const collapsed = !details.open && btn.textContent.includes('展开');
              return { expanded, collapsed };
            })()`);

            // Decoupled Mode 1: profile-llm skips local recall
            await mainWindow.webContents.executeJavaScript(`(() => {
              const sel = document.getElementById('answerModeSelect');
              sel.value = 'profile-llm';
              sel.dispatchEvent(new Event('change'));
              return true;
            })()`);
            await delay(140);
            const countBeforeMode1 = chatRequestCount;
            await mainWindow.webContents.executeJavaScript(
              `window.api.ask('Kafka 如何防止消息丢失？')`,
            );
            for (let i = 0; i < 30 && chatRequestCount < countBeforeMode1 + 1; i += 1) {
              await delay(80);
            }
            await delay(120);
            const mode1PromptSkipsRag = !Boolean(
              Array.isArray(lastChatBody?.messages) &&
                lastChatBody.messages.some((msg) =>
                  String(msg.content || '').includes('<local_knowledge_rag>'),
                ),
            );
            const mode1Badge = await mainWindow.webContents.executeJavaScript(
              `document.getElementById('answerKnowledgeBadge')?.textContent || ''`,
            );

            // Decoupled Mode 2: local-recall outputs full text without LLM call
            await mainWindow.webContents.executeJavaScript(`(() => {
              const sel = document.getElementById('answerModeSelect');
              sel.value = 'local-recall';
              sel.dispatchEvent(new Event('change'));
              return true;
            })()`);
            await delay(140);
            const countBeforeMode2 = chatRequestCount;
            await mainWindow.webContents.executeJavaScript(
              `window.api.ask('Kafka 如何防止消息丢失？')`,
            );
            for (let i = 0; i < 30; i += 1) {
              const ready = await mainWindow.webContents.executeJavaScript(
                `(document.getElementById('answerKnowledgeBadge')?.textContent || '').includes('纯本地')`,
              );
              if (ready) break;
              await delay(80);
            }
            const mode2Ui = await mainWindow.webContents.executeJavaScript(`({
              badge: document.getElementById('answerKnowledgeBadge')?.textContent || '',
              answer: document.getElementById('answerBody')?.textContent || '',
              forceVisible: !document.getElementById('btnForceLlmReask').hidden
            })`);
            const mode2SkippedLlm = chatRequestCount === countBeforeMode2;

            // Decoupled Mode 3: rag-llm error fallback -> retry polish recovery
            await mainWindow.webContents.executeJavaScript(`(() => {
              const sel = document.getElementById('answerModeSelect');
              sel.value = 'rag-llm';
              sel.dispatchEvent(new Event('change'));
              return true;
            })()`);
            await delay(140);
            const countBeforeFallback = chatRequestCount;
            failNextChatRequests = 1;
            await mainWindow.webContents.executeJavaScript(
              `window.api.ask('Kafka 如何防止消息丢失？')`,
            );
            for (let i = 0; i < 30; i += 1) {
              const fallen = await mainWindow.webContents.executeJavaScript(
                `document.getElementById('answerKnowledgeBar')?.classList.contains('fallback') === true`,
              );
              if (fallen) break;
              await delay(80);
            }
            const fallbackUi = await mainWindow.webContents.executeJavaScript(`({
              fallbackClass: document.getElementById('answerKnowledgeBar')?.classList.contains('fallback') === true,
              boxOpen: Boolean(document.getElementById('answerCitations')?.open),
              retryVisible: !document.getElementById('btnRetryLlmPolish')?.hidden,
              answer: document.getElementById('answerBody')?.textContent || ''
            })`);

            await mainWindow.webContents.executeJavaScript(
              `document.getElementById('btnRetryLlmPolish')?.click(); true`,
            );
            for (let i = 0; i < 30 && chatRequestCount < countBeforeFallback + 2; i += 1) {
              await delay(80);
            }
            for (let i = 0; i < 30; i += 1) {
              const recovered = await mainWindow.webContents.executeJavaScript(
                `!document.getElementById('answerKnowledgeBar')?.classList.contains('fallback') && (document.getElementById('answerBody')?.textContent || '').includes('收到画像')`,
              );
              if (recovered) break;
              await delay(80);
            }
            const retryUi = await mainWindow.webContents.executeJavaScript(`({
              fallbackCleared: !document.getElementById('answerKnowledgeBar')?.classList.contains('fallback'),
              retryHidden: Boolean(document.getElementById('btnRetryLlmPolish')?.hidden),
              answer: document.getElementById('answerBody')?.textContent || ''
            })`);

            tier3Ui = {
              chatRequestCount: chatCountBeforeKb,
              dualMeterUi,
              reconnectVisible,
              clearedUi,
              p23KnowledgeUi: {
                kbTabOk,
                directRes,
                skippedLlmOnDirect: countAfterDirect === chatCountBeforeKb,
                forceLlmTriggered: countAfterForce === chatCountBeforeKb + 1,
                ragTriggered: countBeforeMode1 === chatCountBeforeKb + 2,
                ragPromptInjected,
                ragCitationUi,
              },
              answerModesUi: {
                toggleRes,
                mode1Triggered: countBeforeMode2 === countBeforeMode1 + 1,
                mode1PromptSkipsRag,
                mode1Badge,
                mode2SkippedLlm,
                mode2Ui,
                fallbackUi,
                retryUi,
              },
            };
          } finally {
            if (verifyServer) {
              verifyServer.closeAllConnections?.();
              await new Promise((resolve) => verifyServer.close(() => resolve()));
            }
          }
          const finalConfig = getConfig();
          const chatSystemPrompt = String(lastChatBody?.messages?.[0]?.content || '');
          const ok =
            ui.hidden &&
            !ui.error &&
            savedUi.answerTemplate === 'star' &&
            savedUi.questionGate === false &&
            savedUi.asrAutoStart === false &&
            savedUi.asrAutoStop === false &&
            savedUi.rememberRegion === false &&
            savedUi.saveScreenshots === false &&
            savedUi.uploadAnswerScreenshots === true &&
            savedUi.historyEnabled === false &&
            savedUi.networkLocalOnly === true &&
            savedUi.visionReuseLlmKey === true &&
            savedUi.storageScreenshotDays === '3' &&
            savedUi.storageMaxScreenshots === '17' &&
            savedUi.storageLogDays === '5' &&
            savedUi.fontSizeRange === '18' &&
            savedUi.fontSizeValue === '18px' &&
            savedUi.answerCssFontSize === '18px' &&
            savedUi.candidateRole === '高并发后端工程师' &&
            savedUi.candidateResume.includes('Redis 集群优化') &&
            savedUi.candidateUsePreset === true &&
            hotwordsUi?.stayedBusy === true &&
            hotwordsUi?.unchanged === true &&
            hotwordsUi?.terms === '2PC，3DES，802.1X，Kafka，Redis' &&
            Boolean(tier2Ui?.initialCandidate) &&
            tier2Ui?.presetFill?.llmBaseUrl === 'http://127.0.0.1:3425/v1' &&
            tier2Ui?.presetFill?.asrUrl === 'http://127.0.0.1:8080/inference' &&
            tier2Ui?.presetFill?.localOnly === true &&
            tier2Ui?.profileOptionsCount >= 2 &&
            tier2Ui?.verifiedHealth?.llm?.startsWith('已验证') &&
            tier2Ui?.verifiedHealth?.llmClass === 'health up' &&
            tier2Ui?.verifiedHealth?.asr?.startsWith('已验证') &&
            tier2Ui?.verifiedHealth?.asrClass === 'health up' &&
            tier2Ui?.badModelHealth?.llm?.includes('模型不存在') &&
            tier2Ui?.badModelHealth?.llmClass === 'health down' &&
            tier2Ui?.restoredModel === 'mock-gpt' &&
            tier2Ui?.startedRecording === true &&
            tier2Ui?.recordedShortcut === 'CommandOrControl+Shift+X' &&
            tier2Ui?.stoppedAfterRecord === true &&
            tier2Ui?.clearedShortcut === '' &&
            tier2Ui?.exportedSafe === true &&
            tier3Ui?.chatRequestCount === 2 &&
            tier3Ui?.dualMeterUi?.channelsVisible === true &&
            tier3Ui?.dualMeterUi?.loopbackVisible === true &&
            tier3Ui?.dualMeterUi?.micVisible === true &&
            tier3Ui?.dualMeterUi?.loopbackWidth !== '0%' &&
            tier3Ui?.dualMeterUi?.micWidth !== '0%' &&
            tier3Ui?.reconnectVisible === true &&
            tier3Ui?.clearedUi === true &&
            tier3Ui?.p23KnowledgeUi?.kbTabOk?.embeddingTestOk === true &&
            tier3Ui?.p23KnowledgeUi?.kbTabOk?.qaRows >= 1 &&
            tier3Ui?.p23KnowledgeUi?.kbTabOk?.ragRows >= 1 &&
            tier3Ui?.p23KnowledgeUi?.kbTabOk?.testHitOk === true &&
            tier3Ui?.p23KnowledgeUi?.skippedLlmOnDirect === true &&
            tier3Ui?.p23KnowledgeUi?.directRes?.badge?.includes('高频题库直出') &&
            tier3Ui?.p23KnowledgeUi?.directRes?.answer?.includes('布隆过滤器') &&
            tier3Ui?.p23KnowledgeUi?.directRes?.forceVisible === true &&
            tier3Ui?.p23KnowledgeUi?.forceLlmTriggered === true &&
            tier3Ui?.p23KnowledgeUi?.ragTriggered === true &&
            tier3Ui?.p23KnowledgeUi?.ragPromptInjected === true &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.badge?.includes('混合检索 RAG 命中') &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.citationsVisible === true &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.citationsOpen === false &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.modeValue === 'rag-llm' &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.citationsList?.includes('系统设计笔记') &&
            tier3Ui?.p23KnowledgeUi?.ragCitationUi?.citationsList?.includes('完整召回全文验证标记-OVER140') &&
            tier3Ui?.answerModesUi?.toggleRes?.collapsed === true &&
            tier3Ui?.answerModesUi?.toggleRes?.expanded === true &&
            tier3Ui?.answerModesUi?.mode1Triggered === true &&
            tier3Ui?.answerModesUi?.mode1PromptSkipsRag === true &&
            tier3Ui?.answerModesUi?.mode1Badge?.includes('仅简历LLM') &&
            tier3Ui?.answerModesUi?.mode2SkippedLlm === true &&
            tier3Ui?.answerModesUi?.mode2Ui?.badge?.includes('纯本地') &&
            tier3Ui?.answerModesUi?.mode2Ui?.answer?.includes('完整召回全文验证标记-OVER140') &&
            tier3Ui?.answerModesUi?.mode2Ui?.forceVisible === true &&
            tier3Ui?.answerModesUi?.fallbackUi?.fallbackClass === true &&
            tier3Ui?.answerModesUi?.fallbackUi?.boxOpen === true &&
            tier3Ui?.answerModesUi?.fallbackUi?.retryVisible === true &&
            tier3Ui?.answerModesUi?.fallbackUi?.answer?.includes('大模型请求异常') &&
            tier3Ui?.answerModesUi?.fallbackUi?.answer?.includes('完整召回全文验证标记-OVER140') &&
            tier3Ui?.answerModesUi?.retryUi?.fallbackCleared === true &&
            tier3Ui?.answerModesUi?.retryUi?.retryHidden === true &&
            tier3Ui?.answerModesUi?.retryUi?.answer?.includes('收到画像') &&
            finalConfig.llm.answerMode === 'rag-llm' &&
            finalConfig.llm.apiKey === 'mock-profile-key' &&
            chatSystemPrompt.includes('Redis 集群优化') &&
            closeHit.hitId === 'btnCloseSettings' &&
            closeHit.width === 30 &&
            closeHit.height === 30 &&
            closeClickWorked &&
            deviceUi.options >= 1 &&
            deviceUi.partial &&
            deviceUi.echo &&
            deviceUi.hallucination &&
            deviceUi.answerTemplate === originalAnswerTemplate &&
            deviceUi.questionGate === originalQuestionGate &&
            deviceUi.asrAutoStart === originalAsrAutoStart &&
            deviceUi.asrAutoStop === originalAsrAutoStop &&
            deviceUi.rememberRegion === originalRememberRegion &&
            deviceUi.uploadAnswerScreenshots === originalUploadAnswerScreenshots &&
            deviceUi.historyEnabled === originalHistoryEnabled &&
            config.audio.inputDeviceId === selectedDevice &&
            serviceUi.asr === '端口可达 12ms' &&
            serviceUi.asrClass.includes('up') &&
            serviceUi.llm === '测试不可达' &&
            serviceUi.llmClass.includes('down') &&
            serviceUi.hint.includes('ASR') === false &&
            serviceUi.hint.includes('LLM') === true &&
            serviceAlertUi.barVisible &&
            serviceAlertUi.barText.includes('测试服务不可达') &&
            serviceAlertUi.barText.includes('检查 ASR 端口') &&
            serviceAlertUi.hint.includes('检查 ASR 端口') &&
            serviceAlertUi.pillVisible &&
            serviceAlertUi.pillClass.includes('down') &&
            serviceAlertUi.pillLabel.includes('LLM') &&
            historyUi.opened &&
            historyUi.closed &&
            Boolean(historyUi.count) &&
            historyUi.path.endsWith('history.json') &&
            partialUi.count === 1 &&
            partialUi.liveTag === '实时' &&
            transcriptUi.filtered === 1 &&
            transcriptUi.filteredTag === '未作答' &&
            transcriptUi.partialAfterFinal === 0 &&
            transcriptUi.quickAskCount === 2 &&
            transcriptUi.quickAppendCount === 2 &&
            appendedInput === '嗯，好的' &&
            promptOnUi.shellClass.includes('teleprompter') &&
            promptOnUi.btnText === '退出提词' &&
            promptOnUi.pressed === 'true' &&
            teleprompterConfigOn &&
            throughOnUi.tagShown &&
            throughOnUi.shellThrough &&
            throughOnUi.tagHiddenAfter &&
            answerIdleUi.stopHidden &&
            answerIdleUi.copyHidden &&
            answerIdleUi.sourceHidden &&
            answerLiveUi.stopVisible &&
            answerLiveUi.copyVisible &&
            answerLiveUi.current.length === 1 &&
            answerLiveUi.current[0] === '测试问题' &&
            answerLiveUi.codeCopyCount === 1 &&
            answerLiveUi.hasCopyBridge &&
            answerLiveUi.hasAbortBridge &&
            answerStoppedUi.stopHidden &&
            answerStoppedUi.copyVisible &&
            ['region', 'display'].includes(config.capture?.scope) &&
            ['cursor', 'primary'].includes(config.capture?.display) &&
            typeof config.llm.answerOnlyQuestions === 'boolean' &&
            config.llm.answerTemplate === 'star' &&
            config.vision.questionGate === false &&
            config.asr.autoStartLocal === false &&
            config.asr.autoStopLocal === false &&
            config.capture.rememberRegion === false &&
            config.history.enabled === false &&
            typeof config.asr.hallucinationFilter === 'boolean' &&
            typeof config.audio.partialTranscription === 'boolean' &&
            typeof config.audio.echoCancellation === 'boolean' &&
            config.capture.saveScreenshots === false &&
            config.capture.uploadAnswerScreenshots === true &&
            config.network.localOnly === true &&
            config.vision.reuseLlmKey === true &&
            config.storage.screenshotRetentionDays === 3 &&
            config.storage.maxScreenshots === 17 &&
            config.storage.logRetentionDays === 5 &&
            config.window.answerFontSize === 18 &&
            config.window.teleprompter === false &&
            Object.keys(testShortcuts).every((key) => Object.hasOwn(config.shortcuts || {}, key));
          if (!ok) exitCode = 1;
          console.log(
            'SETTINGS_SAVE_TEST',
            JSON.stringify({
              ok,
              validation,
              ui,
              closeHit,
              closeClickWorked,
              deviceUi,
              savedUi,
              selectedDevice,
              serviceUi,
              serviceAlertUi,
              historyUi,
              partialUi,
              transcriptUi,
              appendedInput,
              promptOnUi,
              throughOnUi,
              answerIdleUi,
              answerLiveUi,
              answerStoppedUi,
              tier2Ui,
              tier3Ui,
              hotwordsUi,
              chatHasCandidateContext: chatSystemPrompt.includes('Redis 集群优化'),
              capture: config.capture,
              testShortcuts,
            }),
          );
        } catch (error) {
          exitCode = 1;
          console.error('SETTINGS_SAVE_FAIL', error.message);
        } finally {
          if (originalShortcuts) {
            saveConfig({ shortcuts: originalShortcuts });
            registerShortcuts(getConfig(), shortcutHandlers());
          }
          await closeLogger();
          cleanupIsolatedDir(isolatedDir);
        }
        app.exit(exitCode);
      }, 1500);
    });
  }

  if (modes.isHistoryUiTest) {
    mainWindow.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        let exitCode = 0;
        try {
          appendHistory({
            source: 'manual',
            status: 'ok',
            question: '请介绍一下你的项目经验',
            answer: [
              '第一段历史答案',
              '[**文档**](https://example.test/docs?q=%22queue%22&lang=zh)',
              '[本地文件](file:///example.txt)',
            ].join('\n\n'),
            template: 'star',
            templateLabel: 'STAR',
          });
          appendHistory({
            source: 'screenshot',
            status: 'skipped',
            question: '设置\n账户\n通用\n快捷键',
            answer: '',
            message: '未识别到明显题目，已跳过 LLM。',
            gateStatus: 'not-question',
            gateScore: 0.1,
            screenshotMissing: true,
          });

          mainWindow.showInactive();
          const ui = await mainWindow.webContents.executeJavaScript(`(async () => {
            document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 220));
            const opened = !document.getElementById('historyModal').hidden;
            const count = document.getElementById('historyCount').textContent;
            const path = document.getElementById('historyPath').textContent;
            const items = [...document.querySelectorAll('#historyList .history-item')];
            items[0]?.click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            const skippedDetail = {
              visible: !document.getElementById('historyDetail').hidden,
              question: document.getElementById('historyQuestion').textContent,
              answer: document.getElementById('historyAnswer').textContent,
              meta: document.getElementById('historyDetailMeta').textContent,
              fileHidden: document.getElementById('historyFile').hidden,
              fileText: document.getElementById('historyFile').textContent
            };
            items[1]?.click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            const questionDetail = {
              question: document.getElementById('historyQuestion').textContent,
              answer: document.getElementById('historyAnswer').textContent,
              fileHidden: document.getElementById('historyFile').hidden
            };

            document.querySelector('#historyList .history-item:nth-child(2) .history-star-btn')?.click();
            await new Promise((resolve) => setTimeout(resolve, 200));
            document.getElementById('btnHistoryStarFilter').click();
            await new Promise((resolve) => setTimeout(resolve, 180));
            const starFiltered = {
              countText: document.getElementById('historyCount').textContent,
              visibleItems: document.querySelectorAll('#historyList .history-item').length
            };
            document.getElementById('btnHistoryStarFilter').click();
            await new Promise((resolve) => setTimeout(resolve, 180));

            const searchInput = document.getElementById('historySearch');
            searchInput.value = '项目经验';
            searchInput.dispatchEvent(new Event('input'));
            await new Promise((resolve) => setTimeout(resolve, 260));
            const searchCount = document.querySelectorAll('#historyList .history-item').length;
            searchInput.value = '';
            searchInput.dispatchEvent(new Event('input'));
            await new Promise((resolve) => setTimeout(resolve, 260));

            const exportedMd = await window.api.exportHistoryMarkdown({ saveToFile: false });

            document.querySelectorAll('#historyList .history-item')[1]?.click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            document.getElementById('btnLoadHistoryContext').click();
            await new Promise((resolve) => setTimeout(resolve, 180));
            const loadedToMain = {
              modalHidden: document.getElementById('historyModal').hidden,
              transcriptText: document.getElementById('transcriptList').textContent,
              answerText: document.getElementById('answerBody').textContent,
              links: Array.from(document.querySelectorAll('#answerBody a'), (link) => ({
                href: link.getAttribute('href'),
                label: link.querySelector('strong')?.textContent,
                attributes: link.getAttributeNames(),
              })),
            };

            document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 200));
            document.querySelectorAll('#historyList .history-item')[0]?.click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            window.confirm = () => true;
            document.getElementById('btnDeleteHistoryItem').click();
            await new Promise((resolve) => setTimeout(resolve, 140));
            // 删除现在走应用内确认框（替代原生 confirm）
            const confirmAfterDelete = {
              visible: !document.getElementById('confirmModal').hidden,
              title: document.getElementById('confirmTitle').textContent,
              message: document.getElementById('confirmMessage').textContent,
              danger: document.getElementById('btnConfirmOk').classList.contains('danger'),
              focused: document.activeElement?.id === 'btnConfirmOk'
            };
            document.getElementById('btnConfirmOk').click();
            await new Promise((resolve) => setTimeout(resolve, 220));
            const remainingAfterDelete = document.querySelectorAll('#historyList .history-item').length;
            const confirmClosedAfterDelete = document.getElementById('confirmModal').hidden;

            document.getElementById('btnClearHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 140));
            const confirmAfterClear = {
              visible: !document.getElementById('confirmModal').hidden,
              title: document.getElementById('confirmTitle').textContent,
              message: document.getElementById('confirmMessage').textContent
            };
            document.getElementById('btnConfirmCancel').click();
            await new Promise((resolve) => setTimeout(resolve, 180));
            const remainingAfterCancel = document.querySelectorAll('#historyList .history-item').length;
            document.getElementById('btnClearHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 140));
            document.getElementById('btnConfirmOk').click();
            await new Promise((resolve) => setTimeout(resolve, 260));
            return {
              opened,
              count,
              path,
              itemCount: items.length,
              skippedDetail,
              questionDetail,
              starFiltered,
              searchCount,
              exportedMdOk: Boolean(
                exportedMd?.ok &&
                  exportedMd.count === 2 &&
                  String(exportedMd.markdown || '').includes('★已收藏'),
              ),
              loadedToMain,
              confirmAfterDelete,
              confirmClosedAfterDelete,
              confirmAfterClear,
              remainingAfterCancel,
              remainingAfterDelete,
              remaining: document.querySelectorAll('#historyList .history-item').length,
              empty: document.getElementById('historyList').textContent.trim(),
              countAfterClear: document.getElementById('historyCount').textContent,
              modalHidden: document.getElementById('historyModal').hidden
            };
          })()`);
          const persisted = JSON.parse(
            fs.readFileSync(path.join(app.getPath('userData'), 'history.json'), 'utf8'),
          );
          const sessA = appendHistory({
            source: 'voice',
            status: 'ok',
            question: '什么是 MVCC？',
            answer: '多版本并发控制。',
            sessionId: 'sess-ui-a',
            sessionTitle: '场次UI测试',
            timing: { vadMs: 1200, asrMs: 180, llmTtftMs: 210, llmTotalMs: 800, totalMs: 1100 },
          });
          appendHistory({
            source: 'manual',
            status: 'ok',
            question: '另一场次题目',
            answer: '示例B',
            sessionId: 'sess-ui-b',
            sessionTitle: '场次B',
          });
          const p22Ui = await mainWindow.webContents.executeJavaScript(`(async () => {
            document.getElementById('historySessionFilter').value = 'all';
            await window.api.toggleHistoryStar('${sessA.id}');
            document.getElementById('btnCloseHistoryFoot').click();
            await new Promise((resolve) => setTimeout(resolve, 100));
            document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 220));
            const sessionSelect = document.getElementById('historySessionFilter');
            const sessionOptionCount = sessionSelect ? sessionSelect.options.length : 0;
            sessionSelect.value = 'sess-ui-a';
            sessionSelect.dispatchEvent(new Event('change'));
            await new Promise((resolve) => setTimeout(resolve, 200));
            const filteredBySessionCount = document.querySelectorAll('#historyList .history-item').length;
            document.querySelector('#historyList .history-item')?.click();
            await new Promise((resolve) => setTimeout(resolve, 160));
            const itemMetricsText = document.getElementById('historyMetrics')?.textContent || '';
            const observerTitle = document.getElementById('historySessionSummary')?.textContent || '';
            const observerStats = document.getElementById('historyTelemetryStats')?.textContent || '';
            document.getElementById('btnSwitchSession')?.click();
            await new Promise((resolve) => setTimeout(resolve, 180));
            const stateAfterSwitch = await window.api.getState();
            document.getElementById('btnAnswerMore').click(); document.getElementById('btnHistory').click();
            await new Promise((resolve) => setTimeout(resolve, 200));
            document.getElementById('btnNewSession')?.click();
            await new Promise((resolve) => setTimeout(resolve, 200));
            const stateAfterNew = await window.api.getState();
            await window.api.clearHistory();
            return {
              sessionOptionCount,
              filteredBySessionCount,
              itemMetricsText,
              observerTitle,
              observerStats,
              switchedSessionId: stateAfterSwitch?.session?.id || '',
              newSessionChanged: Boolean(stateAfterNew?.session?.id && stateAfterNew.session.id !== 'sess-ui-a'),
              newSessionQaCount: Number(stateAfterNew?.session?.qaCount) || 0
            };
          })()`);
          const ok =
            ui.opened &&
            ui.count === '2 条记录' &&
            ui.path === path.join(app.getPath('userData'), 'history.json') &&
            ui.itemCount === 2 &&
            ui.skippedDetail.visible &&
            ui.skippedDetail.question.includes('设置') &&
            ui.skippedDetail.answer.includes('未识别到明显题目') &&
            ui.skippedDetail.meta.includes('未识别题目') &&
            ui.skippedDetail.fileHidden === false &&
            ui.skippedDetail.fileText.includes('已被清理') &&
            ui.questionDetail.question === '请介绍一下你的项目经验' &&
            ui.questionDetail.answer.startsWith('第一段历史答案\n') &&
            ui.questionDetail.fileHidden === true &&
            ui.starFiltered.visibleItems === 1 &&
            ui.starFiltered.countText.includes('匹配 1 / 2') &&
            ui.searchCount === 1 &&
            ui.exportedMdOk &&
            ui.loadedToMain.modalHidden &&
            ui.loadedToMain.transcriptText.includes('请介绍一下你的项目经验') &&
            ui.loadedToMain.answerText.includes('第一段历史答案') &&
            ui.loadedToMain.answerText.includes('本地文件') &&
            ui.loadedToMain.links.length === 1 &&
            ui.loadedToMain.links[0].href === 'https://example.test/docs?q=%22queue%22&lang=zh' &&
            ui.loadedToMain.links[0].label === '文档' &&
            ui.loadedToMain.links[0].attributes.join(',') === 'href,target,rel' &&
            ui.confirmAfterDelete.visible &&
            ui.confirmAfterDelete.title.includes('删除') &&
            ui.confirmAfterDelete.message.includes('不可撤销') &&
            ui.confirmAfterDelete.danger &&
            ui.confirmAfterDelete.focused &&
            ui.confirmClosedAfterDelete &&
            ui.confirmAfterClear.visible &&
            ui.confirmAfterClear.title.includes('清空') &&
            ui.remainingAfterCancel === 1 &&
            ui.remainingAfterDelete === 1 &&
            ui.remaining === 0 &&
            ui.empty === '暂无历史记录' &&
            ui.countAfterClear === '暂无记录' &&
            ui.modalHidden === false &&
            Array.isArray(persisted.entries) &&
            persisted.entries.length === 0 &&
            p22Ui.sessionOptionCount === 3 &&
            p22Ui.filteredBySessionCount === 1 &&
            p22Ui.itemMetricsText.includes('首字 210ms') &&
            p22Ui.observerTitle.includes('场次UI测试') &&
            p22Ui.observerStats.includes('ASR 180ms') &&
            p22Ui.switchedSessionId === 'sess-ui-a' &&
            p22Ui.newSessionChanged &&
            p22Ui.newSessionQaCount === 0;
          if (!ok) exitCode = 1;
          console.log('HISTORY_UI_TEST' + (ok ? '_OK' : '_FAIL'), JSON.stringify({ ...ui, p22Ui }));
        } catch (error) {
          exitCode = 1;
          console.error('HISTORY_UI_TEST_FAIL', error.message);
        } finally {
          await closeLogger();
          cleanupIsolatedDir(isolatedDir);
        }
        app.exit(exitCode);
      }, 1500);
    });
  }

  return false;
}
