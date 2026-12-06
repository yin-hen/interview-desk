import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const testDir = path.join(os.tmpdir(), 'interview-assistant-storage-test');

function removeDirectoryLink(target) {
  try {
    if (!fs.lstatSync(target).isSymbolicLink()) return false;
    fs.unlinkSync(target);
    return true;
  } catch {
    return false;
  }
}

removeDirectoryLink(path.join(testDir, 'screenshots'));
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(testDir, { recursive: true });
app.setPath('userData', testDir);

function ageFile(file, days) {
  const time = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, time, time);
}

async function verifyRecordingLifecycle() {
  const { createRecordingStore } = await import('../src/main/recording.mjs');
  const { transcribeRecording } = await import('../src/main/recording-transcribe.mjs');
  const store = createRecordingStore({ baseDir: testDir, settings: () => ({ keepEnabled: true }) });
  const pcm = Buffer.alloc(32000);
  for (let offset = 0; offset < pcm.length; offset += 2) pcm.writeInt16LE(6000, offset);
  const realNow = Date.now;
  const startedAt = new Date(2026, 11, 5, 10, 30, 0, 120).getTime();
  let first;
  let second;
  try {
    Date.now = () => startedAt;
    first = store.startSession({ audioSessionId: 1, sessionKey: 'sess-fixture' });
    store.appendPcm(1, 'loopback', pcm);
    store.stopSession(1);
    second = store.startSession({ audioSessionId: 2, sessionKey: 'sess-fixture' });
  } finally {
    Date.now = realNow;
  }
  assert.notEqual(second.base, first.base, 'two takes in one millisecond need distinct files');
  store.appendPcm(2, 'loopback', pcm);
  assert.deepEqual(store.listSessions().map(({ base }) => base), [first.base]);
  store.appendPcm(2, 'loopback', pcm);
  store.stopSession(2);
  const sessions = store.listSessions();
  const original = sessions.find(({ base }) => base === first.base);
  const finished = sessions.find(({ base }) => base === second.base);
  assert.equal(original.files[0].durationMs, 1000);
  assert.equal(finished.files[0].durationMs, 2000);
  assert.equal(finished.sessionKey, 'sess-fixture');
  assert.equal(finished.startedAt, startedAt);

  const controller = new AbortController();
  await assert.rejects(transcribeRecording({
    base: finished.base,
    file: finished.files[0].path,
    engine: { asr: { model: 'mock' }, protocol: 'whisper-http' },
    signal: controller.signal,
    writeTranscript: store.writeTranscript,
    transcribe: async () => {
      controller.abort();
      store.deleteSession(finished.base);
      return { text: 'last chunk' };
    },
  }), /转写已取消/);
  assert.deepEqual(store.listSessions().map(({ base }) => base), [first.base]);
}

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    const { saveConfig } = await import('../src/main/config.mjs');
    const { appendHistory, getHistory } =
      await import('../src/main/history.mjs');
    const { cleanupManagedStorage, storageStats } = await import('../src/main/storage.mjs');
    const { closeLogger } = await import('../src/main/logger.mjs');

    const screenshots = path.join(testDir, 'screenshots');
    const logs = path.join(testDir, 'logs');
    fs.mkdirSync(screenshots, { recursive: true });
    fs.mkdirSync(logs, { recursive: true });
    saveConfig({
      storage: {
        screenshotRetentionDays: 14,
        maxScreenshots: 2,
        logRetentionDays: 7,
      },
    });

    const names = ['shot-a.jpg', 'shot-b.jpg', 'shot-c.jpg', 'shot-d.jpg'];
    for (const [index, name] of names.entries()) {
      const file = path.join(screenshots, name);
      fs.writeFileSync(file, `image-${index}`);
      ageFile(file, index === 0 ? 30 : index);
    }
    fs.writeFileSync(path.join(screenshots, 'keep-me.txt'), 'not managed');
    fs.writeFileSync(path.join(logs, 'app-2025-01-01.log'), 'old');
    fs.writeFileSync(path.join(logs, 'app-2099-01-01.log'), 'new');
    ageFile(path.join(logs, 'app-2025-01-01.log'), 30);

    appendHistory({
      source: 'screenshot',
      status: 'ok',
      question: '测试截图历史',
      answer: '答案',
      filePath: path.join(screenshots, 'shot-a.jpg'),
    });
    const historyId = (await import('../src/main/history.mjs')).listHistory({
      limit: 10,
    }).entries[0].id;

    const before = await storageStats();
    assert.equal(before.screenshots.count, 4);
    assert.ok(before.logs.count >= 2, 'fixture logs and the active app log must be visible');

    const result = await cleanupManagedStorage({ target: 'all' });
    assert.equal(result.ok, true);
    assert.equal(result.screenshots.deleted >= 2, true);
    assert.equal(fs.existsSync(path.join(screenshots, 'shot-a.jpg')), false);
    assert.equal(fs.existsSync(path.join(screenshots, 'keep-me.txt')), true);
    assert.equal(fs.existsSync(path.join(logs, 'app-2025-01-01.log')), false);
    assert.equal(fs.existsSync(path.join(logs, 'app-2099-01-01.log')), true);
    const entry = getHistory(historyId);
    assert.equal(entry.filePath, '');
    assert.equal(entry.screenshotMissing, true);

    const after = await storageStats();
    assert.ok(after.screenshots.count <= 2);
    assert.ok(after.logs.count >= 1);

    fs.rmSync(screenshots, { recursive: true, force: true });
    const outside = path.join(testDir, 'outside-screenshots');
    fs.mkdirSync(outside, { recursive: true });
    const outsideFile = path.join(outside, 'shot-outside.jpg');
    fs.writeFileSync(outsideFile, 'outside');
    ageFile(outsideFile, 30);
    fs.symlinkSync(outside, screenshots, 'junction');
    const linkedCleanup = await cleanupManagedStorage({ target: 'screenshots' });
    const linkedStats = await storageStats();
    assert.equal(linkedCleanup.ok, true);
    assert.equal(linkedCleanup.screenshots.deleted, 0);
    assert.equal(fs.existsSync(outsideFile), true);
    assert.equal(linkedStats.screenshots.count, 0);

    await verifyRecordingLifecycle();

    console.log(
      'STORAGE_TEST_OK',
      JSON.stringify({
        before,
        after,
        result,
        directorySafety: true,
      }),
    );
    await closeLogger();
  } catch (error) {
    exitCode = 1;
    console.error('STORAGE_TEST_FAIL', error.stack || error.message);
  }
  removeDirectoryLink(path.join(testDir, 'screenshots'));
  try {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 0 });
  } catch {
    /* Chromium cache handles may outlive this process */
  }
  app.exit(exitCode);
});
