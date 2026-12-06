import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, BrowserWindow } from 'electron';
import { DEFAULT_CONFIG, mergeConfig } from '../src/shared/defaults.mjs';
import { prepareScreenshotInput } from '../src/main/vision.mjs';
import { streamChat } from '../src/main/llm.mjs';

const testDir = path.join(os.tmpdir(), 'interview-assistant-vision-vl-test');
await fs.rm(testDir, { recursive: true, force: true });
await fs.mkdir(testDir, { recursive: true });
app.setPath('userData', testDir);

function mockServer() {
  let received = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      if (req.url !== '/v1/chat/completions') {
        res.writeHead(404).end('not found');
        return;
      }
      const body = Buffer.concat(chunks).toString('utf8');
      received = body;
      const payload = JSON.parse(body);
      const content = payload.messages?.at(-1)?.content;
      assert.ok(Array.isArray(content), 'vision request must use content parts');
      assert.ok(
        content.some((part) => part.type === 'image_url' && part.image_url?.url?.startsWith('data:image/jpeg;base64,')),
        'vision request must include a JPEG data URL',
      );
      const answer = '## 题目识别\nJavaScript 事件循环。\n\n## 可直接作答\n同步 -> 微任务 -> 宏任务。';
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      for (const piece of answer.match(/.{1,12}/gu) || []) {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: piece } }] })}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
    });
  });
  return {
    server,
    get received() {
      return received;
    },
    listen: () =>
      new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => resolve(server.address().port));
      }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

app.whenReady().then(async () => {
  let win = null;
  const mock = mockServer();
  try {
    win = new BrowserWindow({
      width: 1080,
      height: 600,
      x: 30,
      y: 30,
      show: false,
      webPreferences: { sandbox: true },
    });
    const html = `<!doctype html><html><body style="margin:0;background:#fff;color:#111;font:34px 'Microsoft YaHei'">
      <main style="padding:50px 60px">
        <h1>面试题：JavaScript 事件循环</h1>
        <p>1. 宏任务和微任务有什么区别？</p>
        <p>2. 写出 Promise 与 async/await 的执行顺序。</p>
        <p>3. 如何避免长时间阻塞主线程？</p>
      </main>
    </body></html>`;
    await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
    win.show();
    await new Promise((resolve) => setTimeout(resolve, 500));
    const image = await win.webContents.capturePage();
    const imagePath = path.join(testDir, 'vision-vl-test.jpg');
    await fs.writeFile(imagePath, image.toJPEG(90));

    const port = await mock.listen();
    const origin = `http://127.0.0.1:${port}`;
    const config = mergeConfig(DEFAULT_CONFIG, {
      llm: { baseUrl: `${origin}/v1`, apiKey: 'test', model: 'mock-text' },
      vision: {
        mode: 'vision',
        baseUrl: `${origin}/v1`,
        apiKey: 'test',
        model: 'mock-vl',
      },
    });
    const prepared = await prepareScreenshotInput(imagePath, { config });
    assert.equal(prepared.mode, 'vision');
    assert.match(prepared.imageDataUrl, /^data:image\/jpeg;base64,/);

    let answer = '';
    await streamChat({
      messages: [
        { role: 'system', content: config.vision.systemPrompt },
        {
          role: 'user',
          content: [
            { type: 'text', text: '请识别截图中的题目并作答。' },
            { type: 'image_url', image_url: { url: prepared.imageDataUrl, detail: 'high' } },
          ],
        },
      ],
      baseUrl: config.vision.baseUrl,
      apiKey: config.vision.apiKey,
      apiKeyOrigin: origin,
      model: config.vision.model,
      onDelta: (delta) => {
        answer += delta;
      },
    });
    assert.ok(answer.includes('## 可直接作答'));
    assert.ok(mock.received.includes('mock-vl'));
    console.log('VISION_VL_TEST_OK', JSON.stringify({
      imageBytes: prepared.imageDataUrl.length,
      answerChars: answer.length,
      model: config.vision.model,
    }));
  } catch (error) {
    console.error('VISION_VL_TEST_FAIL', error.stack || error.message);
    process.exitCode = 1;
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await mock.close();
    await fs.rm(testDir, { recursive: true, force: true, maxRetries: 0 }).catch(() => {});
    app.exit(process.exitCode || 0);
  }
});
