import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app, safeStorage } from 'electron';

const testDir = path.join(os.tmpdir(), 'interview-assistant-security-test');
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(testDir, { recursive: true });
app.setPath('userData', testDir);

app.whenReady().then(async () => {
  let exitCode = 0;
  try {
    const {
      applyServiceProfile,
      configPath,
      deleteServiceProfile,
      exportSanitizedConfig,
      getConfig,
      getSecretStorageWarning,
      importSanitizedConfig,
      publicConfig,
      resetConfigCache,
      saveConfig,
      saveServiceProfile,
    } = await import('../src/main/config.mjs');
    const {
      decryptSecret,
      isEncryptedSecret,
      isSecretStorageAvailable,
    } = await import('../src/main/secrets.mjs');
    assert.equal(isSecretStorageAvailable(), true, 'safeStorage must be available');

    const fakeLlmKey = 'sk-test-llm-1234567890';
    const fakeAsrKey = 'sk-test-asr-1234567890';
    resetConfigCache();
    saveConfig({
      llm: { apiKey: fakeLlmKey },
      asr: { apiKey: fakeAsrKey },
      vision: {
        baseUrl: 'https://api.openai.com/v1',
        apiKey: 'sk-test-vision-1234567890',
      },
      upload: {
        mode: 'http',
        url: 'https://upload.example/item',
        headers: { Authorization: 'Bearer secret-upload-token' },
      },
    });

    const internal = getConfig();
    assert.equal(internal.llm.apiKey, fakeLlmKey);
    assert.equal(internal.asr.apiKey, fakeAsrKey);
    assert.equal(internal.upload.headers.Authorization, 'Bearer secret-upload-token');

    const disk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    assert.ok(isEncryptedSecret(disk.llm.apiKey));
    assert.ok(isEncryptedSecret(disk.asr.apiKey));
    assert.ok(isEncryptedSecret(disk.vision.apiKey));
    assert.ok(isEncryptedSecret(disk.upload.headers.Authorization));
    assert.ok(!JSON.stringify(disk).includes(fakeLlmKey));
    assert.ok(!JSON.stringify(disk).includes(fakeAsrKey));
    assert.ok(!JSON.stringify(disk).includes('secret-upload-token'));
    assert.equal(decryptSecret(disk.llm.apiKey), fakeLlmKey);
    assert.equal(decryptSecret(disk.upload.headers.Authorization), 'Bearer secret-upload-token');

    const redacted = publicConfig(internal);
    assert.equal(redacted.llm.apiKey, '');
    assert.equal(redacted.asr.apiKey, '');
    assert.equal(redacted.vision.apiKey, '');
    assert.equal(redacted.llm.hasApiKey, true);
    assert.equal(redacted.asr.hasApiKey, true);
    assert.equal(redacted.vision.hasApiKey, true);
    assert.equal(redacted.upload.headers && Object.keys(redacted.upload.headers).length, 0);

    saveConfig({ llm: { model: 'test-model' } });
    assert.equal(getConfig().llm.apiKey, fakeLlmKey, 'blank key must keep existing');

    saveConfig({ llm: { baseUrl: 'https://example.com/v1' } });
    assert.equal(getConfig().llm.apiKey, '', 'origin change must clear old key');
    assert.equal(getConfig().llm.apiKeyOrigin, '');

    saveConfig({ llm: { apiKeyAction: 'clear' } });
    assert.equal(getConfig().llm.apiKey, '');
    assert.equal(getConfig().llm.apiKeyOrigin, '');

    saveConfig({
      llm: { baseUrl: 'https://origin-a.example/v1', apiKey: fakeLlmKey },
    });
    const changed = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    changed.llm.baseUrl = 'https://origin-b.example/v1';
    fs.writeFileSync(configPath(), JSON.stringify(changed, null, 2));
    resetConfigCache();
    assert.equal(getConfig().llm.apiKey, '', 'manual origin change must invalidate the key');
    assert.equal(getConfig().llm.apiKeyOrigin, '');
    assert.match(getSecretStorageWarning(), /目标地址已改变/);

    saveConfig({
      llm: { baseUrl: 'https://corrupt.example/v1', apiKey: fakeLlmKey },
    });
    const corruptDisk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    corruptDisk.llm.apiKey = 'enc:v1:not-a-valid-payload';
    fs.writeFileSync(configPath(), JSON.stringify(corruptDisk, null, 2));
    const corruptBefore = fs.readFileSync(configPath(), 'utf8');
    resetConfigCache();
    assert.equal(getConfig().llm.apiKey, '');
    assert.match(getSecretStorageWarning(), /无法解密 LLM/);
    assert.equal(
      fs.readFileSync(configPath(), 'utf8'),
      corruptBefore,
      'a failed decrypt must not rewrite the credential file',
    );
    assert.throws(
      () => saveConfig({ history: { enabled: false } }),
      /无法解密 LLM/,
      'unrelated saves must not overwrite an unreadable credential',
    );
    assert.equal(fs.readFileSync(configPath(), 'utf8'), corruptBefore);
    saveConfig({ llm: { apiKey: fakeLlmKey } });
    const repairedDisk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    assert.equal(decryptSecret(repairedDisk.llm.apiKey), fakeLlmKey);

    // Multi-profile credential encryption, redaction & origin-bound switching
    saveConfig({
      network: { localOnly: false },
      llm: { baseUrl: 'https://cloud.example/v1', apiKey: 'sk-cloud-profile-key' },
      asr: { url: 'https://asr-cloud.example/v1/audio/transcriptions', apiKey: 'sk-asr-cloud' },
    });
    const cloudSaved = saveServiceProfile({ id: 'cloud', name: '云端配置档', fromCurrent: true });
    assert.equal(cloudSaved.profile.llm.apiKey, '');
    assert.equal(cloudSaved.profile.llm.hasApiKey, true);

    saveConfig({
      network: { localOnly: true },
      llm: { baseUrl: 'http://127.0.0.1:3425/v1', apiKey: 'sk-local-proxy' },
      asr: { url: 'http://127.0.0.1:8080/inference', apiKey: '' },
      vision: { baseUrl: '' },
      upload: { mode: 'local' },
    });
    saveServiceProfile({ id: 'local', name: '本机回环', fromCurrent: true });

    const profileDisk = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    const rawDiskText = JSON.stringify(profileDisk);
    assert.ok(!rawDiskText.includes('sk-cloud-profile-key'));
    assert.ok(!rawDiskText.includes('sk-asr-cloud'));
    assert.ok(!rawDiskText.includes('sk-local-proxy'));
    const cloudDiskItem = profileDisk.serviceProfiles.items.find((item) => item.id === 'cloud');
    assert.ok(isEncryptedSecret(cloudDiskItem.llm.apiKey));
    assert.equal(decryptSecret(cloudDiskItem.llm.apiKey), 'sk-cloud-profile-key');

    applyServiceProfile('cloud');
    assert.equal(getConfig().network.localOnly, false);
    assert.equal(getConfig().llm.apiKey, 'sk-cloud-profile-key');
    assert.equal(getConfig().asr.apiKey, 'sk-asr-cloud');
    applyServiceProfile('local');
    assert.equal(getConfig().network.localOnly, true);
    assert.equal(getConfig().llm.apiKey, 'sk-local-proxy');

    const redactedWithProfiles = publicConfig(getConfig());
    assert.equal(redactedWithProfiles.serviceProfiles.items[0].llm.apiKey, '');
    assert.equal(redactedWithProfiles.serviceProfiles.items[0].llm.hasApiKey, true);

    const exported = exportSanitizedConfig();
    assert.equal(exported._meta.redactedSecrets, true);
    assert.equal(exported.llm.apiKey, '');
    assert.equal(exported.asr.apiKey, '');
    assert.equal(exported.vision.apiKey, '');
    assert.equal(Object.keys(exported.upload.headers).length, 0);
    const exportedJson = JSON.stringify(exported);
    assert.ok(!exportedJson.includes('sk-cloud-profile-key'));
    assert.ok(!exportedJson.includes('sk-asr-cloud'));
    assert.ok(!exportedJson.includes('sk-local-proxy'));
    assert.ok(!exportedJson.includes('hasApiKey'));

    deleteServiceProfile('cloud');
    deleteServiceProfile('local');
    assert.equal(getConfig().serviceProfiles.items.length, 0);

    // Import sanitized config: ignores untrusted secrets/headers, keeps same-origin local secret, drops cross-origin secret
    saveConfig({
      network: { localOnly: false },
      llm: { baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-local-kept', apiKeyAction: 'replace' },
      upload: { mode: 'http', url: 'https://upload.example.com/hook', headers: { Authorization: 'Bearer up-keep' } },
    });
    const importedSameOrigin = importSanitizedConfig({
      llm: {
        baseUrl: 'https://api.openai.com/v1',
        model: 'gpt-4o-mini',
        apiKey: 'sk-untrusted-injected',
        apiKeyOrigin: 'https://evil.example',
      },
      asr: {
        protocol: 'dashscope-realtime',
        url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
        model: 'qwen3-asr-flash-realtime',
        prompt: 'Redis,Electron',
      },
      upload: {
        mode: 'http',
        url: 'https://upload.example.com/hook',
        headers: { 'x-untrusted': '1' },
      },
    });
    assert.equal(importedSameOrigin.llm.apiKey, 'sk-local-kept');
    assert.equal(importedSameOrigin.llm.model, 'gpt-4o-mini');
    assert.equal(importedSameOrigin.asr.protocol, 'dashscope-realtime');
    assert.equal(importedSameOrigin.asr.prompt, 'Redis,Electron');
    assert.equal(importedSameOrigin.upload.headers.Authorization, 'Bearer up-keep');
    assert.equal(importedSameOrigin.upload.headers['x-untrusted'], undefined);

    const importedCrossOrigin = importSanitizedConfig(
      JSON.stringify({
        llm: { baseUrl: 'https://other.example.com/v1' },
        upload: { mode: 'http', url: 'https://other-up.example.com/hook' },
      }),
    );
    assert.equal(importedCrossOrigin.llm.apiKey, '');
    assert.deepEqual(importedCrossOrigin.upload.headers, {});
    assert.throws(() => importSanitizedConfig('{not-json'), /JSON/);
    assert.throws(() => importSanitizedConfig({ foo: 'bar' }), /未识别到有效配置节/);

    saveConfig({
      knowledge: {
        embeddingBaseUrl: 'https://emb.example.com/v1',
        embeddingApiKey: 'sk-test-emb-secret',
      },
    });
    assert.equal(getConfig().knowledge.embeddingApiKey, 'sk-test-emb-secret');
    const diskWithEmb = JSON.parse(fs.readFileSync(configPath(), 'utf8'));
    assert.ok(isEncryptedSecret(diskWithEmb.knowledge.embeddingApiKey));
    assert.ok(!JSON.stringify(diskWithEmb).includes('sk-test-emb-secret'));
    const pubWithEmb = publicConfig(getConfig());
    assert.equal(pubWithEmb.knowledge.hasEmbeddingApiKey, true);
    assert.equal(pubWithEmb.knowledge.embeddingApiKey, '');
    const cleanEmbExport = exportSanitizedConfig(getConfig());
    assert.equal(cleanEmbExport.knowledge.embeddingApiKey, '');
    assert.equal(cleanEmbExport.knowledge.hasEmbeddingApiKey, undefined);

    // If config was accidentally read before app.whenReady(), getConfig() must auto-recover
    // once Electron readiness and safeStorage become available.
    const origIsReady = app.isReady;
    const origEncryptionAvailable = safeStorage.isEncryptionAvailable;
    try {
      app.isReady = () => false;
      safeStorage.isEncryptionAvailable = () => false;
      resetConfigCache();
      const preReadyCfg = getConfig();
      assert.equal(preReadyCfg.knowledge.embeddingApiKey, '');
      assert.match(getSecretStorageWarning(), /无法解密/);
      assert.throws(
        () => saveConfig({ window: { bounds: { x: 10, y: 20, width: 520, height: 640 } } }),
        /无法解密/,
      );
      safeStorage.isEncryptionAvailable = origEncryptionAvailable;
      app.isReady = origIsReady;
      const recoveredCfg = getConfig();
      assert.equal(recoveredCfg.knowledge.embeddingApiKey, 'sk-test-emb-secret');
      assert.equal(getSecretStorageWarning(), '');
      saveConfig({ window: { bounds: { x: 10, y: 20, width: 520, height: 640 } } });
    } finally {
      safeStorage.isEncryptionAvailable = origEncryptionAvailable;
      app.isReady = origIsReady;
    }

    // 「获取可用模型」：已保存的 Key 要发到别的地址时先确认，返回值里绝不能带 Key
    const { listServiceModels } = await import('../src/main/services.mjs');
    resetConfigCache();
    saveConfig({ llm: { baseUrl: 'https://saved.example/v1', apiKey: fakeLlmKey } });
    const gated = await listServiceModels({ service: 'llm', baseUrl: 'https://other.example/v1' });
    assert.equal(gated.ok, false);
    assert.equal(gated.needsConfirm, true);
    assert.equal(gated.endpoint, 'https://other.example');
    assert.ok(!JSON.stringify(gated).includes(fakeLlmKey), 'needsConfirm 结果不能带 Key');
    const unreachable = await listServiceModels({
      service: 'llm',
      baseUrl: 'http://127.0.0.1:1/v1',
      apiKey: fakeLlmKey,
    });
    assert.equal(unreachable.ok, false);
    assert.ok(!JSON.stringify(unreachable).includes(fakeLlmKey), '失败结果不能带 Key');
    const unknown = await listServiceModels({ service: 'nope', baseUrl: 'https://x.example/v1' });
    assert.equal(unknown.ok, false);

    const officialRealtime = 'wss://api.openai.com/v1/realtime?intent=transcription';
    saveConfig({ network: { localOnly: false }, asr: { url: officialRealtime, apiKey: fakeLlmKey } });
    const originalFetch = globalThis.fetch;
    const modelRequests = [];
    try {
      globalThis.fetch = async (url, options) => {
        modelRequests.push({ url: String(url), authorization: new Headers(options.headers).get('authorization') });
        return Response.json({ data: [{ id: 'gpt-live-transcribe' }] });
      };
      const openaiAsr = await listServiceModels({ service: 'asr', baseUrl: officialRealtime });
      assert.equal(openaiAsr.ok, true, openaiAsr.error);
      assert.deepEqual(openaiAsr.models, ['gpt-live-transcribe']);
      for (const baseUrl of [
        'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
        'wss://rtasr.xfyun.cn/v1/ws',
        'wss://other.example/v1/realtime?intent=transcription',
      ]) {
        const unsupported = await listServiceModels({ service: 'asr', baseUrl });
        assert.equal(unsupported.ok, false);
        assert.match(unsupported.error, /手动填写/);
      }
      saveConfig({
        network: { localOnly: true },
        llm: { baseUrl: 'http://127.0.0.1:3425/v1', apiKeyAction: 'clear' },
        asr: { url: 'http://127.0.0.1:8080/inference', apiKeyAction: 'clear' },
        knowledge: { embeddingBaseUrl: 'http://127.0.0.1:11434/v1' },
        upload: { mode: 'local' },
      });
      const blocked = await listServiceModels({ service: 'asr', baseUrl: officialRealtime });
      assert.equal(blocked.ok, false);
      assert.match(blocked.error, /本机回环/);
      assert.deepEqual(modelRequests, [{ url: 'https://api.openai.com/v1/models', authorization: `Bearer ${fakeLlmKey}` }]);
    } finally {
      globalThis.fetch = originalFetch;
      saveConfig({ network: { localOnly: false } });
    }

    // 真实拉取：本地起一个 /v1/models 桩，验证鉴权分支、地址推导与按用途过滤
    const http = await import('node:http');
    const server = http.createServer((req, res) => {
      if (req.url !== '/v1/models') {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      if (req.headers.authorization !== `Bearer ${fakeLlmKey}`) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          data: [
            { id: 'qwen-max' },
            { id: 'text-embedding-v3' },
            { id: 'bge-m3' },
            { id: 'qwen3-asr-flash-realtime' },
            { id: 'gte-rerank' },
            { id: 'qwen-vl-max' },
          ],
        }),
      );
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const localBase = `http://127.0.0.1:${port}/v1`;
    try {
      const listed = await listServiceModels({ service: 'llm', baseUrl: localBase, apiKey: fakeLlmKey });
      assert.equal(listed.ok, true);
      assert.deepEqual(listed.models, ['qwen-max', 'qwen-vl-max']);
      assert.equal(listed.total, 6);
      assert.equal(listed.matched, 2);
      assert.equal(listed.filtered, true);
      assert.equal(listed.keySource, 'typed');
      assert.ok(!JSON.stringify(listed).includes(fakeLlmKey), '成功结果不能带 Key');

      const embedding = await listServiceModels({
        service: 'embedding',
        baseUrl: localBase,
        apiKey: fakeLlmKey,
      });
      assert.deepEqual(embedding.models, ['text-embedding-v3', 'bge-m3']);

      const asr = await listServiceModels({ service: 'asr', baseUrl: localBase, apiKey: fakeLlmKey });
      assert.deepEqual(asr.models, ['qwen3-asr-flash-realtime']);

      const vision = await listServiceModels({ service: 'vision', baseUrl: localBase, apiKey: fakeLlmKey });
      assert.equal(vision.models[0], 'qwen-vl-max');

      const badKey = await listServiceModels({ service: 'llm', baseUrl: localBase, apiKey: 'wrong-key' });
      assert.equal(badKey.ok, false);
      assert.equal(badKey.statusCode, 401);

      const noModels = await listServiceModels({
        service: 'llm',
        baseUrl: `${localBase}/nope`,
        apiKey: fakeLlmKey,
      });
      assert.equal(noModels.ok, false);
      assert.equal(noModels.statusCode, 404);
    } finally {
      server.close();
    }

    // 旧安装可能仍指向被移除的内置预设，当前连接和原有自定义快照应继续可用。
    const { applyModelPreset, listModelPresets, modelPresetsPath, saveModelPreset } =
      await import('../src/main/model-presets.mjs');
    saveConfig({
      llm: { baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1', model: 'existing-model', apiKey: fakeLlmKey },
      modelPresets: { activeId: 'aliyun' },
    });
    fs.writeFileSync(modelPresetsPath(), JSON.stringify({
      activeId: 'aliyun',
      items: [{ id: 'custom', name: '自定义', values: { llm: { model: 'previous-custom-model' } } }],
    }));
    resetConfigCache();
    assert.equal(listModelPresets().activeId, 'custom');
    assert.ok(!listModelPresets().items.some((item) => item.id === 'aliyun'));
    assert.equal(publicConfig().modelPresets.activeId, 'custom');
    assert.equal(getConfig().llm.model, 'existing-model');
    assert.equal(getConfig().llm.apiKey, fakeLlmKey);
    assert.throws(() => applyModelPreset('aliyun'), /未找到/);
    assert.throws(() => saveModelPreset({ id: 'aliyun' }), /已移除/);
    const { id: savedPreset } = saveModelPreset({ name: '当前连接' });
    applyModelPreset(savedPreset);
    assert.ok(!listModelPresets().items.some((item) => item.id === 'aliyun'));
    applyModelPreset('custom');
    assert.equal(getConfig().llm.model, 'previous-custom-model');

    console.log(
      'SECURITY_TEST_OK',
      JSON.stringify({
        encryptedAtRest: true,
        redactedIpcConfig: true,
        originBoundCredential: true,
        preservesUndecryptableSecret: true,
        profileCredentialsProtected: true,
        sanitizedExportSafe: true,
        sanitizedImportSafe: true,
        preReadySecretRecovered: true,
        modelListNoKeyLeak: true,
      }),
    );
  } catch (error) {
    exitCode = 1;
    console.error('SECURITY_TEST_FAIL', error.stack || error.message);
  }
  try {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 0 });
  } catch {
    /* Chromium cache handles may outlive this process */
  }
  app.exit(exitCode);
});
