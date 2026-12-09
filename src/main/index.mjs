import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import packageInfo from '../../package.json' with { type: 'json' };
import {
  app,
  BrowserWindow,
  clipboard,
  desktopCapturer,
  dialog,
  ipcMain,
  screen,
  session,
  shell,
} from 'electron';
import {
  applyServiceProfile,
  deleteServiceProfile,
  exportSanitizedConfig,
  getConfig,
  getSecretStorageWarning,
  importSanitizedConfig,
  isSecretStorageReady,
  publicConfig,
  saveConfig,
  saveServiceProfile,
} from './config.mjs';
import {
  applyModelPreset,
  deleteModelPreset,
  listModelPresets,
  revokeModelPresetEnv,
  saveModelPreset,
  setModelPresetEnvConsent,
} from './model-presets.mjs';
import { closeLogger, createLogger } from './logger.mjs';
import { createAudioWindow, createMainWindow, createWorkspaceWindow, applyWindowFlags, startAudioCapture, stopAudioCapture } from './windows.mjs';
import { registerShortcuts, unregisterShortcuts } from './shortcuts.mjs';
import { createTray } from './tray.mjs';
import {
  cleanupAnalysisTempFiles,
  captureAllDisplays,
  captureDisplay,
  displayAtCursor,
  removeAnalysisFile,
  saveScreenshotImage,
} from './capture.mjs';
import { closeRegionSelector, pickRegion } from './region.mjs';
import { transcribePcm } from './asr.mjs';
import { createRealtimeAsrManager } from './realtime-asr.mjs';
import { streamChat } from './llm.mjs';
import { generateMaterialQuestions, practiceReference, reviewPracticeAnswer, transcribePracticeAnswer } from './practice.mjs';
import {
  PRACTICE_MAX_ANSWER,
  PRACTICE_MAX_DOCUMENTS,
  PRACTICE_MAX_MATERIAL_CHARS,
  selectPracticeQuestions,
} from '../shared/practice.mjs';
import { prepareScreenshotInput, resolveVisionLlm } from './vision.mjs';
import { checkAsrHealth, checkServices, listServiceModels, verifyServices } from './services.mjs';
import { ensureLocalAsr, hasPendingAsrLifecycle, isLocalAsrConfigured, shutdownLocalAsr, stopLocalAsrIfOwned } from './local-asr.mjs';
import {
  appendHistory,
  clearHistory,
  deleteHistoryEntry,
  deleteHistorySession,
  exportHistoryMarkdown,
  getHistory,
  listHistory,
  toggleHistoryStar,
  updateHistorySessionMeta,
} from './history.mjs';
import { recordingStore, setRecordingEphemeral } from './recording.mjs';
import {
  describeTranscribeEngines,
  resolveTranscribeEngine,
  transcribeRecording,
} from './recording-transcribe.mjs';

let recordingTranscribeJob = null;
import {
  clearQaItems,
  clearRagDocs,
  deleteQaItem,
  deleteQaItems,
  upsertQaItems,
  deleteRagDoc,
  exportQaItemsJson,
  getKnowledgeSnapshot,
  listPracticeMaterials,
  getRagDoc,
  importQaFromBuffer,
  importQaFromText,
  previewQaImportFromBuffer,
  importRagFromBuffer,
  importRagFromText,
  lookupAnswerKnowledge,
  queryKnowledgeRag,
  replaceRagDoc,
  replaceRagDocFromBuffer,
  syncRagVectors,
  updateRagDocMeta,
  upsertQaItem,
  upsertRagDoc,
} from './knowledge.mjs';
import { testEmbeddingService } from './embeddings.mjs';
import { createAnswerPipeline } from './answer-pipeline.mjs';
import { normalizeAnswerMode } from '../shared/answer-modes.mjs';
import {
  createPipelineObserver,
  normalizeStageTiming,
} from '../shared/latency-metrics.mjs';
import { cleanupManagedStorage, storageStats } from './storage.mjs';
import {
  createTestTelemetry,
  detectTestModes,
  prepareTestUserData,
  runTestMode,
} from './test-modes.mjs';
import {
  isRealtimeAsrConfig,
  resolveAsrProtocol,
  validateRealtimeAsrSetup,
} from '../shared/asr-protocol.mjs';
import { createQuestionDeduplicator } from '../shared/question-dedup.mjs';
import { createSegmentMerger } from '../shared/segment-merger.mjs';
import { createHoldKeyWatcher, holdKeySupported } from './hold-key.mjs';
import {
  evaluateAutoAnswer,
  evaluateVoiceChannelGate,
  isFillerTranscript,
  normalizeAudioSource,
} from '../shared/question-filter.mjs';
import { createAsrSegmentQueue } from '../shared/asr-queue.mjs';
import { evaluateAsrText } from '../shared/asr-quality.mjs';
import {
  buildAnswerSystemPrompt,
  findCandidatePreset,
  getAnswerTemplate,
  normalizeAnswerTemplate,
} from '../shared/answer-templates.mjs';
import { evaluateScreenshotGate } from '../shared/screenshot-gate.mjs';
import { describeServiceError } from '../shared/service-errors.mjs';
import {
  findStoredRegion,
  storedRegionToRect,
  updateStoredRegions,
} from '../shared/region-memory.mjs';

const log = createLogger('app');
const here = path.dirname(fileURLToPath(import.meta.url));
const rendererDir = path.join(here, '..', 'renderer');
const mainWindowUrl = pathToFileURL(path.join(rendererDir, 'index.html')).href;
const audioWindowUrl = pathToFileURL(path.join(rendererDir, 'audio.html')).href;

// 工作台窗口加载同一份 index.html，但带 ?mode=workspace（可再带 &view=<页面 id>）。
// 信任校验要允许 view 变化，所以这里按「同源 + mode=workspace」判断，而不是整串相等。
function isWorkspaceUrl(url) {
  const value = String(url || '');
  if (!value.startsWith(`${mainWindowUrl}?`)) return false;
  try {
    return new URL(value).searchParams.get('mode') === 'workspace';
  } catch {
    return false;
  }
}
const modes = detectTestModes(process.argv);
if (modes.isWorkspaceUiTest) app.commandLine.appendSwitch('use-fake-device-for-media-stream');

const repositoryUrl = typeof packageInfo.repository === 'string'
  ? packageInfo.repository
  : packageInfo.repository?.url || '';
const githubRepo = /^https:\/\/github\.com\/([\w-]+\/[\w.-]+?)(?:\.git)?\/?$/i
  .exec(repositoryUrl.trim())?.[1];
// 项目地址来自 package.json 的 repository；自动化测试可用环境变量临时置空，模拟「未配置项目地址」
function currentUpdateRepo() {
  if (modes.isAutomatedTest && process.env.INTERVIEW_ASSISTANT_TEST_UPDATE_REPO !== undefined) {
    return process.env.INTERVIEW_ASSISTANT_TEST_UPDATE_REPO || '';
  }
  return modes.isWorkspaceUiTest ? 'example/interview-desk' : githubRepo;
}
function currentProjectUrl() {
  const repo = currentUpdateRepo();
  return repo ? `https://github.com/${repo}` : '';
}
function currentUpdateApiUrl() {
  const repo = currentUpdateRepo();
  return repo ? `https://api.github.com/repos/${repo}/releases/latest` : '';
}
function currentUpdateReleasesUrl() {
  const url = currentProjectUrl();
  return url ? `${url}/releases` : '';
}
const UPDATE_TIMEOUT_MS = 8000;
let updateCheckCalls = 0;

// 版本比较：去掉 v 前缀后按数字段比较；带预发布标记（-beta 等）的版本不算更新
function isNewerVersion(latest, current) {
  const parse = (value) =>
    String(value || '')
      .trim()
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  if (!a.length || String(latest || '').includes('-')) return false;
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] || 0;
    const right = b[index] || 0;
    if (left !== right) return left > right;
  }
  return false;
}

// 便携模式：exe 同级存在 data 目录时，把配置 / 历史 / 题库 / 向量 / 截图 / 日志都写在该目录，
// 不再写入 %APPDATA% 下的用户数据目录。显式传 --user-data-dir 时不启用，方便临时隔离测试。
function resolvePortableUserDataDir() {
  try {
    const explicit = process.argv.some(
      (arg) => arg === '--user-data-dir' || arg.startsWith('--user-data-dir='),
    );
    if (explicit) return '';
    const dataDir = path.join(path.dirname(process.execPath), 'data');
    if (!fs.existsSync(dataDir) || !fs.statSync(dataDir).isDirectory()) return '';
    return dataDir;
  } catch {
    return '';
  }
}

// 数据目录：Electron 默认用 %APPDATA%\<productName>（即 %APPDATA%\面试助手）；
// 便携模式（exe 同级 data\）与显式 --user-data-dir、测试隔离目录优先级更高，见下。
const portableUserDataDir = resolvePortableUserDataDir();
if (portableUserDataDir) {
  app.setPath('userData', portableUserDataDir);
  app.setPath('sessionData', portableUserDataDir);
}

const { isolatedDir } = prepareTestUserData(app, modes);
if (portableUserDataDir) log.info('portable user data dir', portableUserDataDir);
const testTelemetry = createTestTelemetry();
const collectAudioTelemetry =
  modes.isAudioTest || modes.isAudioCancelTest || modes.isAudioPipelineTest;

let mainWindow = null;
// 工作台窗口（准备 / 复盘用的大窗）；按需创建，关闭即销毁，悬浮窗逻辑不受影响
let workspaceWindow = null;
let audioWindow = null;
let audioWindowReady = false;
let tray = null;
let audioActive = false;
let audioState = 'stopped';
let nextAudioSessionId = 0;
let currentAudioSession = null;
let audioRestartPending = false;
let audioStopTimer = null;
let partialAbort = null;
let partialBusy = false;
const lastPartialKeyText = new Map();
let audioDeviceRequestId = 0;
const audioDeviceWaiters = new Map();
let llmAbort = null;
let llmAudioSessionId = 0;
let answerRequestSequence = 0;
let nextCompletionId = 0;
let conversation = [];
// 上下文归属的场次：用来判断「继续当前场次」时是否需要从历史恢复
let conversationSessionId = '';
const MAX_RESTORED_ROUNDS = 20;
let conversationRevision = 0;
let conversationClearedAt = 0;
let interviewerEpoch = 0;
let interviewerSwitchedAt = 0;
let latestAnsweredCapturedAt = 0;
// Keep window history through the maximum ASR result age, trailing silence and merge wait.
const INTERVIEWER_HISTORY_MS = 4 * 60 * 1000;
let interviewerWindow = { active: false, openedAt: 0, closedAt: 0 };
let interviewerWindows = [];
let interviewerCooldowns = [];
let nextInterviewerWindowId = 0;
let interviewerCooldownUntil = 0;
let holdKeyWatcher = null;
const heldInterviewerControls = new Set();
let lastScreenshotPrepared = null;
let lastQuestionEntry = null;
let captureInFlight = null;
let serviceStatus = {
  asr: { service: 'asr', state: 'unknown', ok: null },
  llm: { service: 'llm', state: 'unknown', ok: null },
};
let serviceCheckPromise = null;
const voiceQuestionDedup = createQuestionDeduplicator({
  enabled: () => getConfig().llm?.dedupEnabled !== false,
  windowMs: () => Number(getConfig().llm?.dedupWindowMs) || 30000,
  ratioThreshold: () => Number(getConfig().llm?.dedupSimilarity) || 0.85,
});
const pipelineObserver = createPipelineObserver();

function defaultSessionTitle() {
  const d = new Date();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const min = String(d.getMinutes()).padStart(2, '0');
  const candidate = findCandidatePreset(getConfig().candidate);
  const role = candidate?.role ? String(candidate.role).trim() : '';
  return role ? `${mm}-${dd} ${hh}:${min} · ${role}` : `${mm}-${dd} ${hh}:${min} 面试`;
}

function createFreshSessionDescriptor(title = '', { ephemeral = false } = {}) {
  const cleanTitle = String(title || '').trim().slice(0, 120);
  return {
    id: `${ephemeral ? 'temp' : 'sess'}-${randomUUID().slice(0, 8)}`,
    title: cleanTitle || (ephemeral ? `临时 · ${defaultSessionTitle()}` : defaultSessionTitle()),
    startedAt: new Date().toISOString(),
    endedAt: '',
    qaCount: 0,
    ephemeral: Boolean(ephemeral),
  };
}

// 临时（无痕）场次：不写历史、不写录音与转写、不留截图文件，结束后内存状态一并清掉
function isEphemeralSession() {
  return Boolean(activeInterviewSession?.ephemeral);
}

let activeInterviewSession = null;

function getActiveInterviewSession() {
  if (!activeInterviewSession) {
    activeInterviewSession = createFreshSessionDescriptor();
  }
  return activeInterviewSession;
}

function persistActiveSessionMeta({ ended = false } = {}) {
  if (isEphemeralSession()) return null;
  if (!activeInterviewSession?.id || activeInterviewSession.qaCount <= 0) return null;
  if (ended && !activeInterviewSession.endedAt) {
    activeInterviewSession.endedAt = new Date().toISOString();
  }
  try {
    return updateHistorySessionMeta({
      id: activeInterviewSession.id,
      title: activeInterviewSession.title,
      startedAt: activeInterviewSession.startedAt,
      endedAt: activeInterviewSession.endedAt,
      observer: pipelineObserver.snapshot(),
    });
  } catch (error) {
    log.warn('session metadata persist failed', { error: error.message });
    return null;
  }
}

function appendSessionHistory(entryPayload) {
  const session = getActiveInterviewSession();
  if (session.ephemeral) {
    // 临时场次只在内存里计数，不落盘
    session.qaCount += 1;
    pushState();
    return null;
  }
  const summary = appendHistory({
    ...entryPayload,
    sessionId: session.id,
    sessionTitle: session.title,
    sessionStartedAt: session.startedAt,
    sessionObserver: pipelineObserver.snapshot(),
  });
  if (summary) {
    session.qaCount += 1;
    pushState();
  }
  return summary;
}

// 从历史里按时间顺序取出某场次已回答的问答（最多 max 轮，缺省 MAX_RESTORED_ROUNDS）
function readSessionQaEntries(sessionId, { max = MAX_RESTORED_ROUNDS } = {}) {
  const targetId = String(sessionId || '').trim();
  if (!targetId) return [];
  const res = listHistory({ sessionId: targetId, limit: 200 });
  const chronological = [...(res.entries || [])].reverse();
  const entries = [];
  for (const item of chronological) {
    if (item.status !== 'ok') continue;
    const detail = getHistory(item.id);
    const question = String(detail?.question || '').trim();
    const answer = String(detail?.answer || '').trim();
    if (!question || !answer) continue;
    entries.push({
      id: String(detail.id || item.id || ''),
      at: String(detail.at || item.at || ''),
      source: String(detail.source || item.source || 'manual'),
      kind: String(detail.kind || item.kind || 'qa'),
      question,
      answer,
    });
  }
  return entries.slice(-Math.max(1, Number(max) || MAX_RESTORED_ROUNDS));
}

function applyRestoredEntries(entries) {
  const prior = [];
  for (const item of entries) {
    prior.push(`问：${item.question}`);
    prior.push(`答：${item.answer}`);
  }
  conversation = prior.slice(-MAX_RESTORED_ROUNDS * 2);
  conversationSessionId = getActiveInterviewSession().id;
  return conversation.length / 2;
}

// 告诉悬浮窗该显示什么：mode = session（回放本场历史）/ new（全新场次）/ ephemeral（临时窗口）
function broadcastConversationRestored(mode, entries = [], { contextCount = entries.length } = {}) {
  const session = getActiveInterviewSession();
  broadcast('llm:restored', {
    mode,
    session: { ...session },
    entries,
    // entries 是给人看的回放列表；contextCount 是真正进大模型上下文的轮数（最多 20）
    restoredCount: entries.length,
    contextCount,
  });
}

// 「继续当前场次」：上下文为空或不属于本场次时，从历史恢复并回放到悬浮窗
function restoreActiveSessionContext({ force = false } = {}) {
  const session = getActiveInterviewSession();
  if (session.ephemeral) {
    return { ok: false, ephemeral: true, error: '临时窗口不载入场次历史' };
  }
  if (!force && conversation.length && conversationSessionId === session.id) {
    return { ok: true, skipped: true, restoredCount: conversation.length / 2, entries: [] };
  }
  // 回放给人看的是整场问答；进大模型上下文的仍然只有最近 MAX_RESTORED_ROUNDS 轮
  const entries = readSessionQaEntries(session.id, { max: 200 });
  const restoredCount = applyRestoredEntries(entries);
  broadcastConversationRestored('session', entries, { contextCount: restoredCount });
  pushState();
  return { ok: true, restoredCount, displayCount: entries.length, entries };
}

function startNewInterviewSession({ title = '', resetContext = true, ephemeral = false } = {}) {
  persistActiveSessionMeta({ ended: true });
  activeInterviewSession = createFreshSessionDescriptor(title, { ephemeral });
  setRecordingEphemeral(ephemeral);
  pipelineObserver.reset();
  if (resetContext) {
    // 不再广播「已清空」：由 llm:restored 告诉悬浮窗该显示什么
    clearConversationState({ notify: false, silent: true });
    broadcastConversationRestored(ephemeral ? 'ephemeral' : 'new', []);
  } else {
    resetInterviewerWindowState('new-session');
  }
  pushState();
  return { ...activeInterviewSession };
}

function renameInterviewSession({ id = '', title = '' } = {}) {
  const cleanTitle = String(title || '').trim().slice(0, 120);
  if (!cleanTitle) return { ok: false, error: '场次名称不能为空' };
  const currentSession = getActiveInterviewSession();
  const targetId = String(id || currentSession.id || '').trim();
  if (!targetId || targetId === currentSession.id) {
    currentSession.title = cleanTitle;
    persistActiveSessionMeta({ ended: false });
    pushState();
    return { ok: true, session: { ...currentSession } };
  }
  const updated = updateHistorySessionMeta({ id: targetId, title: cleanTitle });
  if (!updated) return { ok: false, error: '未找到该面试场次' };
  pushState();
  return { ok: true, session: updated };
}

function switchInterviewSession(sessionId) {
  const targetId = String(sessionId || '').trim();
  if (!targetId) return { ok: false, error: '场次 ID 无效' };
  const currentSession = getActiveInterviewSession();
  if (targetId === currentSession.id) {
    const restored = restoreActiveSessionContext();
    return {
      ok: true,
      session: { ...currentSession },
      restoredCount: restored.restoredCount || 0,
      displayCount: restored.displayCount || restored.restoredCount || 0,
      skipped: Boolean(restored.skipped),
    };
  }
  const res = listHistory({ sessionId: targetId, limit: 200 });
  const targetSummary = (res.sessions || []).find((item) => item.id === targetId);
  if (!targetSummary) return { ok: false, error: '未找到该面试场次记录' };

  persistActiveSessionMeta({ ended: true });
  activeInterviewSession = {
    id: targetId,
    title: targetSummary.title || defaultSessionTitle(),
    startedAt: targetSummary.startedAt || new Date().toISOString(),
    endedAt: '',
    qaCount: Number(targetSummary.qaCount) || 0,
    ephemeral: false,
  };
  setRecordingEphemeral(false);
  pipelineObserver.reset();
  clearConversationState({ notify: false, silent: true });
  const entries = readSessionQaEntries(targetId, { max: 200 });
  const restoredCount = applyRestoredEntries(entries);
  broadcastConversationRestored('session', entries, { contextCount: restoredCount });
  pushState();
  return { ok: true, session: { ...activeInterviewSession }, restoredCount, displayCount: entries.length };
}

function endEphemeralSession() {
  if (!isEphemeralSession()) return { ok: false, error: '当前不是临时场次' };
  // 收音也要停：临时窗口关闭后不应再有麦克风/系统声在后台采集
  if (audioActive || currentAudioSession) setAudioActive(false);
  clearConversationState({ notify: false, silent: true });
  activeInterviewSession = createFreshSessionDescriptor();
  setRecordingEphemeral(false);
  pipelineObserver.reset();
  broadcastConversationRestored('new', []);
  pushState();
  broadcast('app:toast', '临时窗口已结束：未保留任何文件');
  return { ok: true, session: { ...activeInterviewSession } };
}

function persistConfig(patch) {
  const prevInterviewer = normalizeAudioSource(getConfig().audio?.interviewerSource, 'loopback');
  const next = saveConfig(patch);
  const nextInterviewer = normalizeAudioSource(next.audio?.interviewerSource, 'loopback');
  if (nextInterviewer !== prevInterviewer) {
    interviewerEpoch += 1;
    interviewerSwitchedAt = Date.now();
    currentAudioSession?.merger?.clear('interviewer-switched');
    log.info('interviewer source switched', {
      from: prevInterviewer,
      to: nextInterviewer,
      interviewerEpoch,
    });
  }
  return next;
}

function state() {
  const config = getConfig();
  const visibleConfig = publicConfig(config);
  return {
    window: {
      opacity: config.window.opacity,
      alwaysOnTop: config.window.alwaysOnTop,
      clickThrough: config.window.clickThrough,
      contentProtection: config.window.contentProtection,
      teleprompter: Boolean(config.window.teleprompter),
      answerFontSize: Number(config.window.answerFontSize) || 14,
      visible: Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()),
    },
    audio: {
      active: audioActive,
      state: audioState,
      sessionId: currentAudioSession?.id || 0,
      restartPending: audioRestartPending,
      source: config.audio.source,
      requestedSource: currentAudioSession?.requestedSource || config.audio.source,
      actualSources: currentAudioSession?.activeSources || [],
      degraded: Boolean(currentAudioSession?.degraded),
      fallbackFrom: currentAudioSession?.fallbackFrom || '',
      fallbackMessage: currentAudioSession?.fallbackMessage || '',
      interviewerSource: normalizeAudioSource(config.audio?.interviewerSource, 'loopback'),
      asrProtocol: currentAudioSession?.asrProtocol || resolveAsrProtocol(config.asr),
      queueDepth: currentAudioSession?.queue?.depth?.() || 0,
      captureMode: config.audio?.captureMode === 'single-manual' ? 'single-manual' : 'channel',
      triggerMode: config.audio?.triggerMode === 'hold' ? 'hold' : 'toggle',
      holdSupported: holdKeySupported(),
      interviewerWindow: {
        active: Boolean(interviewerWindow.active),
        openedAt: Number(interviewerWindow.openedAt) || 0,
        closedAt: Number(interviewerWindow.closedAt) || 0,
      },
      interviewerCooldownUntil,
    },
    services: serviceStatus,
    shortcuts: config.shortcuts,
    session: { ...getActiveInterviewSession() },
    telemetry: pipelineObserver.snapshot(),
    security: {
      secretStorageAvailable: isSecretStorageReady(),
      warning: getSecretStorageWarning(),
    },
    appVersion: app.getVersion(),
    projectUrl: currentProjectUrl(),
    modelPresets: visibleConfig.modelPresets,
    config: visibleConfig,
  };
}

function broadcast(channel, payload) {
  // 悬浮窗与工作台都要收到同一份状态 / 事件（工作台里的「面试会议」页就是靠这个做镜像）
  for (const win of [mainWindow, workspaceWindow]) {
    if (win && !win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function pushState() {
  const current = state();
  broadcast('app:state', current);
  tray?.update(current);
}

function publishServiceStatus(next) {
  serviceStatus = next;
  broadcast('service:status', serviceStatus);
  pushState();
  return serviceStatus;
}

async function refreshServiceStatus() {
  if (serviceCheckPromise) return serviceCheckPromise;
  serviceCheckPromise = (async () => {
    try {
      return publishServiceStatus(await checkServices());
    } catch (error) {
      log.warn('service health check failed', { error: error.message });
      return publishServiceStatus({
        asr: {
          service: 'asr',
          state: 'down',
          ok: false,
          error: '健康检查失败',
          hint: error.message,
        },
        llm: {
          service: 'llm',
          state: 'down',
          ok: false,
          error: '健康检查失败',
          hint: error.message,
        },
        checkedAt: new Date().toISOString(),
      });
    } finally {
      serviceCheckPromise = null;
    }
  })();
  return serviceCheckPromise;
}

async function startupServices() {
  const config = getConfig();
  try {
    const before = await checkAsrHealth();
    if (!before.ok && config.asr.autoStartLocal !== false) {
      serviceStatus = {
        ...serviceStatus,
        asr: {
          ...before,
          state: 'starting',
          message: '正在启动本地 ASR…',
        },
      };
      broadcast('service:status', serviceStatus);
      const result = await ensureLocalAsr();
      if (!result.ok && !result.disabled && !result.skipped) {
        broadcast('service:alert', {
          kind: 'asr',
          message: result.error || '本地 ASR 启动失败',
          hint: result.hint || '',
        });
      }
    }
  } catch (error) {
    log.warn('startup ASR lifecycle failed', { error: error.message });
  }
  await refreshServiceStatus();
}

function applyFlags(patch, { persist = true } = {}) {
  const config = getConfig();
  const next = { ...config.window, ...patch };
  if (persist) {
    try {
      saveConfig({ window: next });
    } catch (error) {
      log.warn('persist window flags failed', { error: error.message });
      config.window = next;
    }
  }
  if (mainWindow && !mainWindow.isDestroyed()) applyWindowFlags(mainWindow, next);
  pushState();
  return next;
}

function toggleWindow() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.isVisible()) mainWindow.hide();
  else {
    mainWindow.showInactive();
    mainWindow.setAlwaysOnTop(getConfig().window.alwaysOnTop, 'screen-saver');
  }
  pushState();
}

async function runScreenshot(reason = 'manual') {
  return captureScreenshot(reason, { analyze: false });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function restoreMainWindow() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.showInactive();
    mainWindow.setAlwaysOnTop(getConfig().window.alwaysOnTop, 'screen-saver');
  }
}

function cropCapture(capture, rect) {
  const bounds = capture.display.bounds;
  const size = capture.image.getSize();
  const scaleX = size.width / bounds.width;
  const scaleY = size.height / bounds.height;
  const x = Math.max(0, Math.min(size.width - 1, Math.round(rect.x * scaleX)));
  const y = Math.max(0, Math.min(size.height - 1, Math.round(rect.y * scaleY)));
  const width = Math.max(1, Math.min(size.width - x, Math.round(rect.width * scaleX)));
  const height = Math.max(1, Math.min(size.height - y, Math.round(rect.height * scaleY)));
  return capture.image.crop({ x, y, width, height });
}

function buildInitialRegionRects(captures, config) {
  const initialRects = {};
  if (config.capture?.rememberRegion === false) return initialRects;
  for (const capture of captures) {
    const stored = findStoredRegion(
      config.capture?.regions,
      capture.display.id,
    );
    const rect = storedRegionToRect(capture.display, stored);
    if (rect) initialRects[String(capture.display.id)] = rect;
  }
  return initialRects;
}

function rememberCaptureRegion(display, rect) {
  const config = getConfig();
  if (config.capture?.rememberRegion === false) return null;
  const regions = updateStoredRegions(config.capture?.regions, display, rect);
  try {
    saveConfig({ capture: { regions } });
    pushState();
  } catch (error) {
    log.warn('remember capture region failed', { error: error.message });
  }
  return regions;
}

async function captureScreenshot(
  reason = 'manual',
  {
    analyze = false,
    onAnswer = null,
    scope = null,
    allowAnswer = analyze,
    testRect = null,
    persistRegion = true,
    recordHistory = true,
  } = {},
) {
  if (captureInFlight) {
    broadcast('capture:error', { reason, message: '已有截图操作正在进行' });
    return { ok: false, error: '已有截图操作正在进行' };
  }

  captureInFlight = { analyze };
  const revision = conversationRevision;
  const requestSequence = answerRequestSequence;
  const config = getConfig();
  // 临时（无痕）场次：截图只走临时分析目录，分析完即删
  const ephemeralCapture = isEphemeralSession();
  const answerMode = normalizeAnswerMode(config.llm.answerMode);
  const allowAnswerUpload = answerMode !== 'local-recall' && config.capture.uploadAnswerScreenshots === true;
  const selectedScope = scope || config.capture.scope || 'region';
  broadcast('capture:started', { reason, analyze, scope: selectedScope });
  const wasVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  let restored = false;
  let result;
  let shouldAnalyze = Boolean(analyze);

  const restore = () => {
    if (restored) return;
    restored = true;
    if (wasVisible) restoreMainWindow();
  };

  try {
    if (wasVisible) {
      mainWindow.hide();
      await delay(140);
    }

    if (selectedScope === 'region') {
      const captures = await captureAllDisplays();
      const picked = await pickRegion(captures, {
        allowAnswer: Boolean(allowAnswer),
        testRect,
        initialRects: buildInitialRegionRects(captures, config),
      });
      if (!picked) {
        restore();
        broadcast('capture:cancelled', { reason });
        return { ok: false, cancelled: true };
      }
      const image = cropCapture(picked.capture, picked.rect);
      const shouldAnalyzeRegion = Boolean(allowAnswer) && picked.action === 'answer';
      const persist =
        !ephemeralCapture && (config.capture.saveScreenshots !== false || !shouldAnalyzeRegion);
      const shouldUpload = shouldAnalyzeRegion
        ? allowAnswerUpload
        : true;
      result = await saveScreenshotImage(image, {
        display: picked.capture.display,
        persist,
        upload: shouldUpload,
      });
      result.scope = 'region';
      result.displayId = picked.capture.display.id;
      result.rect = picked.rect;
      shouldAnalyze = shouldAnalyzeRegion;
      if (persistRegion) rememberCaptureRegion(picked.capture.display, picked.rect);
    } else {
      const display =
        config.capture.display === 'primary'
          ? screen.getPrimaryDisplay()
          : displayAtCursor();
      const captured = await captureDisplay(display, {
        displayCount: screen.getAllDisplays().length,
      });
      result = await saveScreenshotImage(captured.image, {
        display: captured.display,
        persist: !ephemeralCapture && (config.capture.saveScreenshots !== false || !analyze),
        upload: analyze ? allowAnswerUpload : undefined,
      });
      result.scope = 'display';
      result.displayId = display.id;
      shouldAnalyze = Boolean(analyze);
    }
  } catch (error) {
    log.error('screenshot failed', { error: error.message });
    broadcast('capture:error', { reason, message: error.message });
    return { ok: false, error: error.message };
  } finally {
    captureInFlight = null;
    restore();
  }

  // 不做分析时临时目录里的图也要删掉（临时场次、以及关闭了「保存截图」的情况）
  if (result && result.persisted === false && !shouldAnalyze) {
    await removeAnalysisFile(result.filePath);
  }

  const analyzeCurrent = shouldAnalyze &&
    revision === conversationRevision &&
    requestSequence === answerRequestSequence;
  broadcast('capture:done', { ...result, analyze: analyzeCurrent });
  if (shouldAnalyze) {
    try {
      if (analyzeCurrent) {
        const outcome = await answerScreenshot(result, { recordHistory, answerMode });
        if (onAnswer) await onAnswer(outcome, result);
      }
    } catch (error) {
      if (revision === conversationRevision) {
        log.error('screenshot answer failed', { error: error.message });
        broadcast('vision:error', { message: error.message, filePath: result.filePath });
      }
    } finally {
      if (result.persisted === false) await removeAnalysisFile(result.filePath);
    }
  }
  return result;
}

function ensureAudioWindow() {
  if (audioWindow && !audioWindow.isDestroyed()) return audioWindow;
  const win = createAudioWindow();
  audioWindow = win;
  lockWindowNavigation(win, audioWindowUrl);
  audioWindowReady = false;
  win.webContents.once('did-finish-load', () => {
    if (audioWindow === win) audioWindowReady = true;
  });
  win.once('closed', () => {
    if (audioWindow !== win) return;
    audioWindowReady = false;
    audioWindow = null;
    const session = currentAudioSession;
    if (session) {
      session.controller.abort();
      finalizeAudioSession(session.id);
    } else {
      clearTimeout(audioStopTimer);
      audioStopTimer = null;
      audioActive = false;
      audioState = 'stopped';
      pushState();
    }
  });
  return audioWindow;
}

function listAudioDevices({ requestPermission = false } = {}) {
  const win = ensureAudioWindow();
  const requestId = ++audioDeviceRequestId;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      audioDeviceWaiters.delete(requestId);
      resolve({
        inputs: [],
        outputs: [],
        permissionError: '设备枚举超时',
      });
    }, 6000);
    audioDeviceWaiters.set(requestId, { resolve, timer });

    const send = () => {
      if (!win || win.isDestroyed()) {
        clearTimeout(timer);
        audioDeviceWaiters.delete(requestId);
        resolve({ inputs: [], outputs: [], permissionError: '音频窗口不可用' });
        return;
      }
      win.webContents.send('audio:list-devices', {
        requestId,
        requestPermission: Boolean(requestPermission),
      });
    };
    if (!audioWindowReady || win.webContents.isLoading()) {
      win.webContents.once('did-finish-load', send);
    }
    else send();
  });
}

function isAudioSessionCurrent(sessionId) {
  return Boolean(
    currentAudioSession &&
      currentAudioSession.id === Number(sessionId) &&
      currentAudioSession.status !== 'stopped',
  );
}

function isAudioSessionActive(sessionId) {
  return Boolean(
    currentAudioSession &&
      currentAudioSession.id === Number(sessionId) &&
      currentAudioSession.status === 'capturing',
  );
}

function finalizeAudioSession(sessionId) {
  if (!currentAudioSession || currentAudioSession.id !== Number(sessionId)) return;
  const { failed, queue, realtime, merger } = currentAudioSession;
  queue?.clear('session-stopped');
  merger?.clear('session-stopped');
  realtime?.close();
  try {
    recordingStore.stopSession(sessionId);
  } catch (error) {
    log.warn('recording finalize failed', { error: error.message });
  }
  currentAudioSession = null;
  resetInterviewerWindowState('session-finished');
  stopHoldKeyWatcher();
  clearTimeout(audioStopTimer);
  audioStopTimer = null;
  audioActive = false;
  audioState = failed ? 'error' : 'stopped';
  lastPartialKeyText.clear();
  const restart = audioRestartPending;
  audioRestartPending = false;
  if (restart) setAudioActive(true);
  else pushState();
}

function forceReleaseAudioSession(sessionId) {
  if (!currentAudioSession || currentAudioSession.id !== Number(sessionId)) return;
  log.warn('audio stop timed out; destroying capture window', { sessionId });
  audioState = 'stopping';
  if (audioWindow && !audioWindow.isDestroyed()) {
    audioWindow.destroy();
  } else {
    finalizeAudioSession(sessionId);
  }
}

function stopAudioSession({ reason = 'toggle' } = {}) {
  resetInterviewerWindowState('session-stop');
  stopHoldKeyWatcher();
  const session = currentAudioSession;
  if (!session) {
    audioActive = false;
    audioState = 'stopped';
    pushState();
    return false;
  }
  if (session.status === 'stopping') {
    pushState();
    return false;
  }
  session.status = 'stopping';
  session.controller.abort();
  audioActive = false;
  audioState = 'stopping';
  if (partialAbort) {
    partialAbort.abort();
    partialAbort = null;
    partialBusy = false;
  }
  lastPartialKeyText.clear();
  if (llmAbort && llmAudioSessionId === session.id) llmAbort.abort();
  session.queue?.clear('session-stopped');
  session.merger?.clear('session-stopped');
  session.realtime?.close();
  try {
    recordingStore.stopSession(session.id);
  } catch (error) {
    log.warn('recording stop failed', { error: error.message });
  }
  if (audioWindow && !audioWindow.isDestroyed()) {
    stopAudioCapture(audioWindow, session.id);
  }
  clearTimeout(audioStopTimer);
  audioStopTimer = setTimeout(() => forceReleaseAudioSession(session.id), 6000);
  log.info('audio session stopping', { sessionId: session.id, reason });
  pushState();
  return false;
}

function recordSegmentDiscard({
  sessionId = 0,
  utteranceId = 0,
  source = '',
  reason = 'discarded',
  queueWaitMs = 0,
  ageMs = 0,
  elapsedMs = 0,
  text = '',
} = {}) {
  pipelineObserver.recordDiscard(reason);
  if (collectAudioTelemetry) {
    testTelemetry.discards.push({
      sessionId,
      utteranceId,
      source,
      reason,
      queueWaitMs,
      ageMs,
      elapsedMs,
      text,
    });
  }
  log.info('segment discarded', {
    sessionId,
    utteranceId,
    source: source || undefined,
    reason,
    queueWaitMs,
    ageMs,
    elapsedMs,
    chars: text ? text.length : 0,
  });
  broadcast('asr:discarded', {
    sessionId,
    utteranceId,
    source,
    reason,
    queueWaitMs,
    ageMs,
    elapsedMs,
    at: Date.now(),
  });
}

function isManualCaptureMode() {
  return (getConfig().audio?.captureMode || 'channel') === 'single-manual';
}

function currentTriggerMode() {
  return getConfig().audio?.triggerMode === 'hold' ? 'hold' : 'toggle';
}

function stopHoldKeyWatcher() {
  if (holdKeyWatcher) {
    try {
      holdKeyWatcher.stop();
    } catch (error) {
      log.warn('hold key watcher stop failed', { error: error.message });
    }
    holdKeyWatcher = null;
  }
}

function startHoldKeyWatcherIfNeeded() {
  stopHoldKeyWatcher();
  if (!isManualCaptureMode() || currentTriggerMode() !== 'hold' || !audioActive) return;
  if (!holdKeySupported()) {
    broadcast('app:toast', {
      type: 'warn',
      message: '当前系统不支持全局“按住说话”，请改用主窗按钮，或在设置里把触发方式切换为“按一下开关”。',
    });
    return;
  }
  const accelerator = String(getConfig().shortcuts?.toggleInterviewer || '').trim();
  if (!accelerator) return;
  try {
    holdKeyWatcher = createHoldKeyWatcher({
      accelerator,
      onDown: () => setHeldInterviewerControl('keyboard', true),
      onUp: () => setHeldInterviewerControl('keyboard', false),
      onError: (error) => {
        setHeldInterviewerControl('keyboard', false);
        log.warn('hold key watcher error', { error: error?.message || String(error) });
        broadcast('app:toast', {
          type: 'warn',
          message: '全局“按住说话”监听失败，已退回主窗按钮操作。',
        });
        stopHoldKeyWatcher();
      },
    });
  } catch (error) {
    log.warn('hold key watcher start failed', { error: error.message });
    broadcast('app:toast', {
      type: 'warn',
      message: '全局“按住说话”启动失败，请改用主窗按钮或切换为“按一下开关”。',
    });
  }
}

function splitInterviewerAudio(at) {
  const session = currentAudioSession;
  if (session?.status !== 'capturing' || !audioWindow || audioWindow.isDestroyed()) return;
  audioWindow.webContents.send('audio:interviewer-boundary', { sessionId: session.id, at });
}

function resetInterviewerWindowState(reason = 'reset') {
  const wasActive = interviewerWindow.active;
  heldInterviewerControls.clear();
  interviewerWindow = { active: false, openedAt: 0, closedAt: 0 };
  interviewerWindows = [];
  interviewerCooldowns = [];
  interviewerCooldownUntil = 0;
  if (wasActive) {
    splitInterviewerAudio(Date.now());
    log.info('interviewer window reset', { reason });
  }
}

function openInterviewerWindow(reason = 'manual') {
  if (!isManualCaptureMode()) return false;
  if (!audioActive) {
    broadcast('app:toast', { type: 'info', message: '请先点「开始收音」，再开启面试官发言' });
    return false;
  }
  if (interviewerWindow.active) return true;
  const openedAt = Date.now();
  if (openedAt < interviewerCooldownUntil) {
    broadcast('app:toast', { type: 'info', message: '刚作答完，正在冷却，请稍后再开启面试官发言' });
    return false;
  }
  interviewerWindows = interviewerWindows.filter(({ closedAt }) =>
    closedAt >= openedAt - INTERVIEWER_HISTORY_MS,
  );
  interviewerWindow = {
    id: ++nextInterviewerWindowId,
    active: true,
    openedAt,
    closedAt: 0,
    lastSpeechAt: openedAt,
    answered: false,
    openedByToggle: reason !== 'hold-down',
  };
  interviewerWindows.push(interviewerWindow);
  splitInterviewerAudio(openedAt);
  log.info('interviewer window opened', { reason });
  if (!['hold-down', 'hold-up'].includes(reason)) {
    broadcast('app:toast', { type: 'info', message: '面试官发言已开始，正在监听' });
  }
  broadcast('audio:interviewer', {
    active: true,
    openedAt,
    captureMode: 'single-manual',
    triggerMode: currentTriggerMode(),
  });
  pushState();
  return true;
}

function closeInterviewerWindow(reason = 'manual', { auto = false } = {}) {
  if (!interviewerWindow.active) return false;
  const closedAt = Date.now();
  interviewerWindow.active = false;
  heldInterviewerControls.clear();
  interviewerWindow.closedAt = closedAt;
  splitInterviewerAudio(closedAt);
  log.info('interviewer window closed', { reason, auto });
  if (reason !== 'hold-up' && reason !== 'trigger-changed' && reason !== 'session-stop' && reason !== 'reset') {
    const message = reason === 'answered'
      ? '已开始作答，面试官发言自动结束'
      : reason === 'auto-exit'
        ? '长时间静音，面试官发言已自动结束'
        : '面试官发言已结束';
    broadcast('app:toast', { type: 'info', message });
  }
  broadcast('audio:interviewer', {
    active: false,
    openedAt: interviewerWindow.openedAt,
    closedAt,
    captureMode: getConfig().audio?.captureMode || 'channel',
    triggerMode: currentTriggerMode(),
  });
  pushState();
  return true;
}

function toggleInterviewerWindow(reason = 'toggle') {
  if (!isManualCaptureMode()) {
    broadcast('app:toast', {
      type: 'info',
      message: '当前是“通道分离”模式。把收音模式切到“同房间手动门控”后，这个开关才生效。',
    });
    return false;
  }
  if (interviewerWindow.active) closeInterviewerWindow(reason);
  else openInterviewerWindow(reason);
  return interviewerWindow.active;
}

function setHeldInterviewerControl(control, active) {
  if (!active) {
    if (!heldInterviewerControls.delete(control) || heldInterviewerControls.size) return false;
    return closeInterviewerWindow('hold-up');
  }
  if (!interviewerWindow.active && !openInterviewerWindow('hold-down')) return false;
  if (heldInterviewerControls.size || !interviewerWindow.openedByToggle) {
    heldInterviewerControls.add(control);
  }
  return true;
}

function setInterviewerWindowActive(active, reason = 'ipc') {
  if (!isManualCaptureMode()) return false;
  if (currentTriggerMode() === 'hold') return setHeldInterviewerControl('button', active);
  return active ? openInterviewerWindow(reason) : closeInterviewerWindow(reason);
}

function manualGateParamsFor(capturedAt, meta = {}) {
  if (!isManualCaptureMode()) return { captureMode: 'channel' };
  const startedAt = Number(meta.speechStartedAt) || capturedAt;
  const endedAt = Number(meta.speechEndedAt) || capturedAt;
  const window = interviewerWindows.findLast(({ openedAt, closedAt, active }) =>
    startedAt >= openedAt && (active || endedAt <= closedAt),
  );
  const cooldown = interviewerCooldowns.findLast(({ startedAt: start, endsAt }) =>
    startedAt < endsAt && endedAt >= start,
  );
  return {
    captureMode: 'single-manual',
    inInterviewerWindow: Boolean(window && !window.answered),
    interviewerWindowId: window?.id || 0,
    cooldownUntil: cooldown?.endsAt || 0,
    now: startedAt,
  };
}

function applyAudioConfigChange(previous, next) {
  const captureKeys = [
    'source', 'captureMode', 'inputDeviceId', 'echoCancellation', 'sampleRate',
    'partialTranscription', 'partialIntervalMs', 'partialMinSeconds', 'partialWindowSeconds',
    'vadThreshold', 'speechOnsetBlocks', 'silenceMs', 'minSegmentSeconds', 'maxSegmentSeconds',
  ];
  const asrKeys = ['protocol', 'url', 'model', 'language', 'prompt', 'apiKey', 'apiKeyOrigin'];
  const restart = captureKeys.some((key) => previous.audio[key] !== next.audio[key]) ||
    asrKeys.some((key) => previous.asr[key] !== next.asr[key]) ||
    previous.network.localOnly !== next.network.localOnly;
  if (audioActive && restart) {
    stopAudioSession({ reason: 'config-changed' });
    setAudioActive(true);
    return;
  }
  if (
    previous.audio.triggerMode !== next.audio.triggerMode ||
    previous.shortcuts.toggleInterviewer !== next.shortcuts.toggleInterviewer
  ) {
    resetInterviewerWindowState('trigger-changed');
    startHoldKeyWatcherIfNeeded();
  }
}

function setAudioActive(active) {
  if (!active) {
    audioRestartPending = false;
    return stopAudioSession();
  }
  if (currentAudioSession?.status === 'stopping') {
    audioRestartPending = true;
    pushState();
    return true;
  }
  if (currentAudioSession) return true;
  const config = getConfig();
  const requestedSource = normalizeAudioSource(config.audio.source, 'loopback');
  const realtimeAsr = isRealtimeAsrConfig(config.asr);
  const session = {
    id: ++nextAudioSessionId,
    controller: new AbortController(),
    status: 'starting',
    requestedSource,
    activeSources: [],
    degraded: false,
    fallbackFrom: '',
    fallbackMessage: '',
    asrProtocol: resolveAsrProtocol(config.asr),
    queue: null,
    realtime: null,
    merger: null,
  };
  session.merger = createSegmentMerger({
    enabled: () => getConfig().asr?.mergeShortSegments !== false,
    windowMs: () => {
      const raw = Number(getConfig().asr?.mergeWindowMs);
      return Number.isFinite(raw) ? raw : 800;
    },
    immediateChars: () => Number(getConfig().asr?.mergeImmediateChars) || 6,
    onFlush: (entry) => dispatchVoiceMergeResult(entry, session),
    onDrop: (dropped, reason) =>
      log.info('merge buffer cleared', {
        sessionId: session.id,
        source: dropped.source || undefined,
        utteranceIds: dropped.utteranceIds,
        reason,
        chars: dropped.text.length,
      }),
  });
  if (realtimeAsr) {
    session.realtime = createRealtimeAsrManager({
      sessionId: session.id,
      signal: session.controller.signal,
      onPartial: (partial) =>
        publishPartialTranscript({
          session,
          source: partial.source,
          utteranceId: partial.utteranceId,
          text: partial.text,
          elapsedMs: partial.elapsedMs,
          clearRevision: partial.clearRevision,
          meta: {
            utteranceId: partial.utteranceId,
            revision: partial.revision,
            bufferedMs: partial.bufferedMs,
            durationMs: partial.bufferedMs,
            rms: partial.rms,
            peak: partial.peak,
          },
        }),
      onFinal: (final) =>
        finalizeTranscribedSegment({
          session,
          source: final.source,
          utteranceId: final.utteranceId,
          text: final.text,
          elapsedMs: final.elapsedMs,
          queueWaitMs: final.queueWaitMs,
          capturedAt: final.capturedAt,
          clearRevision: final.clearRevision,
          interviewerEpoch: final.interviewerEpoch,
          meta: {
            durationMs: final.durationMs,
            speechMs: final.speechMs,
            endReason: final.endReason,
            rms: final.rms,
            peak: final.peak,
            utteranceId: final.utteranceId,
            source: final.source,
            capturedAt: final.capturedAt,
            speechStartedAt: final.speechStartedAt,
            speechEndedAt: final.speechEndedAt,
            firstPartialMs: final.firstPartialMs,
            usage: final.usage,
          },
        }),
      onError: (error, info = {}) =>
        reportAsrError(error, {
          session,
          source: info.source || '',
          utteranceId: Number(info.utteranceId) || 0,
          capturedAt: Number(info.capturedAt) || Date.now(),
          queueWaitMs: 0,
          meta: {
            durationMs: info.durationMs,
            speechMs: info.speechMs,
            utteranceId: info.utteranceId,
            source: info.source,
          },
        }),
      onDiscard: (info) => recordSegmentDiscard(info),
    });
  } else {
    session.queue = createAsrSegmentQueue({
      maxQueueSize: () => Number(getConfig().audio.maxQueueSize) || 4,
      maxSegmentAgeMs: () => Number(getConfig().asr.maxSegmentAgeMs) || 12000,
      onProcess: (item) => handleSegment(item, session),
      onDiscard: (info) =>
        recordSegmentDiscard({
          sessionId: session.id,
          utteranceId: info.utteranceId,
          source: info.source,
          reason: info.reason,
          queueWaitMs: info.queueWaitMs,
          ageMs: info.ageMs,
        }),
    });
  }
  currentAudioSession = session;
  try {
    const interviewSession = getActiveInterviewSession();
    recordingStore.startSession({
      audioSessionId: session.id,
      sessionKey: interviewSession.id,
      title: interviewSession.title,
    });
  } catch (error) {
    log.warn('recording session start failed', { error: error.message });
  }
  clearTimeout(audioStopTimer);
  audioStopTimer = null;
  audioActive = true;
  audioState = 'starting';
  resetInterviewerWindowState('session-start');
  startHoldKeyWatcherIfNeeded();
  lastPartialKeyText.clear();
  const win = ensureAudioWindow();
  const send = () => {
    if (currentAudioSession !== session || session.status !== 'starting') return;
    startAudioCapture(
      win,
      {
        ...getConfig().audio,
        streamRealtime: realtimeAsr,
        recording: { audio: getConfig().recording?.keepEnabled !== false },
      },
      session.id,
    );
  };
  if (!audioWindowReady || win.webContents.isLoading()) {
    win.webContents.once('did-finish-load', send);
  } else {
    send();
  }
  log.info('audio session starting', {
    sessionId: session.id,
    source: requestedSource,
    asrProtocol: session.asrProtocol,
  });
  if (realtimeAsr) {
    const setup = validateRealtimeAsrSetup(config.asr);
    if (!setup.ok) {
      log.warn('realtime ASR setup invalid on audio start', {
        sessionId: session.id,
        code: setup.code,
        error: setup.error,
      });
      publishServiceStatus({
        ...serviceStatus,
        asr: {
          service: 'asr',
          ok: false,
          state: 'down',
          verified: false,
          reachability: 'config',
          endpoint: String(config.asr?.url || ''),
          latencyMs: 0,
          checkedAt: new Date().toISOString(),
          error: setup.error,
          hint: setup.hint,
        },
        checkedAt: new Date().toISOString(),
      });
      broadcast('service:alert', {
        kind: 'asr',
        message: setup.error,
        hint: setup.hint,
      });
      broadcast('asr:error', {
        sessionId: session.id,
        source: requestedSource,
        message: setup.error,
        hint: setup.hint,
        meta: { source: requestedSource, preflight: true },
      });
    }
  } else if (isLocalAsrConfigured() && config.asr.autoStartLocal !== false) {
    void ensureLocalAsr();
  }
  pushState();
  return true;
}

function publishPartialTranscript({
  session,
  source = '',
  utteranceId = 0,
  text,
  elapsedMs = 0,
  clearRevision,
  meta = {},
}) {
  const config = getConfig();
  if (
    !config.audio.partialTranscription ||
    !isAudioSessionActive(session.id) ||
    clearRevision !== conversationRevision
  ) {
    return;
  }
  const sourceKey = source || 'default';
  const quality = evaluateAsrText(text, {
    ...meta,
    hallucinationFilter: config.asr.hallucinationFilter,
  });
  if (!quality.accepted) return;
  const prev = lastPartialKeyText.get(sourceKey);
  if (prev && prev.utteranceId === utteranceId && prev.text === quality.text) {
    return;
  }
  lastPartialKeyText.set(sourceKey, { utteranceId, text: quality.text });
  if (collectAudioTelemetry) {
    testTelemetry.partials.push({
      text: quality.text,
      source,
      utteranceId,
      revision: meta?.revision || 0,
      elapsedMs,
    });
  }
  broadcast('asr:partial', {
    sessionId: session.id,
    source,
    text: quality.text,
    elapsedMs,
    at: Date.now(),
    utteranceId,
    revision: meta?.revision,
    bufferedMs: meta?.bufferedMs,
    windowStartMs: meta?.windowStartMs,
  });
}

function reportAsrError(error, { session, source = '', utteranceId = 0, capturedAt, queueWaitMs = 0, meta }) {
  if (session.controller.signal.aborted || !isAudioSessionActive(session.id)) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'aborted',
      queueWaitMs,
      ageMs: Math.max(0, Date.now() - capturedAt),
    });
    return;
  }
  const friendly = describeServiceError('asr', error, {
    url: getConfig().asr.url,
  });
  if (collectAudioTelemetry) {
    testTelemetry.errors.push({
      sessionId: session.id,
      utteranceId,
      source,
      message: friendly.message,
      detail: friendly.detail,
      queueWaitMs,
      ageMs: Math.max(0, Date.now() - capturedAt),
    });
  }
  log.error('transcription failed', {
    source: source || undefined,
    utteranceId,
    queueWaitMs,
    message: friendly.message,
    detail: friendly.detail,
  });
  broadcast('asr:error', {
    sessionId: session.id,
    source,
    message: friendly.message,
    hint: friendly.hint,
    meta,
  });
}

function triggerVoiceAnswer(
  text,
  { session, source = '', capturedAt = Date.now(), stageTiming = null, interviewerWindowId = 0 } = {},
) {
  latestAnsweredCapturedAt = Math.max(latestAnsweredCapturedAt, capturedAt);
  voiceQuestionDedup.record(text, { source });
  if (isManualCaptureMode()) {
    const cooldownMs = Math.max(0, Number(getConfig().audio?.answerCooldownMs) || 0);
    const answeredAt = Date.now();
    interviewerCooldownUntil = cooldownMs > 0 ? answeredAt + cooldownMs : 0;
    interviewerCooldowns = interviewerCooldowns.filter(({ endsAt }) =>
      endsAt >= answeredAt - INTERVIEWER_HISTORY_MS,
    );
    if (cooldownMs > 0) {
      interviewerCooldowns.push({ startedAt: answeredAt, endsAt: interviewerCooldownUntil });
    }
    const window = interviewerWindows.find(({ id }) => id === interviewerWindowId);
    const autoClose = window && getConfig().audio?.manualAutoCloseOnAnswer !== false;
    if (autoClose) window.answered = true;
    const closed = autoClose && window === interviewerWindow && closeInterviewerWindow('answered', { auto: true });
    if (!closed) pushState();
  }
  void ask(text, {
    source: 'voice',
    audioChannel: source,
    recordHistory: !modes.isAutomatedTest,
    audioSessionId: session.id,
    stageTiming: stageTiming ? { ...stageTiming, capturedAt } : { capturedAt },
  });
}

function evaluateVoiceDispatchDecision({
  text,
  source = '',
  session,
  config,
  capturedAt = 0,
  interviewerChanged = false,
  clearRevision,
  meta,
  now = Date.now(),
}) {
  const manualGate = manualGateParamsFor(capturedAt, meta);
  const channelGate = evaluateVoiceChannelGate({
    source,
    requestedSource: session.requestedSource,
    activeSources: session.activeSources,
    interviewerSource: config.audio.interviewerSource || 'loopback',
    autoAnswer: config.llm.autoAnswer,
    capturedAt,
    interviewerSwitchedAt,
    interviewerChanged,
    latestAnsweredCapturedAt,
    conversationClearedAt,
    conversationCleared: clearRevision !== conversationRevision,
    ...manualGate,
  });
  const questionGate = evaluateAutoAnswer(text, {
    autoAnswer: config.llm.autoAnswer,
    answerOnlyQuestions: config.llm.answerOnlyQuestions,
  });

  if (!channelGate.allowed) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: channelGate.filtered,
      reason: channelGate.reason,
      source: channelGate.source,
    };
  }

  if (!questionGate.isQuestion) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: true,
      source: channelGate.source,
    };
  }

  const answerInProgress = (llmAbort && !llmAbort.signal.aborted) || captureInFlight?.analyze;
  if (answerInProgress) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: true,
      reason: 'answer-in-progress',
      source: channelGate.source,
    };
  }

  const dedup = voiceQuestionDedup.evaluate(text, { now });
  if (dedup.duplicate) {
    return {
      ...questionGate,
      shouldAnswer: false,
      filtered: true,
      reason: 'duplicate-question',
      dedup,
      source: channelGate.source,
    };
  }

  return {
    ...questionGate,
    shouldAnswer: true,
    filtered: false,
    source: channelGate.source,
    interviewerWindowId: manualGate.interviewerWindowId,
  };
}

function recordAndBroadcastVoiceFinal({
  session,
  source = '',
  utteranceId = 0,
  text,
  elapsedMs = 0,
  queueWaitMs = 0,
  totalAgeMs = 0,
  meta = {},
  autoAnswer = true,
  gate,
  merging = false,
  mergedInto = 0,
  timing = null,
}) {
  pipelineObserver.recordAsrFinal({ timing });
  if (!merging && gate.filtered) {
    pipelineObserver.recordFiltered(gate.reason || 'filtered');
  }
  if (collectAudioTelemetry) {
    testTelemetry.finals.push({
      text,
      source,
      utteranceId,
      elapsedMs,
      queueWaitMs,
      ageMs: totalAgeMs,
      filtered: Boolean(gate.filtered),
      filterReason: gate.reason || '',
      shouldAnswer: Boolean(gate.shouldAnswer),
      merging: Boolean(merging),
      firstPartialMs: timing?.asrFirstPartialMs ?? null,
      peak: meta?.peak,
      rms: meta?.rms,
      durationMs: meta?.durationMs,
      speechMs: meta?.speechMs,
      endReason: meta?.endReason || '',
    });
  }
  log.info('segment transcribed', {
    sessionId: session.id,
    source: source || undefined,
    utteranceId,
    elapsedMs,
    queueWaitMs,
    ageMs: totalAgeMs,
    shouldAnswer: Boolean(gate.shouldAnswer),
    filterReason: gate.reason || '',
    merging: Boolean(merging) || undefined,
  });
  broadcast('asr:final', {
    sessionId: session.id,
    source,
    text,
    elapsedMs,
    queueWaitMs,
    ageMs: totalAgeMs,
    at: Date.now(),
    utteranceId,
    autoAnswer: Boolean(autoAnswer),
    answerable: Boolean(gate.isQuestion),
    filtered: Boolean(gate.filtered),
    filterReason: gate.reason || '',
    filterScore: Number(gate.score) || 0,
    merging: Boolean(merging),
    mergedInto: Number(mergedInto) || 0,
    timing: timing || null,
  });
  if (gate.filtered) {
    log.info('transcript filtered from auto-answer', {
      source: source || undefined,
      reason: gate.reason,
      chars: text.length,
      score: gate.score,
      similarity: gate.dedup?.ratio,
    });
  }
}

function dispatchVoiceMergeResult(entry, session) {
  if (!entry || !session) return;
  const totalAgeMs = Math.max(0, Date.now() - entry.capturedAt);
  const primaryUtteranceId = entry.utteranceIds[0] || entry.utteranceId || 0;
  if (!isAudioSessionActive(session.id)) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId: primaryUtteranceId,
      source: entry.source,
      reason: 'session-inactive',
      queueWaitMs: entry.queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs: entry.elapsedMs,
      text: entry.text,
    });
    return;
  }
  if (
    entry.clearRevision !== conversationRevision ||
    (conversationClearedAt > 0 && entry.capturedAt < conversationClearedAt)
  ) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId: primaryUtteranceId,
      source: entry.source,
      reason: 'stale-cleared',
      queueWaitMs: entry.queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs: entry.elapsedMs,
      text: entry.text,
    });
    return;
  }

  const latestConfig = getConfig();
  const gate = evaluateVoiceDispatchDecision({
    text: entry.text,
    source: entry.source,
    session,
    config: latestConfig,
    capturedAt: entry.capturedAt,
    interviewerChanged: entry.interviewerEpoch !== interviewerEpoch,
    clearRevision: entry.clearRevision,
    meta: entry.meta,
    now: Date.now(),
  });
  const mergeTiming = {
    vadMs: Number.isFinite(Number(entry.meta?.durationMs)) ? Number(entry.meta.durationMs) : null,
    vadSpeechMs: Number.isFinite(Number(entry.meta?.speechMs)) ? Number(entry.meta.speechMs) : null,
    queueWaitMs: Number.isFinite(Number(entry.queueWaitMs)) ? Number(entry.queueWaitMs) : null,
    asrFirstPartialMs:
      entry.meta?.firstPartialMs != null && Number.isFinite(Number(entry.meta.firstPartialMs))
        ? Number(entry.meta.firstPartialMs)
        : null,
    asrMs: Number.isFinite(Number(entry.elapsedMs)) ? Number(entry.elapsedMs) : null,
    mergeWaitMs: Number(entry.mergeWaitMs) || 0,
    mergedCount: Number(entry.mergedCount) || 1,
    asrProtocol: session.asrProtocol || '',
    audioSource: entry.source || '',
  };
  pipelineObserver.recordMerge({
    mergedCount: mergeTiming.mergedCount,
    mergeWaitMs: mergeTiming.mergeWaitMs,
  });
  if (gate.filtered) {
    pipelineObserver.recordFiltered(gate.reason || 'filtered');
  }

  if (collectAudioTelemetry) {
    testTelemetry.merges.push({
      text: entry.text,
      source: entry.source,
      utteranceId: primaryUtteranceId,
      utteranceIds: entry.utteranceIds,
      mergedCount: entry.mergedCount,
      mergeWaitMs: mergeTiming.mergeWaitMs,
      flushReason: entry.flushReason,
      filtered: gate.filtered,
      filterReason: gate.reason,
      shouldAnswer: gate.shouldAnswer,
      similarity: gate.dedup?.ratio || 0,
    });
  }
  log.info('merged transcript ready', {
    sessionId: session.id,
    source: entry.source || undefined,
    utteranceIds: entry.utteranceIds,
    mergedCount: entry.mergedCount,
    mergeWaitMs: mergeTiming.mergeWaitMs,
    flushReason: entry.flushReason,
    shouldAnswer: gate.shouldAnswer,
    filterReason: gate.reason || '',
  });
  broadcast('asr:merged', {
    sessionId: session.id,
    source: entry.source,
    text: entry.text,
    elapsedMs: entry.elapsedMs,
    queueWaitMs: entry.queueWaitMs,
    ageMs: totalAgeMs,
    at: Date.now(),
    utteranceId: primaryUtteranceId,
    latestUtteranceId: entry.utteranceId,
    utteranceIds: entry.utteranceIds,
    mergedCount: entry.mergedCount,
    mergeWaitMs: mergeTiming.mergeWaitMs,
    flushReason: entry.flushReason,
    autoAnswer: Boolean(latestConfig.llm.autoAnswer),
    answerable: gate.isQuestion,
    filtered: gate.filtered,
    filterReason: gate.reason,
    filterScore: gate.score,
    timing: mergeTiming,
  });
  if (gate.shouldAnswer) {
    triggerVoiceAnswer(entry.text, {
      session,
      source: entry.source,
      capturedAt: entry.capturedAt,
      stageTiming: mergeTiming,
      interviewerWindowId: gate.interviewerWindowId,
    });
  }
}

function finalizeTranscribedSegment({
  session,
  source = '',
  utteranceId = 0,
  text,
  elapsedMs = 0,
  queueWaitMs = 0,
  capturedAt,
  clearRevision,
  interviewerEpoch: itemEpoch,
  meta = {},
}) {
  const totalAgeMs = Math.max(0, Date.now() - capturedAt);
  if (!isAudioSessionActive(session.id)) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'session-inactive',
      queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs,
      text,
    });
    return;
  }
  if (
    clearRevision !== conversationRevision ||
    (conversationClearedAt > 0 && capturedAt < conversationClearedAt)
  ) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'stale-cleared',
      queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs,
      text,
    });
    return;
  }
  const latestConfig = getConfig();
  const maxResultAgeMs = Math.max(200, Number(latestConfig.asr.maxResultAgeMs) || 20000);
  if (totalAgeMs > maxResultAgeMs) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'stale-after-asr',
      queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs,
      text,
    });
    return;
  }

  const quality = evaluateAsrText(text, {
    ...meta,
    hallucinationFilter: latestConfig.asr.hallucinationFilter,
  });
  if (!quality.accepted) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: quality.reason,
      queueWaitMs,
      ageMs: totalAgeMs,
      elapsedMs,
      text,
    });
    return;
  }

  const cleaned = quality.text;
  const asrTiming = {
    vadMs: Number.isFinite(Number(meta?.durationMs)) ? Number(meta.durationMs) : null,
    vadSpeechMs: Number.isFinite(Number(meta?.speechMs)) ? Number(meta.speechMs) : null,
    queueWaitMs: Number.isFinite(Number(queueWaitMs)) ? Number(queueWaitMs) : null,
    asrFirstPartialMs:
      meta?.firstPartialMs != null && Number.isFinite(Number(meta.firstPartialMs))
        ? Number(meta.firstPartialMs)
        : null,
    asrMs: Number.isFinite(Number(elapsedMs)) ? Number(elapsedMs) : null,
    asrProtocol: session.asrProtocol || '',
    audioSource: source || '',
  };
  const manualGate = manualGateParamsFor(capturedAt, meta);
  const channelGate = evaluateVoiceChannelGate({
    source,
    requestedSource: session.requestedSource,
    activeSources: session.activeSources,
    interviewerSource: latestConfig.audio.interviewerSource || 'loopback',
    autoAnswer: latestConfig.llm.autoAnswer,
    capturedAt,
    interviewerSwitchedAt,
    interviewerChanged: itemEpoch !== interviewerEpoch,
    latestAnsweredCapturedAt,
    conversationClearedAt,
    conversationCleared: clearRevision !== conversationRevision,
    ...manualGate,
  });
  if (!channelGate.allowed) {
    const questionGate = evaluateAutoAnswer(cleaned, {
      autoAnswer: latestConfig.llm.autoAnswer,
      answerOnlyQuestions: latestConfig.llm.answerOnlyQuestions,
    });
    recordAndBroadcastVoiceFinal({
      session,
      source,
      utteranceId,
      text: cleaned,
      elapsedMs,
      queueWaitMs,
      totalAgeMs,
      meta,
      autoAnswer: latestConfig.llm.autoAnswer,
      timing: asrTiming,
      gate: {
        ...questionGate,
        shouldAnswer: false,
        filtered: channelGate.filtered,
        reason: channelGate.reason,
      },
    });
    return;
  }

  if (isFillerTranscript(cleaned)) {
    recordAndBroadcastVoiceFinal({
      session,
      source,
      utteranceId,
      text: cleaned,
      elapsedMs,
      queueWaitMs,
      totalAgeMs,
      meta,
      autoAnswer: latestConfig.llm.autoAnswer,
      timing: asrTiming,
      gate: {
        isQuestion: false,
        score: 0,
        shouldAnswer: false,
        filtered: true,
        reason: '语气词或确认语',
      },
    });
    return;
  }

  const normalizedSource = channelGate.source || source;
  const mergeResult = session.merger
    ? session.merger.push({
        sessionId: session.id,
        source: normalizedSource,
        text: cleaned,
        utteranceId,
        capturedAt,
        elapsedMs,
        queueWaitMs,
        clearRevision,
        interviewerEpoch: itemEpoch,
        interviewerWindowId: manualGate.interviewerWindowId,
        meta,
      })
    : {
        action: 'flushed',
        flushReason: 'bypassed',
        entry: {
          sessionId: session.id,
          source: normalizedSource,
          text: cleaned,
          utteranceId,
          utteranceIds: utteranceId ? [utteranceId] : [],
          mergedCount: 1,
          capturedAt,
          elapsedMs,
          queueWaitMs,
          clearRevision,
          interviewerEpoch: itemEpoch,
          meta,
          flushReason: 'bypassed',
        },
      };

  const entry = mergeResult.entry;
  if (
    mergeResult.action === 'flushed' &&
    entry.mergedCount === 1 &&
    (mergeResult.flushReason === 'immediate-long' || mergeResult.flushReason === 'bypassed')
  ) {
    const gate = evaluateVoiceDispatchDecision({
      text: cleaned,
      source,
      session,
      config: latestConfig,
      capturedAt,
      interviewerChanged: itemEpoch !== interviewerEpoch,
      clearRevision,
      meta,
      now: Date.now(),
    });
    recordAndBroadcastVoiceFinal({
      session,
      source,
      utteranceId,
      text: cleaned,
      elapsedMs,
      queueWaitMs,
      totalAgeMs,
      meta,
      autoAnswer: latestConfig.llm.autoAnswer,
      timing: asrTiming,
      gate,
    });
    if (gate.shouldAnswer) {
      triggerVoiceAnswer(cleaned, {
        session,
        source,
        capturedAt,
        stageTiming: { ...asrTiming, mergedCount: 1, mergeWaitMs: 0 },
        interviewerWindowId: gate.interviewerWindowId,
      });
    }
    return;
  }

  if (mergeResult.action === 'buffered') {
    recordAndBroadcastVoiceFinal({
      session,
      source,
      utteranceId,
      text: cleaned,
      elapsedMs,
      queueWaitMs,
      totalAgeMs,
      meta,
      autoAnswer: latestConfig.llm.autoAnswer,
      timing: asrTiming,
      gate: {
        isQuestion: false,
        score: 0,
        shouldAnswer: false,
        filtered: false,
        reason: 'merging',
      },
      merging: true,
    });
    return;
  }

  const primaryUtteranceId = entry.utteranceIds[0] || entry.utteranceId || 0;
  recordAndBroadcastVoiceFinal({
    session,
    source,
    utteranceId,
    text: cleaned,
    elapsedMs,
    queueWaitMs,
    totalAgeMs,
    meta,
    autoAnswer: latestConfig.llm.autoAnswer,
    timing: asrTiming,
    gate: {
      isQuestion: false,
      score: 0,
      shouldAnswer: false,
      filtered: false,
      reason: 'merging',
    },
    merging: true,
    mergedInto: primaryUtteranceId,
  });
  dispatchVoiceMergeResult(entry, session);
}

async function handleSegment(item, session) {
  const { pcmBuffer, meta = {}, source = '', queueWaitMs = 0 } = item;
  const utteranceId = Number(meta?.utteranceId) || 0;
  if (!isAudioSessionActive(session.id)) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'session-inactive',
      queueWaitMs,
      ageMs: Math.max(0, Date.now() - item.capturedAt),
    });
    return;
  }
  if (
    item.clearRevision !== conversationRevision ||
    (conversationClearedAt > 0 && item.capturedAt < conversationClearedAt)
  ) {
    recordSegmentDiscard({
      sessionId: session.id,
      utteranceId,
      source,
      reason: 'stale-cleared',
      queueWaitMs,
      ageMs: Math.max(0, Date.now() - item.capturedAt),
    });
    return;
  }

  const config = getConfig();
  if (partialAbort) {
    partialAbort.abort();
    partialAbort = null;
    partialBusy = false;
  }
  try {
    const { text, elapsedMs } = await transcribePcm(pcmBuffer, config.audio.sampleRate, {
      signal: session.controller.signal,
      purpose: 'final',
      source,
    });
    finalizeTranscribedSegment({
      session,
      source,
      utteranceId,
      text,
      elapsedMs,
      queueWaitMs,
      capturedAt: item.capturedAt,
      clearRevision: item.clearRevision,
      interviewerEpoch: item.interviewerEpoch,
      meta,
    });
  } catch (error) {
    reportAsrError(error, {
      session,
      source,
      utteranceId,
      capturedAt: item.capturedAt,
      queueWaitMs,
      meta,
    });
  }
}

async function handlePartial(pcmBuffer, meta, session) {
  const config = getConfig();
  if (
    !config.audio.partialTranscription ||
    partialBusy ||
    !isAudioSessionActive(session.id) ||
    session.queue?.isBusy?.()
  ) {
    return;
  }

  const source = normalizeAudioSource(meta?.source, '');
  const utteranceId = Number(meta?.utteranceId) || 0;
  const clearRev = conversationRevision;
  const timeoutMs = Math.max(500, Number(config.asr.partialTimeoutMs) || 4000);

  partialBusy = true;
  const controller = new AbortController();
  partialAbort = controller;
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const { text, elapsedMs } = await transcribePcm(pcmBuffer, config.audio.sampleRate, {
      signal: AbortSignal.any([controller.signal, session.controller.signal]),
      purpose: 'partial',
      source,
    });
    publishPartialTranscript({
      session,
      source,
      utteranceId,
      text,
      elapsedMs,
      clearRevision: clearRev,
      meta,
    });
  } catch (error) {
    if (error.name !== 'AbortError' && !controller.signal.aborted) {
      log.warn('partial transcription failed', {
        source: source || undefined,
        error: error.message,
        utteranceId,
      });
    }
  } finally {
    clearTimeout(timeout);
    if (partialAbort === controller) {
      partialAbort = null;
      partialBusy = false;
    }
  }
}

function trimContext(items) {
  const config = getConfig();
  return items
    .join('\n')
    .slice(-Math.max(500, config.llm.maxContextChars));
}

function buildMessages(question, prior = conversation, { ragContext = '' } = {}) {
  const config = getConfig();
  const trimmed = trimContext(prior);
  const candidate = findCandidatePreset(config.candidate);
  const messages = [
    {
      role: 'system',
      content: buildAnswerSystemPrompt(
        config.llm.systemPrompt,
        config.llm.answerTemplate,
        { surface: 'voice', candidate },
      ),
    },
  ];
  if (trimmed) {
    messages.push({ role: 'user', content: `此前面试上下文：\n${trimmed}` });
  }
  if (ragContext) {
    messages.push({
      role: 'user',
      content: `<local_knowledge_rag>\n${ragContext}\n</local_knowledge_rag>`,
    });
  }
  messages.push({ role: 'user', content: question });
  return messages;
}

function buildScreenshotMessages(prepared, prior = conversation, { ragContext = '' } = {}) {
  const config = getConfig();
  const trimmed = trimContext(prior);
  const candidate = findCandidatePreset(config.candidate);
  const messages = [
    {
      role: 'system',
      content: buildAnswerSystemPrompt(
        config.vision.systemPrompt || config.llm.systemPrompt,
        config.llm.answerTemplate,
        { surface: 'screenshot', candidate },
      ),
    },
  ];
  if (trimmed) {
    messages.push({ role: 'user', content: `此前面试上下文：\n${trimmed}` });
  }
  if (ragContext && prepared.mode !== 'vision') {
    messages.push({
      role: 'user',
      content: `<local_knowledge_rag>\n${ragContext}\n</local_knowledge_rag>`,
    });
  }
  if (prepared.mode === 'vision') {
    messages.push({
      role: 'user',
      content: [
        {
          type: 'text',
          text: '请阅读这张屏幕截图，识别其中的题目、选项或代码，并按系统要求给出结构化答案。',
        },
        {
          type: 'image_url',
          image_url: { url: prepared.imageDataUrl, detail: 'high' },
        },
      ],
    });
  } else {
    messages.push({
      role: 'user',
      content:
        '以下是从屏幕截图中识别出的文字，可能有个别错字、漏字或乱序：\n' +
        '<screenshot_ocr>\n' +
        prepared.ocrText +
        '\n</screenshot_ocr>\n\n' +
        '请先还原题目，再按系统要求给出结构化答案。',
    });
  }
  return messages;
}

function recordCompletedAnswer({
  id,
  question,
  answer,
  template,
  llmMetrics = { ttftMs: null, totalMs: null },
  firstDeltaTtftMs = 0,
  meta = {},
}) {
  const baseTiming = meta.stageTiming || {};
  const ragMs = meta.ragMs ?? baseTiming.ragMs ?? null;
  const answerMode = String(meta.answerMode || '');
  const knowledgeMode = String(meta.knowledgeMode || '');
  const qaMatch = meta.qaMatch || null;
  const qaHintAnswer = String(meta.qaHintAnswer || '');
  const ragChannel = String(meta.ragChannel || '');
  const ragFallbackReason = String(meta.ragFallbackReason || '');
  const ragSources = Array.isArray(meta.ragSources) ? meta.ragSources : [];

  const totalMs = baseTiming.capturedAt
    ? Math.max(llmMetrics.totalMs || 0, Date.now() - baseTiming.capturedAt)
    : Math.max(
        0,
        (Number(ragMs) || 0) + (Number(meta.ocrElapsedMs) || 0) + (llmMetrics.totalMs || 0),
      );
  const timing = normalizeStageTiming({
    ...baseTiming,
    ragMs,
    ocrMs: meta.ocrElapsedMs ?? baseTiming.ocrMs ?? null,
    llmTtftMs: llmMetrics.ttftMs ?? (firstDeltaTtftMs || null),
    llmTotalMs: llmMetrics.totalMs,
    totalMs,
  });
  pipelineObserver.recordLlm({
    source: meta.source || 'manual',
    timing,
    ok: true,
    knowledgeMode,
    ragCount: ragSources.length,
  });
  const observerSnapshot = pipelineObserver.snapshot();
  conversation.push(`问：${question.trim()}`);
  conversation.push(`答：${answer}`);
  if (conversation.length > 40) conversation = conversation.slice(-40);
  conversationSessionId = getActiveInterviewSession().id;
  broadcast('llm:done', {
    id,
    answer,
    timing,
    telemetry: observerSnapshot,
    answerMode,
    knowledgeMode,
    ragChannel,
    ragFallbackReason,
    qaMatch,
    qaHintAnswer,
    ragSources,
  });
  if (meta.recordHistory !== false) {
    try {
      const {
        recordHistory,
        audioSessionId: _audioSessionId,
        stageTiming: _stageTiming,
        ocrElapsedMs: _ocrElapsedMs,
        ragMs: _ragMs,
        bypassQaBank: _bypassQaBank,
        answerMode: _answerMode,
        qaHintAnswer: _qaHintAnswer,
        ragChannel: _ragChannel,
        ragFallbackReason: _ragFallbackReason,
        ...historyMeta
      } = meta;
      const historyEntry = appendSessionHistory({
        kind: historyMeta.source === 'screenshot' ? 'screenshot' : 'qa',
        source: historyMeta.source || 'manual',
        status: 'ok',
        question: question.trim(),
        answer,
        template: template.id,
        templateLabel: template.label,
        timing,
        ...historyMeta,
      });
      if (historyEntry) broadcast('history:added', historyEntry);
    } catch (error) {
      log.warn('history append failed', { error: error.message });
      broadcast('app:toast', `历史保存失败：${error.message}`);
    }
  }
  return { ok: true, answer, timing, knowledgeMode, qaMatch, ragSources };
}

async function runCompletion({ question, messages, streamOptions = {}, meta = {}, signal }) {
  const { audioSessionId = 0 } = meta;
  const stillAllowed = () =>
    !signal.aborted && (!audioSessionId || isAudioSessionActive(audioSessionId));
  if (!stillAllowed()) return { ok: false, aborted: true };

  const id = ++nextCompletionId;
  const completionStartedAt = Date.now();
  const template = getAnswerTemplate(getConfig().llm.answerTemplate);
  broadcast('llm:start', {
    id,
    question: question.trim(),
    template: template.id,
    templateLabel: template.label,
    ...meta,
  });

  let answer = '';
  let firstDeltaTtftMs = 0;
  let llmMetrics = { ttftMs: null, totalMs: null };
  try {
    answer = await streamChat({
      messages,
      signal,
      onDelta: (delta) => {
        if (!stillAllowed()) return;
        let ttftMs;
        if (!firstDeltaTtftMs && delta) {
          firstDeltaTtftMs = Math.max(0, Date.now() - completionStartedAt);
          ttftMs = firstDeltaTtftMs;
        }
        broadcast('llm:delta', ttftMs != null ? { id, delta, ttftMs } : { id, delta });
      },
      onMetrics: (metrics) => {
        llmMetrics = metrics;
      },
      ...streamOptions,
    });
    if (!stillAllowed()) {
      pipelineObserver.recordLlm({ aborted: true });
      broadcast('llm:aborted', { id, audioSessionId });
      return { ok: false, aborted: true };
    }
    return recordCompletedAnswer({
      id,
      question,
      answer,
      template,
      llmMetrics,
      firstDeltaTtftMs,
      meta,
    });
  } catch (error) {
    if (!stillAllowed()) {
      pipelineObserver.recordLlm({ aborted: true });
      broadcast('llm:aborted', { id, audioSessionId });
      return { ok: false, aborted: true };
    }
    pipelineObserver.recordLlm({ ok: false });
    const friendly = describeServiceError('llm', error, {
      url: streamOptions.baseUrl || getConfig().llm.baseUrl,
    });
    log.error('llm failed', { message: friendly.message });
    broadcast('llm:error', {
      id,
      message: friendly.message,
      hint: friendly.hint,
      answerMode: String(meta.answerMode || ''),
      knowledgeMode: String(meta.knowledgeMode || ''),
      ragChannel: String(meta.ragChannel || ''),
      ragFallbackReason: String(meta.ragFallbackReason || ''),
      qaMatch: meta.qaMatch || null,
      qaHintAnswer: String(meta.qaHintAnswer || ''),
      ragSources: Array.isArray(meta.ragSources) ? meta.ragSources : [],
    });
    return { ok: false, error: friendly.message, hint: friendly.hint };
  }
}

function emitDirectAnswer({ question, answer, meta = {} }) {
  const id = ++nextCompletionId;
  const template = getAnswerTemplate(getConfig().llm.answerTemplate);
  const trimmedQuestion = String(question || '').trim();
  broadcast('llm:start', {
    id,
    question: trimmedQuestion,
    template: template.id,
    templateLabel: template.label,
    ...meta,
  });
  return recordCompletedAnswer({
    id,
    question: trimmedQuestion,
    answer: String(answer || ''),
    template,
    llmMetrics: { ttftMs: 0, totalMs: 0 },
    firstDeltaTtftMs: 0,
    meta,
  });
}

const answerPipeline = createAnswerPipeline({
  getConfig,
  getConversationPrior: () => [...conversation],
  lookupKnowledge: lookupAnswerKnowledge,
  buildMessages,
  buildScreenshotMessages,
  emitDirectAnswer,
  runLlmCompletion: runCompletion,
});

async function ask(question, meta = {}) {
  if (!question || !question.trim()) return { ok: false, error: 'empty question' };
  const trimmed = question.trim();
  return withAnswerRequest(meta.audioSessionId || 0, (signal) => {
    lastQuestionEntry = {
      kind: 'text',
      question: trimmed,
      source: meta.source || 'manual',
    };
    return answerPipeline.answerText(trimmed, meta, signal);
  });
}

async function withAnswerRequest(audioSessionId, execute) {
  if (audioSessionId && !isAudioSessionActive(audioSessionId)) return { ok: false, aborted: true };
  abortCompletion();
  answerRequestSequence += 1;
  const controller = new AbortController();
  llmAbort = controller;
  llmAudioSessionId = audioSessionId;
  try {
    return await execute(controller.signal);
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, aborted: true };
    throw error;
  } finally {
    if (llmAbort === controller) {
      llmAbort = null;
      llmAudioSessionId = 0;
    }
  }
}

function abortCompletion() {
  if (!llmAbort) return false;
  llmAbort.abort();
  return true;
}

function clearConversationState({ notify = false, silent = false } = {}) {
  abortCompletion();
  conversationRevision += 1;
  conversationClearedAt = Date.now();
  latestAnsweredCapturedAt = 0;
  lastPartialKeyText.clear();
  currentAudioSession?.merger?.clear('conversation-cleared');
  resetInterviewerWindowState('conversation-cleared');
  voiceQuestionDedup.reset();
  conversation = [];
  conversationSessionId = '';
  lastScreenshotPrepared = null;
  lastQuestionEntry = null;
  // silent：紧接着会广播 llm:restored（例如切回场次），不必先闪一下「已清空」
  if (!silent) broadcast('llm:cleared', { reason: notify ? 'shortcut-or-tray' : 'button' });
  if (isManualCaptureMode()) pushState();
  if (notify && !silent) broadcast('app:toast', '已清空上下文');
  return true;
}

async function reaskLastQuestion() {
  if (lastQuestionEntry?.kind === 'screenshot' && lastScreenshotPrepared) {
    return reaskLastScreenshot({ bypassGate: true });
  }
  if (lastQuestionEntry?.kind === 'text' && lastQuestionEntry.question) {
    return ask(lastQuestionEntry.question, {
      source: lastQuestionEntry.source || 'manual',
      recordHistory: !modes.isAutomatedTest,
    });
  }
  broadcast('app:toast', '暂无可重答的上一题');
  return { ok: false, error: '暂无可重答的上一题' };
}

function buildVisionContextPayload(prepared, result, gate) {
  const persistentFilePath = result.persisted === false ? '' : prepared.filePath;
  return {
    filePath: persistentFilePath,
    analysisFilePath: prepared.filePath,
    persisted: result.persisted !== false,
    previewDataUrl: prepared.previewDataUrl,
    width: prepared.width,
    height: prepared.height,
    mode: prepared.mode,
    ocrText: prepared.ocrText || '',
    ocrLanguage: prepared.ocrLanguage || '',
    ocrElapsedMs: prepared.ocrElapsedMs || 0,
    ocrError: prepared.ocrError || '',
    gate: {
      enabled: gate.enabled,
      allowed: gate.allowed,
      status: gate.status,
      reason: gate.reason,
      score: gate.score,
    },
  };
}

async function completePreparedScreenshot(
  prepared,
  result,
  gate,
  { recordHistory = true, answerMode, signal } = {},
) {
  const config = getConfig();
  const persistentFilePath = result.persisted === false ? '' : prepared.filePath;
  const streamOptions =
    prepared.mode === 'vision'
      ? (() => {
          const target = resolveVisionLlm();
          return {
            baseUrl: target.baseUrl,
            apiKey: target.apiKey,
            apiKeyOrigin: target.apiKeyOrigin,
            model: target.model,
            temperature: target.temperature,
          };
        })()
      : {};
  const question =
    prepared.mode === 'vision'
      ? '[截图题] 识别截图中的题目并作答'
      : `[截图题] ${prepared.ocrText.slice(0, 500)}`;

  return answerPipeline.answerScreenshot({
    prepared,
    question,
    streamOptions,
    signal,
    meta: {
      source: 'screenshot',
      answerMode,
      visionMode: prepared.mode,
      filePath: persistentFilePath,
      persisted: result.persisted !== false,
      gateStatus: gate.status,
      gateScore: gate.score,
      ocrElapsedMs: prepared.ocrElapsedMs || 0,
      template: normalizeAnswerTemplate(config.llm.answerTemplate),
      templateLabel: getAnswerTemplate(config.llm.answerTemplate).label,
      recordHistory,
    },
  });
}

async function answerScreenshot(result, { recordHistory = true, answerMode } = {}) {
  const config = getConfig();
  const mode = normalizeAnswerMode(answerMode ?? config.llm.answerMode);
  return withAnswerRequest(0, async (signal) => {
    const prepared = await prepareScreenshotInput(result.filePath, {
      config,
      forceOcr: mode === 'local-recall',
    });
    if (signal.aborted) return { ok: false, aborted: true };
    return dispatchPreparedScreenshot(prepared, result, { config, recordHistory, answerMode: mode, signal });
  });
}

function dispatchPreparedScreenshot(prepared, result, { config, recordHistory, answerMode, signal }) {
  lastScreenshotPrepared = { prepared, result };
  lastQuestionEntry = { kind: 'screenshot' };
  const persistentFilePath = result.persisted === false ? '' : prepared.filePath;
  const gate = evaluateScreenshotGate(prepared.ocrText, {
    enabled: config.vision.questionGate !== false,
    mode: prepared.mode,
    lines: prepared.ocrLines || [],
  });
  broadcast('vision:context', buildVisionContextPayload(prepared, result, gate));

  if (!gate.allowed) {
    const message =
      '未识别到明显题目，已跳过 LLM。请重新框选题干区域；' +
      '如果这是代码/图表题，可在设置中关闭“截图题目闸门”。';
    const skipped = {
      ok: false,
      skipped: true,
      canRetry: true,
      reason: gate.reason,
      status: gate.status,
      score: gate.score,
      mode: prepared.mode,
      filePath: persistentFilePath,
      persisted: result.persisted !== false,
      message,
    };
    if (recordHistory) {
      try {
        const historyEntry = appendSessionHistory({
          kind: 'screenshot',
          source: 'screenshot',
          status: 'skipped',
          question: prepared.ocrText.slice(0, 500) || '[截图] 未识别题目',
          answer: '',
          message,
          visionMode: prepared.mode,
          gateStatus: gate.status,
          gateScore: gate.score,
          filePath: persistentFilePath,
          ocrText: prepared.ocrText,
          timing: { ocrMs: prepared.ocrElapsedMs || 0 },
        });
        if (historyEntry) broadcast('history:added', historyEntry);
      } catch (error) {
        log.warn('skipped screenshot history append failed', {
          error: error.message,
        });
        broadcast('app:toast', `历史保存失败：${error.message}`);
      }
    }
    broadcast('vision:skipped', skipped);
    return skipped;
  }

  return completePreparedScreenshot(prepared, result, gate, { recordHistory, answerMode, signal });
}

async function reaskLastScreenshot(options = {}) {
  if (!lastScreenshotPrepared) {
    return { ok: false, error: '没有可重新作答的截图上下文' };
  }
  const { prepared: stored, result } = lastScreenshotPrepared;
  const hasEditedOcr = typeof options?.ocrText === 'string';
  const editedText = hasEditedOcr ? options.ocrText.trim().slice(0, 20000) : '';
  if (hasEditedOcr && !editedText) {
    return { ok: false, error: '识别文本不能为空' };
  }

  const config = getConfig();
  const answerMode = normalizeAnswerMode(options?.answerMode ?? config.llm.answerMode);
  const localRecall = answerMode === 'local-recall';
  if (localRecall && !hasEditedOcr && !stored.ocrText?.trim()) {
    return { ok: false, error: '本地召回需要截图文字，请重新截图或填写识别文本' };
  }
  const nextPrepared = hasEditedOcr || localRecall
    ? { ...stored, mode: 'ocr', ocrText: hasEditedOcr ? editedText : stored.ocrText }
    : stored;
  return withAnswerRequest(0, (signal) => {
    lastQuestionEntry = { kind: 'screenshot' };
    if (hasEditedOcr) lastScreenshotPrepared = { prepared: nextPrepared, result };
    const gate = {
      enabled: config.vision.questionGate !== false,
      allowed: true,
      status: hasEditedOcr ? 'manual-edited' : 'gate-bypassed',
      reason: hasEditedOcr ? 'user-edited-ocr' : 'user-bypassed-gate',
      score: 0,
    };
    broadcast('vision:context', buildVisionContextPayload(nextPrepared, result, gate));
    return completePreparedScreenshot(nextPrepared, result, gate, {
      recordHistory: !modes.isAutomatedTest,
      answerMode,
      signal,
    });
  });
}

function isTrustedIpcEvent(event, win, expectedUrl) {
  if (!win || win.isDestroyed() || event.sender !== win.webContents) return false;
  const frame = event.senderFrame;
  return Boolean(
    frame &&
      frame === win.webContents.mainFrame &&
      String(frame.url || '') === expectedUrl,
  );
}

function isWorkspaceIpcEvent(event) {
  if (!workspaceWindow || workspaceWindow.isDestroyed()) return false;
  if (event.sender !== workspaceWindow.webContents) return false;
  const frame = event.senderFrame;
  return Boolean(frame && frame === workspaceWindow.webContents.mainFrame && isWorkspaceUrl(frame.url));
}

// 工作台与悬浮窗共用同一套 preload / API：注册在主窗口名下的通道，工作台窗口同样放行。
// 音频窗口（audioWindowUrl）保持隔离，不受这条放宽影响。
function isAllowedIpcEvent(event, getWindow, expectedUrl) {
  if (isTrustedIpcEvent(event, getWindow(), expectedUrl)) return true;
  return expectedUrl === mainWindowUrl && isWorkspaceIpcEvent(event);
}

function trustedHandle(channel, getWindow, expectedUrl, handler) {
  ipcMain.handle(channel, (event, ...args) => {
    if (!isAllowedIpcEvent(event, getWindow, expectedUrl)) {
      const error = new Error('Untrusted IPC sender');
      log.warn('ipc rejected', {
        channel,
        actual: event.senderFrame?.url || '',
        expected: expectedUrl,
      });
      throw error;
    }
    return handler(event, ...args);
  });
}

function trustedOn(channel, getWindow, expectedUrl, handler) {
  ipcMain.on(channel, (event, ...args) => {
    if (!isAllowedIpcEvent(event, getWindow, expectedUrl)) {
      log.warn('ipc event rejected', {
        channel,
        actual: event.senderFrame?.url || '',
        expected: expectedUrl,
      });
      return;
    }
    handler(event, ...args);
  });
}

function registerPracticeIpc() {
  let job = null;
  const generatedByWorkspace = new WeakMap();
  const PRACTICE_EXPORT_MAX_CHARS = 200000;
  function findQuestion(sender, id) {
    if (typeof id !== 'string' || id.length > 120) return null;
    const generated = generatedByWorkspace.get(sender)?.get(id);
    if (generated) return generated;
    const entry = getHistory(id);
    return entry?.question ? { text: entry.question } : null;
  }
  const handle = (name, handler) => trustedHandle(`practice:${name}`, () => mainWindow, mainWindowUrl, (event, ...args) => {
    if (!isWorkspaceIpcEvent(event)) throw new Error('模拟面试仅在工作台中可用');
    return handler(event, ...args);
  });
  async function run(event, task, errorMessage) {
    if (job && !job.signal.aborted) return { ok: false, error: '上一项操作仍在进行，请稍后重试' };
    const controller = new AbortController();
    job = controller;
    const cancel = () => controller.abort();
    event.sender.once('destroyed', cancel);
    try {
      const result = await task(controller.signal);
      controller.signal.throwIfAborted();
      return { ok: !result.error, ...result };
    } catch (error) {
      if (!controller.signal.aborted) log.warn('practice request failed', { name: error.name });
      return { ok: false, error: controller.signal.aborted ? '操作已取消' : errorMessage };
    } finally {
      event.sender.removeListener('destroyed', cancel);
      if (job === controller) job = null;
    }
  }
  handle('questions', (_event, sessionId) => {
    if (typeof sessionId !== 'string' || !sessionId || sessionId.length > 120 || sessionId === 'all') return [];
    const { entries } = listHistory({ sessionId, limit: 500, status: 'ok', full: true });
    return selectPracticeQuestions(entries.reverse());
  });
  handle('materials', () => listPracticeMaterials());
  handle('generate', (event, options) => {
    const { documentIds = [], pastedText = '' } = options || {};
    if (!Array.isArray(documentIds) || documentIds.length > PRACTICE_MAX_DOCUMENTS ||
        documentIds.some((id) => typeof id !== 'string' || !id || id.length > 64) ||
        typeof pastedText !== 'string' || pastedText.length > PRACTICE_MAX_MATERIAL_CHARS ||
        (!documentIds.length && !pastedText.trim())) {
      return { ok: false, error: '请在限制内选择或粘贴出题资料。' };
    }
    return run(event, async (signal) => {
      const result = await generateMaterialQuestions({
        documentIds: [...new Set(documentIds)], pastedText: pastedText.trim(), signal,
      });
      if (result.error) return result;
      signal.throwIfAborted();
      const questions = result.questions.map((question) => ({ id: randomUUID(), ...question }));
      generatedByWorkspace.set(event.sender, new Map(questions.map((question) => [question.id, question])));
      return { questions };
    }, '生成题目失败。请检查「模型配置」里的大模型连接后重试。');
  });
  handle('reference', (event, id) => {
    const question = findQuestion(event.sender, id);
    return question ? practiceReference(question.text, getConfig()) : '';
  });
  handle('transcribe', (event, audio) => run(event, async (signal) => ({
    text: await transcribePracticeAnswer(audio, getConfig().asr, signal),
  }), '转写失败。可在「模型配置」检查语音识别服务，或直接输入回答。'));
  handle('feedback', (event, options) => {
    const { id, answer } = options || {};
    if (typeof answer !== 'string' || !answer.trim() || answer.length > PRACTICE_MAX_ANSWER) {
      return { ok: false, error: '请先作答' };
    }
    const question = findQuestion(event.sender, id);
    if (!question) return { ok: false, error: '找不到要复盘的题目' };
    return run(event, async (signal) => ({
      feedback: await reviewPracticeAnswer({
        question: question.text, answer: answer.trim(), signal, source: question.source,
        reference: await practiceReference(question.text, getConfig()),
      }),
    }), '暂时无法生成反馈，请检查大模型配置后重试。');
  });
  handle('export', async (_event, options) => {
    const { markdown = '', filename = '' } = options || {};
    if (typeof markdown !== 'string' || !markdown.trim() || markdown.length > PRACTICE_EXPORT_MAX_CHARS) {
      return { ok: false, error: '没有可导出的练习记录' };
    }
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const fallback = `interview-assistant-practice-${stamp}.md`;
    const safeName = String(filename || fallback).replace(/[\\/:*?"<>|]/g, '_').slice(0, 80) || fallback;
    const target = await dialog.showSaveDialog(mainWindow, {
      title: '导出练习记录',
      defaultPath: safeName,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (target.canceled || !target.filePath) return { ok: false, cancelled: true };
    fs.writeFileSync(target.filePath, markdown, 'utf8');
    return { ok: true, filePath: target.filePath };
  });
  handle('cancel', (event) => {
    generatedByWorkspace.delete(event.sender);
    job?.abort();
  });
}

function registerIpc() {
  registerPracticeIpc();
  trustedHandle('app:get-state', () => mainWindow, mainWindowUrl, () => state());
  trustedHandle('app:set-flags', () => mainWindow, mainWindowUrl, (_event, patch) =>
    applyFlags(patch),
  );
  trustedHandle('app:set-opacity', () => mainWindow, mainWindowUrl, (_event, value) => {
    const opacity = Math.min(1, Math.max(0.3, Number(value) || 1));
    return applyFlags({ opacity });
  });
  trustedHandle('app:save-config', () => mainWindow, mainWindowUrl, (_event, patch) => {
    const previous = getConfig();
    const next = persistConfig(patch);
    const shortcutResult = registerShortcuts(next, shortcutHandlers());
    applyAudioConfigChange(previous, next);
    if (mainWindow && !mainWindow.isDestroyed()) applyWindowFlags(mainWindow, next.window);
    pushState();
    return { config: publicConfig(next), shortcuts: shortcutResult };
  });
  trustedHandle('app:open-config', () => mainWindow, mainWindowUrl, () =>
    shell.showItemInFolder(path.join(app.getPath('userData'), 'config.json')),
  );
  trustedHandle('app:export-config', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    const sanitized = exportSanitizedConfig();
    const json = JSON.stringify(sanitized, null, 2);
    if (opts.saveToFile === false) {
      return { ok: true, json, config: sanitized };
    }
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const target = await dialog.showSaveDialog(mainWindow, {
      title: '导出脱敏配置 JSON',
      defaultPath: `interview-assistant-config-sanitized-${stamp}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (target.canceled || !target.filePath) {
      return { ok: false, cancelled: true };
    }
    fs.writeFileSync(target.filePath, json, 'utf8');
    return { ok: true, filePath: target.filePath };
  });
  trustedHandle('app:import-config', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    let payload = opts.config ?? opts.json ?? null;
    let filePath = '';
    if (payload === null) {
      const target = await dialog.showOpenDialog(mainWindow, {
        title: '导入脱敏配置 JSON',
        properties: ['openFile'],
        filters: [{ name: 'JSON', extensions: ['json'] }],
      });
      if (target.canceled || !target.filePaths?.[0]) {
        return { ok: false, cancelled: true };
      }
      filePath = target.filePaths[0];
      const stats = fs.statSync(filePath);
      if (stats.size > 1024 * 1024) {
        throw new Error('配置文件过大（超过 1MB）');
      }
      payload = fs.readFileSync(filePath, 'utf8');
    }
    const prev = getConfig();
    const prevInterviewer = normalizeAudioSource(prev.audio?.interviewerSource, 'loopback');
    const next = importSanitizedConfig(payload);
    const nextInterviewer = normalizeAudioSource(next.audio?.interviewerSource, 'loopback');
    if (nextInterviewer !== prevInterviewer) {
      interviewerEpoch += 1;
      interviewerSwitchedAt = Date.now();
    }
    const shortcutResult = registerShortcuts(next, shortcutHandlers());
    applyAudioConfigChange(prev, next);
    if (mainWindow && !mainWindow.isDestroyed()) applyWindowFlags(mainWindow, next.window);
    pushState();
    void refreshServiceStatus();
    return {
      ok: true,
      filePath,
      config: publicConfig(next),
      shortcuts: shortcutResult,
    };
  });
  trustedHandle('history:list', () => mainWindow, mainWindowUrl, (_event, options) =>
    listHistory(options || {}),
  );
  trustedHandle('history:get', () => mainWindow, mainWindowUrl, (_event, id) =>
    getHistory(id),
  );
  trustedHandle('history:toggle-star', () => mainWindow, mainWindowUrl, (_event, id) =>
    toggleHistoryStar(id),
  );
  trustedHandle('history:delete', () => mainWindow, mainWindowUrl, (_event, id) =>
    deleteHistoryEntry(id),
  );
  trustedHandle('history:delete-session', () => mainWindow, mainWindowUrl, (_event, sessionId) => {
    const removed = deleteHistorySession(sessionId);
    if (String(sessionId || '') === getActiveInterviewSession().id) {
      activeInterviewSession = createFreshSessionDescriptor();
      pipelineObserver.reset();
      clearConversationState({ notify: false });
      pushState();
    }
    return { ok: true, removed };
  });
  trustedHandle('history:export-markdown', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    const exported = exportHistoryMarkdown(opts);
    if (!exported.count) return { ok: false, error: '没有可导出的历史记录', count: 0 };
    if (opts.saveToFile === false) {
      return { ok: true, count: exported.count, session: exported.session, markdown: exported.markdown };
    }
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const prefix = opts.qaOnly
      ? 'interview-assistant-qa'
      : opts.sessionId && opts.sessionId !== 'all'
        ? 'interview-assistant-session'
        : 'interview-assistant-history';
    const target = await dialog.showSaveDialog(mainWindow, {
      title: opts.qaOnly ? '导出本场问答题' : '导出历史问答为 Markdown',
      defaultPath: `${prefix}-${stamp}.md`,
      filters: [{ name: 'Markdown', extensions: ['md'] }],
    });
    if (target.canceled || !target.filePath) {
      return { ok: false, cancelled: true, count: exported.count };
    }
    fs.writeFileSync(target.filePath, exported.markdown, 'utf8');
    return { ok: true, count: exported.count, filePath: target.filePath };
  });
  trustedHandle('history:load-context', () => mainWindow, mainWindowUrl, (_event, id) => {
    const entry = getHistory(id);
    if (!entry) return { ok: false, error: '未找到该历史记录' };
    clearConversationState({ notify: false });
    const q = String(entry.question || '').trim();
    const a = String(entry.answer || entry.message || '').trim();
    if (q) conversation.push(`问：${q}`);
    if (a) conversation.push(`答：${a}`);
    lastQuestionEntry = q ? { kind: 'text', question: q, source: entry.source || 'manual' } : null;
    conversationSessionId = String(entry.sessionId || '');
    return { ok: true, entry };
  });
  trustedHandle('history:clear', () => mainWindow, mainWindowUrl, () => {
    clearHistory();
    getActiveInterviewSession().qaCount = 0;
    pushState();
    return true;
  });
  trustedHandle('session:new', () => mainWindow, mainWindowUrl, (_event, options) =>
    startNewInterviewSession(options || {}),
  );
  trustedHandle('session:rename', () => mainWindow, mainWindowUrl, (_event, options) =>
    renameInterviewSession(options || {}),
  );
  trustedHandle('session:switch', () => mainWindow, mainWindowUrl, (_event, sessionId) =>
    switchInterviewSession(sessionId),
  );
  trustedHandle('session:end-ephemeral', () => mainWindow, mainWindowUrl, () =>
    endEphemeralSession(),
  );
  trustedHandle('session:restore-context', () => mainWindow, mainWindowUrl, () =>
    restoreActiveSessionContext(),
  );
  trustedHandle('telemetry:get', () => mainWindow, mainWindowUrl, () =>
    pipelineObserver.snapshot(),
  );
  trustedHandle('telemetry:reset', () => mainWindow, mainWindowUrl, () => {
    pipelineObserver.reset();
    pushState();
    return pipelineObserver.snapshot();
  });
  trustedHandle('storage:stats', () => mainWindow, mainWindowUrl, () => storageStats());
  trustedHandle('storage:cleanup', () => mainWindow, mainWindowUrl, (_event, target) =>
    cleanupManagedStorage({ target }),
  );
  trustedHandle('service:check', () => mainWindow, mainWindowUrl, () =>
    refreshServiceStatus(),
  );
  trustedHandle('service:verify', () => mainWindow, mainWindowUrl, async () =>
    publishServiceStatus(await verifyServices()),
  );
  trustedHandle('service:list-models', () => mainWindow, mainWindowUrl, (_event, options) =>
    listServiceModels(options || {}),
  );
  trustedHandle('service-profile:save', () => mainWindow, mainWindowUrl, (_event, options) => {
    const saved = saveServiceProfile(options || {});
    pushState();
    return { config: publicConfig(saved.config), profile: saved.profile };
  });
  trustedHandle('service-profile:apply', () => mainWindow, mainWindowUrl, (_event, id) => {
    const previous = getConfig();
    const next = applyServiceProfile(id);
    applyAudioConfigChange(previous, next);
    pushState();
    void refreshServiceStatus();
    return { config: publicConfig(next) };
  });
  trustedHandle('service-profile:delete', () => mainWindow, mainWindowUrl, (_event, id) => {
    const next = deleteServiceProfile(id);
    pushState();
    return { config: publicConfig(next) };
  });
  trustedHandle('model-preset:list', () => mainWindow, mainWindowUrl, () => listModelPresets());
  trustedHandle('model-preset:save', () => mainWindow, mainWindowUrl, (_event, options) => {
    const saved = saveModelPreset(options || {});
    pushState();
    return { ...saved, presets: listModelPresets() };
  });
  trustedHandle('model-preset:apply', () => mainWindow, mainWindowUrl, (_event, id) => {
    const previous = getConfig();
    const applied = applyModelPreset(id);
    const next = getConfig();
    applyAudioConfigChange(previous, next);
    if (mainWindow && !mainWindow.isDestroyed()) applyWindowFlags(mainWindow, next.window);
    pushState();
    void refreshServiceStatus();
    return { ...applied, config: publicConfig(next), presets: listModelPresets() };
  });
  trustedHandle('model-preset:delete', () => mainWindow, mainWindowUrl, (_event, id) => {
    const removed = deleteModelPreset(id);
    pushState();
    return { ...removed, presets: listModelPresets() };
  });
  trustedHandle('model-preset:env-consent', () => mainWindow, mainWindowUrl, (_event, options) => {
    const result = setModelPresetEnvConsent(options || {});
    pushState();
    void refreshServiceStatus();
    return { ...result, config: publicConfig(getConfig()) };
  });
  trustedHandle('model-preset:env-revoke', () => mainWindow, mainWindowUrl, (_event, id) => {
    const result = revokeModelPresetEnv({ presetId: id });
    pushState();
    void refreshServiceStatus();
    return { ...result, config: publicConfig(getConfig()) };
  });
  trustedHandle('service:ensure-asr', () => mainWindow, mainWindowUrl, async () => {
    const result = await ensureLocalAsr({ force: true });
    await refreshServiceStatus();
    if (!result.ok && !result.skipped) {
      broadcast('service:alert', {
        kind: 'asr',
        message: result.error || '本地 ASR 启动失败',
        hint: result.hint || '',
      });
    }
    return result;
  });
  trustedHandle('capture:clear-regions', () => mainWindow, mainWindowUrl, () => {
    saveConfig({ capture: { regions: [] } });
    pushState();
    return true;
  });
  trustedHandle('app:hide', () => mainWindow, mainWindowUrl, () => {
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.hide();
    pushState();
    return true;
  });
  trustedHandle('app:open-workspace', () => mainWindow, mainWindowUrl, (_event, view) =>
    openWorkspace(view),
  );
  trustedHandle('app:close-workspace', () => mainWindow, mainWindowUrl, () => closeWorkspace());
  trustedHandle('app:minimize-workspace', () => mainWindow, mainWindowUrl, () => minimizeWorkspace());
  trustedHandle('app:focus-overlay', () => mainWindow, mainWindowUrl, () => focusOverlay());
  trustedHandle('app:copy-text', () => mainWindow, mainWindowUrl, (_event, text) => {
    const value = String(text ?? '');
    if (!value) return false;
    clipboard.writeText(value);
    return true;
  });
  trustedHandle('app:open-external', () => mainWindow, mainWindowUrl, async (_event, url) => {
    const value = String(url ?? '').trim();
    // 只放行 http/https，且不允许空白或控制字符，避免协议与参数注入
    if (!/^https?:\/\//i.test(value)) return false;
    if (/[\s\u0000-\u001f]/.test(value)) return false;
    await shell.openExternal(value);
    return true;
  });
  // 检查更新：只在用户点「检查更新」时调用（没有后台轮询，也不随启动自动请求）
  trustedHandle('app:check-update', () => mainWindow, mainWindowUrl, async () => {
    const current = app.getVersion();
    const updateApiUrl = currentUpdateApiUrl();
    const updateReleasesUrl = currentUpdateReleasesUrl();
    // 工作台自检不联网：按调用顺序返回「已是最新 / 有新版 / 本机回环」三种固定结果
    if (modes.isWorkspaceUiTest) {
      updateCheckCalls += 1;
      const canned = [
        { ok: true, current, latest: current, newer: false, notes: '', url: updateReleasesUrl },
        {
          ok: true,
          current,
          latest: '99.0.0',
          newer: true,
          notes: '修复若干问题',
          url: `${updateReleasesUrl}/tag/v99.0.0`,
        },
        { ok: false, reason: 'local-only', current, releasesUrl: updateReleasesUrl },
      ];
      return canned[Math.min(updateCheckCalls - 1, canned.length - 1)];
    }
    if (!updateApiUrl) return { ok: false, reason: 'unconfigured', current };
    if (getConfig().network?.localOnly === true) {
      return { ok: false, reason: 'local-only', current, releasesUrl: updateReleasesUrl };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), UPDATE_TIMEOUT_MS);
    try {
      const response = await fetch(updateApiUrl, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'interview-assistant' },
        signal: controller.signal,
      });
      if (!response.ok) {
        return {
          ok: false,
          reason: response.status === 403 ? 'rate-limited' : 'http-error',
          status: response.status,
          current,
          releasesUrl: updateReleasesUrl,
        };
      }
      const data = await response.json();
      const latest = String(data?.tag_name || '').trim().replace(/^v/i, '');
      return {
        ok: true,
        current,
        latest,
        newer: isNewerVersion(latest, current),
        name: String(data?.name || ''),
        notes: String(data?.body || '').slice(0, 1200),
        url: String(data?.html_url || updateReleasesUrl),
        publishedAt: String(data?.published_at || ''),
      };
    } catch (error) {
      return {
        ok: false,
        reason: error?.name === 'AbortError' ? 'timeout' : 'network',
        current,
        releasesUrl: updateReleasesUrl,
      };
    } finally {
      clearTimeout(timer);
    }
  });
  trustedHandle('recording:status', () => mainWindow, mainWindowUrl, () => recordingStore.status());
  trustedHandle('recording:open-dir', () => mainWindow, mainWindowUrl, async (_event, kind) => {
    const status = recordingStore.status();
    const dir = kind === 'transcripts' ? status.transcriptsDir : status.recordingsDir;
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch {
      /* 目录已存在或无法创建时交给 openPath 报错 */
    }
    const error = await shell.openPath(dir);
    return { ok: !error, dir, error: error || '' };
  });
  trustedHandle('recording:list', () => mainWindow, mainWindowUrl, () => ({
    sessions: recordingStore.listSessions(),
    engines: describeTranscribeEngines(),
    job: recordingTranscribeJob
      ? {
          base: recordingTranscribeJob.base,
          source: recordingTranscribeJob.source,
          engineLabel: recordingTranscribeJob.engineLabel,
          done: recordingTranscribeJob.done,
          total: recordingTranscribeJob.total,
        }
      : null,
  }));
  trustedHandle('recording:transcribe', () => mainWindow, mainWindowUrl, async (_event, options) => {
    if (recordingTranscribeJob) return { ok: false, error: '已有转写任务在进行，请先等待或取消' };
    const base = String(options?.base || '');
    const source = String(options?.source || 'loopback');
    if (isEphemeralSession()) return { ok: false, error: '临时场次期间无法保存录音转写' };
    if (base && recordingStore.isRecording(base)) {
      return { ok: false, error: '录音仍在进行，请停止收音后再转写' };
    }
    const session = recordingStore.listSessions().find((item) => item.base === base);
    const file = session?.files?.find((item) => item.source === source);
    if (!file) return { ok: false, error: '未找到对应的录音文件' };
    let engine;
    try {
      engine = resolveTranscribeEngine({ profileId: options?.engineId || 'current' });
    } catch (error) {
      return { ok: false, error: error.message };
    }
    const controller = new AbortController();
    recordingTranscribeJob = {
      base,
      source,
      engineLabel: engine.label,
      done: 0,
      total: 0,
      controller,
    };
    broadcast('recording:progress', {
      base,
      source,
      engineLabel: engine.label,
      done: 0,
      total: 0,
      state: 'started',
    });
    try {
      const result = await transcribeRecording({
        file: file.path,
        base,
        title: session.title || base,
        startedAt: session.startedAt,
        source,
        engine,
        writeTranscript: (targetBase, payload) => recordingStore.writeTranscript(targetBase, payload),
        signal: controller.signal,
        onProgress: (progress) => {
          if (recordingTranscribeJob) {
            recordingTranscribeJob.done = Number(progress.done) || 0;
            recordingTranscribeJob.total = Number(progress.total) || 0;
          }
          broadcast('recording:progress', { ...progress, state: 'running' });
        },
      });
      const summary = {
        ok: true,
        base,
        source,
        engineLabel: result.engineLabel,
        chunks: result.chunks,
        transcribed: result.transcribed,
        skippedSilent: result.skippedSilent,
        chars: result.chars,
        elapsedMs: result.elapsedMs,
        md: result.written?.md || '',
        jsonl: result.written?.jsonl || '',
      };
      broadcast('recording:done', summary);
      return summary;
    } catch (error) {
      const message = error?.message || String(error);
      broadcast('recording:error', { base, source, engineLabel: engine.label, message });
      return { ok: false, error: message };
    } finally {
      recordingTranscribeJob = null;
    }
  });
  trustedHandle('recording:cancel', () => mainWindow, mainWindowUrl, () => {
    if (!recordingTranscribeJob) return false;
    recordingTranscribeJob.controller.abort();
    return true;
  });
  trustedHandle('recording:delete', () => mainWindow, mainWindowUrl, (_event, base) => {
    const target = String(base || '');
    if (target && recordingStore.isRecording(target)) {
      return { ok: false, error: '录音仍在进行，请停止收音后再删除' };
    }
    if (recordingTranscribeJob?.base === target) recordingTranscribeJob.controller.abort();
    const result = recordingStore.deleteSession(target);
    return { ok: true, removed: result.removed.length };
  });
  trustedHandle('recording:clear', () => mainWindow, mainWindowUrl, () => {
    if (recordingStore.isRecording()) {
      return { ok: false, error: '录音仍在进行，请停止收音后再清空' };
    }
    recordingTranscribeJob?.controller.abort();
    const result = recordingStore.clearAll();
    return { ok: true, removed: result.removed };
  });
  trustedHandle('capture:take', () => mainWindow, mainWindowUrl, () => runScreenshot('ipc'));
  trustedHandle('capture:answer', () => mainWindow, mainWindowUrl, () =>
    captureScreenshot('ipc', { analyze: true }),
  );
  trustedHandle('vision:reask', () => mainWindow, mainWindowUrl, (_event, options) =>
    reaskLastScreenshot(options || {}),
  );
  trustedHandle('audio:set-active', () => mainWindow, mainWindowUrl, (_event, active) =>
    setAudioActive(active),
  );
  trustedHandle('audio:set-interviewer-source', () => mainWindow, mainWindowUrl, (_event, source) => {
    const nextSource = normalizeAudioSource(source, 'loopback');
    const interviewerSource = nextSource === 'microphone' ? 'microphone' : 'loopback';
    persistConfig({ audio: { interviewerSource } });
    pushState();
    return state().audio;
  });
  trustedHandle('audio:toggle-interviewer', () => mainWindow, mainWindowUrl, () =>
    toggleInterviewerWindow('ipc'),
  );
  trustedHandle('audio:set-interviewer-window', () => mainWindow, mainWindowUrl, (_event, active) =>
    setInterviewerWindowActive(Boolean(active), 'ipc'),
  );
  trustedHandle('audio:list-devices', () => mainWindow, mainWindowUrl, (_event, options) =>
    listAudioDevices(options || {}),
  );
  trustedHandle('llm:ask', () => mainWindow, mainWindowUrl, (_event, question, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    return ask(question, {
      source: 'manual',
      bypassQaBank: opts.bypassQaBank === true,
      ...(opts.answerMode ? { answerMode: normalizeAnswerMode(opts.answerMode) } : {}),
    });
  });
  // 纯文本补全：给「用 LLM 生成热词」这类工具用，不进答题流水线、不广播答案事件、不写历史
  trustedHandle('llm:complete', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const system = String(opts.system || '').slice(0, 2000);
    const prompt = String(opts.prompt || '').slice(0, 6000);
    if (!prompt.trim()) return { ok: false, error: '内容为空' };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30000);
    try {
      const text = await streamChat({
        messages: [
          ...(system ? [{ role: 'system', content: system }] : []),
          { role: 'user', content: prompt },
        ],
        signal: controller.signal,
        onDelta: () => {},
        onMetrics: () => {},
      });
      return { ok: true, text: String(text || '') };
    } catch (error) {
      return {
        ok: false,
        error: error?.name === 'AbortError' ? 'LLM 响应超时' : error?.message || 'LLM 调用失败',
      };
    } finally {
      clearTimeout(timer);
    }
  });
  trustedHandle('llm:reask-force-llm', () => mainWindow, mainWindowUrl, (_event, options) => {
    const opts = options && typeof options === 'object' ? options : {};
    const requestedMode = normalizeAnswerMode(opts.answerMode || 'rag-llm');
    const answerMode = requestedMode === 'local-recall' ? 'rag-llm' : requestedMode;
    if (lastQuestionEntry?.kind === 'screenshot' && lastScreenshotPrepared) {
      return reaskLastScreenshot({ bypassGate: true, answerMode });
    }
    if (lastQuestionEntry?.kind === 'text' && lastQuestionEntry.question) {
      return ask(lastQuestionEntry.question, {
        source: lastQuestionEntry.source || 'manual',
        bypassQaBank: opts.bypassQaBank !== false,
        answerMode,
        recordHistory: !modes.isAutomatedTest,
      });
    }
    return { ok: false, error: '暂无可重答的上一题' };
  });
  trustedHandle('knowledge:get', () => mainWindow, mainWindowUrl, (_event, filter) =>
    getKnowledgeSnapshot(filter || {}),
  );
  trustedHandle('knowledge:qa-add', () => mainWindow, mainWindowUrl, (_event, item) =>
    upsertQaItem(item),
  );
  trustedHandle('knowledge:qa-delete', () => mainWindow, mainWindowUrl, (_event, id) =>
    deleteQaItem(id),
  );
  trustedHandle('knowledge:qa-delete-many', () => mainWindow, mainWindowUrl, (_event, ids) =>
    deleteQaItems(ids),
  );
  trustedHandle('knowledge:qa-add-many', () => mainWindow, mainWindowUrl, (_event, items) =>
    upsertQaItems(items),
  );
  trustedHandle('knowledge:qa-clear', () => mainWindow, mainWindowUrl, () => clearQaItems());
  trustedHandle('knowledge:qa-import', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    let content = opts.content;
    let fileBuffer = null;
    let filename = String(opts.filename || '').trim();
    if (typeof content !== 'string') {
      const target = await dialog.showOpenDialog(mainWindow, {
        title: '导入高频题库（JSON / Markdown / TXT / DOCX）',
        properties: ['openFile'],
        filters: [
          {
            name: '题库文件 (JSON/MD/TXT/DOCX)',
            extensions: ['json', 'md', 'markdown', 'txt', 'docx'],
          },
        ],
      });
      if (target.canceled || !target.filePaths?.[0]) {
        return { ok: false, cancelled: true };
      }
      const filePath = target.filePaths[0];
      const stats = fs.statSync(filePath);
      if (stats.size > 8 * 1024 * 1024) {
        throw new Error('题库文件过大（超过 8MB）');
      }
      filename = path.basename(filePath);
      fileBuffer = fs.readFileSync(filePath);
    }
    const result = fileBuffer
      ? importQaFromBuffer({
          buffer: fileBuffer,
          filename,
          positionId: String(opts.positionId || ''),
        })
      : importQaFromText({
          content,
          filename,
          positionId: String(opts.positionId || ''),
        });
    return { ok: true, filename, ...result };
  });
  trustedHandle('knowledge:qa-import-preview', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    const target = await dialog.showOpenDialog(mainWindow, {
      title: '预览高频题库导入（JSON / Markdown / TXT / DOCX）',
      properties: ['openFile'],
      filters: [
        {
          name: '题库文件 (JSON/MD/TXT/DOCX)',
          extensions: ['json', 'md', 'markdown', 'txt', 'docx'],
        },
      ],
    });
    if (target.canceled || !target.filePaths?.[0]) {
      return { ok: false, cancelled: true };
    }
    const filePath = target.filePaths[0];
    const stats = fs.statSync(filePath);
    if (stats.size > 8 * 1024 * 1024) {
      throw new Error('题库文件过大（超过 8MB）');
    }
    const filename = path.basename(filePath);
    const preview = previewQaImportFromBuffer({
      buffer: fs.readFileSync(filePath),
      filename,
      positionId: String(opts.positionId || ''),
    });
    return { ok: true, filename, ...preview };
  });
  trustedHandle('knowledge:qa-export', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    const exported = exportQaItemsJson({
      positionId: String(opts.positionId || ''),
    });
    if (!exported.count) {
      return { ok: false, error: '当前没有可导出的题库条目', count: 0 };
    }
    if (opts.saveToFile === false) {
      return { ok: true, ...exported };
    }
    const stamp = new Date().toISOString().slice(0, 10).replaceAll('-', '');
    const target = await dialog.showSaveDialog(mainWindow, {
      title: '导出高频题库 JSON',
      defaultPath: `interview-assistant-qa-bank-${stamp}.json`,
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    if (target.canceled || !target.filePath) {
      return { ok: false, cancelled: true, count: exported.count };
    }
    fs.writeFileSync(target.filePath, exported.json, 'utf8');
    return { ok: true, count: exported.count, filePath: target.filePath };
  });
  trustedHandle('knowledge:rag-add', () => mainWindow, mainWindowUrl, (_event, doc) =>
    upsertRagDoc(doc),
  );
  trustedHandle('knowledge:rag-delete', () => mainWindow, mainWindowUrl, (_event, id) =>
    deleteRagDoc(id),
  );
  trustedHandle('knowledge:rag-clear', () => mainWindow, mainWindowUrl, () => clearRagDocs());
  trustedHandle('knowledge:rag-import', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    let content = opts.content;
    let fileBuffer = null;
    let filename = String(opts.filename || '').trim();
    let sourcePath = String(opts.sourcePath || '').trim();
    if (typeof content !== 'string') {
      const target = await dialog.showOpenDialog(mainWindow, {
        title: '导入离线简历 / 面经文档（DOCX / MD / TXT / JSON）',
        properties: ['openFile'],
        filters: [
          {
            name: '文档 (DOCX/MD/TXT/JSON)',
            extensions: ['docx', 'md', 'markdown', 'txt', 'json'],
          },
        ],
      });
      if (target.canceled || !target.filePaths?.[0]) {
        return { ok: false, cancelled: true };
      }
      const filePath = target.filePaths[0];
      const stats = fs.statSync(filePath);
      if (stats.size > 8 * 1024 * 1024) {
        throw new Error('文档过大（超过 8MB）');
      }
      filename = path.basename(filePath);
      fileBuffer = fs.readFileSync(filePath);
      sourcePath = filePath;
    }
    const result = fileBuffer
      ? await importRagFromBuffer({
          buffer: fileBuffer,
          filename,
          title: String(opts.title || ''),
          category: String(opts.category || 'notes'),
          positionId: String(opts.positionId || ''),
          sourcePath,
        })
      : await importRagFromText({
          content,
          filename,
          title: String(opts.title || ''),
          category: String(opts.category || 'notes'),
          positionId: String(opts.positionId || ''),
          sourcePath,
        });
    return { ok: true, filename, ...result };
  });
  trustedHandle('knowledge:rag-query', () => mainWindow, mainWindowUrl, (_event, options) => {
    const { query = '', positionId, topK, maxChars, minScore } = options || {};
    return queryKnowledgeRag(query, { positionId, topK, maxChars, minScore });
  });
  trustedHandle('knowledge:rag-reindex', () => mainWindow, mainWindowUrl, () =>
    syncRagVectors({ timeoutMs: 30000, force: true }),
  );
  trustedHandle('knowledge:rag-get', () => mainWindow, mainWindowUrl, (_event, id) =>
    getRagDoc(id),
  );
  trustedHandle('knowledge:rag-update-meta', () => mainWindow, mainWindowUrl, (_event, options) =>
    updateRagDocMeta(options?.id, options || {}),
  );
  trustedHandle('knowledge:rag-open', () => mainWindow, mainWindowUrl, async (_event, id) => {
    const doc = getRagDoc(id);
    if (!doc) return { ok: false, reason: 'missing-doc' };
    if (!doc.sourcePath) return { ok: false, reason: 'no-source' };
    if (!fs.existsSync(doc.sourcePath)) {
      return { ok: false, reason: 'file-missing', path: doc.sourcePath };
    }
    const error = await shell.openPath(doc.sourcePath);
    return error
      ? { ok: false, reason: 'open-failed', message: error, path: doc.sourcePath }
      : { ok: true, path: doc.sourcePath };
  });
  trustedHandle('knowledge:rag-replace', () => mainWindow, mainWindowUrl, async (_event, options) => {
    const opts = options || {};
    const id = String(opts.id || '').trim();
    if (!id) throw new Error('缺少文档 id');
    let content = opts.content;
    let fileBuffer = null;
    let filename = String(opts.filename || '').trim();
    let sourcePath = String(opts.sourcePath || '').trim();
    if (typeof content !== 'string') {
      const target = await dialog.showOpenDialog(mainWindow, {
        title: '选择更新后的文档（DOCX / MD / TXT / JSON）',
        properties: ['openFile'],
        filters: [
          {
            name: '文档 (DOCX/MD/TXT/JSON)',
            extensions: ['docx', 'md', 'markdown', 'txt', 'json'],
          },
        ],
      });
      if (target.canceled || !target.filePaths?.[0]) {
        return { ok: false, cancelled: true };
      }
      const filePath = target.filePaths[0];
      const stats = fs.statSync(filePath);
      if (stats.size > 8 * 1024 * 1024) {
        throw new Error('文档过大（超过 8MB）');
      }
      filename = path.basename(filePath);
      sourcePath = filePath;
      fileBuffer = fs.readFileSync(filePath);
    }
    const result = fileBuffer
      ? await replaceRagDocFromBuffer(id, { buffer: fileBuffer, filename, sourcePath })
      : await replaceRagDoc(id, { content, filename, sourcePath, title: String(opts.title || '') });
    return { ok: true, filename, ...result };
  });
  trustedHandle('knowledge:embedding-test', () => mainWindow, mainWindowUrl, (_event, override) =>
    testEmbeddingService(override || {}),
  );
  trustedHandle('llm:abort', () => mainWindow, mainWindowUrl, () => abortCompletion());
  trustedHandle('llm:clear', () => mainWindow, mainWindowUrl, () =>
    clearConversationState({ notify: false }),
  );

  trustedOn('audio:segment', () => audioWindow, audioWindowUrl, (_event, payload) => {
    const source = normalizeAudioSource(payload?.source, '');
    const utteranceId = Number(payload?.utteranceId) || 0;
    const capturedAt = Number(payload?.capturedAt) || Date.now();
    if (!payload || !isAudioSessionActive(payload.sessionId)) {
      recordSegmentDiscard({
        sessionId: Number(payload?.sessionId) || 0,
        utteranceId,
        source,
        reason: 'session-inactive',
        queueWaitMs: 0,
        ageMs: Math.max(0, Date.now() - capturedAt),
      });
      return;
    }
    const session = currentAudioSession;
    if (collectAudioTelemetry) testTelemetry.segments += 1;
    const pcm = Buffer.from(payload.pcm);
    session.queue.enqueue({
      sessionId: session.id,
      pcmBuffer: pcm,
      source,
      utteranceId,
      capturedAt,
      clearRevision: conversationRevision,
      interviewerEpoch,
      meta: {
        sampleRate: payload.sampleRate,
        durationMs: payload.durationMs,
        speechMs: payload.speechMs,
        endReason: payload.endReason,
        utteranceId,
        partials: payload.partials,
        rms: payload.rms,
        peak: payload.peak,
        source,
        capturedAt,
        speechStartedAt: payload.speechStartedAt,
        speechEndedAt: payload.speechEndedAt,
      },
    });
  });
  trustedOn('audio:partial', () => audioWindow, audioWindowUrl, (_event, payload) => {
    if (!getConfig().audio.partialTranscription) return;
    if (!payload || !isAudioSessionActive(payload.sessionId)) return;
    const session = currentAudioSession;
    const pcm = Buffer.from(payload.pcm);
    void handlePartial(
      pcm,
      {
        sampleRate: payload.sampleRate,
        durationMs: payload.durationMs,
        speechMs: payload.speechMs,
        source: normalizeAudioSource(payload.source, ''),
        utteranceId: payload.utteranceId,
        revision: payload.revision,
        bufferedMs: payload.bufferedMs,
        windowStartMs: payload.windowStartMs,
        rms: payload.rms,
        peak: payload.peak,
      },
      session,
    );
  });
  trustedOn('audio:record', () => audioWindow, audioWindowUrl, (_event, payload) => {
    if (!payload || !isAudioSessionActive(payload.sessionId)) return;
    const pcm = Buffer.from(payload.pcm || new ArrayBuffer(0));
    if (!pcm.length) return;
    recordingStore.appendPcm(
      payload.sessionId,
      payload.source,
      pcm,
      Number(payload.sampleRate) || 16000,
    );
  });
  trustedOn('audio:discarded', () => audioWindow, audioWindowUrl, (_event, payload) => {
    if (!payload || !isAudioSessionActive(payload.sessionId)) return;
    recordSegmentDiscard({
      sessionId: currentAudioSession.id,
      utteranceId: Number(payload.utteranceId) || 0,
      source: normalizeAudioSource(payload.source, ''),
      reason: String(payload.reason || 'below-min-segment'),
      queueWaitMs: 0,
      ageMs: Math.max(0, Date.now() - (Number(payload.capturedAt) || Date.now())),
      elapsedMs: Number(payload.speechMs) || 0,
    });
  });
  trustedOn('audio:stream', () => audioWindow, audioWindowUrl, (_event, payload) => {
    const source = normalizeAudioSource(payload?.source, '');
    const utteranceId = Number(payload?.utteranceId) || 0;
    const capturedAt = Number(payload?.capturedAt) || Date.now();
    if (!payload || !isAudioSessionActive(payload.sessionId)) {
      if (payload?.kind === 'commit') {
        recordSegmentDiscard({
          sessionId: Number(payload?.sessionId) || 0,
          utteranceId,
          source,
          reason: 'session-inactive',
          queueWaitMs: 0,
          ageMs: Math.max(0, Date.now() - capturedAt),
        });
      }
      return;
    }
    const session = currentAudioSession;
    if (!session.realtime) return;
    if (payload.kind === 'commit' && collectAudioTelemetry) {
      testTelemetry.segments += 1;
    }
    session.realtime.handleStream({
      ...payload,
      source,
      clearRevision: conversationRevision,
      interviewerEpoch,
    });
  });
  trustedOn('audio:devices', () => audioWindow, audioWindowUrl, (_event, payload) => {
    const requestId = Number(payload?.requestId);
    const waiter = audioDeviceWaiters.get(requestId);
    if (waiter) {
      clearTimeout(waiter.timer);
      audioDeviceWaiters.delete(requestId);
      waiter.resolve(payload);
      return;
    }
    if (!requestId) broadcast('audio:devices', payload);
  });
  trustedOn('audio:level', () => audioWindow, audioWindowUrl, (_event, payload) => {
    if (!payload || !isAudioSessionActive(payload.sessionId)) return;
    if (interviewerWindow.active) {
      const throughAt = Number(payload.capturedAt) || 0;
      const speechAt = Number(payload.speechAt) || 0;
      const silenceMs = Number(getConfig().audio.manualAutoExitMs) || 0;
      interviewerWindow.lastSpeechAt = Math.max(interviewerWindow.lastSpeechAt, speechAt);
      if (silenceMs > 0 && throughAt - interviewerWindow.lastSpeechAt >= silenceMs) {
        closeInterviewerWindow('auto-exit', { auto: true });
      }
    }
    const total = Number(payload.value) || 0;
    if (modes.isAudioTest) testTelemetry.maxLevel = Math.max(testTelemetry.maxLevel, total);
    const ch = payload.channels;
    broadcast('audio:level', {
      total,
      loopback: ch && Number.isFinite(Number(ch.loopback)) ? Number(ch.loopback) : null,
      microphone: ch && Number.isFinite(Number(ch.microphone)) ? Number(ch.microphone) : null,
      sources: Array.isArray(ch?.sources) ? ch.sources : [],
    });
  });
  trustedOn('audio:status', () => audioWindow, audioWindowUrl, (_event, payload) => {
    if (!payload || !isAudioSessionCurrent(payload.sessionId)) return;
    if (collectAudioTelemetry) testTelemetry.statuses.push(payload);
    if (currentAudioSession.status === 'stopping') {
      if (payload.state === 'stopped' && payload.released === true) {
        broadcast('audio:status', payload);
        finalizeAudioSession(payload.sessionId);
      }
      return;
    }
    if (payload.state === 'started' && currentAudioSession.status === 'starting') {
      currentAudioSession.status = 'capturing';
      currentAudioSession.requestedSource = normalizeAudioSource(
        payload.requestedSource || getConfig().audio.source,
        'loopback',
      );
      currentAudioSession.activeSources = Array.isArray(payload.sources) && payload.sources.length
        ? payload.sources.map((item) => normalizeAudioSource(item, '')).filter(Boolean)
        : [currentAudioSession.requestedSource];
      currentAudioSession.degraded = Boolean(payload.degraded);
      currentAudioSession.fallbackFrom = payload.fallbackFrom || '';
      currentAudioSession.fallbackMessage = payload.fallbackMessage || '';
      audioState = 'capturing';
      audioActive = true;
      pushState();
    }
    if (payload.state === 'info' && payload.degraded) {
      currentAudioSession.degraded = true;
      currentAudioSession.fallbackMessage = payload.message || '';
      pushState();
    }
    if (payload.state === 'error') {
      log.error('audio capture error', payload);
      currentAudioSession.failed = true;
      stopAudioSession({ reason: 'capture-error' });
    }
    if (payload.state !== 'stopped') broadcast('audio:status', payload);
  });
}

function shortcutHandlers() {
  return {
    toggleWindow,
    screenshot: () => captureScreenshot('shortcut', { analyze: true }),
    toggleClickThrough: () =>
      applyFlags({ clickThrough: !getConfig().window.clickThrough }),
    toggleAlwaysOnTop: () =>
      applyFlags({ alwaysOnTop: !getConfig().window.alwaysOnTop }),
    toggleProtection: () =>
      applyFlags({ contentProtection: !getConfig().window.contentProtection }),
    toggleAudio: () => setAudioActive(!(audioActive || audioRestartPending)),
    toggleInterviewer: () => toggleInterviewerWindow('shortcut'),
    opacityUp: () => applyFlags({ opacity: Math.min(1, getConfig().window.opacity + 0.05) }),
    opacityDown: () =>
      applyFlags({ opacity: Math.max(0.3, getConfig().window.opacity - 0.05) }),
    clearContext: () => clearConversationState({ notify: true }),
    reaskLast: () => {
      void reaskLastQuestion();
    },
  };
}

function lockWindowNavigation(win, expectedUrl) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (String(url) !== expectedUrl) event.preventDefault();
  });
}

function workspaceBackgroundColor() {
  return getConfig().window?.theme === 'dark' ? '#1f1e1c' : '#faf9f5';
}

function lockWorkspaceNavigation(win) {
  if (!win || win.isDestroyed()) return;
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event, url) => {
    if (!isWorkspaceUrl(url)) event.preventDefault();
  });
}

function openWorkspace(view = '') {
  const target = String(view || '').trim();
  if (workspaceWindow && !workspaceWindow.isDestroyed()) {
    if (workspaceWindow.isMinimized()) workspaceWindow.restore();
    workspaceWindow.show();
    workspaceWindow.focus();
    if (target) workspaceWindow.webContents.send('workspace:navigate', { view: target });
    return true;
  }

  const win = createWorkspaceWindow({
    view: target,
    backgroundColor: workspaceBackgroundColor(),
  });
  workspaceWindow = win;
  lockWorkspaceNavigation(win);
  win.once('ready-to-show', () => {
    if (win.isDestroyed()) return;
    win.show();
    win.focus();
    log.info('workspace window ready', { view: target || '(default)' });
  });
  win.on('closed', () => {
    if (workspaceWindow === win) workspaceWindow = null;
  });
  win.webContents.on('render-process-gone', (_event, details) => {
    log.error('workspace renderer gone', details);
  });
  return true;
}

function closeWorkspace() {
  if (workspaceWindow && !workspaceWindow.isDestroyed()) workspaceWindow.close();
  return true;
}

// 面试时只留悬浮窗：把工作台收进任务栏（openWorkspace 会再 restore + show）
function minimizeWorkspace() {
  if (workspaceWindow && !workspaceWindow.isDestroyed() && !workspaceWindow.isMinimized()) {
    workspaceWindow.minimize();
    log.info('workspace window minimized');
  }
  return true;
}

function focusOverlay() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
    mainWindow.focus();
  }
  pushState();
  return true;
}

function wireMainWindow() {
  lockWindowNavigation(mainWindow, mainWindowUrl);
  mainWindow.once('ready-to-show', () => {
    applyWindowFlags(mainWindow, getConfig().window);
    // 自动化测试仍按老样子直接显示悬浮窗；正常启动改为默认打开工作台，悬浮窗保持隐藏
    if (modes.isAutomatedTest && !modes.isStartupUiTest) {
      mainWindow.showInactive();
      log.info('main window ready');
      return;
    }
    log.info('main window ready');
    openWorkspace('');
  });

  mainWindow.on('moved', persistBounds);
  mainWindow.on('resized', persistBounds);
  mainWindow.on('show', () => {
    tray?.update(state());
    pushState();
  });
  mainWindow.on('hide', () => {
    tray?.update(state());
    pushState();
  });
  mainWindow.on('closed', () => {
    mainWindow = null;
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    log.error('renderer gone', details);
  });
}

let boundsTimer = null;
function persistBounds() {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  clearTimeout(boundsTimer);
  boundsTimer = setTimeout(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    try {
      saveConfig({ window: { bounds: mainWindow.getBounds() } });
    } catch (error) {
      log.warn('persist window bounds failed', { error: error.message });
    }
  }, 400);
}

async function bootstrap() {
  const config = getConfig();
  getActiveInterviewSession();
  void cleanupAnalysisTempFiles()
    .then((result) => {
      if (result.deleted) log.info('analysis temp cleanup', result);
    })
    .catch((error) => log.warn('analysis temp cleanup failed', { error: error.message }));
  void cleanupManagedStorage({ target: 'startup' })
    .then((result) => {
      if (result.screenshots.deleted || result.logs.deleted) {
        log.info('startup storage cleanup', result);
      }
    })
    .catch((error) => log.warn('startup storage cleanup failed', { error: error.message }));
  session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      const trusted =
        !modes.isAudioCancelTest &&
        !modes.isAudioPipelineTest &&
        audioWindow &&
        !audioWindow.isDestroyed() &&
        request?.frame === audioWindow.webContents.mainFrame;
      if (!trusted) {
        callback({});
        return;
      }
      const sources = await desktopCapturer.getSources({ types: ['screen'] });
      if (!sources.length) {
        callback({});
        return;
      }
      callback({ video: sources[0], audio: 'loopback' });
    } catch (error) {
      log.error('display media handler failed', { error: error.message });
      callback({});
    }
  });
  function isPracticeMicrophone(webContents, permission, details) {
    return permission === 'media' && details?.isMainFrame === true &&
      workspaceWindow && !workspaceWindow.isDestroyed() && webContents === workspaceWindow.webContents &&
      isWorkspaceUrl(details.requestingUrl || webContents.getURL());
  }
  session.defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    if (isPracticeMicrophone(webContents, permission, details)) {
      callback(details.mediaTypes?.length === 1 && details.mediaTypes[0] === 'audio');
      return;
    }
    const trusted =
      !modes.isAudioCancelTest &&
      !modes.isAudioPipelineTest &&
      audioWindow &&
      !audioWindow.isDestroyed() &&
      webContents === audioWindow.webContents;
    callback(
      Boolean(trusted && (permission === 'media' || permission === 'display-capture')),
    );
  });
  session.defaultSession.setPermissionCheckHandler((webContents, permission, _origin, details) => {
    if (isPracticeMicrophone(webContents, permission, details)) return details.mediaType === 'audio';
    const trusted =
      !modes.isAudioCancelTest &&
      !modes.isAudioPipelineTest &&
      audioWindow &&
      !audioWindow.isDestroyed() &&
      webContents === audioWindow.webContents;
    return Boolean(trusted && permission === 'media');
  });

  registerIpc();
  mainWindow = createMainWindow(config);
  wireMainWindow();
  applyWindowFlags(mainWindow, config.window);
  registerShortcuts(config, shortcutHandlers());

  try {
    tray = createTray({
      onToggle: toggleWindow,
      onOpenWorkspace: () => openWorkspace(''),
      onToggleAudio: () => setAudioActive(!(audioActive || audioRestartPending)),
      onToggleInterviewer: () => toggleInterviewerWindow('tray'),
      onScreenshot: () => captureScreenshot('tray', { analyze: true }),
      onToggleClickThrough: () =>
        applyFlags({ clickThrough: !getConfig().window.clickThrough }),
      onClearConversation: () => clearConversationState({ notify: true }),
      onQuit: () => app.quit(),
    });
    tray.update(state());
  } catch (error) {
    log.warn('tray unavailable', { error: error.message });
  }

  const workspaceArg =
    process.argv.find((arg) => arg.startsWith('--workspace=')) ||
    process.argv.find((arg) => arg === '--workspace');
  if (workspaceArg && !modes.isAutomatedTest) {
    const view = workspaceArg.includes('=')
      ? workspaceArg.slice(workspaceArg.indexOf('=') + 1)
      : process.env.INTERVIEW_ASSISTANT_WORKSPACE_VIEW || '';
    openWorkspace(view);
  }

  if (modes.isAutomatedTest) {
    void refreshServiceStatus();
    if (modes.isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
    await runTestMode({
      modes,
      telemetry: testTelemetry,
      isolatedDir,
      app,
      BrowserWindow,
      screen,
      mainWindow,
      ensureAudioWindow,
      setAudioActive,
      getState: state,
      pushState,
      captureScreenshot,
      answerScreenshot,
      ask,
      transcribePcm,
      getConfig,
      saveConfig: persistConfig,
      appendHistory,
      registerShortcuts,
      shortcutHandlers,
      captureAllDisplays,
      saveScreenshotImage,
      closeRegionSelector,
      closeLogger,
      openWorkspace,
      getWorkspaceWindow: () => workspaceWindow,
      log,
    });
    return;
  }

  try {
    const repaired = recordingStore.repairAll();
    const pruned = recordingStore.prune();
    if (repaired.fixed.length || repaired.removed.length || pruned.removed.length) {
      log.info('recording maintenance', {
        fixed: repaired.fixed.length,
        removed: repaired.removed.length + pruned.removed.length,
      });
    }
  } catch (error) {
    log.warn('recording maintenance failed', { error: error.message });
  }

  void startupServices();
  if (modes.isDev) mainWindow.webContents.openDevTools({ mode: 'detach' });
}

const gotLock = modes.skipSingleInstanceLock || app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    // 再次启动：回到工作台（悬浮窗保持隐藏，需要时从工作台或托盘打开）
    openWorkspace('');
  });

  app.whenReady().then(bootstrap).catch((error) => {
    log.error('bootstrap failed', { error: error.stack || error.message });
    dialog.showErrorBox('启动失败', error.message);
    app.quit();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  let quittingAfterCleanup = false;
  app.on('before-quit', (event) => {
    audioRestartPending = false;
    if (!quittingAfterCleanup && hasPendingAsrLifecycle()) {
      event.preventDefault();
      quittingAfterCleanup = true;
      void shutdownLocalAsr()
        .catch(() => null)
        .finally(() => app.quit());
    }
  });

  app.on('will-quit', () => {
    clearTimeout(audioStopTimer);
    if (!modes.isAutomatedTest) persistActiveSessionMeta({ ended: true });
    closeRegionSelector();
    stopHoldKeyWatcher();
    unregisterShortcuts();
    if (currentAudioSession) {
      currentAudioSession.controller.abort();
      stopAudioCapture(audioWindow, currentAudioSession.id);
    }
    if (llmAbort) llmAbort.abort();
    stopLocalAsrIfOwned();
  });
}
