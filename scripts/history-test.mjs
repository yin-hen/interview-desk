import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';

const testDir = path.join(os.tmpdir(), 'interview-assistant-history-test');
fs.rmSync(testDir, { recursive: true, force: true });
fs.mkdirSync(testDir, { recursive: true });
app.setPath('userData', testDir);

app.whenReady().then(async () => {
  let exitCode = 0;
  let closeLog = null;
  try {
    const {
      appendHistory,
      clearHistory,
      deleteHistoryEntry,
      deleteHistorySession,
      exportHistoryMarkdown,
      getHistory,
      historyPath,
      listHistory,
      toggleHistoryStar,
      updateHistorySessionMeta,
    } = await import('../src/main/history.mjs');
    const { saveConfig } = await import('../src/main/config.mjs');
    const { closeLogger } = await import('../src/main/logger.mjs');
    closeLog = closeLogger;

    clearHistory();
    assert.equal(listHistory().total, 0);

    const first = appendHistory({
      source: 'manual',
      status: 'ok',
      question: '请介绍一下你的项目经验',
      answer: '示例答案',
      template: 'star',
      templateLabel: 'STAR',
    });
    assert.ok(first?.id);
    const list = listHistory({ limit: 10 });
    assert.equal(list.total, 1);
    assert.equal(list.path, historyPath());
    assert.equal(list.entries[0].templateLabel, 'STAR');
    assert.equal(list.entries[0].questionPreview, '请介绍一下你的项目经验');
    assert.equal(getHistory(first.id)?.answer, '示例答案');

    appendHistory({
      source: 'screenshot',
      status: 'skipped',
      question: '设置\n账户\n通用',
      answer: '',
      message: '未识别到明显题目',
      gateStatus: 'not-question',
    });
    assert.equal(listHistory({ limit: 10 }).total, 2);
    assert.equal(listHistory({ query: '项目经验' }).matched, 1);
    assert.equal(listHistory({ source: 'screenshot' }).matched, 1);

    const toggled = toggleHistoryStar(first.id);
    assert.equal(toggled?.starred, true);
    assert.equal(listHistory({ starredOnly: true }).matched, 1);

    const exported = exportHistoryMarkdown({ starredOnly: true });
    assert.equal(exported.count, 1);
    assert.ok(exported.markdown.includes('★已收藏'));
    assert.ok(exported.markdown.includes('示例答案'));

    assert.equal(deleteHistoryEntry(first.id), true);
    assert.equal(listHistory({ limit: 10 }).total, 1);
    assert.equal(deleteHistoryEntry('non-existent'), false);

    saveConfig({ history: { maxEntries: 1 } });
    appendHistory({
      source: 'voice',
      status: 'ok',
      question: '如何设计缓存',
      answer: '先明确一致性要求。',
    });
    assert.equal(listHistory().total, 1);

    saveConfig({ history: { enabled: false } });
    assert.equal(
      appendHistory({
        source: 'manual',
        status: 'ok',
        question: '不应写入',
        answer: '不应写入',
      }),
      null,
    );
    assert.equal(listHistory().total, 1);
    assert.ok(fs.existsSync(historyPath()));

    clearHistory();
    assert.equal(listHistory().total, 0);
    const stored = JSON.parse(fs.readFileSync(historyPath(), 'utf8'));
    assert.deepEqual(stored.entries, []);

    saveConfig({ history: { enabled: true, maxEntries: 200 } });
    const preserved = appendHistory({ question: '原有问题', answer: '原有答案' });
    const validHistory = fs.readFileSync(historyPath(), 'utf8');
    const newEntry = { question: '新问题', answer: '新答案' };
    const damagedFiles = [
      '{"entries": [',
      '{"version":1,"entries":{}}',
      '{"version":1,"entries":[null]}',
      '{"version":2,"entries":[]}',
    ];
    for (const damaged of damagedFiles) {
      fs.writeFileSync(historyPath(), damaged, 'utf8');
      assert.throws(() => listHistory(), /历史文件损坏/);
      assert.throws(() => appendHistory(newEntry), /历史文件损坏/);
      assert.throws(() => clearHistory(), /历史文件损坏/);
      assert.equal(fs.readFileSync(historyPath(), 'utf8'), damaged);
    }
    fs.writeFileSync(historyPath(), validHistory, 'utf8');
    assert.equal(getHistory(preserved.id)?.answer, '原有答案');
    assert.ok(appendHistory(newEntry)?.id);
    assert.equal(listHistory().total, 2);

    // P2.2: session archiving, stage timing persistence, empty-session pruning, session export & deletion
    clearHistory();
    assert.equal(updateHistorySessionMeta({ id: 'sess-empty', title: '空场次' }), null);
    const s1 = appendHistory({
      source: 'voice',
      status: 'ok',
      question: '什么是 MVVM？',
      answer: 'Model-View-ViewModel。',
      sessionId: 'sess-p22-a',
      sessionTitle: '场次A',
      knowledgeMode: 'rag-llm',
      ragSources: [
        { docTitle: '前端笔记', chunkTitle: '架构模式', score: 0.91, snippet: '双向绑定' },
      ],
      timing: { vadMs: 1400, asrMs: 180, ragMs: 5, llmTtftMs: 240, llmTotalMs: 920, totalMs: 1200 },
    });
    assert.equal(s1?.sessionId, 'sess-p22-a');
    assert.equal(s1?.knowledgeMode, 'rag-llm');
    assert.equal(s1?.ragSourceCount, 1);
    assert.ok(s1?.timingSummary?.includes('首字 240ms'));
    appendHistory({
      source: 'manual',
      status: 'ok',
      question: '介绍浏览器事件循环',
      answer: '宏任务与微任务。',
      sessionId: 'sess-p22-b',
      sessionTitle: '场次B',
      timing: { llmTtftMs: 150, llmTotalMs: 600, totalMs: 600 },
    });
    updateHistorySessionMeta({
      id: 'sess-p22-a',
      title: '场次A-已归档',
      endedAt: '2026-12-04T01:00:00.000Z',
      observer: { transcribed: 3, merged: 1, answered: 1, discardsTotal: 1, filteredTotal: 1 },
    });
    const listA = listHistory({ sessionId: 'sess-p22-a' });
    assert.equal(listA.matched, 1);
    assert.equal(listA.sessions.length, 2);
    assert.equal(listA.entries[0].sessionTitle, '场次A-已归档');

    const sessionMd = exportHistoryMarkdown({ sessionId: 'sess-p22-a' });
    assert.equal(sessionMd.count, 1);
    assert.ok(sessionMd.markdown.includes('场次A-已归档'));
    assert.ok(sessionMd.markdown.includes('阶段耗时：'));
    assert.ok(sessionMd.markdown.includes('《前端笔记》 · 架构模式'));

    assert.equal(deleteHistorySession('sess-p22-a'), 1);
    assert.equal(listHistory().sessions.length, 1);
    assert.equal(listHistory().total, 1);

    console.log(
      'HISTORY_TEST_OK',
      JSON.stringify({ path: historyPath(), total: listHistory().total }),
    );
  } catch (error) {
    exitCode = 1;
    console.error('HISTORY_TEST_FAIL', error.stack || error.message);
  }
  await closeLog?.();
  try {
    fs.rmSync(testDir, { recursive: true, force: true, maxRetries: 0 });
  } catch {
    /* Chromium cache handles may outlive this process; next run clears them */
  }
  app.exit(exitCode);
});
