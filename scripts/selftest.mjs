import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { DEFAULT_CONFIG, mergeConfig } from '../src/shared/defaults.mjs';
import {
  keyboardEventToAccelerator,
  normalizeAccelerator,
  validateAccelerator,
  validateShortcutMap,
} from '../src/shared/accelerators.mjs';
import { matchScreenSource } from '../src/shared/display-match.mjs';
import {
  ALIYUN_ENV_KEYS,
  BUILTIN_PRESETS,
  KNOWN_ENV_KEYS,
  PRESET_CUSTOM_ID,
  applyEnvGate,
  detectEnvCandidates,
  envKeyState,
  gatedEnvNames,
  parseEnvKeyInput,
  sanitizePresetValues,
} from '../src/shared/model-presets.mjs';
import {
  filterModelsByPurpose,
  findProviderByUrl,
  providerOptions,
} from '../src/shared/service-providers.mjs';
import { parseHoldAccelerator } from '../src/main/hold-key.mjs';
import {
  MERGED_SOURCE,
  RECORDING_FILE_SOURCES,
  RECORDING_SOURCES,
  TRANSCRIBE_CHUNK_SECONDS,
  isSafeRecordingBase,
  mixPcm16,
  pcm16Rms,
  planPrune,
  planTranscribeChunks,
  recordingFileBase,
  recordingFileSource,
  sanitizeRecordingFileSource,
  sanitizeRecordingSource,
  sessionFileBase,
  sessionKeyFromBase,
  sessionStartedAt,
  transcriptMarkdownHeader,
  transcriptMarkdownLine,
  transcriptRecord,
  wavDurationMs,
  wavHeader,
} from '../src/shared/recording-core.mjs';
import {
  classifyInterviewQuestion,
  evaluateAutoAnswer,
  evaluateVoiceAnswerGate,
  evaluateVoiceChannelGate,
  isFillerTranscript,
  normalizeAudioSource,
} from '../src/shared/question-filter.mjs';
import {
  createQuestionDeduplicator,
  normalizeQuestionText,
  sequenceSimilarity,
} from '../src/shared/question-dedup.mjs';
import {
  createSegmentMerger,
  joinTranscriptFragments,
} from '../src/shared/segment-merger.mjs';
import { evaluateAsrText, isAsrHallucination } from '../src/shared/asr-quality.mjs';
import { AsrResponseError, parseAsrResponse } from '../src/shared/asr-response.mjs';
import { createAsrSegmentQueue } from '../src/shared/asr-queue.mjs';
import {
  ASR_PROTOCOLS,
  asrProtocolOptionLabel,
  buildRealtimeAsrUrl,
  isExperimentalAsrProtocol,
  isRealtimeAsrConfig,
  parseRealtimeServerEvent,
  resolveAsrProtocol,
  validateRealtimeAsrSetup,
} from '../src/shared/asr-protocol.mjs';
import {
  buildVolcengineFrame,
  buildXfyunSigna,
  createRealtimeAsrAdapter,
  parseVolcengineFrame,
  splitHotwords,
} from '../src/main/realtime-asr-adapters.mjs';
import { createVadSegmenter } from '../src/shared/vad-segmenter.mjs';
import { pcm16ToWav } from '../src/shared/wav.mjs';
import {
  ANSWER_TEMPLATE_IDS,
  ANSWER_TEMPLATES,
  buildAnswerSystemPrompt,
  findCandidatePreset,
  formatCandidateContext,
  normalizeAnswerTemplate,
} from '../src/shared/answer-templates.mjs';
import {
  classifyScreenshotText,
  evaluateScreenshotGate,
} from '../src/shared/screenshot-gate.mjs';
import {
  appendHistoryEntry,
  createHistoryEntry,
  filterHistoryEntries,
  normalizeHistoryEntries,
  serializeHistoryMarkdown,
  summarizeHistoryEntry,
  summarizeHistorySessions,
} from '../src/shared/history-core.mjs';
import {
  createPipelineObserver,
  formatStageTimingSummary,
  normalizeStageTiming,
} from '../src/shared/latency-metrics.mjs';
import {
  MAX_REGION_MEMORY,
  findStoredRegion,
  regionToStored,
  storedRegionToRect,
  updateStoredRegions,
} from '../src/shared/region-memory.mjs';
import { describeServiceError } from '../src/shared/service-errors.mjs';
import {
  assertCredentialOrigin,
  endpointOrigin,
  isLoopbackHost,
  validateEndpoint,
} from '../src/shared/network-policy.mjs';
import { createSseParser } from '../src/shared/sse.mjs';
import {
  matchQaBank,
  mergeQaItems,
  parseQaImport,
  parseQaMarkdown,
} from '../src/shared/qa-bank.mjs';
import {
  buildRagIndex,
  chunkContentHash,
  chunkDocumentText,
  cosineSimilarity,
  formatRagContextBlock,
  queryRagIndex,
  tokenizeText,
} from '../src/shared/local-rag.mjs';
import { parseDocxBufferToMarkdown } from '../src/shared/docx-parser.mjs';

function buildMinimalZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const { name, data } of entries) {
    const nameBuf = Buffer.from(name, 'utf8');
    const rawBuf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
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
    cd.writeUInt32LE(offset, 42);

    localParts.push(lfh, nameBuf, compBuf);
    cdParts.push(cd, nameBuf);
    offset += lfh.length + nameBuf.length + compBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const checks = [];

async function check(name, fn) {
  try {
    await fn();
    checks.push({ name, ok: true });
  } catch (error) {
    checks.push({ name, ok: false, error: error.message });
  }
}

check('pre-interview check guides users through pages', () => {
  const main = fs.readFileSync(path.join(root, 'src/main/index.mjs'), 'utf8');
  const shell = fs.readFileSync(path.join(root, 'src/renderer/workspace/shell.js'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src/renderer/views/home.js'), 'utf8');
  const models = fs.readFileSync(path.join(root, 'src/renderer/views/models.js'), 'utf8');
  const settingsView = fs.readFileSync(path.join(root, 'src/renderer/views/settings.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'src/renderer/index.html'), 'utf8');
  const dismissible = fs.readFileSync(path.join(root, 'src/renderer/views/dismissible.js'), 'utf8');
  // 弹窗式新手向导已删除
  assert.equal(DEFAULT_CONFIG.app, undefined);
  assert.ok(!fs.existsSync(path.join(root, 'src/renderer/workspace/onboarding.js')));
  assert.ok(!fs.existsSync(path.join(root, 'src/renderer/workspace/onboarding.css')));
  assert.ok(!main.includes('onboarding: {') && !main.includes('onboarded'));
  assert.ok(!shell.includes('maybeShowOnboarding') && !shell.includes('showOnboarding'));
  assert.ok(!home.includes('data-home-guide'));
  // 面试前检查：每行带「为什么要配」，按钮带页签与要点
  assert.ok(home.includes('home-check-why') && home.includes('homeCheckIntro'));
  assert.ok(home.includes('data-check-tab') && home.includes('data-check-note'));
  assert.ok(!home.includes("id: 'shortcuts'") && !home.includes("tab: 'system'"));
  assert.ok(home.includes("note: 'mp-page-tips'") && home.includes("note: 'bank-intro'"));
  // 录音行不跳设置页：未开启时用「去打开」定位本页开关；自检通过后出现「去启动面试窗口」
  assert.ok(home.includes('data-check-scroll') && home.includes('data-check-start'));
  assert.ok(home.includes('flashElement') && home.includes("scrollLabel: '去打开'"));
  // 「去启动面试窗口」与「一键自检」同高；「面试窗口」卡片可展开 / 收起
  assert.ok(home.includes('class="ws-btn" type="button" id="homeCheckStart"'));
  assert.ok(home.includes('homeLaunchHead') && home.includes('homeLaunchBody'));
  assert.ok(home.includes('interview-assistant.home.launch.open') && home.includes('renderLaunchHead'));
  // 悬浮窗「面试设置」面板：齿轮入口 + 四个控件 + 只读场次
  const overlayApp = fs.readFileSync(path.join(root, 'src/renderer/app.js'), 'utf8');
  const overlayCss = fs.readFileSync(path.join(root, 'src/renderer/style.css'), 'utf8');
  assert.ok(indexHtml.includes('id="btnOverlaySettings"') && indexHtml.includes('id="overlaySettings"'));
  for (const id of ['ovCaptureMode', 'ovCandidate', 'ovAnswerMode', 'ovKeepRecording', 'ovSessionTitle', 'ovOpenWorkspace']) {
    assert.ok(indexHtml.includes(`id="${id}"`), `悬浮窗设置面板缺少 #${id}`);
  }
  assert.ok(overlayApp.includes('function syncOverlaySettings') && overlayApp.includes('function bindOverlaySettings'));
  assert.ok(
    overlayApp.includes("forward('ovCaptureMode'") &&
      overlayApp.includes("forward('ovAnswerMode'") &&
      overlayApp.includes("forward('ovCandidate'"),
  );
  assert.ok(overlayApp.includes('recording: { keepEnabled }'));
  assert.ok(overlayCss.includes('.ov-settings'));
  // 收起时点「去打开」/「去启动面试窗口」要自动临时展开再高亮
  assert.ok(home.includes('revealInLaunch'));
  assert.ok(home.includes("revealInLaunch('.home-keep')") && home.includes('flashElement(startBtn, { scroll: false })'));
  assert.ok(!home.includes("actionLabel: '清理设置'") && !home.includes("tab: 'data'"));
  // 配置好之后按钮文案从「去配置」变成「更改」
  assert.ok(home.includes("actionLabelOk: llmOk === false ? '' : '更改'"));
  assert.ok(home.includes("actionLabelOk: asrOk === false ? '' : '更改'"));
  assert.ok(home.includes('row.actionLabelOk'));
  // 页面要点与跳转定位
  assert.ok(models.includes('data-note-id="mp-page-tips"'));
  assert.ok(indexHtml.includes('data-note-id="settings-profile-tips"'));
  assert.ok(indexHtml.includes('data-note-id="settings-shortcuts-tips"'));
  assert.ok(settingsView.includes('applyDismissible(container)'));
  assert.ok(dismissible.includes('export function flashNote'));
  assert.ok(shell.includes('applyFocus') && shell.includes('flashNote'));
});

check('default config is complete', () => {
  for (const key of [
    'llm',
    'candidate',
    'serviceProfiles',
    'asr',
    'audio',
    'vision',
    'capture',
    'upload',
    'history',
    'network',
    'storage',
    'window',
    'shortcuts',
  ]) {
    assert.ok(DEFAULT_CONFIG[key], `missing ${key}`);
  }
  assert.equal(typeof DEFAULT_CONFIG.llm.autoAnswer, 'boolean');
  assert.equal(DEFAULT_CONFIG.llm.answerOnlyQuestions, true);
  assert.equal(DEFAULT_CONFIG.llm.answerTemplate, 'auto');
  assert.ok(['ocr', 'vision'].includes(DEFAULT_CONFIG.vision.mode));
  assert.equal(DEFAULT_CONFIG.vision.questionGate, true);
  assert.ok(DEFAULT_CONFIG.vision.systemPrompt.includes('## 可直接作答'));
  assert.ok(['region', 'display'].includes(DEFAULT_CONFIG.capture.scope));
  assert.ok(['cursor', 'primary'].includes(DEFAULT_CONFIG.capture.display));
  assert.equal(DEFAULT_CONFIG.capture.saveScreenshots, true);
  assert.equal(DEFAULT_CONFIG.capture.uploadAnswerScreenshots, false);
  assert.equal(DEFAULT_CONFIG.capture.rememberRegion, true);
  assert.ok(Array.isArray(DEFAULT_CONFIG.capture.regions));
  assert.equal(DEFAULT_CONFIG.asr.hallucinationFilter, true);
  assert.equal(DEFAULT_CONFIG.asr.autoStartLocal, true);
  assert.equal(DEFAULT_CONFIG.asr.autoStopLocal, true);
  assert.equal(DEFAULT_CONFIG.history.enabled, true);
  assert.ok(DEFAULT_CONFIG.history.maxEntries > 0);
  assert.equal(DEFAULT_CONFIG.network.localOnly, false);
  assert.ok(DEFAULT_CONFIG.network.requestTimeoutMs > 0);
  assert.ok(DEFAULT_CONFIG.storage.maxScreenshots > 0);
  assert.equal(DEFAULT_CONFIG.audio.partialTranscription, true);
  assert.equal(DEFAULT_CONFIG.audio.echoCancellation, true);
  assert.equal(DEFAULT_CONFIG.audio.speechOnsetBlocks, 2);
  assert.ok(DEFAULT_CONFIG.audio.partialIntervalMs >= 400);
});

check('mergeConfig deep merges and keeps defaults', () => {
  const merged = mergeConfig(DEFAULT_CONFIG, { llm: { model: 'x' }, window: { opacity: 0.5 } });
  assert.equal(merged.llm.model, 'x');
  assert.equal(merged.llm.apiKey, DEFAULT_CONFIG.llm.apiKey);
  assert.equal(merged.window.opacity, 0.5);
  assert.equal(merged.shortcuts.screenshot, DEFAULT_CONFIG.shortcuts.screenshot);
});

check('shortcut accelerators are well formed', () => {
  for (const [key, accel] of Object.entries(DEFAULT_CONFIG.shortcuts)) {
    assert.equal(validateAccelerator(accel), null, `${key} is invalid`);
  }
});

check('shortcut validation normalizes and finds duplicates', () => {
  assert.equal(normalizeAccelerator(' CommandOrControl + Shift + s '), 'CommandOrControl+Shift+s');
  assert.equal(validateAccelerator('Ctrl+Shift+S'), null);
  assert.match(validateAccelerator('Shift+S'), /必须包含/);
  const errors = validateShortcutMap({
    first: 'CommandOrControl+Shift+S',
    second: 'CommandOrControl+Shift+S',
  });
  assert.match(errors.first, /重复/);
  assert.match(errors.second, /重复/);
  assert.deepEqual(validateShortcutMap({ disabled: '' }), {});
});

check('interview question gate separates questions from chatter', () => {
  const questions = [
    '请介绍一下你的项目经验',
    'Redis 和 MySQL 有什么区别',
    '如何设计一个高并发系统',
    '你平时用 Java 吗',
    '简单说说 JVM 垃圾回收',
    '你简单说一下',
    '你自我介绍一下',
    '请你回答一下这个问题',
    '简单回答一下',
    '你的职业规划',
    '这个项目为什么要用消息队列',
    '这个项目怎么做',
    'Tell me about yourself',
    'Can you explain the event loop?',
  ];
  const nonQuestions = [
    '嗯',
    '好的',
    '谢谢',
    '我们继续下一题',
    '请继续',
    '麻烦你了',
    '我之前负责订单系统',
    '我认为应该使用 Redis',
    '因为缓存能提升性能',
    'I used Redis because it is fast',
  ];
  for (const text of questions) {
    assert.equal(classifyInterviewQuestion(text).isQuestion, true, `should answer: ${text}`);
  }
  for (const text of nonQuestions) {
    assert.equal(classifyInterviewQuestion(text).isQuestion, false, `should filter: ${text}`);
  }
  assert.equal(
    evaluateAutoAnswer('嗯', { autoAnswer: true, answerOnlyQuestions: false }).filtered,
    false,
  );
  assert.equal(
    evaluateAutoAnswer('嗯', { autoAnswer: false, answerOnlyQuestions: true }).filtered,
    false,
  );
  assert.equal(
    evaluateAutoAnswer('请介绍一下你的项目', {
      autoAnswer: true,
      answerOnlyQuestions: true,
    }).filtered,
    false,
  );
});

check('pcm16ToWav writes a 44-byte RIFF header', () => {
  const pcm = Buffer.alloc(3200);
  const wav = pcm16ToWav(pcm, 16000);
  assert.equal(wav.length, 44 + pcm.length);
  assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
  assert.equal(wav.toString('ascii', 8, 12), 'WAVE');
  assert.equal(wav.readUInt32LE(24), 16000);
  assert.equal(wav.readUInt16LE(22), 1);
  assert.equal(wav.readUInt32LE(40), pcm.length);
});

check('ASR hallucination filter keeps speech and drops boilerplate', () => {
  for (const text of [
    '谢谢观看',
    '字幕由Amara.org社区提供',
    '请不吝点赞 订阅 转发 打赏支持明镜与点点栏目',
    '[BLANK_AUDIO]',
    '好的好的好的好的好的好的好的好的好的好的',
  ]) {
    assert.equal(isAsrHallucination(text).hallucination, true, `should drop: ${text}`);
  }
  for (const text of ['谢谢', '请介绍一下你的项目经验', '甚至出现交易几乎停滞的情况。']) {
    assert.equal(isAsrHallucination(text).hallucination, false, `should keep: ${text}`);
  }
  assert.deepEqual(evaluateAsrText('请介绍一下项目。谢谢观看'), {
    accepted: true,
    text: '请介绍一下项目',
    reason: 'ok',
  });
  assert.equal(
    evaluateAsrText('谢谢观看', { hallucinationFilter: false }).accepted,
    true,
  );
  assert.equal(evaluateAsrText('正常文本', { peak: 0.0001, durationMs: 700 }).accepted, false);
});

check('main entry and renderer files exist', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  assert.ok(fs.existsSync(path.join(root, pkg.main)), 'main entry missing');
  for (const file of ['index.html', 'app.js', 'style.css', 'audio.html', 'audio.js']) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'renderer', file)), `${file} missing`);
  }
  for (const file of ['main.cjs', 'audio.cjs']) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'preload', file)), `${file} missing`);
  }
  for (const file of ['region.mjs']) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'main', file)), `${file} missing`);
  }
  for (const file of ['region.html', 'region.css', 'region.js']) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'renderer', file)), `${file} missing`);
  }
  assert.ok(fs.existsSync(path.join(root, 'src', 'preload', 'region.cjs')), 'region.cjs missing');
  for (const file of [
    'ocr.mjs',
    'vision.mjs',
    'llm.mjs',
    'history.mjs',
    'storage.mjs',
    'secrets.mjs',
    'services.mjs',
    'local-asr.mjs',
    'test-modes.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'main', file)), `${file} missing`);
  }
  for (const file of [
    'answer-templates.mjs',
    'screenshot-gate.mjs',
    'history-core.mjs',
    'region-memory.mjs',
    'service-errors.mjs',
    'network-policy.mjs',
    'request-utils.mjs',
    'fs-safety.mjs',
    'sse.mjs',
    'asr-response.mjs',
    'asr-queue.mjs',
    'vad-segmenter.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(root, 'src', 'shared', file)), `${file} missing`);
  }
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'win-ocr.ps1')), 'win-ocr.ps1 missing');
});

check('preload exposes required bridge methods', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  for (const method of [
    'getState',
    'setFlags',
    'setOpacity',
    'saveConfig',
    'takeScreenshot',
    'captureAndAnswer',
    'setAudioActive',
    'listAudioDevices',
    'ask',
    'onPartialTranscript',
    'onTranscript',
    'onTranscriptDiscarded',
    'onAudioDevices',
    'onAnswerDelta',
    'onVisionContext',
    'onVisionSkipped',
    'onCaptureCancelled',
    'listHistory',
    'getHistory',
    'toggleHistoryStar',
    'deleteHistory',
    'exportHistoryMarkdown',
    'loadHistoryContext',
    'clearHistory',
    'getStorageStats',
    'cleanupStorage',
    'checkServices',
    'verifyServices',
    'saveServiceProfile',
    'applyServiceProfile',
    'deleteServiceProfile',
    'ensureLocalAsr',
    'clearCaptureRegions',
    'onHistoryAdded',
    'onServiceStatus',
    'onServiceAlert',
    'copyText',
    'reaskScreenshot',
    'abortAnswer',
    'exportSanitizedConfig',
    'onConversationCleared',
    'onToast',
  ]) {
    assert.ok(source.includes(`${method}:`), `bridge missing ${method}`);
  }
});

check('history entries are normalized, summarized and capped', () => {
  const entry = createHistoryEntry({
    source: 'voice',
    status: 'ok',
    question: '请介绍一下你的项目经验',
    answer: '这是一个示例答案。',
    template: 'star',
    templateLabel: 'STAR',
    gateScore: '0.75',
  });
  assert.equal(entry.source, 'voice');
  assert.equal(entry.status, 'ok');
  assert.equal(entry.gateScore, 0.75);
  const summary = summarizeHistoryEntry(entry);
  assert.equal(summary.questionPreview, '请介绍一下你的项目经验');
  assert.equal(summary.answerPreview, '这是一个示例答案。');
  assert.equal(summary.templateLabel, 'STAR');
  assert.equal(summary.answerChars, entry.answer.length);

  const longSummary = summarizeHistoryEntry(
    createHistoryEntry({
      source: 'not-a-source',
      status: 'not-a-status',
      question: '问'.repeat(200),
      answer: '答'.repeat(300),
    }),
  );
  assert.equal(longSummary.questionPreview.endsWith('…'), true);
  assert.equal(longSummary.answerPreview.endsWith('…'), true);
  assert.ok(longSummary.questionPreview.length <= 121);
  assert.ok(longSummary.answerPreview.length <= 181);

  const second = createHistoryEntry({ id: 'same-id', question: 'second' });
  const replaced = createHistoryEntry({ id: 'same-id', question: 'replaced' });
  const capped = appendHistoryEntry(
    [second, createHistoryEntry({ question: 'old' })],
    replaced,
    { maxEntries: 1 },
  );
  assert.equal(capped.length, 1);
  assert.equal(capped[0].question, 'replaced');
  assert.equal(normalizeHistoryEntries([entry, { bad: true }]).length, 1);
});

check('region memory survives resolution changes and replaces old display entries', () => {
  const display = { id: 101, bounds: { width: 1600, height: 900 } };
  const rect = { x: 160, y: 90, width: 800, height: 450 };
  const stored = regionToStored(display, rect);
  assert.deepEqual(stored, {
    displayId: '101',
    x: 0.1,
    y: 0.1,
    width: 0.5,
    height: 0.5,
  });
  assert.deepEqual(storedRegionToRect(display, stored), rect);
  assert.deepEqual(
    storedRegionToRect(
      { id: 101, bounds: { width: 2560, height: 1440 } },
      stored,
    ),
    { x: 256, y: 144, width: 1280, height: 720 },
  );

  const first = updateStoredRegions([], display, rect);
  const second = updateStoredRegions(
    first,
    display,
    { x: 0, y: 0, width: 400, height: 300 },
  );
  assert.equal(second.length, 1);
  assert.equal(findStoredRegion(second, 101).width, 0.25);
  assert.equal(findStoredRegion(second, 202), null);

  let many = [];
  for (let index = 0; index < MAX_REGION_MEMORY + 4; index += 1) {
    many = updateStoredRegions(
      many,
      { id: index, bounds: { width: 1000, height: 800 } },
      { x: 10 + index, y: 20, width: 300, height: 200 },
    );
  }
  assert.equal(many.length, MAX_REGION_MEMORY);
  assert.equal(many[0].displayId, String(MAX_REGION_MEMORY + 3));
});

check('service errors produce actionable Chinese hints', () => {
  assert.match(
    describeServiceError('asr', new Error('fetch failed'), {
      url: 'http://127.0.0.1:8080/inference',
    }).hint,
    /asr:start/,
  );
  assert.match(
    describeServiceError('llm', new Error('LLM 401: invalid api key')).message,
    /鉴权失败/,
  );
  assert.match(
    describeServiceError('llm', new Error('LLM 404: model not found')).message,
    /接口或模型不存在/,
  );
  assert.match(
    describeServiceError('llm', new Error('LLM 429: rate limit')).message,
    /限流/,
  );
  assert.match(
    describeServiceError('asr', new Error('request timed out')).message,
    /超时/,
  );
  assert.equal(
    describeServiceError('llm', new Error('unexpected failure')).service,
    'llm',
  );
});

check('network policy rejects remote HTTP, embedded credentials and cross-origin keys', () => {
  assert.equal(isLoopbackHost('127.0.0.1'), true);
  assert.equal(isLoopbackHost('localhost'), true);
  assert.equal(isLoopbackHost('::1'), true);
  assert.equal(isLoopbackHost('127.evil.example'), false);
  assert.equal(isLoopbackHost('127.0.0.256'), false);
  assert.equal(isLoopbackHost('example.com'), false);
  assert.equal(
    validateEndpoint('http://127.0.0.1:8080/inference', { localOnly: true }).origin,
    'http://127.0.0.1:8080',
  );
  assert.throws(
    () => validateEndpoint('https://example.com/v1', { localOnly: true }),
    /仅允许本机/,
  );
  assert.throws(
    () => validateEndpoint('http://example.com/v1', { localOnly: false }),
    /HTTPS/,
  );
  assert.throws(
    () =>
      validateEndpoint(
        `https://user:${'pa' + 'ss'}@example.com/v1`,
        { localOnly: false },
      ),
    /账号|密码/,
  );
  assert.equal(endpointOrigin('https://example.com/v1'), 'https://example.com');
  assert.doesNotThrow(() =>
    assertCredentialOrigin({
      apiKey: 'key',
      apiKeyOrigin: 'https://example.com',
      endpoint: 'https://example.com/v1',
    }),
  );
  assert.throws(
    () =>
      assertCredentialOrigin({
        apiKey: 'key',
        apiKeyOrigin: 'https://other.example',
        endpoint: 'https://example.com/v1',
      }),
    /重新填写/,
  );
  assert.throws(
    () =>
      assertCredentialOrigin({
        apiKey: 'key',
        apiKeyOrigin: '',
        endpoint: 'https://example.com/v1',
      }),
    /缺少目标来源绑定/,
  );
});

check('history, region memory and service controls are wired end to end', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const history = fs.readFileSync(path.join(root, 'src', 'main', 'history.mjs'), 'utf8');
  for (const id of [
    'btnHistory',
    'historyModal',
    'btnCloseHistory',
    'btnClearHistory',
    'btnCheckServices',
    'btnEnsureAsr',
    'btnClearRegions',
    'captureSaveScreenshots',
    'captureRememberRegion',
    'historyEnabled',
    'asrAutoStartLocal',
    'asrAutoStopLocal',
    'networkLocalOnly',
    'storageScreenshotDays',
    'storageMaxScreenshots',
    'storageLogDays',
    'btnCleanupScreenshots',
    'btnCleanupLogs',
    'visionReuseLlmKey',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing control ${id}`);
  }
  for (const wiring of [
    "window.api.openWorkspace('history')",
    "btnCloseHistory').onclick = closeHistory",
    "btnClearHistory').onclick = clearHistoryFromUi",
    "btnCheckServices').onclick",
    "btnEnsureAsr').onclick",
    "btnClearRegions').onclick",
    'onServiceStatus(renderServiceStatus)',
    'onServiceAlert(showServiceAlert)',
    'onHistoryAdded(',
  ]) {
    assert.ok(js.includes(wiring), `renderer wiring missing ${wiring}`);
  }
  for (const wiring of [
    "trustedHandle('history:list'",
    "trustedHandle('history:get'",
    "trustedHandle('history:clear'",
    "trustedHandle('service:check'",
    "trustedHandle('service:ensure-asr'",
    "trustedHandle('capture:clear-regions'",
    "trustedHandle('storage:cleanup'",
    "broadcast('history:added'",
    "broadcast('service:status'",
    "broadcast('service:alert'",
  ]) {
    assert.ok(main.includes(wiring), `main wiring missing ${wiring}`);
  }
  assert.ok(history.includes('path: historyPath()'), 'history list must expose its file path');
});

check('release, ownership and cleanup guards stay wired', () => {
  const storage = fs.readFileSync(path.join(root, 'src', 'main', 'storage.mjs'), 'utf8');
  const capture = fs.readFileSync(path.join(root, 'src', 'main', 'capture.mjs'), 'utf8');
  const localAsr = fs.readFileSync(path.join(root, 'src', 'main', 'local-asr.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const audio = fs.readFileSync(path.join(root, 'src', 'renderer', 'audio.js'), 'utf8');
  assert.ok(storage.includes('canonicalManagedDirectory'), 'storage directory guard missing');
  assert.ok(capture.includes('canonicalManagedFile'), 'temporary file guard missing');
  assert.ok(localAsr.includes('ownedAsrPort'), 'ASR ownership port missing');
  assert.ok(
    audio.includes("status('stopped', { released: true }"),
    'renderer must report release explicitly',
  );
  assert.ok(main.includes('payload.released === true'), 'main must gate stop on release');
  assert.ok(main.includes('audioWindow.destroy()'), 'stop timeout must destroy the capture window');
});

check('question-only mode is exposed in settings', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  assert.ok(html.includes('id="llmOnlyQuestions"'), 'settings checkbox missing');
  assert.ok(js.includes('answerOnlyQuestions'), 'settings save/load missing answerOnlyQuestions');
});

check('answer templates build distinct voice and screenshot prompts', () => {
  for (const id of ANSWER_TEMPLATE_IDS) {
    const prompt = buildAnswerSystemPrompt('基础提示词', id, { surface: 'voice' });
    assert.match(prompt, /【本次答案模板：/);
    assert.ok(prompt.includes(ANSWER_TEMPLATES[id].label), `${id} label missing`);
    assert.match(prompt, /只输出答案正文/);
  }
  assert.match(buildAnswerSystemPrompt('base', 'concise'), /200-350 字/);
  assert.match(buildAnswerSystemPrompt('base', 'star'), /Situation/);
  assert.match(buildAnswerSystemPrompt('base', 'technical'), /核心原理/);
  assert.match(
    buildAnswerSystemPrompt('base', 'auto', { surface: 'screenshot' }),
    /“可直接作答”/,
  );
  assert.equal(normalizeAnswerTemplate('not-a-template'), 'auto');
});

check('screenshot gate separates questions from ordinary UI', () => {
  const questions = [
    '面试题：JavaScript 事件循环\n1. 宏任务和微任务有什么区别？\n2. 写出 Promise 与 async/await 的执行顺序。',
    '给定一个整数数组 nums，返回两数之和。',
    '请实现一个 LRU 缓存。',
    '以下哪个选项是正确的？\nA. 1\nB. 2\nC. 3',
    '请介绍一下你的项目经验',
  ];
  const nonQuestions = [
    '设置\n账户\n通用\n快捷键\n通知\n隐私\n保存\n取消',
    '消息\n聊天\n通讯录\n搜索\n筛选\n设置',
    '加载中...',
    '暂无数据',
    '文件 编辑 视图 终端 输出\nfunction main() { return 1; }',
  ];
  for (const text of questions) {
    const result = evaluateScreenshotGate(text);
    assert.equal(result.status, 'question', `should detect question: ${text}`);
    assert.equal(result.allowed, true, `question should pass: ${text}`);
  }
  for (const text of nonQuestions) {
    const result = evaluateScreenshotGate(text);
    assert.equal(result.status, 'not-question', `should skip UI: ${text}`);
    assert.equal(result.allowed, false, `UI should be blocked: ${text}`);
  }
  assert.equal(
    evaluateScreenshotGate('设置\n账户\n通用\n快捷键', { enabled: false }).allowed,
    true,
  );
  assert.equal(classifyScreenshotText('你好，今天怎么样？').status, 'question');
  assert.equal(evaluateScreenshotGate('你好，今天怎么样？').allowed, true);
});

check('answer templates and screenshot gate are wired into LLM flows', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  assert.ok(main.includes('buildAnswerSystemPrompt('), 'template prompt builder missing');
  assert.ok(main.includes('evaluateScreenshotGate('), 'screenshot gate missing');
  assert.ok(main.includes("broadcast('vision:skipped'"), 'skipped event missing');
  assert.ok(main.includes('gateStatus'), 'gate metadata missing');
});

check('real-time transcription and audio device settings are wired', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const audio = fs.readFileSync(path.join(root, 'src', 'renderer', 'audio.js'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  for (const id of [
    'llmAnswerTemplate',
    'asrHallucinationFilter',
    'audioDevice',
    'audioInterviewerSource',
    'btnSwitchInterviewer',
    'audioDegradedTag',
    'audioPartial',
    'audioEcho',
    'btnRefreshAudioDevices',
    'visionQuestionGate',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `missing setting ${id}`);
  }
  assert.ok(js.includes('onPartialTranscript'), 'partial transcript UI subscription missing');
  assert.ok(js.includes('partialTranscription'), 'partial setting save/load missing');
  assert.ok(audio.includes('bridge.partial('), 'partial PCM bridge missing');
  assert.ok(audio.includes('outputSink.gain.value = 0'), 'capture monitor must stay muted');
  assert.ok(audio.includes('inputDeviceId'), 'microphone device selection missing');
  assert.ok(js.includes('saveScreenshots'), 'screenshot persistence setting missing');
  assert.ok(
    js.includes('uploadAnswerScreenshots'),
    'answer screenshot upload setting missing',
  );
  assert.ok(
    main.includes('config.capture.uploadAnswerScreenshots === true'),
    'answer screenshot upload policy not wired',
  );
  assert.ok(main.includes("trustedOn('audio:partial'"), 'partial IPC missing');
  assert.ok(main.includes('isAudioSessionActive'), 'audio session guard missing');
  assert.ok(main.includes('sessionId'), 'audio session id missing');
  assert.ok(main.includes("handlePartial"), 'partial handler missing');
});

check('modal overlay escapes the window drag region', () => {
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  assert.match(
    css,
    /\.modal\s*\{[\s\S]*?-webkit-app-region:\s*no-drag[\s\S]*?\}/,
    'modal overlay must be no-drag so buttons over the titlebar remain clickable',
  );
});

check('multi-display source matching prefers stable identity', () => {
  const sources = [
    { name: 'Screen 1', display_id: '102', id: 'screen:1:0' },
    { name: 'Screen 2', display_id: '101', id: 'screen:0:0' },
  ];
  const displays = [
    { id: 101, label: '', size: { width: 1920, height: 1080 } },
    { id: 102, label: '', size: { width: 2560, height: 1440 } },
  ];
  const first = matchScreenSource(sources, displays[0], {
    displayIndex: 0,
    displayCount: 2,
  });
  const second = matchScreenSource(sources, displays[1], {
    displayIndex: 1,
    displayCount: 2,
  });
  assert.equal(first.matchedBy, 'display-id');
  assert.equal(first.source.display_id, '101');
  assert.equal(second.matchedBy, 'display-id');
  assert.equal(second.source.display_id, '102');
});

check('multi-display source matching refuses ambiguous sources', () => {
  assert.throws(
    () =>
      matchScreenSource(
        [{ name: '屏幕 1' }, { name: '屏幕 2' }],
        { id: 7, label: '', size: { width: 800, height: 600 } },
        { displayIndex: 1, displayCount: 2 },
      ),
    /避免截错屏幕/,
  );
  assert.throws(
    () =>
      matchScreenSource(
        [{ name: 'A' }, { name: 'B' }],
        { id: 7, label: '', size: { width: 800, height: 600 } },
        { displayIndex: 1, displayCount: 2 },
      ),
    /避免截错屏幕/,
  );
  assert.throws(
    () =>
      matchScreenSource(
        [{ name: 'Only source' }],
        { id: 7, label: '', size: { width: 800, height: 600 } },
        { displayCount: 2 },
      ),
    /避免截错屏幕/,
  );
  assert.equal(
    matchScreenSource(
      [{ name: 'Only source' }],
      { id: 7, label: '', size: { width: 800, height: 600 } },
      { displayCount: 1 },
    ).matchedBy,
    'single-source',
  );
  const byLabel = matchScreenSource(
    [{ name: 'Left' }, { name: 'Right' }],
    { id: 7, label: 'Right', size: { width: 800, height: 600 } },
  );
  assert.equal(byLabel.matchedBy, 'label');
  assert.equal(byLabel.source.name, 'Right');
});

check('region preload exposes ready and completion', () => {
  const source = fs.readFileSync(path.join(root, 'src', 'preload', 'region.cjs'), 'utf8');
  for (const method of ['onInit', 'ready', 'complete', 'cancel']) {
    assert.ok(source.includes(`${method}:`), `region bridge missing ${method}`);
  }
});

check('SSE parser handles CRLF, split frames and trailing flush', () => {
  const deltas = [];
  const parser = createSseParser((text) => deltas.push(text));
  parser.push('data: {"choices":[{"delta":{"content":"第"}}]}\r');
  parser.push('\n\r\ndata: {"choices":[{"delta":{"content":"一"}}]}\n\n');
  parser.push('data: {"choices":[{"delta":{"content":"段"}}]}\n\ndata: [DO');
  parser.push('NE]');
  assert.equal(parser.flush(), '第一段');
  assert.deepEqual(deltas, ['第', '一', '段']);
});

check('SSE parser rejects interruption, upstream errors and empty answers', () => {
  const delta = 'data: {"choices":[{"delta":{"content":"到一半"}}]}\n\n';
  const interrupted = createSseParser();
  interrupted.push(delta);
  assert.throws(() => interrupted.flush(), /提前中断/);

  const upstreamError = createSseParser();
  upstreamError.push(delta);
  assert.throws(
    () => upstreamError.push('data: {"error":{"message":"upstream error"}}\n\n'),
    /服务报告错误/,
  );
  assert.throws(
    () => createSseParser().push('event: error\ndata: upstream error\n\n'),
    /服务报告错误/,
  );

  const empty = createSseParser();
  empty.push('data: [DONE]\n\n');
  assert.throws(() => empty.flush(), /没有返回答案正文/);

  const lengthLimited = createSseParser();
  lengthLimited.push(delta);
  assert.throws(
    () => lengthLimited.push('data: {"choices":[{"finish_reason":"length"}]}\n\n'),
    /输出长度上限/,
  );
});

check('SSE parser accepts finish_reason stop and ignores data past DONE', () => {
  const providerStop = createSseParser();
  providerStop.push('data: {"choices":[{"delta":{"content":"完成"},\n');
  providerStop.push('data: "finish_reason":"stop"}]}\n\n');
  assert.equal(providerStop.flush(), '完成');

  const done = createSseParser();
  done.push('data: {"choices":[{"delta":{"content":"答案"}}]}\n\n');
  done.push('data: [DONE]\n\ndata: {"choices":[{"delta":{"content":"多余内容"}}]}\n\n');
  assert.equal(done.flush(), '答案');
});

check('history entries preserve screenshotMissing flag', () => {
  const entry = createHistoryEntry({
    kind: 'screenshot',
    source: 'screenshot',
    question: 'q',
    answer: 'a',
    screenshotMissing: true,
  });
  assert.equal(entry.screenshotMissing, true);
  assert.equal(summarizeHistoryEntry(entry).screenshotMissing, true);
  assert.equal(normalizeHistoryEntries([entry])[0].screenshotMissing, true);
});

check('UX iteration controls and IPC channels stay wired', () => {
  assert.equal(DEFAULT_CONFIG.window.teleprompter, false);
  assert.equal(DEFAULT_CONFIG.window.answerFontSize, 14);

  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  for (const token of [
    'id="throughTag"',
    'id="btnStopAnswer"',
    'id="btnCopyAnswer"',
    'id="btnPromptMode"',
    'id="fontSizeRange"',
    'id="btnVisionReask"',
    '<textarea',
    'id="visionText"',
  ]) {
    assert.ok(html.includes(token), `index.html missing ${token}`);
  }

  const rendererJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  for (const token of [
    'reaskScreenshot',
    'abortAnswer',
    'copyText',
    'btnBypassGate',
    'qitem-btn',
    'code-copy',
    'teleprompter',
    'answerFontSize',
  ]) {
    assert.ok(rendererJs.includes(token), `app.js missing ${token}`);
  }

  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  for (const token of [
    "trustedHandle('app:copy-text'",
    "trustedHandle('vision:reask'",
    "trustedHandle('llm:abort'",
    'canRetry: true',
  ]) {
    assert.ok(mainIndex.includes(token), `src/main/index.mjs missing ${token}`);
  }

  const traySource = fs.readFileSync(path.join(root, 'src', 'main', 'tray.mjs'), 'utf8');
  for (const token of [
    'onToggleAudio',
    'onToggleClickThrough',
    'onClearConversation',
  ]) {
    assert.ok(traySource.includes(token), `src/main/tray.mjs missing ${token}`);
  }
});

check('candidate presets format cleanly and inject into prompts', () => {
  assert.ok(Array.isArray(DEFAULT_CONFIG.candidate.presets));
  assert.ok(DEFAULT_CONFIG.candidate.presets.length >= 3);
  assert.equal(DEFAULT_CONFIG.serviceProfiles.activeProfileId, '');

  const preset = findCandidatePreset({
    activePresetId: 'backend',
    presets: [
      {
        id: 'backend',
        name: '后端开发',
        role: 'Go + Redis 高并发工程师',
        resume: '主导高并发缓存网关，QPS 从 1w 提升到 6w。',
        jobDescription: '熟悉分布式缓存一致性与熔断降级。',
      },
    ],
  });
  assert.equal(preset?.name, '后端开发');
  const formatted = formatCandidateContext(preset);
  assert.ok(formatted.includes('<candidate_resume>'));
  assert.ok(formatted.includes('6w'));
  assert.ok(formatted.includes('<target_jd>'));

  const voicePrompt = buildAnswerSystemPrompt('基础提示词', 'star', {
    surface: 'voice',
    candidate: preset,
  });
  const screenshotPrompt = buildAnswerSystemPrompt('截图提示词', 'technical', {
    surface: 'screenshot',
    candidate: preset,
  });
  assert.ok(voicePrompt.includes('QPS 从 1w 提升到 6w'));
  assert.ok(screenshotPrompt.includes('分布式缓存一致性'));
  assert.equal(formatCandidateContext({ name: '空预设', role: '', resume: '', jobDescription: '' }), '');
});

check('history entries filter, star and serialize to Markdown', () => {
  const entries = [
    createHistoryEntry({
      id: 'h1',
      at: '2026-11-26T10:00:00Z',
      source: 'voice',
      status: 'ok',
      question: 'Redis 缓存穿透怎么解决',
      answer: '布隆过滤器 + 空值缓存',
      templateLabel: '技术深挖',
      starred: true,
    }),
    createHistoryEntry({
      id: 'h2',
      at: '2026-11-26T10:05:00Z',
      source: 'screenshot',
      status: 'skipped',
      question: '设置 页面',
      answer: '',
      message: '未识别到明显题目',
      starred: false,
    }),
  ];
  assert.equal(summarizeHistoryEntry(entries[0]).starred, true);
  assert.equal(filterHistoryEntries(entries, { query: '布隆过滤器' }).length, 1);
  assert.equal(filterHistoryEntries(entries, { source: 'screenshot' }).length, 1);
  assert.equal(filterHistoryEntries(entries, { starredOnly: true })[0].id, 'h1');
  const md = serializeHistoryMarkdown(filterHistoryEntries(entries, { starredOnly: true }));
  assert.ok(md.includes('★已收藏'));
  assert.ok(md.includes('Redis 缓存穿透怎么解决'));
  assert.ok(md.includes('布隆过滤器 + 空值缓存'));
});

check('Tier 2 quality & reuse controls and IPC channels stay wired', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  for (const token of [
    'id="candidateSelect"',
    'id="candidatePresetSelect"',
    'id="candidateResume"',
    'id="candidateJd"',
    'id="btnVerifyServices"',
    'id="btnLocalPreset"',
    'id="historySearch"',
    'id="btnExportHistory"',
    'id="btnLoadHistoryContext"',
    'id="btnDeleteHistoryItem"',
  ]) {
    assert.ok(html.includes(token), `index.html missing ${token}`);
  }

  const rendererJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  for (const token of [
    'verifyServicesFromUi',
    'applyLocalServicePreset',
    'toggleHistoryStar',
    'exportHistoryMarkdown',
    'loadHistoryContext',
  ]) {
    assert.ok(rendererJs.includes(token), `app.js missing ${token}`);
  }

  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  for (const token of [
    "trustedHandle('history:toggle-star'",
    "trustedHandle('history:delete'",
    "trustedHandle('history:export-markdown'",
    "trustedHandle('history:load-context'",
    "trustedHandle('service:verify'",
    "trustedHandle('service-profile:save'",
    "trustedHandle('service-profile:apply'",
    "trustedHandle('service-profile:delete'",
  ]) {
    assert.ok(mainIndex.includes(token), `src/main/index.mjs missing ${token}`);
  }
});

check('hold shortcut supports punctuation and keypad keys accepted by the recorder', () => {
  const keys = [
    ['Minus', '-', 0xbd], ['Backslash', '\\', 0xdc], ['Backquote', '`', 0xc0],
    ['PrintScreen', 'PrintScreen', 0x2c], ['Numpad1', '1', 0x61],
    ['NumpadAdd', '+', 0x6b], ['NumpadSubtract', '-', 0x6d],
    ['NumpadMultiply', '*', 0x6a], ['NumpadDivide', '/', 0x6f], ['NumpadDecimal', '.', 0x6e],
  ];
  for (const [code, key, vk] of keys) {
    const { status, accelerator } = keyboardEventToAccelerator({ code, key, ctrlKey: true });
    assert.equal(status, 'ok');
    assert.equal(parseHoldAccelerator(accelerator)?.vk, vk, accelerator);
  }
  assert.equal(parseHoldAccelerator('Bogus+M'), null);
  assert.equal(parseHoldAccelerator('Control+UnknownKey'), null);
});

check('shortcut recorder converts keyboard events and Tier 3 controls stay wired', () => {
  assert.equal(Object.keys(DEFAULT_CONFIG.shortcuts).length, 11);
  assert.equal(DEFAULT_CONFIG.shortcuts.clearContext, 'CommandOrControl+Alt+K');
  assert.equal(DEFAULT_CONFIG.shortcuts.reaskLast, 'CommandOrControl+Shift+Alt+R');
  assert.equal(DEFAULT_CONFIG.shortcuts.toggleInterviewer, 'CommandOrControl+Shift+M');

  assert.deepEqual(
    keyboardEventToAccelerator({ key: 's', code: 'KeyS', ctrlKey: true, altKey: true }),
    { status: 'ok', accelerator: 'CommandOrControl+Alt+S' },
  );
  assert.deepEqual(
    keyboardEventToAccelerator({ key: 'ArrowUp', code: 'ArrowUp', ctrlKey: true, shiftKey: true, altKey: true }),
    { status: 'ok', accelerator: 'CommandOrControl+Alt+Shift+Up' },
  );
  assert.deepEqual(
    keyboardEventToAccelerator({ key: '!', code: 'Digit1', ctrlKey: true, shiftKey: true }),
    { status: 'ok', accelerator: 'CommandOrControl+Shift+1' },
  );
  assert.equal(
    keyboardEventToAccelerator({ key: 'Control', code: 'ControlLeft', ctrlKey: true }).status,
    'modifier-only',
  );
  assert.equal(
    keyboardEventToAccelerator({ key: 'Escape', code: 'Escape' }).status,
    'cancel',
  );
  assert.equal(
    keyboardEventToAccelerator({ key: 'Backspace', code: 'Backspace' }).status,
    'clear',
  );
  assert.equal(
    keyboardEventToAccelerator({ key: 'a', code: 'KeyA' }).status,
    'need-modifier',
  );

  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  for (const token of [
    'id="settingsTabs"',
    'data-tab-target="models"',
    'data-tab-target="audio"',
    'data-tab-target="capture"',
    'data-tab-target="system"',
    'id="audioChannels"',
    'id="levelLoopback"',
    'id="levelMic"',
    'id="btnReconnectAudio"',
    'id="btnExportConfig"',
    'data-shortcut-key="clearContext"',
    'data-shortcut-key="reaskLast"',
    'shortcut-record',
  ]) {
    assert.ok(html.includes(token), `index.html missing ${token}`);
  }

  const rendererCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  assert.ok(rendererCss.includes('#faf9f5'), 'style.css missing Claude warm cream token');
  assert.ok(rendererCss.includes('#cc785c'), 'style.css missing Claude terracotta accent');

  const rendererApp = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  assert.ok(rendererApp.includes('activateSettingsTab('), 'app.js missing activateSettingsTab');

  const audioJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'audio.js'), 'utf8');
  assert.ok(audioJs.includes('measureBranchLevels'), 'audio.js missing measureBranchLevels');
  assert.ok(audioJs.includes("reason: 'track-ended'"), 'audio.js missing track-ended reason');

  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  for (const token of [
    "trustedHandle('app:export-config'",
    "trustedHandle('audio:set-interviewer-source'",
    "trustedOn('audio:discarded'",
    'exportSanitizedConfig',
    'clearConversationState',
    'reaskLastQuestion',
  ]) {
    assert.ok(mainIndex.includes(token), `src/main/index.mjs missing ${token}`);
  }
});

await check('VAD segmenter enforces minSegmentSeconds, silence and max-duration', () => {
  const blockSize = 4096; // 256ms at 16kHz
  const voicedBlock = new Float32Array(blockSize).fill(0.1);
  const silentBlock = new Float32Array(blockSize).fill(0);

  // 1) Audit repro: minSegmentSeconds = 10s, 6 voiced blocks (1.536s) + 4 silent blocks (1.024s) must be rejected
  const longMinVad = createVadSegmenter({
    source: 'loopback',
    sampleRate: 16000,
    minSegmentSeconds: 10,
    maxSegmentSeconds: 15,
    silenceMs: 800,
    partialTranscription: true,
    partialIntervalMs: 400,
    partialMinSeconds: 0.9,
  });
  const longMinEvents = [];
  let now = 0;
  for (let i = 0; i < 6; i += 1) {
    now += 256;
    longMinEvents.push(...longMinVad.pushBlock(voicedBlock, now, 1000 + now));
  }
  for (let i = 0; i < 4; i += 1) {
    now += 256;
    longMinEvents.push(...longMinVad.pushBlock(silentBlock, now, 1000 + now));
  }
  assert.equal(longMinEvents.filter((e) => e.type === 'segment').length, 0, '1.536s speech must not pass 10s minSegmentSeconds');
  const shortDiscard = longMinEvents.find((e) => e.type === 'discard');
  assert.equal(shortDiscard?.reason, 'below-min-segment');
  assert.equal(shortDiscard?.hadPartial, true);

  // 2) Active speech vs trailing silence: 2 voiced (512ms) + 4 silent (1024ms) = 1536ms total, must reject for min 0.6s
  const defaultVad = createVadSegmenter({
    source: 'microphone',
    sampleRate: 16000,
    minSegmentSeconds: 0.6,
    silenceMs: 800,
    partialTranscription: false,
  });
  const defaultEvents = [];
  for (let i = 0; i < 2; i += 1) defaultEvents.push(...defaultVad.pushBlock(voicedBlock, (i + 1) * 256));
  for (let i = 0; i < 4; i += 1) defaultEvents.push(...defaultVad.pushBlock(silentBlock, (i + 3) * 256));
  assert.equal(defaultEvents.filter((e) => e.type === 'segment').length, 0);
  assert.equal(defaultEvents.find((e) => e.type === 'discard')?.reason, 'below-min-segment');

  // 3) Valid silence end: 4 voiced (1024ms) + 4 silent (1024ms) passes 0.6s min
  const validEvents = [];
  for (let i = 0; i < 4; i += 1) validEvents.push(...defaultVad.pushBlock(voicedBlock, (i + 1) * 256));
  for (let i = 0; i < 4; i += 1) validEvents.push(...defaultVad.pushBlock(silentBlock, (i + 5) * 256));
  const seg = validEvents.find((e) => e.type === 'segment');
  assert.ok(seg, 'valid speech must emit segment');
  assert.equal(seg.source, 'microphone');
  assert.equal(seg.endReason, 'silence');
  assert.equal(seg.speechMs, 1024);

  // 4) Max duration split: continuous 2.3s speech with maxSegmentSeconds=1.5 emits max-duration segment
  const maxVad = createVadSegmenter({
    source: 'loopback',
    sampleRate: 16000,
    minSegmentSeconds: 0.6,
    maxSegmentSeconds: 1.5,
    silenceMs: 800,
    partialTranscription: false,
  });
  const maxEvents = [];
  for (let i = 0; i < 7; i += 1) {
    maxEvents.push(...maxVad.pushBlock(voicedBlock, (i + 1) * 256));
  }
  const maxSeg = maxEvents.find((e) => e.type === 'segment');
  assert.ok(maxSeg, 'continuous speech reaching maxSegmentSeconds must split');
  assert.equal(maxSeg.endReason, 'max-duration');
  assert.equal(maxSeg.source, 'loopback');
});

await check('ASR response parser validates JSON, rejects bad types/malformed JSON, and keeps plain text', () => {
  assert.equal(parseAsrResponse('{"text": " 请介绍一下 Redis "}', 'application/json'), '请介绍一下 Redis');
  assert.equal(parseAsrResponse('{"result": "微服务架构"}', 'application/json; charset=utf-8'), '微服务架构');
  assert.equal(parseAsrResponse('{"text": ""}', 'application/json'), '');
  assert.equal(parseAsrResponse('纯文本转写结果\n', 'text/plain; charset=utf-8'), '纯文本转写结果');
  assert.equal(parseAsrResponse('[BLANK_AUDIO]', 'text/plain'), '[BLANK_AUDIO]');

  for (const [body, ct] of [
    ['{"text": 123}', 'application/json'],
    ['{"text": null}', 'application/json'],
    ['{"text": ["a"]}', 'text/plain'],
    ['{"result": {"nested": 1}}', 'application/json'],
    ['{"foo": "bar"}', 'application/json'],
    ['{"error": {"message": "bad audio"}}', 'application/json'],
    ['[1, 2, 3]', 'application/json'],
    ['{"text": "broken', 'application/json'],
    ['{"text": "broken', 'text/plain'],
    ['[{"text":', ''],
    ['not json at all', 'application/json'],
    ['<html><body>502</body></html>', 'text/html'],
    ['<!doctype html><html>error</html>', 'text/plain'],
  ]) {
    assert.throws(() => parseAsrResponse(body, ct), AsrResponseError, `must reject: ${body}`);
  }
  assert.match(
    describeServiceError('asr', new AsrResponseError('ASR 响应 JSON 的 text 字段类型无效')).message,
    /text 字段类型无效/,
  );
});

await check('ASR segment queue evicts oldest on overflow and expires stale items', async () => {
  let clock = 1000;
  const processed = [];
  const discarded = [];
  let releaseFirst;
  const firstGate = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const queue = createAsrSegmentQueue({
    maxQueueSize: 4, // 1 active + 3 pending
    maxSegmentAgeMs: 500,
    now: () => clock,
    onDiscard: (info) => discarded.push(info),
    onProcess: async (item) => {
      if (item.utteranceId === 1) await firstGate;
      processed.push(item);
    },
  });

  queue.enqueue({ utteranceId: 1, source: 'loopback', capturedAt: 1000 }); // starts immediately
  clock = 1050;
  queue.enqueue({ utteranceId: 2, source: 'loopback', capturedAt: 1050 }); // pending[0]
  clock = 1100;
  queue.enqueue({ utteranceId: 3, source: 'microphone', capturedAt: 1100 }); // pending[1]
  clock = 1150;
  queue.enqueue({ utteranceId: 4, source: 'loopback', capturedAt: 1150 }); // pending[2]
  clock = 1200;
  queue.enqueue({ utteranceId: 5, source: 'loopback', capturedAt: 1200 }); // evicts utteranceId 2 (oldest pending)

  assert.equal(discarded.length, 1);
  assert.equal(discarded[0].utteranceId, 2);
  assert.equal(discarded[0].reason, 'queue-overflow');
  assert.equal(discarded[0].queueWaitMs, 150);

  // Advance clock so utterance 3 & 4 expire (age > 500) while 5 (capturedAt 1200) is still valid at clock=1680
  clock = 1680;
  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.deepEqual(
    processed.map((item) => item.utteranceId),
    [1, 5],
    'oldest overflow and expired segments must be dropped while newest runs',
  );
  assert.ok(discarded.some((d) => d.utteranceId === 3 && d.reason === 'stale-in-queue'));
  assert.ok(discarded.some((d) => d.utteranceId === 4 && d.reason === 'stale-in-queue'));

  // Pre-enqueue stale check
  clock = 3000;
  const staleRes = queue.enqueue({ utteranceId: 6, source: 'loopback', capturedAt: 2000 });
  assert.equal(staleRes.queued, false);
  assert.equal(staleRes.reason, 'stale-before-enqueue');
});

await check('voice answer gate isolates dual channels, switches and stale segments', () => {
  assert.equal(normalizeAudioSource('system'), 'loopback');
  assert.equal(normalizeAudioSource('mic'), 'microphone');

  // Dual channel: loopback interviewer passes, mic candidate is filtered as non-interviewer-source
  const interviewerRes = evaluateVoiceAnswerGate({
    text: '请解释 Redis 持久化机制',
    source: 'loopback',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'loopback',
    capturedAt: 2000,
  });
  assert.equal(interviewerRes.shouldAnswer, true);

  const candidateRes = evaluateVoiceAnswerGate({
    text: '为什么要用 AOF 呢',
    source: 'microphone',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'loopback',
    capturedAt: 2000,
  });
  assert.equal(candidateRes.shouldAnswer, false);
  assert.equal(candidateRes.filtered, true);
  assert.equal(candidateRes.reason, 'non-interviewer-source');

  // Late segment captured before interviewer switch is skipped
  const switchedRes = evaluateVoiceAnswerGate({
    text: '请介绍项目经验',
    source: 'microphone',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'microphone',
    capturedAt: 1500,
    interviewerSwitchedAt: 2000,
  });
  assert.equal(switchedRes.shouldAnswer, false);
  assert.equal(switchedRes.reason, 'interviewer-switched');

  // Single-channel fallback from loopback -> microphone still allows auto-answer
  const fallbackRes = evaluateVoiceAnswerGate({
    text: '什么是分布式锁',
    source: 'microphone',
    requestedSource: 'loopback',
    activeSources: ['microphone'],
    interviewerSource: 'loopback',
    capturedAt: 2500,
  });
  assert.equal(fallbackRes.shouldAnswer, true);
});

await check('manual single-room gate uses interviewer window and answer cooldown', () => {
  // 窗口关闭时任何声音都不作答
  const closed = evaluateVoiceChannelGate({
    source: 'microphone',
    captureMode: 'single-manual',
    inInterviewerWindow: false,
    capturedAt: 2000,
    now: 2000,
  });
  assert.equal(closed.allowed, false);
  assert.equal(closed.reason, 'interviewer-window-closed');

  // 窗口打开时即使分声道也放行（同房间共麦场景）
  const open = evaluateVoiceChannelGate({
    source: 'microphone',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'loopback',
    captureMode: 'single-manual',
    inInterviewerWindow: true,
    capturedAt: 2000,
    now: 2000,
  });
  assert.equal(open.allowed, true);

  // 作答后冷却期内拦截
  const cooldown = evaluateVoiceChannelGate({
    source: 'microphone',
    captureMode: 'single-manual',
    inInterviewerWindow: true,
    cooldownUntil: 5000,
    capturedAt: 2500,
    now: 3000,
  });
  assert.equal(cooldown.allowed, false);
  assert.equal(cooldown.reason, 'answer-cooldown');

  // 冷却结束后恢复
  const expired = evaluateVoiceChannelGate({
    source: 'microphone',
    captureMode: 'single-manual',
    inInterviewerWindow: true,
    cooldownUntil: 5000,
    capturedAt: 6000,
    now: 6000,
  });
  assert.equal(expired.allowed, true);

  // 通道分离模式下仍然按非面试官源过滤
  const chan = evaluateVoiceChannelGate({
    source: 'microphone',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'loopback',
    captureMode: 'channel',
    inInterviewerWindow: true,
    capturedAt: 2000,
    now: 2000,
  });
  assert.equal(chan.allowed, false);
  assert.equal(chan.reason, 'non-interviewer-source');
});

await check('ASR protocol helpers derive DashScope WebSocket URLs and parse realtime events', () => {
  assert.equal(
    resolveAsrProtocol({
      protocol: 'auto',
      url: 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      model: 'qwen3-asr-flash-realtime',
    }),
    'dashscope-realtime',
  );
  assert.equal(
    resolveAsrProtocol({
      protocol: 'auto',
      url: 'http://127.0.0.1:8080/inference',
      model: 'whisper-1',
    }),
    'whisper-http',
  );
  assert.equal(
    resolveAsrProtocol({
      protocol: 'whisper-http',
      url: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
      model: 'qwen3-asr-flash-realtime',
    }),
    'whisper-http',
  );
  assert.equal(
    isRealtimeAsrConfig({
      protocol: 'dashscope-realtime',
      url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
      model: 'custom-model',
    }),
    true,
  );

  // 新增的三家实时协议：按地址自动识别 + 显式协议优先
  assert.equal(
    resolveAsrProtocol({ protocol: 'auto', url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel' }),
    'volcengine-realtime',
  );
  assert.equal(
    resolveAsrProtocol({ protocol: 'auto', url: 'wss://rtasr.xfyun.cn/v1/ws', appId: 'x' }),
    'xfyun-realtime',
  );
  assert.equal(
    resolveAsrProtocol({ protocol: 'auto', url: 'wss://api.openai.com/v1/realtime?intent=transcription' }),
    'openai-realtime',
  );
  assert.equal(
    resolveAsrProtocol({ protocol: 'whisper-http', url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel' }),
    'whisper-http',
  );
  assert.equal(
    isRealtimeAsrConfig({ protocol: 'xfyun-realtime', url: 'wss://rtasr.xfyun.cn/v1/ws' }),
    true,
  );
  assert.equal(
    buildRealtimeAsrUrl('https://api.openai.com/v1', 'gpt-live-transcribe', 'openai-realtime'),
    'wss://api.openai.com/v1/realtime?intent=transcription',
  );
  assert.equal(
    buildRealtimeAsrUrl('https://openspeech.bytedance.com', '', 'volcengine-realtime'),
    'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
  );
  assert.equal(buildRealtimeAsrUrl('https://api.xfyun.cn/whatever', '', 'xfyun-realtime'), 'wss://api.xfyun.cn/v1/ws');
  assert.equal(buildRealtimeAsrUrl('', '', 'xfyun-realtime'), 'wss://rtasr.xfyun.cn/v1/ws');

  assert.equal(
    buildRealtimeAsrUrl(
      'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
      'qwen3-asr-flash-realtime',
    ),
    'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
  );
  assert.equal(
    buildRealtimeAsrUrl(
      'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime-2026-02-10',
      'qwen3-asr-flash-realtime',
    ),
    'wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime-2026-02-10',
  );

  const partialEvt = parseRealtimeServerEvent(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.text',
      item_id: 'item_1',
      text: '请介绍 Redis ',
      stash: '缓存穿透',
      language: 'zh',
    }),
  );
  assert.equal(partialEvt.kind, 'partial');
  assert.equal(partialEvt.text, '请介绍 Redis 缓存穿透');

  const finalEvt = parseRealtimeServerEvent(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.completed',
      item_id: 'item_1',
      transcript: '请介绍 Redis 缓存穿透如何解决。',
      usage: { seconds: 3 },
    }),
  );
  assert.equal(finalEvt.kind, 'completed');
  assert.equal(finalEvt.transcript, '请介绍 Redis 缓存穿透如何解决。');
  const deltaEvt = parseRealtimeServerEvent(
    JSON.stringify({
      type: 'conversation.item.input_audio_transcription.delta',
      item_id: 'item_1',
      delta: '请介绍',
    }),
  );
  assert.equal(deltaEvt.kind, 'delta');
  assert.equal(deltaEvt.text, '请介绍');
  assert.throws(() => parseRealtimeServerEvent('{bad'), /无法解析/);
});

await check('realtime ASR setup validation covers OpenAI / 火山豆包 / 讯飞 requirements', () => {
  const xfyunNoAppId = validateRealtimeAsrSetup({
    protocol: 'xfyun-realtime',
    url: 'wss://rtasr.xfyun.cn/v1/ws',
    apiKey: 'k',
  });
  assert.equal(xfyunNoAppId.ok, false);
  assert.equal(xfyunNoAppId.code, 'missing-app-id');

  const xfyunOk = validateRealtimeAsrSetup({
    protocol: 'xfyun-realtime',
    url: 'wss://rtasr.xfyun.cn/v1/ws',
    appId: 'appid-1',
    apiKey: 'k',
  });
  assert.equal(xfyunOk.ok, true);
  assert.equal(xfyunOk.protocol, 'xfyun-realtime');
  assert.equal(xfyunOk.wsUrl, 'wss://rtasr.xfyun.cn/v1/ws');

  const volcNoKey = validateRealtimeAsrSetup({
    protocol: 'volcengine-realtime',
    url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
  });
  assert.equal(volcNoKey.ok, false);
  assert.equal(volcNoKey.code, 'missing-api-key');

  const openaiNoKey = validateRealtimeAsrSetup({
    protocol: 'openai-realtime',
    url: 'wss://api.openai.com/v1/realtime?intent=transcription',
  });
  assert.equal(openaiNoKey.ok, false);
  assert.equal(openaiNoKey.code, 'missing-api-key');

  const openaiOk = validateRealtimeAsrSetup({
    protocol: 'openai-realtime',
    url: 'https://api.openai.com/v1',
    apiKey: 'sk-x',
  });
  assert.equal(openaiOk.ok, true);
  assert.equal(openaiOk.wsUrl, 'wss://api.openai.com/v1/realtime?intent=transcription');
});

await check('realtime ASR adapters frame 火山豆包 / 讯飞 / OpenAI correctly', () => {
  const makeIo = () => {
    const sent = { json: [], binary: [] };
    return {
      sent,
      isOpen: () => true,
      sendJson: (payload) => sent.json.push(payload),
      sendBinary: (buffer) => sent.binary.push(Buffer.from(buffer)),
    };
  };

  assert.deepEqual(splitHotwords('Redis, Electron，缓存穿透；MySQL\nKafka'), [
    'Redis',
    'Electron',
    '缓存穿透',
    'MySQL',
    'Kafka',
  ]);

  // 讯飞签名 = base64(HmacSHA1(MD5(appid + ts) 的 hex, apiKey))
  const signa = buildXfyunSigna('595f23df', '1512041814', 'test-key');
  assert.equal(
    signa,
    crypto
      .createHmac('sha1', 'test-key')
      .update(crypto.createHash('md5').update('595f23df1512041814').digest('hex'))
      .digest('base64'),
  );

  // 火山二进制帧：gzip + sequence + 最后一包标记
  const partialFrame = buildVolcengineFrame({
    messageType: 0b1001,
    flags: 0b0001,
    serialization: 0b0001,
    compression: 0b0001,
    sequence: 7,
    payload: zlib.gzipSync(Buffer.from(JSON.stringify({ result: { text: '你好' } }), 'utf8')),
  });
  const parsedPartial = parseVolcengineFrame(partialFrame);
  assert.equal(parsedPartial.kind, 'frame');
  assert.equal(parsedPartial.sequence, 7);
  assert.equal(parsedPartial.isLast, false);
  assert.equal(parsedPartial.json.result.text, '你好');

  const lastFrame = buildVolcengineFrame({
    messageType: 0b1001,
    flags: 0b0011,
    serialization: 0b0001,
    compression: 0b0000,
    sequence: -9,
    payload: Buffer.from(JSON.stringify({ result: { text: '最终结果' } }), 'utf8'),
  });
  const parsedLast = parseVolcengineFrame(lastFrame);
  assert.equal(parsedLast.isLast, true);
  assert.equal(parsedLast.sequence, -9);

  // 火山适配器：新版控制台只带 X-Api-Key；旧版带 App Key + Access Key
  const volc = createRealtimeAsrAdapter({
    protocol: 'volcengine-realtime',
    asr: {
      url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
      apiKey: 'ak',
      prompt: 'Redis,Electron',
    },
    sampleRate: 16000,
  });
  assert.equal(volc.headers['X-Api-Key'], 'ak');
  assert.equal(volc.headers['X-Api-Resource-Id'], 'volc.bigasr.sauc.duration');
  assert.equal(volc.readyOnOpen, true);

  const volcOld = createRealtimeAsrAdapter({
    protocol: 'volcengine-realtime',
    asr: {
      url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
      apiKey: 'ak',
      appId: 'app-1',
      resourceId: 'volc.seedasr.sauc.duration',
    },
    sampleRate: 16000,
  });
  assert.equal(volcOld.headers['X-Api-App-Key'], 'app-1');
  assert.equal(volcOld.headers['X-Api-Access-Key'], 'ak');
  assert.equal(volcOld.headers['X-Api-Resource-Id'], 'volc.seedasr.sauc.duration');

  const volcIo = makeIo();
  volc.onOpen(volcIo);
  assert.equal(volcIo.sent.binary.length, 1);
  const fullRequest = parseVolcengineFrame(volcIo.sent.binary[0]);
  assert.equal(fullRequest.messageType, 0b0001);
  assert.equal(fullRequest.json.audio.rate, 16000);
  assert.match(fullRequest.json.request.corpus.context, /Redis/);
  assert.equal(volc.parseEvent(partialFrame).kind, 'partial');
  assert.equal(volc.parseEvent(partialFrame).text, '你好');
  assert.equal(volc.parseEvent(lastFrame).kind, 'completed');
  assert.equal(volc.parseEvent(lastFrame).transcript, '最终结果');
  volc.dispose();

  // 讯飞适配器：签名参数进 URL，结束帧 + 服务端关闭 = 最终结果
  const xfyun = createRealtimeAsrAdapter({
    protocol: 'xfyun-realtime',
    asr: {
      url: 'wss://rtasr.xfyun.cn/v1/ws',
      appId: 'appid-1',
      apiKey: 'api-key',
      language: 'zh',
    },
    sampleRate: 16000,
  });
  const xfyunUrl = new URL(xfyun.wsUrl);
  assert.equal(xfyunUrl.searchParams.get('appid'), 'appid-1');
  assert.equal(xfyunUrl.searchParams.get('lang'), 'cn');
  assert.ok(xfyunUrl.searchParams.get('signa'));
  assert.equal(xfyun.parseEvent(JSON.stringify({ action: 'started' })).kind, 'ready');
  const xfyunPartial = xfyun.parseEvent(
    JSON.stringify({
      action: 'result',
      data: JSON.stringify({
        cn: { st: { rt: [{ ws: [{ cw: [{ w: '你好' }] }] }], type: '1' } },
        seg_id: 1,
      }),
    }),
  );
  assert.equal(xfyunPartial.kind, 'partial');
  assert.equal(xfyunPartial.text, '你好');
  assert.equal(xfyun.onClose(), null);
  const xfyunIo = makeIo();
  xfyun.commit(xfyunIo);
  assert.equal(xfyunIo.sent.binary.length, 1);
  assert.equal(xfyunIo.sent.binary[0].toString('utf8'), '{"end":true}');
  const xfyunFinal = xfyun.onClose();
  assert.equal(xfyunFinal.kind, 'completed');
  assert.equal(xfyunFinal.transcript, '你好');
  xfyun.dispose();

  // OpenAI 适配器：转写会话握手 + delta 累积
  const openai = createRealtimeAsrAdapter({
    protocol: 'openai-realtime',
    asr: {
      url: 'wss://api.openai.com/v1/realtime?intent=transcription',
      apiKey: 'sk-x',
      model: 'gpt-live-transcribe',
      prompt: 'Redis,Electron',
      language: 'zh',
    },
    sampleRate: 16000,
  });
  assert.equal(openai.headers.Authorization, 'Bearer sk-x');
  const openaiIo = makeIo();
  openai.onOpen(openaiIo);
  const sessionUpdate = openaiIo.sent.json[0];
  assert.equal(sessionUpdate.type, 'session.update');
  assert.equal(sessionUpdate.session.type, 'transcription');
  assert.equal(sessionUpdate.session.audio.input.format.rate, 24000);
  assert.deepEqual(sessionUpdate.session.audio.input.transcription.keywords, ['Redis', 'Electron']);
  assert.equal(
    openai.parseEvent(
      JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'i1', delta: '你好' }),
    ).text,
    '你好',
  );
  assert.equal(
    openai.parseEvent(
      JSON.stringify({ type: 'conversation.item.input_audio_transcription.delta', item_id: 'i1', delta: '世界' }),
    ).text,
    '你好世界',
  );
  assert.equal(
    openai.parseEvent(
      JSON.stringify({
        type: 'conversation.item.input_audio_transcription.completed',
        item_id: 'i1',
        transcript: '你好世界',
      }),
    ).kind,
    'completed',
  );
  openai.dispose();
});

await check('network policy allows WebSocket origins when permitted and maps https<->wss credentials', () => {
  assert.throws(
    () =>
      validateEndpoint('wss://dashscope.aliyuncs.com/api-ws/v1/realtime', {
        localOnly: false,
        label: 'ASR',
      }),
    /HTTP\/HTTPS/,
  );
  const remoteWss = validateEndpoint(
    'wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=qwen3-asr-flash-realtime',
    { localOnly: false, allowWebSocket: true, label: 'ASR' },
  );
  assert.equal(remoteWss.protocol, 'wss:');
  assert.equal(
    endpointOrigin('wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'),
    'wss://ws-demo.cn-beijing.maas.aliyuncs.com',
  );
  assert.throws(
    () =>
      validateEndpoint('ws://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime', {
        localOnly: false,
        allowWebSocket: true,
        label: 'ASR',
      }),
    /HTTPS\/WSS/,
  );
  assert.doesNotThrow(() =>
    assertCredentialOrigin({
      apiKey: 'secret',
      apiKeyOrigin: 'https://ws-demo.cn-beijing.maas.aliyuncs.com',
      endpoint: remoteWss,
      allowWebSocket: true,
      label: 'ASR',
    }),
  );
});

await check('VAD segmenter streamRealtime gates minSegmentSeconds before streaming', () => {
  const seg = createVadSegmenter({
    source: 'loopback',
    sampleRate: 16000,
    vadThreshold: 0.012,
    minSegmentSeconds: 0.6,
    silenceMs: 400,
    streamRealtime: true,
  });
  const blockSamples = 2048; // 128ms at 16kHz
  const speech = new Float32Array(blockSamples).fill(0.2);
  const silence = new Float32Array(blockSamples).fill(0);

  // Short burst (< 600ms) followed by silence must discard without starting WS stream
  const shortEvents = [];
  shortEvents.push(...seg.pushBlock(speech, 100, 1000));
  shortEvents.push(...seg.pushBlock(speech, 228, 1128));
  for (let i = 0; i < 4; i += 1) {
    shortEvents.push(...seg.pushBlock(silence, 356 + i * 128, 1256 + i * 128));
  }
  assert.equal(shortEvents.some((e) => e.type === 'stream-start'), false);
  assert.equal(shortEvents.some((e) => e.type === 'discard' && e.reason === 'below-min-segment'), true);

  for (const streamRealtime of [false, true]) {
    const segmenter = createVadSegmenter({ streamRealtime, silenceMs: 200 });
    const voice = new Float32Array(2048).fill(0.08);
    const silence = new Float32Array(2048);
    const events = [];
    for (let i = 0; i < 10; i += 1) {
      const at = 1000 + i * 128;
      events.push(...segmenter.pushBlock(i < 8 ? voice : silence, i * 128, at));
    }
    const final = events.find((event) => event.type === (streamRealtime ? 'stream-commit' : 'segment'));
    assert.equal(final.capturedAt, 2152);
    assert.equal(final.speechStartedAt, 1000);
    assert.equal(final.speechEndedAt, 1896);
  }

  // Sustained speech (>= 600ms) emits stream-start -> stream-chunk -> stream-commit
  const validEvents = [];
  for (let i = 0; i < 7; i += 1) {
    validEvents.push(...seg.pushBlock(speech, 2000 + i * 128, 2000 + i * 128));
  }
  for (let i = 0; i < 4; i += 1) {
    validEvents.push(...seg.pushBlock(silence, 3000 + i * 128, 3000 + i * 128));
  }
  assert.equal(validEvents.filter((e) => e.type === 'stream-start').length, 1);
  assert.ok(validEvents.filter((e) => e.type === 'stream-chunk').length >= 1);
  assert.equal(validEvents.filter((e) => e.type === 'stream-commit').length, 1);

  // Soft sustained speech (0.008 after 0.015 onset under 0.012 threshold) still sustains & emits
  const onset = new Float32Array(blockSamples).fill(0.015);
  const softSpeech = new Float32Array(blockSamples).fill(0.008);
  const softEvents = [];
  softEvents.push(...seg.pushBlock(onset, 4000, 4000));
  softEvents.push(...seg.pushBlock(onset, 4128, 4128));
  for (let i = 0; i < 4; i += 1) {
    softEvents.push(...seg.pushBlock(softSpeech, 4256 + i * 128, 4256 + i * 128));
  }
  for (let i = 0; i < 4; i += 1) {
    softEvents.push(...seg.pushBlock(silence, 4800 + i * 128, 4800 + i * 128));
  }
  assert.equal(softEvents.filter((e) => e.type === 'stream-start').length, 1);
  assert.equal(softEvents.filter((e) => e.type === 'stream-commit').length, 1);
});

await check('VAD splits continuous audio at interviewer boundaries in both ASR modes', () => {
  for (const streamRealtime of [false, true]) {
    const vad = createVadSegmenter({ streamRealtime, minSegmentSeconds: 0.35 });
    const question = new Float32Array(2048).fill(0.14);
    const reply = new Float32Array(2048).fill(0.25);
    const feed = (samples, start) => Array.from({ length: 4 }, (_, i) => {
      const capturedAt = start + i * 128;
      return vad.pushBlock(samples, capturedAt, capturedAt);
    }).flat();
    const events = [...feed(question, 1000), ...vad.splitAt(1450),
      ...feed(reply, 1600), ...vad.splitAt(2050)];
    const finals = events.filter((item) => item.type === (streamRealtime ? 'stream-commit' : 'segment'));
    assert.deepEqual(finals.map((item) => [item.speechStartedAt, item.speechEndedAt]), [[1000, 1384], [1600, 1984]]);
    assert.notEqual(finals[0].utteranceId, finals[1].utteranceId);
    for (const [index, final] of finals.entries()) {
      const pcm = events.filter((item) => item.utteranceId === final.utteranceId).flatMap((item) => [...item.pcm]);
      assert.equal(pcm.length, 4 * 2048);
      const expected = Math.trunc((index ? reply : question)[0] * 0x7fff);
      assert.ok(pcm.every((sample) => sample === expected));
    }
    // Opening a window during an unconfirmed onset starts a fresh onset count.
    vad.pushBlock(reply, 2200, 2200);
    assert.deepEqual(vad.splitAt(2220), []);
    assert.deepEqual(vad.pushBlock(question, 2300, 2300), []);
    assert.equal(vad.speaking, false);
  }
});

await check('realtime ASR UI controls, IPC stream bridge and main session wiring stay wired', () => {
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadAudio = fs.readFileSync(path.join(root, 'src', 'preload', 'audio.cjs'), 'utf8');
  const rendererAudio = fs.readFileSync(path.join(root, 'src', 'renderer', 'audio.js'), 'utf8');
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');

  assert.ok(indexHtml.includes('id="asrProtocol"'));
  assert.ok(!indexHtml.includes('id="asrPrompt"'), '全局热词输入框应已移到画像区');
  assert.ok(indexHtml.includes('id="candidateAsrPrompt"'));
  assert.ok(indexHtml.includes('id="asrProtocolHint"'));
  assert.ok(indexHtml.includes('id="btnAsrDashscopePreset"'));
  assert.ok(indexHtml.includes('id="btnAsrLocalPreset"'));
  assert.ok(appJs.includes("$('asrProtocol')"));
  assert.ok(appJs.includes("$('candidateAsrPrompt')"));
  assert.ok(appJs.includes('updateAsrProtocolUi'));
  assert.ok(appJs.includes('applyAsrPreset'));
  assert.ok(appJs.includes('mapWsToHttp'));
  assert.ok(preloadAudio.includes("'audio:stream'"));
  assert.ok(rendererAudio.includes("type === 'stream-start'"));
  assert.ok(rendererAudio.includes('bridge.stream'));
  assert.ok(mainIndex.includes('createRealtimeAsrManager'));
  assert.ok(mainIndex.includes('validateRealtimeAsrSetup'));
  assert.ok(mainIndex.includes('streamRealtime: realtimeAsr'));
  assert.ok(mainIndex.includes("trustedOn('audio:stream'"));

  const localAsr = fs.readFileSync(path.join(root, 'src', 'main', 'local-asr.mjs'), 'utf8');
  assert.ok(localAsr.includes('runPowershellScript'));
  assert.ok(localAsr.includes('realtime-protocol'));

  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const preloadMain = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  assert.equal(pkg.scripts.mock, 'node scripts/mock-server.mjs');
  assert.ok(indexHtml.includes('id="btnImportConfig"'));
  assert.ok(preloadMain.includes('importSanitizedConfig'));
  assert.ok(appJs.includes('importSanitizedConfig'));
  assert.ok(mainIndex.includes("trustedHandle('app:import-config'"));
});

await check('ASR 推荐 / 实验性 标记在协议、服务商与界面保持一致', () => {
  const byId = (list, id) => list.find((item) => item.id === id);
  assert.equal(byId(ASR_PROTOCOLS, 'dashscope-realtime').badge, '推荐');
  assert.equal(byId(ASR_PROTOCOLS, 'volcengine-realtime').badge, '实验性');
  assert.equal(byId(ASR_PROTOCOLS, 'xfyun-realtime').badge, '实验性');
  assert.equal(byId(ASR_PROTOCOLS, 'auto').badge, undefined);
  assert.equal(byId(ASR_PROTOCOLS, 'openai-realtime').badge, undefined);
  assert.ok(isExperimentalAsrProtocol('volcengine-realtime'));
  assert.ok(isExperimentalAsrProtocol('xfyun-realtime'));
  assert.ok(!isExperimentalAsrProtocol('dashscope-realtime'));
  assert.equal(
    asrProtocolOptionLabel('dashscope-realtime'),
    '阿里云百炼实时（Qwen3-ASR Realtime）（推荐）',
  );
  assert.equal(asrProtocolOptionLabel('xfyun-realtime'), '讯飞实时（RTASR）（实验性）');
  assert.equal(asrProtocolOptionLabel('auto'), '自动识别（按地址判断）');

  const asrProviders = providerOptions('asr');
  assert.equal(byId(asrProviders, 'aliyun-asr').badge, '推荐');
  assert.equal(byId(asrProviders, 'volcengine-asr').badge, '实验性');
  assert.equal(byId(asrProviders, 'xfyun-asr').badge, '实验性');
  assert.equal(byId(asrProviders, 'local-whisper').badge, undefined);

  const combobox = fs.readFileSync(path.join(root, 'src', 'renderer', 'combobox.js'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const styleCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  assert.ok(combobox.includes('cb-badge'));
  assert.ok(styleCss.includes('.cb-badge'));
  assert.ok(styleCss.includes('.asr-protocol-banner.ok.exp'));
  assert.ok(appJs.includes('asrProtocolOptionLabel'));
  assert.ok(appJs.includes('isExperimentalAsrProtocol'));
  assert.ok(appJs.includes('badge: item.badge'));
  assert.ok(appJs.includes('syncAsrProtocolOptions'));
  assert.ok(indexHtml.includes('阿里云百炼实时（Qwen3-ASR Realtime）（推荐）'));
  assert.ok(indexHtml.includes('火山豆包实时（双向流式）（实验性）'));
  assert.ok(indexHtml.includes('讯飞实时（RTASR）（实验性）'));
});

await check('realtime ASR setup validation and service errors catch common mismatches', () => {
  const whisperUrlRes = validateRealtimeAsrSetup({
    protocol: 'dashscope-realtime',
    url: 'http://127.0.0.1:8080/inference',
    model: 'large-v3-turbo',
  });
  assert.equal(whisperUrlRes.ok, false);
  assert.equal(whisperUrlRes.code, 'whisper-url-mismatch');

  const missingKeyRes = validateRealtimeAsrSetup({
    protocol: 'dashscope-realtime',
    url: 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-asr-flash-realtime',
    apiKey: '',
  });
  assert.equal(missingKeyRes.ok, false);
  assert.equal(missingKeyRes.code, 'missing-api-key');

  const whisperModelRes = validateRealtimeAsrSetup({
    protocol: 'dashscope-realtime',
    url: 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    model: 'large-v3-turbo',
    apiKey: 'sk-test',
  });
  assert.equal(whisperModelRes.ok, false);
  assert.equal(whisperModelRes.code, 'whisper-model-mismatch');

  const validRes = validateRealtimeAsrSetup({
    protocol: 'dashscope-realtime',
    url: 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    model: 'qwen3-asr-flash-realtime',
    apiKey: 'sk-test',
  });
  assert.equal(validRes.ok, true);
  assert.ok(validRes.wsUrl.startsWith('wss://ws-demo.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime'));

  const setupErr = new Error(missingKeyRes.error);
  setupErr.hint = missingKeyRes.hint;
  const friendlySetup = describeServiceError('asr', setupErr, { url: 'https://dashscope.aliyuncs.com' });
  assert.equal(friendlySetup.message, missingKeyRes.error);
  assert.equal(friendlySetup.hint, missingKeyRes.hint);

  const wsErr = describeServiceError('asr', new Error('ASR Realtime WebSocket 连接失败'), {
    url: 'wss://dashscope.aliyuncs.com',
  });
  assert.match(wsErr.hint, /qwen3-asr-flash-realtime/);
});

await check('segment merger handles three exits and isolates session/source/epoch contexts', async () => {
  assert.equal(joinTranscriptFragments('请说说', 'Redis持久化'), '请说说Redis持久化');
  assert.equal(joinTranscriptFragments('Explain React', 'hooks please'), 'Explain React hooks please');

  const flushes = [];
  const drops = [];
  const merger = createSegmentMerger({
    enabled: true,
    windowMs: 60,
    immediateChars: 6,
    onFlush: (entry) => flushes.push(entry),
    onDrop: (entry, reason) => drops.push({ entry, reason }),
  });

  // Exit 1: >= 6 compact chars flushes synchronously with 0ms delay
  const longRes = merger.push({
    sessionId: 1,
    source: 'loopback',
    text: 'Redis持久化原理？',
    utteranceId: 10,
    capturedAt: 1000,
    clearRevision: 0,
    interviewerEpoch: 0,
    now: 1000,
  });
  assert.equal(longRes.action, 'flushed');
  assert.equal(longRes.flushReason, 'immediate-long');
  assert.equal(longRes.entry.mergedCount, 1);

  // Exit 2: two short fragments within window merge and flush immediately
  const bufRes = merger.push({
    sessionId: 1,
    source: 'loopback',
    text: '那你说说',
    utteranceId: 11,
    capturedAt: 1100,
    clearRevision: 0,
    interviewerEpoch: 0,
    now: 1100,
  });
  assert.equal(bufRes.action, 'buffered');
  assert.equal(merger.hasPending(), true);

  // Isolation: source change drops/isolates rather than mixing fragments across channels
  assert.equal(isFillerTranscript('嗯，'), true);
  assert.equal(isFillerTranscript('好的。'), true);
  assert.equal(isFillerTranscript('可以吗'), false);
  const chanGate = evaluateVoiceChannelGate({
    source: 'microphone',
    requestedSource: 'mixed',
    activeSources: ['loopback', 'microphone'],
    interviewerSource: 'loopback',
    autoAnswer: true,
  });
  assert.equal(chanGate.allowed, false);
  assert.equal(chanGate.reason, 'non-interviewer-source');

  const mergedRes = merger.push({
    sessionId: 1,
    source: 'loopback',
    text: '缓存穿透？',
    utteranceId: 12,
    capturedAt: 1130,
    clearRevision: 0,
    interviewerEpoch: 0,
    now: 1130,
  });
  assert.equal(mergedRes.action, 'flushed');
  assert.equal(mergedRes.flushReason, 'merged');
  assert.equal(mergedRes.entry.text, '那你说说缓存穿透？');
  assert.deepEqual(mergedRes.entry.utteranceIds, [11, 12]);
  assert.equal(mergedRes.entry.mergedCount, 2);

  // Context isolation: switching epoch/session drops stale buffered fragment
  merger.push({
    sessionId: 1,
    source: 'loopback',
    text: '请问',
    utteranceId: 13,
    capturedAt: 1200,
    clearRevision: 0,
    interviewerEpoch: 0,
    now: 1200,
  });
  const afterSwitch = merger.push({
    sessionId: 1,
    source: 'loopback',
    text: '讲讲GC',
    utteranceId: 14,
    capturedAt: 1220,
    clearRevision: 0,
    interviewerEpoch: 1,
    now: 1220,
  });
  assert.equal(drops.length, 1);
  assert.equal(drops[0].reason, 'context-changed');
  assert.equal(afterSwitch.action, 'buffered');

  // Exit 3: timeout flushes remaining single short fragment cleanly
  await new Promise((resolve) => setTimeout(resolve, 95));
  assert.equal(flushes.length, 1);
  assert.equal(flushes[0].flushReason, 'timeout');
  assert.equal(flushes[0].text, '讲讲GC');

  merger.clear('test-end');
});

await check('question deduplicator enforces 30s Ratcliff/Obershelp window and protects follow-ups', () => {
  assert.equal(normalizeQuestionText('什么是 Redis 穿透？'), '什么是redis穿透');
  assert.ok(sequenceSimilarity('请讲讲redis持久化机制', '讲讲redis持久化机制') >= 0.85);

  const dedup = createQuestionDeduplicator({
    enabled: true,
    windowMs: 30_000,
    ratioThreshold: 0.85,
  });

  const t0 = 100_000;
  assert.equal(dedup.evaluate('请讲讲 Redis 持久化机制有哪些？', { now: t0 }).duplicate, false);
  dedup.record('请讲讲 Redis 持久化机制有哪些？', { source: 'loopback', now: t0 });

  // Cross-channel near-duplicate within 30s
  const nearDup = dedup.evaluate('讲讲Redis持久化机制有哪些', { now: t0 + 4000 });
  assert.equal(nearDup.duplicate, true);
  assert.equal(nearDup.reason, 'duplicate-question');

  // Guarded containment: long follow-up with extra constraint is NOT falsely swallowed
  const followUp = dedup.evaluate('请讲讲 Redis 持久化机制有哪些以及它们在高并发场景下的优缺点', {
    now: t0 + 6000,
  });
  assert.equal(followUp.duplicate, false);

  // Expiry after 30s allows re-asking
  assert.equal(dedup.evaluate('请讲讲 Redis 持久化机制有哪些？', { now: t0 + 30_001 }).duplicate, false);

  // Reset clears last question immediately
  assert.equal(dedup.evaluate('请讲讲 Redis 持久化机制有哪些？', { now: t0 + 5000 }).duplicate, true);
  dedup.reset();
  assert.equal(dedup.evaluate('请讲讲 Redis 持久化机制有哪些？', { now: t0 + 5100 }).duplicate, false);
});

await check('P2.1 merge and dedup settings, IPC channels and gate-before-merge stay wired', () => {
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadMain = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');

  assert.equal(DEFAULT_CONFIG.llm.dedupEnabled, true);
  assert.equal(DEFAULT_CONFIG.llm.dedupWindowMs, 30000);
  assert.equal(DEFAULT_CONFIG.llm.dedupSimilarity, 0.85);
  assert.equal(DEFAULT_CONFIG.asr.mergeShortSegments, true);
  assert.equal(DEFAULT_CONFIG.asr.mergeWindowMs, 800);
  assert.equal(DEFAULT_CONFIG.asr.mergeImmediateChars, 6);

  assert.ok(indexHtml.includes('id="llmDedup"'));
  assert.ok(indexHtml.includes('id="asrMergeShort"'));
  assert.ok(preloadMain.includes("subscribe('asr:merged')"));
  assert.ok(appJs.includes('onTranscriptMerged'));
  assert.ok(appJs.includes("$('llmDedup')"));
  assert.ok(appJs.includes("$('asrMergeShort')"));
  assert.ok(mainIndex.includes('evaluateVoiceChannelGate'));
  assert.ok(mainIndex.includes('isFillerTranscript'));
  assert.ok(mainIndex.includes('createSegmentMerger'));
  assert.ok(mainIndex.includes('createQuestionDeduplicator'));
  assert.ok(mainIndex.includes("broadcast('asr:merged'"));
});

await check('latency metrics observer tracks VAD/ASR/merge/TTFT/total and discards accurately', () => {
  const norm = normalizeStageTiming({
    vadMs: 1850,
    queueWaitMs: 12,
    asrFirstPartialMs: 190,
    asrMs: 260,
    mergeWaitMs: 120,
    mergedCount: 2,
    llmTtftMs: 310,
    llmTotalMs: 1120,
    totalMs: 1512,
  });
  assert.equal(norm.mergedCount, 2);
  const summary = formatStageTimingSummary(norm, { includeVad: true });
  assert.match(summary, /VAD 音长 1\.9s/);
  assert.match(summary, /ASR 首包 190ms/);
  assert.match(summary, /合并 120ms/);
  assert.match(summary, /首字 310ms/);
  assert.match(summary, /回答 1\.1s/);

  const observer = createPipelineObserver({ maxSamples: 10 });
  observer.recordAsrFinal({ timing: { vadMs: 1200, queueWaitMs: 10, asrFirstPartialMs: 100, asrMs: 200 } });
  observer.recordMerge({ mergedCount: 2, mergeWaitMs: 80 });
  observer.recordDiscard('queue-overflow');
  observer.recordFiltered('duplicate-question');
  observer.recordLlm({
    source: 'voice',
    timing: { llmTtftMs: 250, llmTotalMs: 900, totalMs: 1180 },
    ok: true,
  });
  observer.recordLlm({ aborted: true });
  observer.recordLlm({ ok: false });

  const snap = observer.snapshot();
  assert.equal(snap.counts.transcribed, 1);
  assert.equal(snap.counts.merged, 1);
  assert.equal(snap.counts.answered, 1);
  assert.equal(snap.counts.llmAborted, 1);
  assert.equal(snap.counts.llmErrors, 1);
  assert.equal(snap.counts.discardsTotal, 1);
  assert.equal(snap.counts.filteredTotal, 1);
  assert.equal(snap.counts.discardByReason['queue-overflow'], 1);
  assert.equal(snap.counts.filterByReason['duplicate-question'], 1);
  assert.equal(snap.averages.asrMs, 200);
  assert.equal(snap.averages.llmTtftMs, 250);

  observer.reset();
  assert.equal(observer.snapshot().counts.transcribed, 0);
  assert.equal(observer.snapshot().latest, null);
});

await check('history session archiving aggregates stage timings and formats session markdown', () => {
  const e1 = createHistoryEntry({
    id: 'h-1',
    at: '2026-12-04T00:10:00.000Z',
    source: 'voice',
    status: 'ok',
    question: '什么是 Redis 持久化？',
    answer: 'RDB 与 AOF。',
    sessionId: 'sess-alpha',
    sessionTitle: '12-04 字节二面',
    timing: { asrMs: 200, llmTtftMs: 300, llmTotalMs: 1000, totalMs: 1200 },
  });
  const e2 = createHistoryEntry({
    id: 'h-2',
    at: '2026-12-04T00:12:00.000Z',
    source: 'screenshot',
    status: 'ok',
    question: '手写 LRU',
    answer: '双向链表 + 哈希表',
    sessionId: 'sess-alpha',
    sessionTitle: '12-04 字节二面',
    timing: { ocrMs: 180, llmTtftMs: 500, llmTotalMs: 1400, totalMs: 1580 },
  });
  const e3 = createHistoryEntry({
    id: 'h-3',
    at: '2026-12-04T00:20:00.000Z',
    source: 'manual',
    status: 'ok',
    question: '介绍微前端',
    answer: '模块联邦',
    sessionId: 'sess-beta',
    sessionTitle: '12-04 阿里一面',
  });

  const filtered = filterHistoryEntries([e1, e2, e3], { sessionId: 'sess-alpha' });
  assert.equal(filtered.length, 2);
  const sessions = summarizeHistorySessions([e1, e2, e3], [
    {
      id: 'sess-alpha',
      title: '12-04 字节二面',
      startedAt: '2026-12-04T00:09:00.000Z',
      endedAt: '2026-12-04T00:15:00.000Z',
      observer: { transcribed: 5, merged: 1, answered: 2, discardsTotal: 1, filteredTotal: 2 },
    },
    { id: 'sess-empty', title: '未落盘空场次', startedAt: '2026-12-04T00:00:00.000Z' },
  ]);
  assert.equal(sessions.length, 2);
  assert.equal(sessions[0].id, 'sess-beta');
  assert.equal(sessions[1].id, 'sess-alpha');
  assert.equal(sessions[1].averages.llmTtftMs, 400);
  assert.equal(sessions[1].averages.asrMs, 200);
  assert.equal(sessions[1].averages.ocrMs, 180);

  const md = serializeHistoryMarkdown(filtered, { session: sessions[1] });
  assert.ok(md.includes('12-04 字节二面'));
  assert.ok(md.includes('平均阶段耗时：'));
  assert.ok(md.includes('管线统计：'));
  assert.ok(md.includes('*阶段耗时：'));
});

await check('P2.2 session archiving, TTFT, firstPartial and observer IPC stay wired', () => {
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadMain = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const mainLlm = fs.readFileSync(path.join(root, 'src', 'main', 'llm.mjs'), 'utf8');
  const realtimeAsr = fs.readFileSync(path.join(root, 'src', 'main', 'realtime-asr.mjs'), 'utf8');

  assert.ok(indexHtml.includes('id="historySessionFilter"'));
  assert.ok(indexHtml.includes('id="btnNewSession"'));
  assert.ok(indexHtml.includes('id="historyObserverCard"'));
  assert.ok(indexHtml.includes('id="historyMetrics"'));
  assert.ok(preloadMain.includes("'session:new'"));
  assert.ok(preloadMain.includes("'session:switch'"));
  assert.ok(preloadMain.includes("'telemetry:get'"));
  assert.ok(appJs.includes('renderHistoryObserver'));
  assert.ok(appJs.includes('newInterviewSession'));
  assert.ok(mainIndex.includes('createPipelineObserver'));
  assert.ok(mainIndex.includes('appendSessionHistory'));
  assert.ok(mainLlm.includes('onMetrics'));
  assert.ok(realtimeAsr.includes('firstPartialMs'));
});

await check('P2.3 QA bank parses JSON/MD, deduplicates merge and scopes by positionId', () => {
  const mdItems = parseQaMarkdown(
    '# 高频八股\n\n## Redis 持久化有哪些方式？\n主要有 RDB 快照和 AOF 日志，生产常用混合持久化。\n\n---\nQ: MySQL 事务隔离级别有哪些？\nA: 读未提交、读已提交、可重复读、串行化。\n',
    { positionId: 'backend', sourceName: 'backend.md' },
  );
  assert.equal(mdItems.length, 2);
  assert.equal(mdItems[0].positionId, 'backend');
  assert.match(mdItems[0].answer, /RDB 快照/);
  assert.equal(mdItems[1].question, 'MySQL 事务隔离级别有哪些？');

  const jsonItems = parseQaImport(
    JSON.stringify({
      items: [
        { q: '什么是虚拟 DOM？', a: '用 JS 对象描述真实 DOM 树。', position_id: 'frontend' },
        { question: '自我介绍一下', answer: '三年后端开发经验。' },
      ],
    }),
  );
  assert.equal(jsonItems.length, 2);

  const merged = mergeQaItems(mdItems, [
    { question: 'Redis 持久化有哪些方式？', answer: '更新后的 RDB+AOF 说明。', positionId: 'backend' },
    ...jsonItems,
  ]);
  assert.equal(merged.updated, 1);
  assert.equal(merged.added, 2);
  assert.equal(merged.items.length, 4);

  const exactHit = matchQaBank('Redis持久化有哪些方式', merged.items, {
    positionId: 'backend',
    minSimilarity: 0.72,
  });
  assert.equal(exactHit.hit, true);
  assert.match(exactHit.item.answer, /更新后的/);

  const wrongPosition = matchQaBank('Redis 持久化有哪些方式？', merged.items, {
    positionId: 'frontend',
    minSimilarity: 0.72,
  });
  assert.equal(wrongPosition.hit, false);

  const genericHit = matchQaBank('请自我介绍一下', merged.items, {
    positionId: 'frontend',
    minSimilarity: 0.72,
  });
  assert.equal(genericHit.hit, true);
  assert.equal(genericHit.item.answer, '三年后端开发经验。');

  const noPresetMatchesAll = matchQaBank('什么是虚拟 DOM？', merged.items, {
    positionId: '',
    minSimilarity: 0.72,
  });
  assert.equal(noPresetMatchesAll.hit, true);
});

await check('P2.3 offline local RAG tokenizes CJK+ASCII, chunks headings and ranks citations', () => {
  const tokens = tokenizeText('请问 Redis 的 RDB 持久化与缓存穿透怎么处理？');
  assert.ok(tokens.includes('redis'));
  assert.ok(tokens.includes('rdb'));
  assert.ok(tokens.includes('持久'));
  assert.ok(tokens.includes('穿透'));

  const chunks = chunkDocumentText({
    id: 'doc-backend',
    title: '个人简历与系统设计',
    category: 'resume',
    content: [
      '# 项目一：秒杀系统',
      '## 缓存高可用',
      '使用布隆过滤器拦截不存在的商品 ID，并对热点 Key 设置逻辑过期与互斥锁防止缓存击穿。',
      '## 消息削峰',
      '订单服务通过 Kafka acks=all 与幂等生产者保证高峰期消息不丢不重。',
    ].join('\n'),
  });
  assert.equal(chunks.length, 2);
  assert.match(chunks[0].chunkTitle, /缓存高可用/);

  const index = buildRagIndex([
    {
      id: 'doc-cache',
      title: '后端八股笔记',
      category: 'notes',
      positionId: 'backend',
      content:
        '## Redis 持久化机制\nRDB 是内存快照，恢复快；AOF 记录写命令日志，支持每秒刷盘；混合持久化结合两者优点。\n\n## MySQL 索引\nInnoDB 主键采用 B+ 树聚集索引。',
    },
    {
      id: 'doc-resume',
      title: '个人简历',
      category: 'resume',
      positionId: '',
      content: '## 秒杀架构\nRedis 预减库存配合 Lua 脚本保证原子性。',
    },
  ]);

  const queryRes = queryRagIndex(index, 'Redis 持久化 RDB 和 AOF 有什么区别', {
    positionId: 'backend',
    topK: 3,
    minScore: 0.15,
    maxChars: 800,
  });
  assert.ok(queryRes.hits.length >= 1);
  assert.equal(queryRes.hits[0].docId, 'doc-cache');
  assert.match(queryRes.hits[0].chunkTitle, /Redis 持久化/);
  assert.ok(queryRes.contextText.includes('【离线简历与面经参考片段'));
  assert.ok(queryRes.contextText.length <= 820);

  const budgetText = formatRagContextBlock(queryRes.hits, { maxChars: 300 });
  assert.ok(budgetText.length <= 360);
});

await check('P2.3 knowledge config, ragMs metrics, history citations and IPC/UI stay wired', () => {
  assert.equal(DEFAULT_CONFIG.knowledge.enabled, true);
  assert.equal(DEFAULT_CONFIG.knowledge.qaEnabled, true);
  assert.equal(DEFAULT_CONFIG.knowledge.qaDirectHit, true);
  assert.equal(DEFAULT_CONFIG.knowledge.qaMinSimilarity, 0.72);
  assert.equal(DEFAULT_CONFIG.knowledge.ragEnabled, true);
  assert.equal(DEFAULT_CONFIG.knowledge.ragTopK, 3);
  assert.equal(DEFAULT_CONFIG.knowledge.ragMaxChars, 1400);

  const timing = normalizeStageTiming({ ragMs: 4, llmTtftMs: 120, llmTotalMs: 500, totalMs: 504 });
  assert.equal(timing.ragMs, 4);
  assert.match(formatStageTimingSummary(timing), /知识库 4ms/);

  const observer = createPipelineObserver();
  observer.recordLlm({ source: 'manual', timing, ok: true, knowledgeMode: 'qa-direct', ragCount: 0 });
  observer.recordLlm({ source: 'voice', timing, ok: true, knowledgeMode: 'rag-llm', ragCount: 2 });
  assert.equal(observer.snapshot().counts.qaDirectHits, 1);
  assert.equal(observer.snapshot().counts.ragHits, 1);

  const hist = createHistoryEntry({
    source: 'voice',
    status: 'ok',
    question: '讲讲 Redis 持久化',
    answer: 'RDB 与 AOF。',
    knowledgeMode: 'rag-llm',
    ragSources: [{ docTitle: '面经笔记', chunkTitle: 'Redis', score: 0.88, snippet: 'RDB 快照' }],
    timing,
  });
  assert.equal(summarizeHistoryEntry(hist).ragSourceCount, 1);
  const md = serializeHistoryMarkdown([hist]);
  assert.ok(md.includes('本地RAG(1)'));
  assert.ok(md.includes('《面经笔记》 · Redis'));

  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadMain = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');

  assert.ok(!indexHtml.includes('data-tab-target="knowledge"'), '不应再有 RAG 策略页签');
  assert.ok(indexHtml.includes('data-bank-row-toggle="qa"'), '题库策略应在题库页的行内面板里');
  assert.ok(indexHtml.includes('id="answerKnowledgeBar"'));
  assert.ok(indexHtml.includes('id="btnForceLlmReask"'));
  assert.ok(indexHtml.includes('id="btnAddQaItem"'));
  assert.ok(indexHtml.includes('id="btnAddRagDoc"'));
  assert.ok(indexHtml.includes('id="historyCitations"'));
  assert.ok(preloadMain.includes("'knowledge:get'"));
  assert.ok(preloadMain.includes("'llm:reask-force-llm'"));
  assert.ok(appJs.includes('loadKnowledgePanel'));
  assert.ok(appJs.includes('renderAnswerKnowledgeMeta'));
  assert.ok(mainIndex.includes('lookupAnswerKnowledge'));
  assert.ok(mainIndex.includes("'knowledge:rag-query'"));
  assert.ok(mainIndex.includes("'knowledge:rag-reindex'"));
  assert.ok(mainIndex.includes("'knowledge:embedding-test'"));
  assert.ok(preloadMain.includes("'knowledge:embedding-test'"));
  assert.ok(indexHtml.includes('id="knowledgeEmbeddingModel"'));
  assert.ok(indexHtml.includes('id="btnTestEmbedding"'));
  assert.ok(appJs.includes('reindexRag'));
});

await check('P2.3+ native docx parser extracts outline headings, visual headers, tables and QA prefixes', () => {
  const docxBuf = buildMinimalZipBuffer([
    {
      name: 'word/document.xml',
      data:
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
        '<w:p><w:pPr><w:outlineLvl w:val="0"/></w:pPr><w:r><w:t>模块一</w:t></w:r></w:p>' +
        '<w:p><w:pPr><w:outlineLvl w:val="2"/></w:pPr><w:r><w:t>Q01｜为什么拆分 A2A 与 FastMCP？如何隔离？</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>A2A &amp; FastMCP 分别负责横向和纵向解耦。</w:t></w:r></w:p>' +
        '<w:p><w:r><w:t>▍专业技能</w:t></w:r></w:p>' +
        '<w:tbl><w:tr><w:tc><w:p><w:r><w:t>技术栈</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>Milvus &amp; ES</w:t></w:r></w:p></w:tc></w:tr></w:tbl>' +
        '</w:body></w:document>',
    },
  ]);

  const md = parseDocxBufferToMarkdown(docxBuf);
  assert.ok(md.includes('# 模块一'));
  assert.ok(md.includes('### Q01｜为什么拆分 A2A 与 FastMCP？如何隔离？'));
  assert.ok(md.includes('A2A & FastMCP 分别负责横向和纵向解耦。'));
  assert.ok(md.includes('## 专业技能'));
  assert.ok(md.includes('- 技术栈 | Milvus & ES'));

  const qa = parseQaMarkdown(md, { sourceName: 'sample.docx' });
  assert.equal(qa.length, 2);
  assert.equal(qa[0].question, '为什么拆分 A2A 与 FastMCP？如何隔离？');
  assert.ok(qa[0].aliases.includes('为什么拆分 A2A 与 FastMCP'));
  assert.equal(qa[1].question, '专业技能');

  assert.throws(() => parseDocxBufferToMarkdown(Buffer.from('not-a-zip')), /DOCX/);
});

await check('P2.3+ hybrid RAG fuses BM25 and dense vector cosine via RRF cleanly', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);

  const index = buildRagIndex([
    {
      id: 'doc-guard',
      title: '风控手册',
      content: '## 高风险写操作防护\n退款金额与库存扣减必须由确定性规则引擎执行并带幂等键审计留痕。',
    },
    {
      id: 'doc-dpo',
      title: '微调笔记',
      content: '## DPO 损失函数\n通过偏好对的隐式奖励差优化策略模型生成质量。',
    },
  ]);

  const guardHash = index.entries[0].chunkHash;
  const dpoHash = index.entries[1].chunkHash;
  assert.equal(guardHash, chunkContentHash(index.entries[0]));

  const vectorMap = new Map([
    [guardHash, [0.95, 0.31]],
    [dpoHash, [0.1, 0.99]],
  ]);
  const queryVector = [0.96, 0.28];

  // Zero lexical overlap paraphrase ("乱扣钱/瞎编"): pure BM25 returns nothing, Hybrid catches via dense vector!
  const lexicalOnly = queryRagIndex(index, '瞎编乱扣钱', {
    ragMode: 'lexical',
    minScore: 0.15,
  });
  assert.equal(lexicalOnly.hits.length, 0);

  const hybridRes = queryRagIndex(index, 'AI 生成瞎编造成资金损失怎么兜底', {
    ragMode: 'hybrid',
    queryVector,
    vectorMap,
    topK: 2,
    minScore: 0.15,
  });
  assert.equal(hybridRes.ragChannel, 'hybrid');
  assert.ok(hybridRes.hits.length >= 1);
  assert.equal(hybridRes.hits[0].docId, 'doc-guard');
  assert.ok(hybridRes.hits[0].vecScore > 0.9);
});

await check('answer-modes normalization & recall fallback formatting', async () => {
  const {
    ANSWER_MODES,
    DEFAULT_ANSWER_MODE,
    formatRecallFallbackMarkdown,
    normalizeAnswerMode,
  } = await import('../src/shared/answer-modes.mjs');

  assert.equal(DEFAULT_ANSWER_MODE, 'rag-llm');
  assert.equal(normalizeAnswerMode('PROFILE-LLM'), 'profile-llm');
  assert.equal(normalizeAnswerMode('local-recall'), 'local-recall');
  assert.equal(normalizeAnswerMode('unknown-mode'), 'rag-llm');
  assert.equal(ANSWER_MODES['profile-llm'].usesKnowledgeRecall, false);
  assert.equal(ANSWER_MODES['local-recall'].usesLlmPolish, false);
  assert.equal(ANSWER_MODES['rag-llm'].fallbackToRecallOnLlmError, true);

  const longBody = `完整原文段落：${'Redis 集群主从切换与哨兵选举过程，'.repeat(12)}末尾关键细节。`;
  const md = formatRecallFallbackMarkdown(
    [
      {
        docTitle: '缓存高可用筆記',
        chunkTitle: '哨兵机制',
        retrievalChannel: 'hybrid',
        score: 0.87,
        snippet: longBody.slice(0, 120),
        text: longBody,
      },
    ],
    { question: '什么是哨兵', score: 0.68 },
    { qaHintAnswer: '题库参考要点：监控+通知+自动故障转移', prefixNotice: '回退提示头' },
  );
  assert.ok(md.startsWith('回退提示头'));
  assert.ok(md.includes('高频题库参考（相似度 68%）：什么是哨兵'));
  assert.ok(md.includes('末尾关键细节'));
  assert.ok(md.includes('· 混合'));
});

await check('answer-pipeline decouples profile-llm, local-recall, and rag-llm strategies', async () => {
  const { createAnswerPipeline } = await import('../src/main/answer-pipeline.mjs');

  let lookupCalls = 0;
  let llmCalls = 0;
  let directCalls = 0;
  const fullChunk = '分段完整原文：使用 Kafka acks=all 与 min.insync.replicas=2 并配合消费端幂等表防重。';
  const pipeline = createAnswerPipeline({
    getConfig: () => ({
      candidate: { activePresetId: 'backend' },
      knowledge: { enabled: true, ragEnabled: true },
      llm: { answerMode: 'rag-llm' },
    }),
    getConversationPrior: () => ['问：上一题'],
    lookupKnowledge: async (question, opts) => {
      lookupCalls += 1;
      if (question.includes('empty')) {
        return {
          knowledgeMode: '',
          ragChannel: 'lexical',
          ragFallbackReason: '',
          qaMatch: null,
          qaHintAnswer: '',
          ragHits: [],
          ragContext: '',
          ragMs: 4,
        };
      }
      return {
        knowledgeMode: opts.allowQaDirect ? 'qa-hint-llm' : 'rag-llm',
        ragChannel: 'hybrid',
        ragFallbackReason: '',
        qaMatch: { question: 'Kafka 防丢', score: 0.65 },
        qaHintAnswer: '题库摘要提示',
        ragHits: [
          {
            docId: 'd1',
            docTitle: 'MQ Notes',
            chunkTitle: '可靠性',
            retrievalChannel: 'hybrid',
            score: 0.91,
            snippet: fullChunk.slice(0, 20),
            text: fullChunk,
          },
        ],
        ragContext: `<local_knowledge_rag>${fullChunk}</local_knowledge_rag>`,
        ragMs: 12,
      };
    },
    buildMessages: (question, _prior, { ragContext }) => [
      { role: 'system', content: ragContext ? `WITH_RAG:${ragContext}` : 'PROFILE_ONLY' },
      { role: 'user', content: question },
    ],
    buildScreenshotMessages: (prepared, _prior, { ragContext }) => [
      { role: 'user', content: `${prepared.ocrText}|${ragContext || 'NO_RAG'}` },
    ],
    emitDirectAnswer: (payload) => {
      directCalls += 1;
      return { ok: true, direct: true, ...payload };
    },
    runLlmCompletion: (payload) => {
      llmCalls += 1;
      return { ok: true, llm: true, ...payload };
    },
  });

  // 1) Mode 1: profile-llm skips lookupKnowledge completely
  const r1 = await pipeline.answerText('解释一下 Raft', { answerMode: 'profile-llm' });
  assert.equal(lookupCalls, 0);
  assert.equal(llmCalls, 1);
  assert.equal(r1.meta.answerMode, 'profile-llm');
  assert.equal(r1.meta.knowledgeMode, 'profile-only');
  assert.equal(r1.messages[0].content, 'PROFILE_ONLY');

  // 2) Mode 2: local-recall outputs full text without calling runLlmCompletion
  const r2 = await pipeline.answerText('Kafka 不丢失怎么做', { answerMode: 'local-recall' });
  assert.equal(lookupCalls, 1);
  assert.equal(llmCalls, 1);
  assert.equal(directCalls, 1);
  assert.equal(r2.meta.knowledgeMode, 'local-recall');
  assert.ok(r2.answer.includes('min.insync.replicas=2'));
  assert.ok(r2.answer.includes('题库摘要提示'));

  const r2Empty = await pipeline.answerText('empty query', { answerMode: 'local-recall' });
  assert.equal(r2Empty.meta.knowledgeMode, 'local-empty');
  assert.equal(llmCalls, 1);

  // 3) Mode 3: rag-llm injects full text + qaHintAnswer for preview/fallback and invokes LLM
  const r3 = await pipeline.answerText('Kafka 防丢方案', { answerMode: 'rag-llm' });
  assert.equal(llmCalls, 2);
  assert.equal(r3.meta.answerMode, 'rag-llm');
  assert.equal(r3.meta.qaHintAnswer, '题库摘要提示');
  assert.equal(r3.meta.ragSources[0].text, fullChunk);
  assert.ok(r3.messages[0].content.startsWith('WITH_RAG:'));

  // 4) Screenshot strategies also honor decoupled modes
  const rs1 = await pipeline.answerScreenshot({
    prepared: { mode: 'ocr', ocrText: '手写 LRU 缓存' },
    question: '[截图题] 手写 LRU 缓存',
    meta: { answerMode: 'profile-llm' },
  });
  assert.equal(rs1.messages[0].content, '手写 LRU 缓存|NO_RAG');

  const rs2 = await pipeline.answerScreenshot({
    prepared: { mode: 'ocr', ocrText: 'Kafka 分区策略' },
    question: '[截图题] Kafka 分区策略',
    meta: { answerMode: 'local-recall' },
  });
  assert.equal(rs2.direct, true);
  assert.equal(rs2.meta.knowledgeMode, 'local-recall');

  const beforeVision = llmCalls;
  const localVision = await pipeline.answerScreenshot({
    prepared: { mode: 'vision', ocrText: 'Kafka 分区策略' },
    question: '[截图题] Kafka 分区策略',
    meta: { answerMode: 'local-recall' },
  });
  assert.equal(localVision.direct, true);
  assert.equal(llmCalls, beforeVision);
});

await check('history-core & renderer HTML expose answer modes and full recall preview box', () => {
  const entry = createHistoryEntry({
    question: 'test q',
    answer: 'test a',
    knowledgeMode: 'local-recall',
    ragSources: [
      {
        docId: 'd1',
        docTitle: 'Docs',
        chunkTitle: 'Sec',
        retrievalChannel: 'hybrid',
        score: 0.9,
        snippet: 'short',
        text: 'full chunk body here',
      },
    ],
  });
  assert.equal(entry.knowledgeMode, 'local-recall');
  assert.equal(entry.ragSources[0].retrievalChannel, 'hybrid');
  assert.equal(entry.ragSources[0].text, 'full chunk body here');

  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const ids = [...indexHtml.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  const duplicates = ids.filter((id, index) => ids.indexOf(id) !== index);
  assert.deepEqual(duplicates, []);
  assert.ok(indexHtml.includes('id="answerModeSelect"'));
  assert.ok(indexHtml.includes('id="llmAnswerMode"'));
  assert.ok(indexHtml.includes('id="recallStatusText"'));
  assert.ok(indexHtml.includes('id="btnToggleRecallBox"'));
  assert.ok(indexHtml.includes('id="btnRetryLlmPolish"'));
});

await check('post-review hardening: logger close safety and history load reset', () => {
  const loggerJs = fs.readFileSync(path.join(root, 'src', 'main', 'logger.mjs'), 'utf8');
  assert.ok(loggerJs.includes('closing.closed || closing.destroyed'));
  assert.ok(loggerJs.includes("closing.once('error', done)"));

  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const loadStart = appJs.indexOf('async function loadSelectedHistoryToMain()');
  const loadEnd = appJs.indexOf('async function clearHistoryFromUi()', loadStart);
  assert.ok(loadStart > 0 && loadEnd > loadStart);
  const loadFn = appJs.slice(loadStart, loadEnd);
  assert.ok(loadFn.includes('showRestoredAnswer(row, entry)'));
  const showRestoredAnswer = appJs.slice(appJs.indexOf('function showRestoredAnswer('), appJs.indexOf('function addRestoredTranscript('));
  assert.ok(showRestoredAnswer.includes('streaming = false;'));
  assert.ok(showRestoredAnswer.includes('activeAnswerId = 0;'));
});

await check('startup secret safety: index.mjs defers config/session init until app ready and config.mjs recovers stale cache', () => {
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  assert.ok(!mainIndex.includes('let activeInterviewSession = createFreshSessionDescriptor();'));
  assert.ok(mainIndex.includes('let activeInterviewSession = null;'));
  assert.ok(mainIndex.includes('getActiveInterviewSession();'));

  const mainConfig = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');
  assert.ok(mainConfig.includes('cachedBeforeAppReady'));
  assert.ok(mainConfig.includes('isAppReadyForSecrets'));
});

await check('QA capacity rejects additions without dropping old questions and allows existing updates', () => {
  const items = [
    { id: 'first', question: 'First question', answer: 'First answer' },
    { id: 'second', question: 'Second question', answer: 'Second answer' },
  ];
  assert.throws(() => mergeQaItems(items, [
    { question: 'First question', answer: 'Updated answer' },
    { question: 'New question', answer: 'New answer' },
  ], { maxItems: 2 }), /题库.*2/);
  const updated = mergeQaItems(items, [{ question: 'First question', answer: 'Updated answer' }], { maxItems: 2 });
  assert.deepEqual(updated.items.map(({ id, answer }) => [id, answer]), [
    ['first', 'Updated answer'], ['second', 'Second answer'],
  ]);
});

await check('recording core builds WAV headers, transcript records and retention plans', () => {
  assert.deepEqual(RECORDING_SOURCES, ['loopback', 'microphone']);
  assert.equal(sanitizeRecordingSource('loopback'), 'loopback');
  assert.equal(sanitizeRecordingSource('weird'), 'unknown');

  const base = sessionFileBase({
    sessionKey: 'sess-ab12cd34',
    startedAt: Date.UTC(2026, 11, 5, 2, 30, 0),
  });
  assert.match(base, /^sess-ab12cd34-\d{8}-\d{6}$/);
  assert.equal(recordingFileBase(`${base}-loopback.wav`), base);
  assert.equal(recordingFileBase(`${base}.jsonl`), base);
  assert.equal(recordingFileBase(`${base}.md`), base);
  assert.equal(recordingFileBase(`${base}-loopback.jsonl`), base);
  assert.equal(recordingFileBase(`${base}-microphone.md`), base);
  assert.equal(recordingFileSource(`${base}-loopback.wav`), 'loopback');
  assert.equal(recordingFileSource(`${base}-microphone.jsonl`), 'microphone');
  assert.equal(recordingFileSource(`${base}.md`), '');

  const header = wavHeader(16000, 32000);
  assert.equal(header.length, 44);
  assert.equal(header.toString('ascii', 0, 4), 'RIFF');
  assert.equal(header.toString('ascii', 8, 12), 'WAVE');
  assert.equal(header.readUInt32LE(4), 36 + 32000);
  assert.equal(header.readUInt32LE(24), 16000);
  assert.equal(header.readUInt32LE(28), 32000);
  assert.equal(header.readUInt16LE(22), 1);
  assert.equal(header.readUInt16LE(34), 16);
  assert.equal(header.readUInt32LE(40), 32000);
  assert.equal(wavDurationMs(32000, 16000), 1000);
  assert.equal(wavHeader(0, -5).readUInt32LE(40), 0);

  const record = transcriptRecord({
    at: Date.UTC(2026, 11, 5, 2, 30, 0),
    audioSessionId: 7,
    interviewSessionId: 'sess-ab12cd34',
    source: 'microphone',
    utteranceId: 3,
    text: '介绍一下你的 RAG 项目',
    durationMs: 1200,
    speechMs: 900,
    endReason: 'silence',
    asrMs: 250,
    question: true,
    answered: true,
    filtered: false,
    score: 0.8123456,
  });
  assert.equal(record.source, 'microphone');
  assert.equal(record.score, 0.812);
  assert.equal(record.answered, true);
  assert.match(record.at, /^2026-12-05T02:30:00/);
  const line = transcriptMarkdownLine(record);
  assert.ok(line.includes('[麦克风]'));
  assert.ok(line.includes('已作答'));
  assert.ok(
    transcriptMarkdownLine({ text: '闲聊', filtered: true, filterReason: 'chatter' }).includes(
      '已过滤(chatter)',
    ),
  );

  const now = Date.UTC(2026, 11, 5);
  const day = 86400000;
  const files = [
    { name: 'a-loopback.wav', base: 'a', mtimeMs: now - day },
    { name: 'a.jsonl', base: 'a', mtimeMs: now - day },
    { name: 'b-loopback.wav', base: 'b', mtimeMs: now - 2 * day },
    { name: 'c-loopback.wav', base: 'c', mtimeMs: now - 40 * day },
  ];
  const plan = planPrune({ files, keepSessions: 2, retentionDays: 30, now });
  assert.deepEqual(plan.kept, ['a', 'b']);
  assert.deepEqual(plan.remove, ['c-loopback.wav']);
  const byAge = planPrune({ files, keepSessions: 5, retentionDays: 30, now });
  assert.deepEqual(byAge.remove, ['c-loopback.wav']);
  const noAge = planPrune({ files, keepSessions: 5, retentionDays: 0, now });
  assert.deepEqual(noAge.remove, []);
});

await check('recording merged source naming and mixing', () => {
  assert.equal(MERGED_SOURCE, 'merged');
  assert.deepEqual(RECORDING_FILE_SOURCES, ['loopback', 'microphone', 'merged']);
  assert.equal(sanitizeRecordingFileSource('merged'), 'merged');
  assert.equal(sanitizeRecordingFileSource('loopback'), 'loopback');
  assert.equal(sanitizeRecordingFileSource('weird'), 'unknown');
  assert.equal(sanitizeRecordingSource('merged'), 'unknown');

  const base = 'sess-ab12cd34-20261205-103000';
  assert.equal(recordingFileBase(base + '-merged.wav'), base);
  assert.equal(recordingFileBase(base + '-merged.jsonl'), base);
  assert.equal(recordingFileSource(base + '-merged.wav'), 'merged');
  assert.equal(recordingFileSource(base + '-merged.md'), 'merged');

  const left = Buffer.alloc(8);
  for (let index = 0; index < 8; index += 2) left.writeInt16LE(1000 * (index / 2 + 1), index);
  const right = Buffer.alloc(4);
  right.writeInt16LE(500, 0);
  right.writeInt16LE(-500, 2);
  const mixed = mixPcm16(left, left.length, right, right.length);
  assert.equal(mixed.length, 8);
  assert.deepEqual([0, 2, 4, 6].map((offset) => mixed.readInt16LE(offset)), [1500, 1500, 3000, 4000]);

  const loud = Buffer.alloc(2);
  loud.writeInt16LE(32767, 0);
  assert.equal(mixPcm16(loud, 2, loud, 2).readInt16LE(0), 32767);
  const quiet = Buffer.alloc(2);
  quiet.writeInt16LE(-32768, 0);
  assert.equal(mixPcm16(quiet, 2, quiet, 2).readInt16LE(0), -32768);

  assert.equal(mixPcm16(Buffer.from([1, 2, 3, 4, 5, 6, 7]), 7, Buffer.alloc(0), 0).length, 6);
  assert.equal(mixPcm16(Buffer.alloc(0), 0, Buffer.alloc(0), 0).length, 0);

  const record = transcriptRecord({ at: Date.UTC(2026, 11, 5, 2, 30, 0), source: 'merged', text: '你好' });
  assert.equal(record.source, 'merged');
  assert.ok(transcriptMarkdownLine({ text: '你好', source: 'merged' }).includes('[系统声+麦克风]'));
});

await check('recording keep master switch gates every file', () => {
  const defaults = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const store = fs.readFileSync(path.join(root, 'src', 'main', 'recording.mjs'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');

  assert.ok(defaults.includes('keepEnabled: false'));
  assert.ok(store.includes('const keepEnabled = cfg.keepEnabled !== false;'));
  assert.ok(store.includes('loopback: keepEnabled && keep.loopback !== false'));
  assert.ok(store.includes('microphone: keepEnabled && keep.microphone !== false'));
  assert.ok(store.includes('merged: keepEnabled && keep.merged !== false'));
  assert.ok(home.includes('id="homeKeepEnabled"'));
  assert.ok(home.includes('keepOptions.hidden = !keepEnabled'));
  assert.ok(home.includes('keepEnabled: keepEnabledEl.checked'));
});

await check('ephemeral session leaves no files and no history', () => {
  const store = fs.readFileSync(path.join(root, 'src', 'main', 'recording.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');

  // 录音与转写：无痕覆盖开关
  assert.ok(store.includes('export function setRecordingEphemeral'));
  assert.ok(store.includes('if (!cfg.audio || ephemeralOverride) return false;'));
  assert.ok(store.includes('if (ephemeralOverride) return null;'));
  assert.ok(store.includes('? { loopback: false, microphone: false, merged: false }'));
  // 场次与历史
  assert.ok(main.includes('function isEphemeralSession()'));
  assert.ok(main.includes('if (isEphemeralSession()) return null;'));
  assert.ok(main.includes('if (session.ephemeral) {'));
  assert.ok(main.includes('setRecordingEphemeral(ephemeral);'));
  assert.ok(main.includes('function endEphemeralSession()'));
  assert.ok(main.includes("trustedHandle('session:end-ephemeral'"));
  // 截图不落盘
  assert.ok(main.includes('const ephemeralCapture = isEphemeralSession();'));
  assert.ok(main.includes('!ephemeralCapture && (config.capture.saveScreenshots !== false || !shouldAnalyzeRegion)'));
  assert.ok(main.includes('!ephemeralCapture && (config.capture.saveScreenshots !== false || !analyze)'));
  // 界面入口
  assert.ok(preload.includes("endEphemeralSession: () => ipcRenderer.invoke('session:end-ephemeral')"));
  assert.ok(home.includes('id="homeSessionMode"'));
  assert.ok(home.includes('data-home-action="start-temp"'));
  assert.ok(!home.includes('data-home-action="new-session"'));
  assert.ok(app.includes('endEphemeralSession?.()'));
  assert.ok(html.includes('id="ephemeralTag"'));
});

await check('continuing a session restores its context and replays it into the overlay', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');

  // 主进程：按场次从历史恢复上下文，并广播给悬浮窗
  assert.ok(main.includes("let conversationSessionId = '';"));
  assert.ok(main.includes('const MAX_RESTORED_ROUNDS = 20;'));
  assert.ok(main.includes('function readSessionQaEntries(sessionId, { max = MAX_RESTORED_ROUNDS } = {})'));
  assert.ok(main.includes('function restoreActiveSessionContext('));
  assert.ok(main.includes("broadcast('llm:restored'"));
  assert.ok(main.includes("trustedHandle('session:restore-context'"));
  assert.ok(main.includes('conversationSessionId = getActiveInterviewSession().id;'));
  assert.ok(main.includes('clearConversationState({ notify: false, silent: true })'));
  assert.ok(main.includes("broadcastConversationRestored(ephemeral ? 'ephemeral' : 'new', [])"));
  // 临时窗口是全新窗口：不载入任何场次历史
  assert.ok(main.includes("return { ok: false, ephemeral: true, error: '临时窗口不载入场次历史' };"));
  // 桥接
  assert.ok(preload.includes("restoreSessionContext: () => ipcRenderer.invoke('session:restore-context')"));
  assert.ok(preload.includes("onConversationRestored: subscribe('llm:restored')"));
  // 悬浮窗：回放历史问答 + 临时窗口顶部提示
  assert.ok(app.includes('function renderRestoredConversation('));
  assert.ok(app.includes('window.api.onConversationRestored?.('));
  assert.ok(
    app.includes('els.ephemeralNotice.hidden = !next.session?.ephemeral || Boolean(ephemeralNoticeDismissedFor);'),
  );
  assert.ok(app.includes("$('btnCloseEphemeralNotice')?.addEventListener('click'"));
  assert.ok(html.includes('id="btnCloseEphemeralNotice"'));
  assert.ok(app.includes("{ history: true, historyAt: entry.at || '' }"));
  assert.ok(html.includes('id="ephemeralNotice"'));
  // 主页：继续当前场次时恢复
  assert.ok(home.includes('ctx.api.restoreSessionContext?.()'));
});
await check('on-demand transcription chunks recordings and skips silence', () => {
  const sampleRate = 16000;
  const loud = Buffer.alloc(sampleRate * 2 * 2);
  for (let index = 0; index < loud.length; index += 2) loud.writeInt16LE(8000, index);
  const silent = Buffer.alloc(sampleRate * 2 * 2);
  const pcm = Buffer.concat([loud, silent]);

  assert.equal(pcm16Rms(silent, 0, silent.length), 0);
  assert.ok(pcm16Rms(loud, 0, loud.length) > 0.2);
  assert.equal(pcm16Rms(pcm, 0, 0), 0);

  const chunks = planTranscribeChunks({ pcm, sampleRate, chunkSeconds: 2 });
  assert.equal(chunks.length, 2);
  assert.deepEqual(
    chunks.map((chunk) => [chunk.index, chunk.offset, chunk.length, chunk.startMs, chunk.endMs, chunk.silent]),
    [
      [0, 0, 64000, 0, 2000, false],
      [1, 64000, 64000, 2000, 4000, true],
    ],
  );
  assert.equal(planTranscribeChunks({ pcm, sampleRate }).length, 1);
  assert.equal(TRANSCRIBE_CHUNK_SECONDS, 30);
  assert.deepEqual(planTranscribeChunks({ pcm: Buffer.alloc(0), sampleRate }), []);

  const startedAt = new Date(2026, 11, 5, 10, 30, 0).getTime();
  const base = sessionFileBase({ sessionKey: 'sess-ab12cd34', startedAt });
  assert.equal(sessionKeyFromBase(base), 'sess-ab12cd34');
  assert.equal(sessionStartedAt(base, 0), startedAt);
  assert.equal(sessionStartedAt('no-stamp', 42), 42);
  assert.equal(isSafeRecordingBase(base), true);
  assert.equal(isSafeRecordingBase('../evil'), false);
  assert.equal(isSafeRecordingBase(''), false);

  const record = transcriptRecord({
    at: startedAt,
    source: 'loopback',
    text: '介绍一下你的 RAG 项目',
    engine: 'whisper-http',
    model: 'large-v3-turbo',
    chunkIndex: 2,
    startMs: 62000,
    endMs: 90000,
  });
  assert.equal(record.chunkIndex, 2);
  assert.equal(record.startMs, 62000);
  assert.equal(record.endMs, 90000);
  assert.equal(record.engine, 'whisper-http');
  assert.equal(record.model, 'large-v3-turbo');
  const line = transcriptMarkdownLine(record);
  assert.ok(line.includes('01:02'));
  assert.ok(line.includes('01:30'));
  assert.ok(line.includes('[系统声]'));

  const header = transcriptMarkdownHeader({
    title: '测试场',
    base,
    startedAt,
    meta: { engineLabel: 'Whisper HTTP · large-v3-turbo', source: 'loopback', chunks: 2, skippedSilent: 1 },
  });
  assert.ok(header.includes('# 面试转写 · 测试场'));
  assert.ok(header.includes('- 转写模型：Whisper HTTP · large-v3-turbo'));
  assert.ok(header.includes('- 分段：2 段（跳过静音 1 段）'));
});

await check('recording and on-demand transcription stay wired end to end', () => {
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const store = fs.readFileSync(path.join(root, 'src', 'main', 'recording.mjs'), 'utf8');
  const transcriber = fs.readFileSync(path.join(root, 'src', 'main', 'recording-transcribe.mjs'), 'utf8');
  const asr = fs.readFileSync(path.join(root, 'src', 'main', 'asr.mjs'), 'utf8');
  const realtime = fs.readFileSync(path.join(root, 'src', 'main', 'realtime-asr.mjs'), 'utf8');
  const preloadMain = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const preloadAudio = fs.readFileSync(path.join(root, 'src', 'preload', 'audio.cjs'), 'utf8');
  const audio = fs.readFileSync(path.join(root, 'src', 'renderer', 'audio.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const defaults = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');

  assert.ok(fs.existsSync(path.join(root, 'src', 'main', 'recording.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'shared', 'recording-core.mjs')));
  assert.ok(fs.existsSync(path.join(root, 'src', 'main', 'recording-transcribe.mjs')));
  assert.ok(main.includes("import { recordingStore, setRecordingEphemeral } from './recording.mjs';"));
  assert.ok(main.includes("from './recording-transcribe.mjs';"));
  assert.ok(main.includes('recordingStore.startSession('));
  assert.ok(main.includes('recordingStore.stopSession('));
  assert.ok(main.includes('recordingStore.writeTranscript('));
  assert.ok(!main.includes('recordingStore.appendTranscript('));
  assert.ok(!store.includes('appendTranscript'));
  assert.ok(main.includes("trustedOn('audio:record'"));
  assert.ok(main.includes("trustedHandle('recording:status'"));
  assert.ok(main.includes("trustedHandle('recording:open-dir'"));
  assert.ok(main.includes("trustedHandle('recording:list'"));
  assert.ok(main.includes("trustedHandle('recording:transcribe'"));
  assert.ok(main.includes("trustedHandle('recording:cancel'"));
  assert.ok(main.includes("trustedHandle('recording:delete'"));
  assert.ok(main.includes("broadcast('recording:progress'"));
  assert.ok(main.includes("broadcast('recording:done'"));
  assert.ok(main.includes("broadcast('recording:error'"));
  assert.ok(main.includes('recording: { audio: getConfig().recording?.keepEnabled !== false }'));
  assert.ok(main.includes('recordingStore.repairAll()'));
  assert.ok(store.includes("from '../shared/recording-core.mjs'"));
  assert.ok(store.includes('function listSessions()'));
  assert.ok(store.includes('function writeTranscript('));
  assert.ok(store.includes('function deleteSession('));
  assert.ok(transcriber.includes('export function resolveTranscribeEngine('));
  assert.ok(transcriber.includes('export function describeTranscribeEngines('));
  assert.ok(transcriber.includes('export async function transcribeRecording('));
  assert.ok(transcriber.includes('export function readWavFile('));
  assert.ok(transcriber.includes('该配置档未包含语音识别设置'));
  assert.ok(transcriber.includes('records, meta, source'));
  assert.ok(store.includes('transcripts: []'));
  assert.ok(store.includes('sanitizeRecordingSource(source)'));
  assert.ok(transcriber.includes('validateRealtimeAsrSetup(asr)'));
  assert.ok(asr.includes('asrOverride'));
  assert.ok(realtime.includes('asrOverride'));
  assert.ok(preloadAudio.includes("ipcRenderer.send('audio:record'"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:status')"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:open-dir'"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:list')"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:transcribe'"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:cancel')"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:delete'"));
  assert.ok(preloadMain.includes("subscribe('recording:progress')"));
  assert.ok(preloadMain.includes("subscribe('recording:done')"));
  assert.ok(preloadMain.includes("subscribe('recording:error')"));
  assert.ok(audio.includes('bridge.record(pcm16'));
  assert.ok(audio.includes("config.recording?.audio === true"));
  assert.ok(!html.includes('id="recordingAudio"'));
  assert.ok(html.includes('id="recordingEngineSelect"'));
  assert.ok(html.includes('id="recordingList"'));
  assert.ok(html.includes('id="recordingProgress"'));
  assert.ok(html.includes('id="btnRefreshRecordings"'));
  assert.ok(html.includes('id="btnOpenRecordings"'));
  assert.ok(html.includes('id="btnOpenTranscripts"'));
  assert.ok(!html.includes('id="recordingTranscript"'));
  assert.ok(!html.includes('id="historyRecording"'));
  assert.ok(app.includes('window.api.recordingStatus()'));
  assert.ok(app.includes('window.api.openRecordingDir(kind)'));
  assert.ok(app.includes('window.api.listRecordings()'));
  assert.ok(app.includes('window.api.transcribeRecording('));
  assert.ok(app.includes('window.api.cancelRecordingTranscribe()'));
  assert.ok(app.includes('window.api.deleteRecording('));
  assert.ok(app.includes('window.api.onRecordingProgress'));
  assert.ok(app.includes('window.api.onRecordingDone'));
  assert.ok(app.includes('window.api.onRecordingError'));
  assert.ok(!app.includes('recordingTranscript'));
  assert.ok(app.includes('recording: {'));
  assert.ok(defaults.includes('recording: {'));
  assert.ok(config.includes("'recording.keepSessions': [1, 50]"));
  assert.ok(config.includes("'recording.retentionDays': [0, 3650]"));
  // 旧「录音总开关」已废弃：是否录音只看 keepEnabled（主页「保存面试录音」）
  assert.equal(DEFAULT_CONFIG.recording.audio, true);
  assert.equal(DEFAULT_CONFIG.recording.keepEnabled, false);
  assert.ok(store.includes('audio: keepEnabled'));
  assert.ok(config.includes('raw.recording.audio !== true'));
  assert.ok(config.includes('next.recording.keepEnabled = false;'));
  assert.ok(main.includes('recording?.keepEnabled !== false'));
  assert.equal(DEFAULT_CONFIG.recording.transcript, undefined);
  assert.equal(DEFAULT_CONFIG.recording.keepSessions, 5);
  assert.equal(DEFAULT_CONFIG.recording.retentionDays, 30);
  // 自动清理默认关闭：用户已决定是否保留录音，不该再被静默删除
  assert.equal(DEFAULT_CONFIG.recording.autoPrune, false);
  assert.ok(store.includes('autoPrune: cfg.autoPrune === true'));
  assert.ok(store.includes('if (!force && !explicit && !cfg.autoPrune)'));
  assert.ok(store.includes('function clearAll()'));
  assert.ok(main.includes("trustedHandle('recording:clear'"));
  assert.ok(preloadMain.includes("ipcRenderer.invoke('recording:clear')"));
  assert.ok(html.includes('id="recordingAutoPrune"'));
  assert.ok(html.includes('id="btnClearRecordings"'));
  assert.ok(app.includes('syncRecordingPruneOptions'));
});

await check('model presets are user-level data and the models page owns connection fields', () => {
  const presets = fs.readFileSync(path.join(root, 'src', 'main', 'model-presets.mjs'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const nav = fs.readFileSync(path.join(root, 'src', 'renderer', 'workspace', 'nav.js'), 'utf8');
  const models = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'models.js'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const gitignore = fs.readFileSync(path.join(root, '.gitignore'), 'utf8');
  const portable = fs.readFileSync(path.join(root, 'scripts', 'build-portable.ps1'), 'utf8');

  assert.equal(PRESET_CUSTOM_ID, 'custom');
  assert.ok(!BUILTIN_PRESETS.some((preset) => preset.id === 'aliyun'));
  const envPreset = {
    llm: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
    asr: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
    vision: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
  };
  assert.deepEqual(ALIYUN_ENV_KEYS, ['DASHSCOPE_API_KEY', 'ALI_API_KEY', 'ALIBABA_CLOUD_API_KEY']);
  assert.deepEqual(KNOWN_ENV_KEYS, ALIYUN_ENV_KEYS);

  // 环境变量名识别：只有本机存在或属于已知变量才当变量名，真实 Key 不会被误判
  assert.equal(parseEnvKeyInput('DASHSCOPE_API_KEY', {}), 'DASHSCOPE_API_KEY');
  assert.equal(parseEnvKeyInput('$DASHSCOPE_API_KEY', {}), 'DASHSCOPE_API_KEY');
  assert.equal(parseEnvKeyInput('sk-abc123', {}), '');
  assert.equal(parseEnvKeyInput('MY_KEY', { MY_KEY: 'x' }), 'MY_KEY');
  // 引用即生效：不再有 pending，也不再有授权表
  assert.equal(envKeyState({ name: 'DASHSCOPE_API_KEY', env: { DASHSCOPE_API_KEY: 'k' } }), 'active');
  assert.equal(envKeyState({ name: 'DASHSCOPE_API_KEY', env: {} }), 'missing');
  assert.equal(envKeyState({ name: '', env: {} }), 'none');
  // 预设值清洗：丢弃未知字段，非法环境变量名清空
  const cleaned = sanitizePresetValues({ llm: { baseUrl: 'https://x/v1', model: 'm', apiKeyEnv: 'bad name', nope: 1 } });
  assert.equal(cleaned.llm.baseUrl, 'https://x/v1');
  assert.equal(cleaned.llm.apiKeyEnv, undefined);
  assert.equal(cleaned.llm.nope, undefined);

  // 候选探测：只回传名字，只认「存在且非空」，绝不回传值
  assert.deepEqual(
    detectEnvCandidates({ env: { DASHSCOPE_API_KEY: 'k', ALI_API_KEY: '  ' } }),
    ['DASHSCOPE_API_KEY'],
  );
  assert.deepEqual(detectEnvCandidates({ env: {} }), []);
  assert.deepEqual(detectEnvCandidates({ names: ['ALI_API_KEY'], env: { ALI_API_KEY: 'k' } }), ['ALI_API_KEY']);
  // 未授权的引用必须显式清空（省略字段会保留旧引用，Key 会被悄悄用上）
  assert.deepEqual(gatedEnvNames(envPreset), ['DASHSCOPE_API_KEY']);
  const gatedValues = applyEnvGate(envPreset, { granted: [] });
  assert.equal(gatedValues.llm.apiKeyEnv, '');
  assert.equal(gatedValues.asr.apiKeyEnv, '');
  assert.equal(gatedValues.vision.apiKeyEnv, '');
  assert.equal(
    applyEnvGate(envPreset, { granted: ['DASHSCOPE_API_KEY'] }).llm.apiKeyEnv,
    'DASHSCOPE_API_KEY',
  );
  // 名单外的变量名（例如自定义预设引用的 OPENAI_API_KEY）不受授权闸门影响
  const customEnv = applyEnvGate({ llm: { apiKeyEnv: 'OPENAI_API_KEY' } }, { granted: [] });
  assert.equal(customEnv.llm.apiKeyEnv, 'OPENAI_API_KEY');
  // 授权名单里的另一个变量：所有受闸门控制的引用都改成用户选定的那个
  const overridden = applyEnvGate(envPreset, { override: 'ALI_API_KEY' });
  assert.equal(overridden.llm.apiKeyEnv, 'ALI_API_KEY');
  assert.equal(overridden.asr.apiKeyEnv, 'ALI_API_KEY');
  assert.equal(overridden.vision.apiKeyEnv, 'ALI_API_KEY');

  // 环境变量 Key 只在内存里生效，绝不落盘；不再自动扫描，也没有授权 / 撤销
  assert.ok(config.includes('function resolveEnvKeys('));
  assert.ok(config.includes('export function applyModelPresetValues('));
  assert.ok(!config.includes('export function setEnvKeyConsent('));
  assert.ok(!config.includes('envConsent'), '授权决定只存在预设文件里，不进 config.json');
  assert.ok(!presets.includes('listEnvCandidates'));
  assert.ok(!presets.includes('pendingEnvKeys'));
  // 授权决定存在 model-presets.json；应用预设时未授权的引用显式清空
  assert.ok(presets.includes('envConsent: normalizeEnvConsent(raw.envConsent)'));
  assert.ok(presets.includes('export function setModelPresetEnvConsent('));
  assert.ok(presets.includes('export function revokeModelPresetEnv('));
  assert.ok(!presets.includes('getModelPresetEnv'), '没有单独的读接口：提示只在切换预设时出现');
  assert.ok(!presets.includes("'declined'"), '「暂不」不留任何持久状态');
  assert.ok(presets.includes('needsConsent: !granted && candidates.some'));
  assert.ok(presets.includes('override: envChosen'));
  assert.ok(presets.includes('function grantedEnvName(consent)'));

  // 用户预设文件：独立于 config.json，损坏时保留原文件，密钥加密，内置预设只读
  assert.ok(presets.includes("'model-presets.json'"));
  assert.ok(presets.includes('model-presets.broken-'));
  assert.ok(presets.includes('encryptSecret'));
  assert.ok(presets.includes('snapshotSkipped: skipSnapshot'));
  assert.ok(presets.includes('内置预设不可修改'));

  // IPC 与 preload
  for (const channel of ['list', 'save', 'apply', 'delete', 'env-consent', 'env-revoke']) {
    assert.ok(main.includes(`trustedHandle('model-preset:${channel}'`), `missing IPC model-preset:${channel}`);
  }
  assert.ok(preload.includes('listModelPresets:'));
  assert.ok(preload.includes('applyModelPreset:'));
  assert.ok(!preload.includes('getModelPresetEnv:'));
  assert.ok(preload.includes('setModelPresetEnvConsent:'));
  assert.ok(preload.includes('revokeModelPresetEnv:'));

  // 界面：独立「模型配置」页 + 设置弹窗里的跳转入口；主页四张信息卡已删除
  assert.ok(nav.includes("id: 'models'"));
  assert.ok(models.includes('id="mpPresetSelect"'));
  const modelsCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'models.css'), 'utf8');
  assert.ok(models.includes('id="mpEnv"'), '模型配置页应有环境变量授权提示框');
  for (const action of ['grant', 'decline', 'revoke']) {
    assert.ok(models.includes(`data-env-action="${action}"`), `缺少环境变量授权按钮 ${action}`);
  }
  assert.ok(!models.includes('data-env-action="reopen"'), '「暂不」后不留重新授权入口');
  assert.ok(models.includes('setModelPresetEnvConsent'));
  assert.ok(models.includes('revokeModelPresetEnv'));
  assert.ok(!models.includes('getModelPresetEnv'));
  assert.ok(modelsCss.includes('.mp-env[hidden]'));
  assert.ok(html.includes('data-settings-tab="models-conn"'));
  assert.ok(html.includes('id="btnOpenModelsPage"'));
  assert.ok(!home.includes('id="homeStatus"'));
  assert.ok(!home.includes('id="homeShortcuts"'));
  assert.ok(!home.includes('id="homeRecent"'));

  // 用户数据保护：git 与便携包都不带预设文件
  assert.ok(gitignore.includes('model-presets.json'));
  assert.ok(gitignore.includes('model-presets.broken-*.json'));
  assert.ok(portable.includes('model-presets.json'));
});

await check('recall bar is one line and stays collapsed until the user clicks', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');

  // 摘要行不再单独占一行：召回条折叠时只有一行，展开/收起统一走右侧按钮
  assert.ok(css.includes('.answer-knowledge-bar .recall-details > summary'));
  assert.ok(css.includes('display: none;'));
  assert.ok(html.includes('id="btnToggleRecallBox"'));
  assert.ok(html.includes('id="answerCitationsSummary"'));
  // 按钮上带条数，并同步 aria-expanded
  assert.ok(app.includes("const count = recallCardCount > 0 ?"));
  assert.ok(app.includes("els.btnToggleRecallBox.setAttribute('aria-expanded', String(open));"));
  // 用户从没点过：默认收起（不是按回答模式自动展开）
  assert.ok(app.includes('// 用户从没点过：默认收起'));
  assert.ok(!app.includes("answerMode === 'rag-llm' || (phase === 'streaming' && answerMode === 'local-recall')"));
  // 只有点击按钮/摘要才会记住状态
  assert.ok(app.includes('rememberRecallPreference(els.answerCitations.open);'));
  const rememberCalls = app.split('rememberRecallPreference(').length - 1;
  assert.ok(rememberCalls === 2, `rememberRecallPreference 应只在定义处与点击处理里出现（实际 ${rememberCalls}）`);
});

await check('overlay keeps interviewer controls in the composer and panels are resizable', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');

  const composer = html.slice(html.indexOf('<footer class="composer">'));
  const barStart = html.indexOf('id="captureBar"');
  const captureBar = html.slice(barStart, html.indexOf('</div>', barStart));
  const channels = html.slice(html.indexOf('id="audioChannels"'));

  // 「面试官发言」与声道切换都在底部操作栏，顶部与电平行里已经没有它们
  assert.ok(composer.includes('id="btnInterviewer"'));
  assert.ok(composer.includes('id="btnSwitchInterviewer"'));
  assert.ok(!captureBar.includes('id="btnInterviewer"'));
  assert.ok(!channels.includes('id="btnSwitchInterviewer"'));
  // 电平行（系统声 / 麦）在窗口最下方：操作栏之后
  assert.ok(html.indexOf('id="audioChannels"') > html.indexOf('<footer class="composer">'));
  assert.ok(html.indexOf('section class="meter"') > html.indexOf('<footer class="composer">'));
  assert.ok(css.includes('border-top: 1px solid var(--line-soft);'));
  // 底部操作栏可以换行，输入框不会被挤没
  assert.ok(css.includes('flex-wrap: wrap;'));
  assert.ok(css.includes('.composer-input'));
  assert.ok(html.includes('<div class="composer-input">'));

  // 两个面板之间有拖拽条：只改比例，不改窗口大小
  assert.ok(html.includes('id="panelResizer"'));
  assert.ok(html.includes('role="separator"'));
  assert.ok(app.includes('function installPanelResizer()'));
  assert.ok(app.includes('installPanelResizer();'));
  assert.ok(app.includes('interview-assistant.ui.transcriptRatio'));
  assert.ok(app.includes("handle.addEventListener('pointerdown'"));
  assert.ok(app.includes("handle.addEventListener('dblclick'"));
  assert.ok(css.includes('.panel-resizer'));
  assert.ok(css.includes('flex: 0 0 var(--transcript-size, 36%);'));
  assert.ok(css.includes('flex: 1 1 0;'));
  assert.ok(app.includes("transcript.style.maxHeight = 'none';"));

  // 收音模式栏在悬浮窗整条隐藏（按钮已挪走，不再需要手动门控例外）
  assert.ok(css.includes('body.overlay-lite .capture-bar { display: none; }'));
  assert.ok(!css.includes('body.overlay-lite.capture-manual .capture-bar'));
});

await check('minimal window keeps only question, answer and the audio button', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const win = fs.readFileSync(path.join(root, 'src', 'main', 'windows.mjs'), 'utf8');

  // 入口：标题栏开关、底部输入图标、设置里的自动开关
  assert.ok(html.includes('id="btnMinimal"'));
  assert.ok(html.includes('id="btnInputToggle"'));
  assert.ok(html.includes('id="minimalAuto"'));
  // 截屏答题与面板工具都留了图标
  assert.ok(html.includes('class="pill-label">截屏答题</span>'));
  assert.ok(html.includes('class="tool-icon"'));
  // 逻辑：手动优先于自动，工作台不参与
  assert.ok(app.includes('function installMinimalMode()'));
  assert.ok(app.includes('installMinimalMode();'));
  assert.ok(app.includes('interview-assistant.ui.minimalMode'));
  assert.ok(app.includes('interview-assistant.ui.minimalAuto'));
  assert.ok(app.includes('const MINIMAL_WIDTH = 340;'));
  assert.ok(app.includes('if (WORKSPACE_MODE) return; // 工作台是大窗口，不参与极简'));
  assert.ok(app.includes("btn?.addEventListener('click'"));
  assert.ok(app.includes("inputToggle?.addEventListener('click'"));
  assert.ok(app.includes("autoBox?.addEventListener('change'"));
  assert.ok(app.includes('event.stopPropagation(); // 界面偏好，不算「设置未保存」'));
  assert.ok(app.includes('syncMinimalSettings?.();'));
  assert.ok(app.includes('setMinimalInputOpen?.(false); // 极简里发完就把输入框收起来'));
  // 极简下面板最小高度放宽，拖拽比例跟着重算
  assert.ok(app.includes('const MINIMAL_PANEL_MIN_TRANSCRIPT = 38;'));
  assert.ok(app.includes('const MINIMAL_PANEL_MIN_ANSWER = 54;'));
  assert.ok(app.includes('const panelMinimums = () =>'));
  // 提词按钮的文字写在 .tool-label 里，不能再用 textContent 覆盖图标
  assert.ok(app.includes("els.btnPromptMode.querySelector('.tool-label')"));
  // 样式：极简里隐藏电平行 / 面试官发言 / 声道 / 输入框 / 摘要，保留提问、答案、收音按钮与图标
  assert.ok(css.includes('body.overlay-minimal #audioChannels'));
  assert.ok(css.includes('body.overlay-minimal #btnInterviewer'));
  assert.ok(css.includes('body.overlay-minimal #btnSwitchInterviewer'));
  assert.ok(css.includes('body.overlay-minimal .composer-input'));
  assert.ok(css.includes('body.overlay-minimal.minimal-input-open .composer-input { display: flex !important; }'));
  assert.ok(css.includes('body.overlay-minimal #btnInputToggle { display: inline-flex; }'));
  assert.ok(css.includes('body.overlay-minimal .panel-tools .tool-label'));
  assert.ok(css.includes('body.overlay-minimal .panel.transcript { min-height: 38px; }'));
  assert.ok(css.includes('body.overlay-minimal .panel.answer { min-height: 54px; }'));
  // 极简要有意义，窗口最小尺寸必须放开
  assert.ok(win.includes('const MIN_WIDTH = 320;'));
  assert.ok(win.includes('const MIN_HEIGHT = 300;'));
});

await check('workspace history page lists sessions and continues interviews in overlay', () => {
  const view = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'history.js'), 'utf8');
  const viewCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'history.css'), 'utf8');
  const nav = fs.readFileSync(path.join(root, 'src', 'renderer', 'workspace', 'nav.js'), 'utf8');
  const history = fs.readFileSync(path.join(root, 'src', 'main', 'history.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');

  // 导航与标题：历史页改成场次记录，已移除冗余的「面试会议」页
  assert.ok(nav.includes("title: '场次记录'"));
  assert.ok(!nav.includes("id: 'meeting'"));
  assert.ok(view.includes("title: '场次记录'"));
  // 页面自包含：不再搬用悬浮窗的历史弹窗，按场次列出、可展开、可继续面试
  assert.ok(!view.includes('mountHistory'));
  assert.ok(view.includes('class="sr-item'));
  assert.ok(view.includes('data-act="replay"'));
  assert.ok(view.includes('继续这场面试'));
  assert.ok(view.includes('switchInterviewSession'));
  assert.ok(view.includes('ctx.openOverlay()'));
  assert.ok(view.includes('full: true'));
  assert.ok(view.includes('sessionId, limit: MAX_ENTRIES'));
  assert.ok(view.includes('bridge.confirm'));
  assert.ok(view.includes('正在收音，请先停止收音再切换场次'));
  assert.ok(viewCss.includes('.ws-view-history .sr-item'));
  // 展开体里的「录音与转写」「问答记录」是小节，默认收起
  assert.ok(view.includes('sections: new Set()'));
  assert.ok(view.includes('data-act="section"'));
  assert.ok(view.includes('function toggleSection('));
  assert.ok(view.includes("renderSection(session, 'recordings'"));
  assert.ok(view.includes("renderSection(session, 'entries'"));
  assert.ok(view.includes('aria-expanded="${open}"'));
  assert.ok(view.includes("if (act === 'section') return toggleSection("));
  assert.ok(viewCss.includes('.ws-view-history .sr-section-head'));
  // 列表接口能给出完整问答（默认仍只给预览）
  assert.ok(history.includes('full = false'));
  assert.ok(history.includes("question: entry.question || ''"));
  assert.ok(history.includes("answer: entry.answer || ''"));
  // 回放：给人看的列表是整场问答，进大模型上下文的仍是最近 20 轮
  assert.ok(main.includes('readSessionQaEntries(session.id, { max: 200 })'));
  assert.ok(main.includes('readSessionQaEntries(targetId, { max: 200 })'));
  assert.ok(main.includes('contextCount'));
  assert.ok(main.includes('displayCount: entries.length'));
});

await check('qa bank page owns questions and offline docs without groups', () => {
  const bank = fs.readFileSync(path.join(root, 'src', 'shared', 'qa-bank.mjs'), 'utf8');
  const defaults = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const knowledge = fs.readFileSync(path.join(root, 'src', 'main', 'knowledge.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');

  // 共享层：分组功能已彻底移除
  assert.ok(!bank.includes('QA_GROUP_DEFAULT_ID'), 'qa-bank 不应再有分组常量');
  assert.ok(!bank.includes('normalizeQaGroupIds'), 'qa-bank 不应再有分组归一化');
  assert.ok(!bank.includes('groupIds'), '题目不应再带 groupIds');
  assert.ok(bank.includes('export function normalizeQaItem('));
  assert.ok(bank.includes('export function mergeQaItems('));

  // 召回范围只由岗位预设（positionId）决定
  assert.ok(!defaults.includes('recallGroupId'), '不应再有召回分组配置');
  const lookupStart = knowledge.indexOf('lookupAnswerKnowledge');
  assert.ok(lookupStart > 0);
  const lookup = knowledge.slice(lookupStart, lookupStart + 2500);
  assert.ok(!lookup.includes('recallGroupId'), '检索不应读取召回分组');
  assert.ok(lookup.includes('matchQaBank(query, store.qaItems'), '检索应使用全部题库');

  // 主进程：分组 CRUD 全部删除；文档多了「读全文 / 改预设 / 覆盖更新」
  for (const fn of ['createQaGroup', 'renameQaGroup', 'deleteQaGroup', 'setQaItemGroups', 'setQaGroupMembers']) {
    assert.ok(!knowledge.includes(fn), `knowledge.mjs 不应再有 ${fn}`);
    assert.ok(!preload.includes(fn), `preload 不应再有 ${fn}`);
  }
  for (const fn of ['getRagDoc', 'updateRagDocMeta', 'replaceRagDoc', 'replaceRagDocFromBuffer']) {
    assert.ok(
      knowledge.includes(`export function ${fn}(`) || knowledge.includes(`export async function ${fn}(`),
      `knowledge.mjs 缺少 ${fn}`,
    );
  }
  assert.ok(knowledge.includes('sourcePath'), '文档应记录原文件路径');
  assert.ok(knowledge.includes('normalizeRagImportContent'), '更新应复用导入归一化');
  for (const channel of [
    'knowledge:qa-group-create',
    'knowledge:qa-group-rename',
    'knowledge:qa-group-delete',
    'knowledge:qa-group-members',
    'knowledge:qa-item-groups',
  ]) {
    assert.ok(!main.includes(`'${channel}'`), `不应再有 IPC ${channel}`);
  }
  for (const channel of [
    'knowledge:rag-get',
    'knowledge:rag-update-meta',
    'knowledge:rag-open',
    'knowledge:rag-replace',
  ]) {
    assert.ok(main.includes(`'${channel}'`), `缺少 IPC ${channel}`);
  }
  for (const fn of ['getRagDoc', 'updateRagDocMeta', 'openRagDoc', 'replaceRagDoc']) {
    assert.ok(preload.includes(fn), `preload 缺少 ${fn}`);
  }

  // 题库页：按钮 + 折叠面板；分组相关 DOM 与逻辑全部移除
  for (const id of [
    'qaPanelImport',
    'qaPanelAdd',
    'btnQaToggleImport',
    'btnQaToggleAdd',
    'qaImportPositionSelect',
    'btnRagToggleImport',
    'ragPanelImport',
    'ragDocTitleInput',
    'ragDocContentInput',
    'btnAddRagDoc',
    'btnImportRagFile',
    'btnClearRagDocs',
    'ragTestQueryInput',
    'btnTestRag',
    'ragTestOutput',
    'ragDocList',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  for (const id of [
    'qaGroupBar',
    'qaNewGroupInput',
    'btnCreateQaGroup',
    'qaGroupTools',
    'qaGroupNameInput',
    'btnRenameQaGroup',
    'btnDeleteQaGroup',
    'qaMemberPicker',
    'qaPanelCreate',
    'qaPanelRename',
    'btnQaToggleCreate',
    'btnQaToggleMembers',
    'btnQaToggleRename',
  ]) {
    assert.ok(!html.includes(`id="${id}"`), `index.html 不应再有 #${id}`);
  }
  assert.ok(app.includes('function syncPanels('));
  assert.ok(app.includes('function setPanel('));
  assert.ok(app.includes('const setRagPanel ='));
  assert.ok(app.includes('const setQaPanel ='));
  assert.ok(app.includes('data-rag-act="preview"'));
  assert.ok(app.includes('data-rag-act="open"'));
  assert.ok(app.includes('data-rag-act="meta"'));
  assert.ok(app.includes('data-rag-act="meta-save"'));
  assert.ok(app.includes('data-rag-act="replace"'));
  assert.ok(app.includes('ragPreviewId'));
  assert.ok(app.includes('ragMetaEditId'));
  assert.ok(app.includes('window.api.getRagDoc('));
  assert.ok(app.includes('window.api.openRagDoc('));
  assert.ok(app.includes('window.api.updateRagDocMeta('));
  assert.ok(app.includes('window.api.replaceRagDoc('));
  for (const gone of [
    'renderQaGroupBar',
    'renderQaMemberPicker',
    'knowledgeActiveGroupId',
    'knowledgeGroups',
    'data-qa-ungroup',
    'data-qa-join',
    'data-qa-pick',
  ]) {
    assert.ok(!app.includes(gone), `app.js 不应再有 ${gone}`);
  }
  assert.ok(css.includes('.qa-panel'));
  assert.ok(css.includes('.knowledge-row-actions'));
  assert.ok(css.includes('.rag-preview'));
  assert.ok(css.includes('.rag-meta-editor'));
  for (const gone of ['.qa-group-pill', '.qa-picker', '.qa-chip', '.qa-join', '.qa-group-tools']) {
    assert.ok(!css.includes(gone), `style.css 不应再有 ${gone}`);
  }
  assert.ok(css.includes('#settings fieldset[data-bank-section]'));
  assert.ok(app.includes('fieldset[data-bank-section]'), '题库页应搬「高频题库管理」与「离线文档」');

  // 离线文档：与高频题库一起在题库页管理，不再跳设置
  assert.strictEqual(
    (html.match(/data-bank-section="1"/g) || []).length,
    2,
    '题库页应搬两组：高频题库管理与离线文档',
  );
  assert.ok(!html.includes('>RAG 策略</button>'), '不应再有「RAG 策略」页签');
  assert.ok(html.includes('>数据与隐私</button>'), '应有「数据与隐私」页签');
  assert.ok(html.includes('>窗口与快捷键</button>'), '系统页签应改名「窗口与快捷键」');
  assert.ok(!html.includes('>RAG 与文档</button>'), '不应再有「RAG 与文档」页签');
  const bankView = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'bank.js'), 'utf8');
  assert.ok(bankView.includes('离线文档'), '题库页说明应提到离线文档');

  // 主页：不再有召回题库分组下拉（与画像预设的题库过滤重复）
  assert.ok(!home.includes('homeRecallGroup'), '主页不应再有召回分组下拉');
  assert.ok(!home.includes('recallGroupId'), '主页不应再写召回分组配置');
});

await check('hotwords follow the active candidate preset and can be generated by LLM', () => {
  const defaultsSrc = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const configSrc = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');
  const indexHtml = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const appJs = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const preloadSrc = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const mainIndex = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');

  // 预设结构：每套画像自带热词
  assert.ok(DEFAULT_CONFIG.candidate.presets.every((preset) => preset.asrPrompt === ''));
  assert.ok(defaultsSrc.includes("asrPrompt: ''"));
  // 配置层：预设字段保留 + 生效值同步到 asr.prompt
  assert.ok(configSrc.includes("asrPrompt: String(item.asrPrompt || '').slice(0, 4000)"));
  assert.ok(configSrc.includes('function syncAsrPrompt('));
  assert.ok(configSrc.includes('syncAsrPrompt(mergeConfig(DEFAULT_CONFIG, sanitizePatch(raw)))'));
  assert.ok(configSrc.includes('syncAsrPrompt(next);'));
  // 界面：热词在画像区，带「用 LLM 从画像生成」
  assert.ok(indexHtml.includes('id="candidateAsrPrompt"'));
  assert.ok(indexHtml.includes('id="btnGenHotwords"'));
  assert.ok(indexHtml.includes('id="hotwordsHint"'));
  assert.ok(!indexHtml.includes('id="asrPrompt"'));
  assert.ok(appJs.includes("preset.asrPrompt = $('candidateAsrPrompt')"));
  assert.ok(appJs.includes('function normalizeHotwords('));
  assert.ok(appJs.includes('async function generateHotwordsFromProfile()'));
  assert.ok(appJs.includes('window.api.llmComplete('));
  // 纯文本补全 IPC（不进答题流水线）
  assert.ok(preloadSrc.includes('llmComplete:'));
  assert.ok(mainIndex.includes("trustedHandle('llm:complete'"));
});

await check('bank rows collapse with per-row toggles and inline settings', () => {
  const defaults = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const toggles = fs.readFileSync(path.join(root, 'src', 'shared', 'knowledge-toggles.mjs'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');
  const knowledge = fs.readFileSync(path.join(root, 'src', 'main', 'knowledge.mjs'), 'utf8');
  const pipeline = fs.readFileSync(path.join(root, 'src', 'main', 'answer-pipeline.mjs'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const bankView = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'bank.js'), 'utf8');
  const bankCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'bank.css'), 'utf8');

  // 共享层：两个独立开关 + 旧总开关兼容
  assert.ok(defaults.includes('qaEnabled: true'));
  assert.ok(toggles.includes('export function resolveKnowledgeToggles'));
  assert.ok(toggles.includes('kb?.enabled === false'));
  // 保存时把旧总开关迁移成两个开关（同一次 patch 里显式给出的键优先）
  assert.ok(config.includes('patchKb.qaEnabled !== undefined'));
  assert.ok(config.includes('patchKb.ragEnabled !== undefined'));

  // 主进程：题库与文档分别判断；停用文档不再停掉向量同步；流水线不再强行打开
  assert.ok(knowledge.includes('resolveKnowledgeToggles(knowledgeConfig)'));
  assert.ok(knowledge.includes('const qaResult = qaEnabled'));
  assert.ok(!knowledge.includes('kb.enabled === false ||'));
  assert.ok(!knowledge.includes('kb.ragEnabled === false ||'));
  assert.ok(!pipeline.includes('enabled: true, ragEnabled: true'));

  // 界面：两行可折叠 + 行内开关 + 行内设置面板；设置页不再有这些字段
  for (const id of [
    'bankBodyQa',
    'bankBodyRag',
    'bankSettingsQa',
    'bankSettingsRag',
    'bankQaEnabled',
    'bankRagEnabled',
    'bankSummaryQa',
    'bankSummaryRag',
    'bankOffNoteQa',
    'bankOffNoteRag',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  for (const id of ['knowledgeEnabled', 'knowledgeRagEnabled']) {
    assert.ok(!html.includes(`id="${id}"`), `index.html 不应再有 #${id}`);
  }
  assert.ok(html.includes('data-bank-row-toggle="qa"'));
  assert.ok(html.includes('data-bank-row-toggle="rag"'));
  assert.ok(html.includes('data-bank-settings="qa"'));
  assert.ok(html.includes('data-bank-settings="rag"'));
  for (const id of [
    'knowledgeQaDirect',
    'knowledgeQaSimilarity',
    'knowledgeRagMode',
    'knowledgeRagTopK',
    'knowledgeRagMaxChars',
    'knowledgeEmbeddingTimeoutMs',
    'btnReindexRag',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(app.includes('async function saveKnowledgeKeys('));
  assert.ok(app.includes('saveKnowledge: (patch) => saveKnowledgeKeys(patch)'));
  assert.ok(bankView.includes('ctx.bridge.saveKnowledge'));
  assert.ok(bankView.includes('localStorage'));
  assert.ok(bankCss.includes('.bank-row-head'));
  assert.ok(bankCss.includes('.bank-settings'));
});

await check('about page shows version, project link and a click-only update check', () => {
  const nav = fs.readFileSync(path.join(root, 'src', 'renderer', 'workspace', 'nav.js'), 'utf8');
  const about = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'about.js'), 'utf8');
  const aboutCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'about.css'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const tray = fs.readFileSync(path.join(root, 'src', 'main', 'tray.mjs'), 'utf8');
  const historyCore = fs.readFileSync(path.join(root, 'src', 'shared', 'history-core.mjs'), 'utf8');
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

  // 导航：关于是最后一项（Alt+7）
  assert.ok(nav.includes("id: 'about'"));
  assert.ok(nav.indexOf("id: 'about'") > nav.indexOf("id: 'settings'"));
  // 页面：版本、项目地址、检查更新、Star 请求
  for (const id of [
    'aboutVersion',
    'aboutOpenRepo',
    'aboutCheckUpdate',
    'aboutOpenReleases',
    'aboutUpdateStatus',
    'aboutUpdateNotes',
    'aboutOpenStar',
  ]) {
    assert.ok(about.includes(`id="${id}"`), `about.js 缺少 #${id}`);
  }
  assert.ok(about.includes('state?.projectUrl'));
  assert.ok(main.includes("reason: 'unconfigured'"));
  assert.ok(about.includes('欢迎去 GitHub 点个 Star'));
  // 只在点击时联网：checkUpdate 只出现在点击回调里
  assert.strictEqual((about.match(/ctx\.api\.checkUpdate/g) || []).length, 1);
  assert.ok(about.includes("checkBtn?.addEventListener('click'"));
  assert.ok(aboutCss.includes('.about-card'));
  // 主进程：GitHub Releases、8 秒超时、版本比较、本机回环时拒绝
  assert.ok(main.includes("trustedHandle('app:check-update'"));
  assert.ok(main.includes('releases/latest'));
  assert.ok(main.includes('UPDATE_TIMEOUT_MS = 8000'));
  assert.ok(main.includes('function isNewerVersion('));
  assert.ok(main.includes("reason: 'local-only'"));
  assert.ok(main.includes('appVersion: app.getVersion()'));
  assert.ok(preload.includes('checkUpdate:'));
  assert.ok(tray.includes("setToolTip('面试助手')"));
  assert.ok(historyCore.includes('面试助手 问答复盘笔记'));
  assert.equal(pkg.productName, '面试助手');
  // 数据目录：直接用 %APPDATA%\<productName>（面试助手），不再回退旧目录；便携模式与显式 --user-data-dir 仍优先
  assert.ok(!main.includes('resolveLegacyUserDataDir'));
  assert.ok(main.includes('function resolvePortableUserDataDir()'));
  assert.ok(main.includes("app.setPath('userData', portableUserDataDir)"));
});

await check('pre-interview check, alert retry and add-to-bank stay wired', () => {
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');
  const homeCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.css'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const historyView = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'history.js'), 'utf8');

  // 主页：面试前检查 + 一键自检 + 首次使用默认展开
  for (const id of [
    'homeCheck',
    'homeCheckHead',
    'homeCheckBody',
    'homeCheckList',
    'homeCheckSummary',
    'homeBtnVerify',
  ]) {
    assert.ok(home.includes(`id="${id}"`), `home.js 缺少 #${id}`);
  }
  assert.ok(home.includes('data-home-action="verify"'));
  assert.ok(home.includes('interview-assistant.home.check.open'));
  assert.ok(home.includes('ctx.api.verifyServices()'));
  assert.ok(home.includes('ctx.api.getKnowledge?.()'));
  assert.ok(home.includes('data-check-goto'));
  assert.ok(homeCss.includes('.home-card-check'));

  // 悬浮窗：常驻错误条带「重试」
  assert.ok(html.includes('id="btnAlertRetry"'));
  assert.ok(app.includes('let alertRetryHandler = null;'));
  assert.ok(app.includes('function retryLlmAnswer()'));
  assert.ok(app.includes('async function retryAudioCapture()'));
  assert.ok(app.includes("retryLabel: isLlm ? '重试作答' : '重新开始收音'"));

  // 未命中题一键加入题库（悬浮窗 + 场次记录）
  assert.ok(html.includes('id="btnAddToBank"'));
  assert.ok(app.includes('function syncAddToBankButton()'));
  assert.ok(app.includes('function openAddToBankDialog()'));
  assert.ok(app.includes('id="bankAddPosition"'));
  assert.ok(app.includes('positionId: dialog.querySelector(\'#bankAddPosition\')?.value || \'\''));
  assert.ok(historyView.includes('data-act="add-to-bank"'));
  assert.ok(historyView.includes("act === 'add-to-bank'"));
});

await check('default model, recording clarity, bank batch ops, review filter, overlay readability and changelog', () => {
  const defaults = fs.readFileSync(path.join(root, 'src', 'shared', 'defaults.mjs'), 'utf8');
  const config = fs.readFileSync(path.join(root, 'src', 'main', 'config.mjs'), 'utf8');
  const knowledge = fs.readFileSync(path.join(root, 'src', 'main', 'knowledge.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');
  const home = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.js'), 'utf8');
  const historyView = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'history.js'), 'utf8');
  const about = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'about.js'), 'utf8');

  // 默认大模型 + 旧默认迁移
  assert.equal(DEFAULT_CONFIG.llm.model, 'qwen4-35b-a3b');
assert.equal(DEFAULT_CONFIG.llm.baseUrl, 'http://127.0.0.1:8080/v1');
assert.ok(config.includes('next.llm.baseUrl = DEFAULT_CONFIG.llm.baseUrl;'));
  assert.ok(config.includes("const LEGACY_DEFAULT_LLM_MODEL = 'gpt-4o-mini';"));
  assert.ok(config.includes('next.llm.model = DEFAULT_CONFIG.llm.model;'));

  // 主页：两个录音开关的关系说明 + 跳转
  assert.ok(home.includes('data-home-goto="settings"'));
  assert.ok(home.includes('打开后才会录音并保存文件'));
  assert.ok(home.includes('已关闭：面试不会录音'));

  // 题库：批量选择删除 + 导入预览
  for (const id of ['qaBatchBar', 'qaSelectAll', 'qaBatchCount', 'btnDeleteSelectedQa', 'btnClearQaSelection']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(app.includes('const qaSelection = new Set();'));
  assert.ok(app.includes('function syncQaBatchBar()'));
  assert.ok(app.includes('data-qa-select='));
  assert.ok(app.includes('window.api.previewQaBank({ positionId })'));
  assert.ok(knowledge.includes('export function previewQaImport('));
  assert.ok(knowledge.includes('export function previewQaImportFromBuffer('));
  assert.ok(main.includes("trustedHandle('knowledge:qa-import-preview'"));
  assert.ok(preload.includes('previewQaBank:'));

  // 场次记录：命中率 + 只看未命中
  assert.ok(historyView.includes('题库命中'));
  assert.ok(historyView.includes('data-act="toggle-miss-only"'));
  assert.ok(historyView.includes("act === 'toggle-miss-only'"));

  // 悬浮窗：字号按钮 / 快捷键 + 重点高亮
  for (const id of ['btnAnswerFontDown', 'btnAnswerFontUp', 'btnKeyHighlight']) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(app.includes('function setAnswerFontSize('));
  assert.ok(app.includes('function applyKeyHighlight()'));
  assert.ok(app.includes('interview-assistant.overlay.keyHighlight'));

  // 关于页更新日志
  assert.ok(about.includes('aboutChangelog'));
  assert.ok(about.includes('更新日志'));

  // 加入题库可绑定岗位 + 未命中题批量入库
  assert.ok(app.includes('id="bankAddPosition"'));
  assert.ok(historyView.includes('data-act="add-missed-to-bank"'));
  assert.ok(historyView.includes("act === 'add-missed-to-bank'"));
  assert.ok(historyView.includes('data-role="bank-position"'));

  // 批量删除接口
  assert.ok(knowledge.includes('export function deleteQaItems('));
  assert.ok(main.includes("trustedHandle('knowledge:qa-delete-many'"));
  assert.ok(preload.includes('deleteQaItems:'));
  assert.ok(app.includes('window.api.deleteQaItems(ids)'));

  // 批量入库接口
  assert.ok(knowledge.includes('export function upsertQaItems('));
  assert.ok(main.includes("trustedHandle('knowledge:qa-add-many'"));
  assert.ok(preload.includes('addQaItems:'));
  assert.ok(historyView.includes('ctx.api.addQaItems(payload)'));

  // 面试前检查两列
  const homeCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'home.css'), 'utf8');
  assert.ok(homeCss.includes('grid-template-columns: repeat(2, minmax(0, 1fr))'));
});

await check('base URL provider candidates and model listing stay wired', () => {
  const services = fs.readFileSync(path.join(root, 'src', 'main', 'services.mjs'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'src', 'main', 'index.mjs'), 'utf8');
  const preload = fs.readFileSync(path.join(root, 'src', 'preload', 'main.cjs'), 'utf8');
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const app = fs.readFileSync(path.join(root, 'src', 'renderer', 'app.js'), 'utf8');

  // 服务商小表
  const chat = providerOptions('chat');
  const asr = providerOptions('asr');
  assert.ok(chat.some((item) => item.baseUrl === 'https://dashscope.aliyuncs.com/compatible-mode/v1'));
  assert.ok(asr.some((item) => item.preset === 'dashscope'));
  assert.ok(asr.some((item) => item.preset === 'local'));
  assert.equal(
    findProviderByUrl('asr', 'https://dashscope.aliyuncs.com/compatible-mode/v1/')?.id,
    'aliyun-asr',
  );
  assert.equal(findProviderByUrl('chat', 'https://api.openai.com/v1')?.id, 'openai');
  assert.equal(findProviderByUrl('chat', 'https://example.com/v1'), null);

  // 按用途过滤
  const ids = [
    'qwen-max',
    'text-embedding-v3',
    'bge-m3',
    'qwen3-asr-flash-realtime',
    'gte-rerank',
    'wanx-v2',
    'qwen-vl-max',
  ];
  const llm = filterModelsByPurpose(ids, 'llm');
  assert.deepEqual(llm.models, ['qwen-max', 'qwen-vl-max']);
  assert.equal(llm.total, 7);
  assert.equal(llm.filtered, true);
  assert.deepEqual(filterModelsByPurpose(ids, 'embedding').models, ['text-embedding-v3', 'bge-m3']);
  assert.deepEqual(filterModelsByPurpose(ids, 'asr').models, ['qwen3-asr-flash-realtime']);
  assert.equal(filterModelsByPurpose(ids, 'vision').models[0], 'qwen-vl-max');
  const fallback = filterModelsByPurpose(['text-embedding-v3'], 'asr');
  assert.deepEqual(fallback.models, ['text-embedding-v3']);
  assert.equal(fallback.filtered, false);

  // 主进程：允许未保存的地址与 Key，跨来源要先确认，返回值不能带 Key
  assert.ok(services.includes('export async function listServiceModels('));
  assert.ok(services.includes('enforceOrigin = true'));
  assert.ok(services.includes('needsConfirm: true'));
  const fn = services.slice(services.indexOf('export async function listServiceModels('));
  const body = fn.slice(0, fn.indexOf('\n}\n'));
  const returns = body.match(/return \{[\s\S]*?\};/g) || [];
  assert.ok(returns.length >= 5);
  for (const block of returns) {
    assert.ok(!/\bapiKey\b/.test(block), `listServiceModels 不能回传 Key：${block.slice(0, 60)}`);
  }
  assert.ok(main.includes("trustedHandle('service:list-models'"));
  assert.ok(preload.includes('listServiceModels:'));

  // 界面：自绘下拉（不再用原生 datalist）+ 四个「获取可用模型」按钮
  const combobox = fs.readFileSync(path.join(root, 'src', 'renderer', 'combobox.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  assert.ok(combobox.includes('export function createCombobox('));
  assert.ok(combobox.includes('export function shortUrl('));
  assert.ok(combobox.includes('maxRows = 8'));
  assert.ok(combobox.includes("event.key === 'Escape'"));
  assert.ok(combobox.includes('scrollIntoView'));
  assert.ok(!html.includes('<datalist'), '不应再使用原生 datalist');
  assert.ok(!html.includes('list="dl'), '输入框不应再挂原生候选列表');
  assert.ok(css.includes('.cb-popup') && css.includes('.cb-hint') && css.includes('.cb-group'));
  for (const id of [
    'btnFetchLlmModels',
    'btnFetchAsrModels',
    'btnFetchVisionModels',
    'btnFetchEmbeddingModels',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(app.includes("from './combobox.js'"));
  assert.ok(app.includes('function baseUrlOptions('));
  assert.ok(app.includes('function setupComboboxes()'));
  assert.ok(app.includes('async function fetchModelsFor('));
  assert.ok(app.includes('window.api.listServiceModels('));
  assert.ok(app.includes("from '../shared/service-providers.mjs'"));
  assert.ok(app.includes("findProviderByUrl('asr'"));
});

await check('connection forms use label-left grid and compact combobox font', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'renderer', 'index.html'), 'utf8');
  const viewCss = fs.readFileSync(path.join(root, 'src', 'renderer', 'views', 'models.css'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'src', 'renderer', 'style.css'), 'utf8');
  const combobox = fs.readFileSync(path.join(root, 'src', 'renderer', 'combobox.js'), 'utf8');

  // 连接表单：标签左 / 控件右，控件不再拉满整行
  assert.ok(html.includes('class="mp-field"') && html.includes('class="mp-label"'));
  assert.ok(html.includes('class="mp-pair"') && html.includes('mp-field mp-short'));
  assert.ok(html.includes('class="mp-actions"') && html.includes('mp-note'));
  for (const id of [
    'llmBaseUrl',
    'llmApiKey',
    'llmModel',
    'llmModelsHint',
    'btnClearLlmKey',
    'btnFetchLlmModels',
    'asrProtocol',
    'asrUrl',
    'asrApiKey',
    'asrModel',
    'asrAppId',
    'asrResourceId',
    'asrLanguage',
    'asrModelsHint',
    'asrProtocolHint',
    'knowledgeEmbeddingBaseUrl',
    'knowledgeEmbeddingModel',
    'knowledgeEmbeddingApiKey',
    'embeddingModelsHint',
    'embeddingTestHint',
    'visionMode',
    'visionBaseUrl',
    'visionApiKey',
    'visionModel',
    'visionModelsHint',
  ]) {
    assert.ok(html.includes(`id="${id}"`), `index.html 缺少 #${id}`);
  }
  assert.ok(viewCss.includes('fieldset[data-models-section] .mp-field'));
  assert.ok(viewCss.includes('grid-template-columns: 104px minmax(0, 560px) auto'));
  assert.ok(viewCss.includes('fieldset[data-models-section] .mp-note:empty'));
  assert.ok(!/height: 32px/.test(viewCss), '预设区控件应统一为 28px');

  // 弹层：字号 / 字重 / 行高与输入框（12px 常规字重）对齐
  assert.ok(/\.cb-popup \{[^}]*font-size: 12px;/s.test(css));
  assert.ok(/\.cb-title \{[^}]*font-weight: 500;/s.test(css));
  assert.ok(/\.cb-item \{[^}]*height: 30px;/s.test(css));
  assert.ok(combobox.includes('const ROW_HEIGHT = 30;'));
});

// 审查后修复：回答模式保存守卫、练习收音守卫、录音倒计时、复盘工具、重答标记、说明框状态、AudioWorklet
const srcText = (relative) => fs.readFileSync(new URL(relative, import.meta.url), 'utf8');
await check('回答模式保存期间不回写下拉（主页与悬浮窗）', () => {
  const home = srcText('../src/renderer/views/home.js');
  const app = srcText('../src/renderer/app.js');
  assert.ok(home.includes('let answerModeSaving = 0;'));
  assert.ok(home.includes('if (!answerModeSaving && (force || document.activeElement !== answerSel)) answerSel.value = mode;'));
  assert.ok(app.includes('let answerModeSaving = 0;'));
  assert.ok(app.includes('function renderAnswerModeSelect(config, modeChanged, force = false)'));
  assert.ok(app.includes('function syncOverlaySettings(force = false)'));
  assert.ok(app.includes('syncOverlaySettings(true)'));
});
await check('练习入口与练习录音都有收音守卫', () => {
  const history = srcText('../src/renderer/views/history.js');
  const practice = srcText('../src/renderer/views/practice.js');
  assert.equal((history.match(/正在收音，请先停止收音再开始练习/g) || []).length, 2);
  assert.ok(practice.includes('面试正在收音，为避免抢麦克风，练习录音已停用'));
});
await check('练习录音有倒计时与到上限提示，并优先用 AudioWorklet', () => {
  const practice = srcText('../src/renderer/views/practice.js');
  const audio = srcText('../src/renderer/views/practice-audio.js');
  assert.ok(practice.includes('剩余 ${Math.max(0, PRACTICE_MAX_SECONDS - whole)} 秒'));
  assert.ok(practice.includes('已到 ${PRACTICE_MAX_SECONDS} 秒上限，录音已自动结束。'));
  assert.ok(audio.includes('onProgress'));
  assert.ok(audio.includes('audioWorklet.addModule'));
  assert.ok(audio.includes("new URL('./practice-capture-worklet.js', import.meta.url)"), 'worklet 模块应从同目录文件加载');
  assert.ok(!audio.includes('createObjectURL'), 'CSP 只允许 self 脚本，不能用 Blob URL 加载 worklet');
  const worklet = srcText('../src/renderer/views/practice-capture-worklet.js');
  assert.ok(worklet.includes("registerProcessor('practice-capture', PracticeCaptureProcessor);"));
  assert.ok(audio.includes('createScriptProcessor'), 'AudioWorklet 不可用时应退回 ScriptProcessor');
});
await check('练习复盘：重新选资料、保留上次录音、全部反馈与导出', () => {
  const practice = srcText('../src/renderer/views/practice.js');
  const preload = srcText('../src/preload/main.cjs');
  const main = srcText('../src/main/index.mjs');
  assert.ok(practice.includes('data-practice="reselect"'));
  assert.ok(practice.includes('data-practice="feedback-all"'));
  assert.ok(practice.includes('data-practice="export"'));
  assert.ok(practice.includes('previousAudio: attempts[index]?.audio || null'));
  assert.ok(practice.includes('data-play-key="previous"'));
  assert.ok(preload.includes("exportPracticeRecord: (options) => ipcRenderer.invoke('practice:export', options)"));
  assert.ok(main.includes("handle('export', async (_event, options) =>"));
});
await check('历史题目重答标记与说明框关闭状态', () => {
  const app = srcText('../src/renderer/app.js');
  const dismissible = srcText('../src/renderer/views/dismissible.js');
  const css = srcText('../src/renderer/style.css');
  assert.ok(app.includes('const reaskTag = reask ?'));
  assert.ok(app.includes('addTranscript(asked, 0, reask ? { reask: true } : {})'));
  assert.ok(css.includes('.qitem .meta.reask'));
  assert.ok(!dismissible.includes("querySelectorAll('[data-note-id][hidden]')"));
  assert.ok(dismissible.includes('Boolean(dismissed[box.dataset.noteId])'));
});
await check('体验优化：本机 Ollama 检查、练习防误退、报错直达模型配置与场次删除联动', () => {
  const home = srcText('../src/renderer/views/home.js');
  const practice = srcText('../src/renderer/views/practice.js');
  const app = srcText('../src/renderer/app.js');
  const history = srcText('../src/renderer/views/history.js');
  const html = srcText('../src/renderer/index.html');
  assert.ok(home.includes('function isLoopbackUrl') && !home.includes('window.confirm'));
  assert.ok(practice.includes('function requestClose()') && practice.includes('practice-confirm'));
  assert.ok(app.includes("window.api.openWorkspace('models')"));
  assert.ok(app.includes('returnDetails') && html.includes('id="confirmCheckRow"'));
  assert.ok(history.includes('id="srCancelTranscribe"') && history.includes('cancelRecordingTranscribe'));
  assert.ok(history.includes('alsoDeleteRecordings') && history.includes("renderSection(session, 'stats'"));
  assert.ok(html.includes('class="settings-advanced"'));
});
await check('结构精简：合并服务配置档、移除面试会议页与截屏上传 UI、悬浮窗历史直达工作台', () => {
  const html = srcText('../src/renderer/index.html');
  const nav = srcText('../src/renderer/workspace/nav.js');
  const app = srcText('../src/renderer/app.js');
  const transcribe = srcText('../src/main/recording-transcribe.mjs');
  const presets = srcText('../src/main/model-presets.mjs');
  assert.ok(!html.includes('id="serviceProfileSelect"') && !html.includes('id="btnSaveServiceProfile"'));
  assert.ok(presets.includes('export function resolveModelPresetAsr') && transcribe.includes("id.startsWith('preset:')"));
  assert.ok(!nav.includes("id: 'meeting'") && !fs.existsSync(path.join(root, 'src/renderer/views/meeting.js')));
  assert.ok(!app.includes('mountMeeting(') && !app.includes('mountHistory('));
  assert.ok(app.includes("window.api.openWorkspace('history')"));
  assert.ok(!html.includes('id="captureUploadAnswerScreenshots"') && !html.includes('id="uploadMode"'));
});
await check('默认百炼实时 ASR、AppID/资源 ID 按协议显隐与窗口图标绑定', () => {
  const html = srcText('../src/renderer/index.html');
  const app = srcText('../src/renderer/app.js');
  const win = srcText('../src/main/windows.mjs');
  assert.equal(DEFAULT_CONFIG.asr.protocol, 'dashscope-realtime');
  assert.equal(DEFAULT_CONFIG.asr.model, 'qwen3-asr-flash-realtime');
  assert.ok(DEFAULT_CONFIG.asr.url.includes('dashscope.aliyuncs.com'));
  assert.ok(html.includes('id="asrExtraFieldsRow" hidden'));
  assert.ok(html.includes('id="asrAppIdField" hidden') && html.includes('id="asrResourceIdField" hidden'));
  assert.ok(app.includes("resolved === 'xfyun-realtime' || resolved === 'volcengine-realtime'"));
  assert.ok(app.includes("const showResourceId = resolved === 'volcengine-realtime'"));
  assert.ok(win.includes('icon: appIconPath'));
});

const failed = checks.filter((item) => !item.ok);
for (const item of checks) {
  console.log(`${item.ok ? 'PASS' : 'FAIL'}  ${item.name}${item.ok ? '' : ` — ${item.error}`}`);
}
console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
process.exit(failed.length ? 1 : 0);
