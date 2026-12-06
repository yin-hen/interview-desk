import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { app } from 'electron';

const testDir = path.join(os.tmpdir(), 'interview-assistant-knowledge-test');
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(testDir, { recursive: true });
app.setPath('userData', testDir);

function createDocxBuffer(paragraphs = []) {
  const body = paragraphs
    .map(({ text, outlineLevel }) => {
      const pPr =
        outlineLevel != null ? `<w:pPr><w:outlineLvl w:val="${outlineLevel}"/></w:pPr>` : '';
      return `<w:p>${pPr}<w:r><w:t>${text}</w:t></w:r></w:p>`;
    })
    .join('');
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}</w:body></w:document>`;
  const nameBuf = Buffer.from('word/document.xml', 'utf8');
  const rawBuf = Buffer.from(xml, 'utf8');
  const compBuf = zlib.deflateRawSync(rawBuf);

  const lfh = Buffer.alloc(30);
  lfh.writeUInt32LE(0x04034b50, 0);
  lfh.writeUInt16LE(20, 4);
  lfh.writeUInt16LE(8, 8);
  lfh.writeUInt32LE(compBuf.length, 18);
  lfh.writeUInt32LE(rawBuf.length, 22);
  lfh.writeUInt16LE(nameBuf.length, 26);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(20, 4);
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(8, 10);
  cd.writeUInt32LE(compBuf.length, 20);
  cd.writeUInt32LE(rawBuf.length, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt32LE(0, 42);

  const cdOffset = lfh.length + nameBuf.length + compBuf.length;
  const cdSize = cd.length + nameBuf.length;
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(cdSize, 12);
  eocd.writeUInt32LE(cdOffset, 16);

  return Buffer.concat([lfh, nameBuf, compBuf, cd, nameBuf, eocd]);
}

function mockEmbeddingForText(text) {
  const s = String(text || '');
  if (/幻觉|乱说话|规则引擎|资金|扣钱|幂等|风控/.test(s)) return [0.96, 0.25, 0.05];
  if (/超卖|库存|lua|redis/i.test(s)) return [0.15, 0.97, 0.1];
  return [0.05, 0.15, 0.98];
}

app.whenReady().then(async () => {
  let exitCode = 0;
  let closeLog = null;
  let embServer = null;
  try {
    const { saveConfig } = await import('../src/main/config.mjs');
    const {
      clearQaItems,
      clearRagDocs,
      deleteQaItem,
      deleteRagDoc,
      exportQaItemsJson,
      getKnowledgeSnapshot,
      getRagDoc,
      importQaFromBuffer,
      importQaFromText,
      importRagFromBuffer,
      importRagFromText,
      knowledgePath,
      lookupAnswerKnowledge,
      queryKnowledgeRag,
      replaceRagDoc,
      resetKnowledgeCache,
      syncRagVectors,
      updateRagDocMeta,
      upsertQaItem,
      upsertRagDoc,
      vectorsPath,
    } = await import('../src/main/knowledge.mjs');
    const { testEmbeddingService } = await import('../src/main/embeddings.mjs');
    const { closeLogger } = await import('../src/main/logger.mjs');
    closeLog = closeLogger;

    // Isolate first without running local embedding calls
    saveConfig({
      knowledge: {
        ragMode: 'lexical',
        embeddingEnabled: false,
      },
    });
    assert.equal(getKnowledgeSnapshot().stats.qaCount, 0);

    const qaAdded = upsertQaItem({
      question: '讲讲 Redis 持久化 RDB 和 AOF 的区别',
      answer: 'RDB 是全量快照、恢复快；AOF 是命令追加日志、丢数少，通常开启混合持久化。',
      positionId: 'backend',
    });
    assert.equal(qaAdded.added, 1);
    assert.equal(qaAdded.snapshot.stats.qaCount, 1);

    const qaImported = importQaFromText({
      filename: 'frontend-bank.md',
      positionId: 'frontend',
      content: '## React Fiber 解决了什么问题？\n把同步递归 Diff 改成可中断的链表遍历。',
    });
    assert.equal(qaImported.imported, 1);
    assert.equal(qaImported.snapshot.stats.qaCount, 2);

    const docRes = await importRagFromText({
      filename: 'resume-notes.md',
      category: 'resume',
      positionId: 'backend',
      content: [
        '# 秒杀系统复盘',
        '## 库存扣减防超卖',
        '在并发抢购场景下，我们把库存提前预热进 Redis，使用 Lua 脚本原子校验并扣减，避免超卖。',
        '## 限流降级',
        '网关层采用令牌桶对热点接口限流。',
      ].join('\n'),
    });
    assert.equal(docRes.snapshot.stats.docCount, 1);
    assert.ok(docRes.snapshot.stats.chunkCount >= 2);

    // Verify persistence across cache reset
    resetKnowledgeCache();
    assert.ok(fs.existsSync(knowledgePath()));
    const reloaded = getKnowledgeSnapshot();
    assert.equal(reloaded.stats.qaCount, 2);
    assert.equal(reloaded.stats.docCount, 1);

    // QA direct hit within matching positionId
    const directHit = await lookupAnswerKnowledge('请问一下 Redis 持久化 RDB 和 AOF 的区别？', {
      positionId: 'backend',
      knowledgeConfig: { enabled: true, qaDirectHit: true, qaMinSimilarity: 0.72, ragEnabled: true },
    });
    assert.equal(directHit.knowledgeMode, 'qa-direct');
    assert.match(directHit.qaDirectAnswer, /混合持久化/);
    assert.equal(directHit.ragHits.length, 0);

    // Force LLM fallback (allowQaDirect: false) still injects QA hint + RAG
    const forceLlm = await lookupAnswerKnowledge('Redis 持久化 RDB 和 AOF 的区别，结合秒杀系统怎么防超卖？', {
      positionId: 'backend',
      allowQaDirect: false,
      knowledgeConfig: { enabled: true, qaDirectHit: true, qaMinSimilarity: 0.6, ragEnabled: true, ragMode: 'lexical' },
    });
    assert.notEqual(forceLlm.knowledgeMode, 'qa-direct');
    assert.ok(forceLlm.ragContext.includes('Lua 脚本原子校验并扣减'));
    assert.ok(forceLlm.ragHits.length >= 1);
    assert.match(forceLlm.qaHintAnswer, /混合持久化/);

    // RAG query returns citations & full chunk text even when QA bank misses
    const ragOnly = await lookupAnswerKnowledge('高并发抢购怎么防止库存超卖？', {
      positionId: 'backend',
      knowledgeConfig: { enabled: true, qaDirectHit: true, qaMinSimilarity: 0.72, ragEnabled: true, ragMode: 'lexical', ragTopK: 2 },
    });
    assert.equal(ragOnly.knowledgeMode, 'rag-llm');
    assert.equal(ragOnly.ragHits[0].docTitle, 'resume-notes');
    assert.match(ragOnly.ragHits[0].chunkTitle, /防超卖/);
    assert.equal(typeof ragOnly.ragHits[0].text, 'string');
    assert.ok(ragOnly.ragHits[0].text.includes('Lua 脚本'));
    assert.ok(ragOnly.ragHits[0].text.length >= ragOnly.ragHits[0].snippet.length);

    // Position scoping rejects frontend-only QA hit under backend profile
    const crossRole = await lookupAnswerKnowledge('React Fiber 解决了什么问题？', {
      positionId: 'backend',
      knowledgeConfig: { enabled: true, qaDirectHit: true, qaMinSimilarity: 0.72, ragEnabled: true },
    });
    assert.notEqual(crossRole.knowledgeMode, 'qa-direct');

    // Direct query helper + export + delete/clear cleanup
    const queried = await queryKnowledgeRag('令牌桶限流', { positionId: 'backend' });
    assert.ok(queried.hits.length >= 1);
    const exported = exportQaItemsJson({ positionId: 'backend' });
    assert.equal(exported.count, 1);

    // Native .docx QA + RAG import
    const docxQaBuf = createDocxBuffer([
      { text: 'Q08｜写操作幂等怎么保证？', outlineLevel: 2 },
      { text: '通过请求唯一幂等键与状态机前置校验确保退款和扣库存不重不漏。' },
    ]);
    const docxQaImported = importQaFromBuffer({ buffer: docxQaBuf, filename: 'sample-qa.docx', positionId: 'backend' });
    assert.equal(docxQaImported.imported, 1);
    assert.equal(docxQaImported.snapshot.qaItems.at(-1).question, '写操作幂等怎么保证？');

    const docxRagBuf = createDocxBuffer([
      { text: '项目一安全边界', outlineLevel: 0 },
      { text: '资金规则与确定性防护', outlineLevel: 1 },
      { text: '高风险退款金额计算与审核由确定性规则引擎掌控，禁止大模型自由决定。' },
    ]);
    const docxRagRes = await importRagFromBuffer({ buffer: docxRagBuf, filename: 'agent-arch.docx', positionId: 'backend' });
    assert.ok(docxRagRes.snapshot.ragDocs.some((d) => d.title === 'agent-arch'));

    // Hybrid RAG with mock /v1/embeddings endpoint + vector cache persistence + fallback test
    const embeddingRequests = [];
    embServer = http.createServer((req, res) => {
      if (req.method === 'POST' && ['/v1/embeddings', '/other/v1/embeddings'].includes(req.url)) {
        embeddingRequests.push({ url: req.url, authorization: req.headers.authorization });
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
          const data = inputs.map((item, idx) => ({
            object: 'embedding',
            index: idx,
            embedding: mockEmbeddingForText(item),
          }));
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ object: 'list', data, model: parsed.model }));
        });
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise((resolve) => embServer.listen(0, '127.0.0.1', resolve));
    const embPort = embServer.address().port;

    saveConfig({
      knowledge: {
        ragMode: 'hybrid',
        embeddingEnabled: true,
        embeddingBaseUrl: `http://127.0.0.1:${embPort}/v1`,
        embeddingModel: 'mock-bge-m3',
        embeddingTimeoutMs: 2000,
      },
    });
    const ping = await testEmbeddingService();
    assert.equal(ping.ok, true);
    assert.equal(ping.dimensions, 3);

    const draftPing = await testEmbeddingService({ embeddingApiKey: 'test-draft-key' });
    assert.equal(draftPing.ok, true);
    assert.equal(embeddingRequests.at(-1).authorization, 'Bearer test-draft-key');
    await testEmbeddingService();
    assert.equal(embeddingRequests.at(-1).authorization, undefined);

    // Invalid or cleared base URL with typed draft key reports friendly validation message, never raw Invalid URL
    await assert.rejects(
      testEmbeddingService({ embeddingBaseUrl: '', embeddingApiKey: 'test-draft-key' }),
      /Base URL 未配置/,
    );
    await assert.rejects(
      testEmbeddingService({ embeddingBaseUrl: 'not-a-valid-url', embeddingApiKey: 'test-draft-key' }),
      /向量服务地址格式无效/,
    );

    const syncRes = await syncRagVectors({ timeoutMs: 4000 });
    assert.equal(syncRes.ok, true);
    assert.ok(syncRes.cached >= 3);
    assert.ok(fs.existsSync(vectorsPath()));

    resetKnowledgeCache();
    assert.ok(getKnowledgeSnapshot().stats.embeddedCount >= 3);

    // Pure-semantic paraphrase with minimal lexical words still finds agent-arch doc via RRF
    const hybridRes = await queryKnowledgeRag('模型瞎编乱说话把钱算错怎么防守', { positionId: 'backend' });
    assert.equal(hybridRes.ragChannel, 'hybrid');
    assert.equal(hybridRes.hits[0].docTitle, 'agent-arch');

    const initialEndpoint = `http://127.0.0.1:${embPort}/v1`;
    saveConfig({ knowledge: { embeddingBaseUrl: `http://127.0.0.1:${embPort}/other/v1` } });
    assert.equal(getKnowledgeSnapshot().stats.embeddedCount, 0);
    assert.ok((await syncRagVectors({ timeoutMs: 4000 })).embedded > 0);
    assert.equal(embeddingRequests.at(-1).url, '/other/v1/embeddings');
    assert.ok((await syncRagVectors({ timeoutMs: 4000, force: true })).embedded > 0);
    saveConfig({ knowledge: { embeddingBaseUrl: initialEndpoint } });

    // Concurrent delete during syncRagVectors must not resurrect deleted chunk vectors
    const keysBeforeRace = Object.keys(JSON.parse(fs.readFileSync(vectorsPath(), 'utf8')).vectors || {}).sort();
    const tempRace = await upsertRagDoc(
      { title: '并发删除竞态', content: '将在向量计算期间删除的片段内容。', category: 'other' },
      { syncVectors: false },
    );
    const raceDocId = tempRace.doc.id;
    const origFetchForRace = globalThis.fetch;
    try {
      let deletedDuringFetch = false;
      globalThis.fetch = async (url, init) => {
        const res = await origFetchForRace(url, init);
        if (!deletedDuringFetch && String(url).includes('/embeddings')) {
          deletedDuringFetch = true;
          deleteRagDoc(raceDocId);
        }
        return res;
      };
      const raceSync = await syncRagVectors({ force: true, timeoutMs: 4000 });
      assert.equal(raceSync.ok, true);
      const vectorKeys = Object.keys(JSON.parse(fs.readFileSync(vectorsPath(), 'utf8')).vectors || {}).sort();
      assert.equal(getKnowledgeSnapshot({ query: '并发删除竞态' }).ragDocs.length, 0);
      assert.equal(raceSync.cached, getKnowledgeSnapshot().stats.chunkCount);
      assert.deepEqual(vectorKeys, keysBeforeRace);
    } finally {
      globalThis.fetch = origFetchForRace;
      deleteRagDoc(raceDocId);
    }

    const fetchBefore = globalThis.fetch;
    let remoteRequests = 0;
    try {
      globalThis.fetch = async () => {
        remoteRequests += 1;
        throw new Error('unexpected remote embedding');
      };
      saveConfig({ network: { localOnly: false }, knowledge: { embeddingBaseUrl: 'https://embeddings.invalid/v1' } });
      const localResult = await queryKnowledgeRag('确定性规则引擎', { localOnly: true });
      assert.equal(localResult.ragChannel, 'lexical');
      assert.ok(localResult.hits.length > 0);
      assert.equal(remoteRequests, 0);
    } finally {
      globalThis.fetch = fetchBefore;
      saveConfig({ knowledge: { embeddingBaseUrl: initialEndpoint } });
    }

    // Graceful fallback when embedding server is offline -> still returns lexical BM25 without throwing
    await new Promise((resolve) => embServer.close(() => resolve()));
    embServer = null;
    const cachedBeforeFailure = fs.readFileSync(vectorsPath(), 'utf8');
    assert.equal((await syncRagVectors({ timeoutMs: 150, force: true })).ok, false);
    assert.equal(fs.readFileSync(vectorsPath(), 'utf8'), cachedBeforeFailure);
    const fallbackRes = await queryKnowledgeRag('确定性规则引擎', { positionId: 'backend' });
    assert.equal(fallbackRes.ragChannel, 'lexical');
    assert.ok(fallbackRes.ragFallbackReason.length > 0);
    assert.ok(fallbackRes.hits.length >= 1);

    await upsertRagDoc({ title: '临时文档', content: '测试内容', category: 'other' });
    const targetDoc = getKnowledgeSnapshot({ query: '临时文档' }).ragDocs[0];
    assert.equal(deleteRagDoc(targetDoc.id).deleted, true);

    // Aborted signal cancels auto-sync cleanly during queryKnowledgeRag without hanging
    const abortCtrl = new AbortController();
    abortCtrl.abort();
    await assert.rejects(
      queryKnowledgeRag('确定性规则引擎', { positionId: 'backend', signal: abortCtrl.signal }),
      (err) => err?.name === 'AbortError' || abortCtrl.signal.aborted,
    );

    // ---- 文档行的新操作：读全文 / 改预设 / 覆盖更新 ----
    await upsertRagDoc({
      title: '预设测试文档',
      content: '# 标题\nRedis 持久化要点：RDB 快照 + AOF 追加。',
      category: 'notes',
      positionId: 'backend',
    });
    const metaDoc = getKnowledgeSnapshot({ query: '预设测试文档' }).ragDocs[0];
    assert.ok(metaDoc, '应能查到刚添加的文档');
    const fullDoc = getRagDoc(metaDoc.id);
    assert.ok(fullDoc.content.includes('RDB 快照'), 'getRagDoc 应返回全文');
    assert.equal(fullDoc.sourcePath, '', '粘贴导入的文档没有原文件');

    const metaUpdated = updateRagDocMeta(metaDoc.id, { category: 'resume', positionId: 'frontend' });
    assert.equal(metaUpdated.doc.category, 'resume');
    assert.equal(metaUpdated.doc.positionId, 'frontend');
    assert.equal(metaUpdated.doc.id, metaDoc.id, '改预设不应换 id');
    assert.ok(metaUpdated.doc.content.includes('RDB 快照'), '改预设不应动正文');
    assert.throws(() => updateRagDocMeta('doc-nope', { category: 'notes' }), /文档不存在/);

    const replacedDoc = await replaceRagDoc(metaDoc.id, {
      content: '# 新版\n改成 MySQL 索引与事务。',
      filename: 'preset-updated.md',
      sourcePath: 'C:/tmp/preset-updated.md',
    });
    assert.equal(replacedDoc.doc.id, metaDoc.id, '更新应保持 id');
    assert.equal(replacedDoc.doc.category, 'resume', '更新不应改分类');
    assert.equal(replacedDoc.doc.sourcePath, 'C:/tmp/preset-updated.md');
    assert.ok(getRagDoc(metaDoc.id).content.includes('MySQL 索引'));
    await assert.rejects(() => replaceRagDoc(metaDoc.id, { content: '   ' }), /文档内容为空/);
    assert.equal(deleteRagDoc(metaDoc.id).deleted, true);

    // 导入时记录原文件路径（「打开原文件」用）
    const importedDoc = await importRagFromText({
      content: '# 导入\n来源文件路径应被记录。',
      filename: 'from-file.md',
      title: '来源文件',
      category: 'other',
      sourcePath: 'C:/tmp/from-file.md',
    });
    assert.equal(importedDoc.doc.sourcePath, 'C:/tmp/from-file.md');
    assert.equal(deleteRagDoc(importedDoc.doc.id).deleted, true);

    // 召回范围只由岗位预设（positionId）决定；残留的召回分组字段不应缩小范围
    const recallBase = { enabled: true, qaDirectHit: true, qaMinSimilarity: 0.72, ragEnabled: true };
    const recallQuery = 'Redis 持久化 RDB 和 AOF 的区别？';
    const recallAll = await lookupAnswerKnowledge(recallQuery, {
      positionId: 'backend',
      knowledgeConfig: { ...recallBase },
    });
    assert.equal(recallAll.knowledgeMode, 'qa-direct');
    const recallStale = await lookupAnswerKnowledge(recallQuery, {
      positionId: 'backend',
      knowledgeConfig: { ...recallBase, recallGroupId: 'grp-stale' },
    });
    assert.equal(recallStale.knowledgeMode, 'qa-direct', '残留的召回分组字段不应缩小范围');
    assert.equal(recallStale.qaMatch.id, recallAll.qaMatch.id);

    assert.equal(deleteQaItem(qaAdded.item.id).deleted, true);

    const cleared = clearQaItems();
    assert.equal(cleared.stats.qaCount, 0);
    assert.ok(!('qaGroups' in cleared), '快照不应再有分组字段');
    assert.equal(clearRagDocs().stats.docCount, 0);

    console.log('KNOWLEDGE_TEST_OK', JSON.stringify({ path: knowledgePath(), vectorsPath: vectorsPath() }));
  } catch (error) {
    exitCode = 1;
    console.error('KNOWLEDGE_TEST_FAIL', error.stack || error.message);
  } finally {
    if (embServer) {
      embServer.closeAllConnections?.();
      await new Promise((resolve) => embServer.close(() => resolve()));
    }
  }
  await closeLog?.();
  try {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 0 });
  } catch {
    /* ignore lingering Chromium lock */
  }
  app.exit(exitCode);
});
