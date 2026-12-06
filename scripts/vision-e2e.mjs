import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow, desktopCapturer, screen } from 'electron';
import { getConfig } from '../src/main/config.mjs';
import { recognizeImage } from '../src/main/ocr.mjs';
import { streamChat } from '../src/main/llm.mjs';

app.setPath('userData', path.join(app.getPath('appData'), '面试助手'));

const questionHtml = `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8" />
    <style>
      html, body { margin: 0; background: #fff; color: #111; font-family: "Microsoft YaHei", sans-serif; }
      main { padding: 52px 64px; }
      h1 { font-size: 42px; margin: 0 0 42px; }
      p { font-size: 32px; line-height: 1.7; margin: 0 0 24px; }
    </style>
  </head>
  <body>
    <main>
      <h1>面试题：JavaScript 事件循环</h1>
      <p>1. 宏任务和微任务有什么区别？</p>
      <p>2. 写出 Promise 与 async/await 的执行顺序。</p>
      <p>3. 如何避免长时间阻塞主线程？</p>
    </main>
  </body>
</html>`;

async function capture() {
  const display = screen.getPrimaryDisplay();
  const width = Math.round(display.size.width * display.scaleFactor);
  const height = Math.round(display.size.height * display.scaleFactor);
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  });
  const source =
    sources.find((item) => String(item.display_id) === String(display.id)) ?? sources[0];
  if (!source || source.thumbnail.isEmpty()) throw new Error('empty screen capture');
  const filePath = path.join(os.tmpdir(), `interview-assistant-vision-e2e-${process.pid}.jpg`);
  await fs.writeFile(filePath, source.thumbnail.toJPEG(92));
  return filePath;
}

app.whenReady().then(async () => {
  let win = null;
  let tempImagePath = '';
  const result = {};
  try {
    const display = screen.getPrimaryDisplay();
    win = new BrowserWindow({
      ...display.bounds,
      frame: false,
      backgroundColor: '#ffffff',
      alwaysOnTop: true,
      skipTaskbar: true,
    });
    win.setAlwaysOnTop(true, 'screen-saver');
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(questionHtml)}`);
    win.show();
    win.focus();
    await new Promise((resolve) => setTimeout(resolve, 1400));

    const imagePath = await capture();
    tempImagePath = imagePath;
    win.hide();
    const ocr = await recognizeImage(imagePath, { language: getConfig().vision.language });
    result.imagePath = imagePath;
    result.ocr = ocr.text;
    result.ocrElapsedMs = ocr.elapsedMs;

    const config = getConfig();
    const messages = [
      { role: 'system', content: config.vision.systemPrompt },
      {
        role: 'user',
        content:
          '以下是从屏幕截图中识别出的文字：\n<screenshot_ocr>\n' +
          ocr.text +
          '\n</screenshot_ocr>\n\n请先还原题目，再给出结构化答案。',
      },
    ];
    const started = Date.now();
    let answer = '';
    await streamChat({
      messages,
      onDelta: (delta) => {
        answer += delta;
        process.stdout.write(delta);
      },
    });
    result.answer = answer;
    result.llmElapsedMs = Date.now() - started;
    result.ok =
      answer.includes('## 题目识别') &&
      answer.includes('## 可直接作答');
    await fs.writeFile(
      path.join(app.getPath('userData'), 'vision-e2e.json'),
      JSON.stringify(result, null, 2),
      'utf8',
    );
    console.log('\nVISION_E2E_OK', JSON.stringify({
      ok: result.ok,
      ocrElapsedMs: result.ocrElapsedMs,
      llmElapsedMs: result.llmElapsedMs,
      ocrChars: result.ocr.length,
      answerChars: result.answer.length,
    }));
    if (!result.ok) process.exitCode = 1;
  } catch (error) {
    result.ok = false;
    result.error = error.stack || error.message;
    result.cause = error.cause?.stack || error.cause?.message || null;
    await fs
      .writeFile(
        path.join(app.getPath('userData'), 'vision-e2e.json'),
        JSON.stringify(result, null, 2),
        'utf8',
      )
      .catch(() => {});
    console.error('VISION_E2E_FAIL', error.message);
    process.exitCode = 1;
  } finally {
    if (tempImagePath) {
      await fs.rm(tempImagePath, { force: true }).catch(() => {});
    }
    if (win && !win.isDestroyed()) win.destroy();
    app.quit();
  }
});
