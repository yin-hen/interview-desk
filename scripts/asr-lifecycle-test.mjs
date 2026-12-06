import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const tempRoot = fs.realpathSync(os.tmpdir());
const tempDir = fs.mkdtempSync(path.join(tempRoot, 'interview-assistant-asr-lifecycle-'));
const tempRunDir = path.join(tempDir, 'asr-run');
fs.mkdirSync(tempRunDir, { recursive: true });
app.setPath('userData', tempDir);

async function reserveEphemeralPort() {
  const srv = net.createServer();
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const { port } = srv.address();
  await new Promise((resolve) => srv.close(resolve));
  return port;
}

app.whenReady().then(async () => {
  let exitCode = 0;
  let startedHere = false;
  let stopFn = null;
  let resetFn = null;

  try {
    const { resetConfigCache, saveConfig } = await import('../src/main/config.mjs');
    const { checkAsrHealth } = await import('../src/main/services.mjs');
    const {
      ensureLocalAsr,
      resetLocalAsrOwnership,
      stopLocalAsrIfOwnedAsync,
    } = await import('../src/main/local-asr.mjs');
    stopFn = stopLocalAsrIfOwnedAsync;
    resetFn = resetLocalAsrOwnership;

    const port = await reserveEphemeralPort();
    resetConfigCache();
    saveConfig({
      asr: {
        protocol: 'whisper-http',
        url: `http://127.0.0.1:${port}/inference`,
        model: 'large-v3-turbo',
        language: 'zh',
        autoStartLocal: true,
        autoStopLocal: true,
      },
      network: { localOnly: false },
    });

    const before = await checkAsrHealth();
    assert.equal(before.ok, false);

    const exePath = 'D:\\Tools\\whisper.cpp\\dist\\Release\\whisper-server.exe';
    const modelPath = 'D:\\Tools\\whisper.cpp\\models\\ggml-large-v3-turbo.bin';
    if (!fs.existsSync(exePath) || !fs.existsSync(modelPath)) {
      const missingRes = await ensureLocalAsr({
        force: true,
        runDir: tempRunDir,
        exe: exePath,
        model: modelPath,
      });
      assert.equal(missingRes.ok, false);
      console.log(
        'ASR_LIFECYCLE_TEST_OK',
        JSON.stringify({ isolated: true, skipped: 'whisper-binary-absent', port }),
      );
    } else {
      const started = await ensureLocalAsr({ force: true, runDir: tempRunDir });
      startedHere = Boolean(started.started);
      const up = await checkAsrHealth();
      const stopped = await stopLocalAsrIfOwnedAsync({ force: true });
      const after = await checkAsrHealth();
      resetLocalAsrOwnership();
      startedHere = false;

      assert.equal(started.ok, true, JSON.stringify(started));
      assert.equal(started.started, true);
      assert.equal(up.ok, true, JSON.stringify(up));
      assert.equal(stopped.stopped, true, JSON.stringify(stopped));
      assert.equal(after.ok, false);

      console.log(
        'ASR_LIFECYCLE_TEST_OK',
        JSON.stringify({
          isolated: true,
          port,
          started: started.started,
          latencyMs: up.latencyMs,
          stopped: stopped.stopped,
        }),
      );
    }
  } catch (error) {
    exitCode = 1;
    console.error('ASR_LIFECYCLE_TEST_FAIL', error.stack || error.message);
  } finally {
    if (startedHere && stopFn) {
      try {
        await stopFn({ force: true });
      } catch {
        /* best-effort cleanup */
      }
      resetFn?.();
    }
    try {
      if (path.relative(tempRoot, path.dirname(tempDir)) === '' && fs.realpathSync(tempDir) === tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 2, retryDelay: 50 });
      }
    } catch {
      /* ignore transient lock */
    }
    app.exit(exitCode);
  }
});
