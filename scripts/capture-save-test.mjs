import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { app, nativeImage } from 'electron';

const testDir = path.join(os.tmpdir(), 'interview-assistant-capture-save-test');
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(testDir, { recursive: true });
app.setPath('userData', testDir);

app.whenReady().then(async () => {
  let exitCode = 0;
  let uploadServer = null;
  try {
    const {
      cleanupAnalysisTempFiles,
      removeAnalysisFile,
      saveScreenshotImage,
    } = await import('../src/main/capture.mjs');
    const { saveConfig } = await import('../src/main/config.mjs');
    const image = nativeImage.createFromPath(
      path.resolve('assets', 'icon.png'),
    );
    assert.equal(image.isEmpty(), false);

    const temporary = await saveScreenshotImage(image, { persist: false });
    assert.equal(temporary.persisted, false);
    assert.equal(temporary.filePath.startsWith(path.join(testDir, 'analysis-tmp')), true);
    assert.equal(fs.existsSync(temporary.filePath), true);
    assert.equal(fs.existsSync(path.join(testDir, 'screenshots')), false);
    assert.equal(await removeAnalysisFile(temporary.filePath), true);
    assert.equal(fs.existsSync(temporary.filePath), false);

    const second = await saveScreenshotImage(image, { persist: false });
    assert.equal(fs.existsSync(second.filePath), true);
    const cleaned = await cleanupAnalysisTempFiles();
    assert.equal(cleaned.deleted, 1);
    assert.equal(fs.existsSync(second.filePath), false);

    const persistent = await saveScreenshotImage(image);
    assert.equal(persistent.persisted, true);
    assert.equal(
      persistent.filePath.startsWith(path.join(testDir, 'screenshots')),
      true,
    );
    assert.equal(fs.existsSync(persistent.filePath), true);

    let uploadCount = 0;
    let lastUpload = null;
    uploadServer = http.createServer((request, response) => {
      const chunks = [];
      request.on('data', (chunk) => chunks.push(chunk));
      request.on('end', () => {
        uploadCount += 1;
        lastUpload = {
          method: request.method,
          contentType: request.headers['content-type'] || '',
          bytes: Buffer.concat(chunks).length,
        };
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ url: 'http://127.0.0.1/uploaded.jpg' }));
      });
    });
    await new Promise((resolve, reject) => {
      uploadServer.once('error', reject);
      uploadServer.listen(0, '127.0.0.1', resolve);
    });
    const port = uploadServer.address().port;
    saveConfig({
      upload: {
        mode: 'http',
        url: `http://127.0.0.1:${port}/upload`,
        method: 'PUT',
      },
    });

    const temporaryUploaded = await saveScreenshotImage(image, {
      persist: false,
      upload: true,
    });
    assert.equal(temporaryUploaded.persisted, false);
    assert.equal(temporaryUploaded.url, 'http://127.0.0.1/uploaded.jpg');
    assert.equal(uploadCount, 1);
    assert.equal(lastUpload.method, 'PUT');
    assert.match(lastUpload.contentType, /^image\/jpeg/);
    assert.ok(lastUpload.bytes > 0);
    assert.equal(await removeAnalysisFile(temporaryUploaded.filePath), true);

    const persistedWithoutUpload = await saveScreenshotImage(image, {
      upload: false,
    });
    assert.equal(persistedWithoutUpload.url, null);
    assert.equal(uploadCount, 1);

    console.log(
      'CAPTURE_SAVE_TEST_OK',
      JSON.stringify({
        temporaryDeleted: true,
        persistentSaved: true,
        temporaryUploaded: true,
        persistentUploadOptOut: true,
      }),
    );
  } catch (error) {
    exitCode = 1;
    console.error('CAPTURE_SAVE_TEST_FAIL', error.stack || error.message);
  }
  if (uploadServer) {
    await new Promise((resolve) => uploadServer.close(resolve));
  }
  try {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 0 });
  } catch {
    /* Chromium cache handles can make the final cleanup retry fail. */
  }
  app.exit(exitCode);
});
