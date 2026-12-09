import {
  keyboardEventToAccelerator,
  normalizeAccelerator,
  validateShortcutMap,
} from '../shared/accelerators.mjs';
import {
  asrProtocolOptionLabel,
  asrProtocolShortLabel,
  isExperimentalAsrProtocol,
  isRealtimeAsrConfig,
  resolveAsrProtocol,
  validateRealtimeAsrSetup,
} from '../shared/asr-protocol.mjs';
import { findProviderByUrl, providerOptions } from '../shared/service-providers.mjs';
import { createCombobox, shortUrl } from './combobox.js';
import {
  formatDurationCompact,
  formatStageTimingSummary,
} from '../shared/latency-metrics.mjs';
import {
  ANSWER_MODE_IDS,
  ANSWER_MODES,
  answerModeOptionLabel,
  formatRecallFallbackMarkdown,
  normalizeAnswerMode,
} from '../shared/answer-modes.mjs';
import { resolveKnowledgeToggles } from '../shared/knowledge-toggles.mjs';
import { formatRecordingDuration, recordingSourceLabel } from '../shared/recording-core.mjs';
import { mountWorkspace } from './workspace/shell.js';

const $ = (id) => document.getElementById(id);

// 工作台模式：同一份 index.html 以 ?mode=workspace 打开。浮窗 UI 仍然照常初始化（隐藏起来），
// 之后由 workspace/shell.js 接管界面；页面文件只依赖 shell 传进来的 ctx，不直接碰 app.js。
const WORKSPACE_MODE = new URLSearchParams(window.location.search).get('mode') === 'workspace';
let workspaceEscapeHandler = null;

// 悬浮窗轻量化：收音模式 / 画像预设 / 回答模式 已移到工作台主页，悬浮窗只保留只读摘要
if (!WORKSPACE_MODE) document.body.classList.add('overlay-lite');

const SHORTCUT_LABELS = {
  toggleWindow: '显示 / 隐藏',
  screenshot: '截屏答题',
  toggleClickThrough: '鼠标穿透',
  toggleAlwaysOnTop: '窗口置顶',
  toggleProtection: '防截屏',
  toggleAudio: '开始 / 停止收音',
  toggleInterviewer: '面试官发言开关',
  opacityUp: '提高透明度',
  opacityDown: '降低透明度',
  clearContext: '清空上下文',
  reaskLast: '重答上一题',
};

const els = {
  shell: document.querySelector('.shell'),
  dot: $('statusDot'),
  statusText: $('statusText'),
  throughTag: $('throughTag'),
  ephemeralTag: $('ephemeralTag'),
  ephemeralNotice: $('ephemeralNotice'),
  level: $('levelBar'),
  audioChannels: $('audioChannels'),
  chLoopback: $('chLoopback'),
  chMic: $('chMic'),
  levelLoopback: $('levelLoopback'),
  levelMic: $('levelMic'),
  btnSwitchInterviewer: $('btnSwitchInterviewer'),
  audioDegradedTag: $('audioDegradedTag'),
  btnReconnectAudio: $('btnReconnectAudio'),
  transcript: $('transcriptList'),
  answer: $('answerBody'),
  answerHint: $('answerHint'),
  answerKnowledgeBar: $('answerKnowledgeBar'),
  answerKnowledgeBadge: $('answerKnowledgeBadge'),
  recallStatusText: $('recallStatusText'),
  btnToggleRecallBox: $('btnToggleRecallBox'),
  btnRetryLlmPolish: $('btnRetryLlmPolish'),
  btnForceLlmReask: $('btnForceLlmReask'),
  answerCitations: $('answerCitations'),
  answerCitationsSummary: $('answerCitationsSummary'),
  answerCitationsList: $('answerCitationsList'),
  btnStopAnswer: $('btnStopAnswer'),
  btnCopyAnswer: $('btnCopyAnswer'),
  btnPromptMode: $('btnPromptMode'),
  answerModeSelect: $('answerModeSelect'),
  candidateSelect: $('candidateSelect'),
  question: $('questionInput'),
  send: $('btnSend'),
  audio: $('btnAudio'),
  audioBtnLabel: $('audioBtnLabel'),
  interviewer: $('btnInterviewer'),
  interviewerBtnLabel: $('interviewerBtnLabel'),
  shot: $('btnShot'),
  toast: $('toast'),
  settings: $('settings'),
  settingsTabs: $('settingsTabs'),
  visionModal: $('visionModal'),
  historyModal: $('historyModal'),
  historyList: $('historyList'),
  historyDetail: $('historyDetail'),
  opacityRange: $('opacityRange'),
  opacityValue: $('opacityValue'),
  fontSizeRange: $('fontSizeRange'),
  fontSizeValue: $('fontSizeValue'),
  settingsError: $('settingsError'),
  captureScope: $('captureScope'),
  captureDisplay: $('captureDisplay'),
  captureDisplayRow: $('captureDisplayRow'),
  themeSelect: $('themeSelect'),
  serviceHealthPill: $('serviceHealthPill'),
  serviceHealthLabel: $('serviceHealthLabel'),
  alertBar: $('alertBar'),
  alertText: $('alertText'),
  btnAlertRetry: $('btnAlertRetry'),
  btnAddToBank: $('btnAddToBank'),
  confirmModal: $('confirmModal'),
  confirmTitle: $('confirmTitle'),
  confirmMessage: $('confirmMessage'),
  confirmCheckRow: $('confirmCheckRow'),
  confirmCheckbox: $('confirmCheckbox'),
  confirmCheckboxLabel: $('confirmCheckboxLabel'),
  btnConfirmOk: $('btnConfirmOk'),
  btnConfirmCancel: $('btnConfirmCancel'),
};

let state = null;
let streaming = false;
let activeAnswerId = 0;
let answerBuffer = '';
let lastAskedQuestion = '';
let pendingTranscriptItem = null;
// 回答模式保存期间不把状态推送回写下拉（悬浮窗下拉与「面试设置」面板共用）
let answerModeSaving = 0;
let bankAddedAnswerId = 0;
const restoredEntriesByRow = new WeakMap();
const savedRestoredRows = new WeakSet();
let visionContext = null;
const partialItemsBySource = new Map();
const lastFinalUtteranceBySource = new Map();
let audioInputDevices = [];
let historyEntries = [];
let historySessions = [];
let selectedHistoryId = '';
let selectedHistoryEntry = null;
let historyStarredOnly = false;
let historySearchTimer = null;
let activeStreamAnswerHintBase = '';
let draftCandidate = { activePresetId: '', presets: [] };
let selectedCandidatePresetId = '';
let generatingHotwords = false;
let audioDisconnected = false;
let interviewerCooldownTimer = null;
let activeAudioSources = [];
let audioDegradedInfo = { degraded: false, fallbackFrom: '', message: '' };
let activeRecallContext = null;
let recallManuallyToggled = false;
// 召回面板默认状态：null = 跟随原有自动策略；true/false = 用户点击后记住的默认（跨回答、跨重启）
const RECALL_PREF_KEY = 'interview-assistant.recallExpanded';
let recallExpandedPreference = null;
recallExpandedPreference = loadRecallPreference();
// 召回条按钮上显示的条数（由 renderAnswerKnowledgeMeta 刷新）
let recallCardCount = 0;
// 临时窗口提示被关掉后，只对当前临时场次生效；换场次后重新出现
let ephemeralNoticeDismissedFor = '';
const pendingKeyClears = { llm: false, asr: false, vision: false, embedding: false };
let answerFollowTail = true;
let answerUserScrolled = false;
let answerAutoScrollUntil = 0;
let settingsDirty = false;
let confirmResolver = null;
let confirmPreviousFocus = null;
let alertBarKind = '';

function toast(message) {
  const text = String(message ?? '');
  els.toast.textContent = text;
  els.toast.classList.add('show');
  clearTimeout(toast.timer);
  // 错误与长提示停留更久，避免面试过程中一闪而过
  const duration = Math.min(6500, Math.max(2200, 1400 + text.length * 110));
  toast.timer = setTimeout(() => els.toast.classList.remove('show'), duration);
}

// 按钮「进行中」态：点击立刻禁用并换成等待文案，结束后恢复，避免点了像没反应
async function withPendingButton(button, pendingText, task) {
  if (!button) return task();
  const originalText = button.textContent;
  const wasDisabled = button.disabled;
  // 只给纯文本按钮换文案；带图标/子节点的按钮只做禁用，避免把图标吃掉
  const swapText = Boolean(pendingText) && button.children.length === 0;
  button.disabled = true;
  if (swapText) button.textContent = pendingText;
  try {
    return await task();
  } finally {
    // 处理器自己改过文案/禁用态时以处理器为准，不覆盖
    if (swapText && button.textContent === pendingText) button.textContent = originalText;
    button.disabled = wasDisabled;
  }
}

// 服务卡片下方的常驻结果行：toast 会消失，这一行一直留着，方便回头确认
function setServiceActionState(text, tone = '') {
  const el = $('serviceActionState');
  if (!el) return;
  el.hidden = !text;
  el.textContent = text || '';
  el.className = `service-action-state ${tone}`.trim();
}

// 会触发 IPC、文件对话框或索引重建的按钮：统一给「进行中」反馈。
// 走原型补丁而不是逐个改处理器 —— 以后新增按钮只要往这张表里加一行。
// 已手动包过的（btnCheckServices / btnRefreshAudioDevices / btnEnsureAsr）、
// 自管文案的（btnVerifyServices）、disabled 由渲染管理的（候选人预设、清除 Key）都不在这里。
const PENDING_BUTTON_LABELS = {
  btnSaveSettings: '保存中…',
  btnClearRegions: '清除中…',
  btnTestEmbedding: '测试中…',
  btnReindexRag: '重建中…',
  btnAddQaItem: '添加中…',
  btnImportQaFile: '导入中…',
  btnExportQaFile: '导出中…',
  btnClearQaItems: '清空中…',
  btnAddRagDoc: '添加中…',
  btnImportRagFile: '导入中…',
  btnClearRagDocs: '清空中…',
  btnTestRag: '检索中…',
  btnImportConfig: '导入中…',
  btnExportConfig: '导出中…',
  btnOpenFolder: '打开中…',
  btnOpenRecordings: '打开中…',
  btnOpenTranscripts: '打开中…',
  btnOpenRecordingsHistory: '打开中…',
  btnOpenTranscriptsHistory: '打开中…',
  btnCleanupScreenshots: '清理中…',
  btnCleanupLogs: '清理中…',
  btnNewSession: '新建中…',
  btnSwitchSession: '切换中…',
  btnResetTelemetry: '清零中…',
  btnSwitchInterviewer: '切换中…',
  btnVisionReask: '处理中…',
  btnClearHistory: '清空中…',
  btnClearHistorySettings: '清空中…',
  btnExportHistory: '导出中…',
  btnDeleteHistoryItem: '删除中…',
  btnLoadHistoryContext: '载入中…',
};

function installPendingButtonPatch() {
  const busy = new WeakSet();
  const wrappedListeners = new WeakMap(); // button -> Map(原 listener -> 包装后 listener)
  const wrap = (button, handler) => (event) => {
    if (busy.has(button)) return undefined; // 进行中再点一次直接忽略，避免重复执行
    busy.add(button);
    // 处理器在事件派发期间同步执行，preventDefault / stopPropagation 仍然有效
    const running = (async () => {
      try {
        return await withPendingButton(button, PENDING_BUTTON_LABELS[button.id], () =>
          handler.call(button, event),
        );
      } finally {
        busy.delete(button);
      }
    })();
    running.catch((error) => {
      console.error('[pending-button]', button.id, error);
    });
    return running;
  };

  const nativeAdd = EventTarget.prototype.addEventListener;
  EventTarget.prototype.addEventListener = function patchedAddEventListener(type, listener, options) {
    if (
      type === 'click' &&
      typeof listener === 'function' &&
      this instanceof HTMLButtonElement &&
      PENDING_BUTTON_LABELS[this.id]
    ) {
      const button = this;
      const wrapped = wrap(button, listener);
      let map = wrappedListeners.get(button);
      if (!map) {
        map = new Map();
        wrappedListeners.set(button, map);
      }
      map.set(listener, wrapped);
      return nativeAdd.call(this, type, wrapped, options);
    }
    return nativeAdd.call(this, type, listener, options);
  };

  const nativeRemove = EventTarget.prototype.removeEventListener;
  EventTarget.prototype.removeEventListener = function patchedRemoveEventListener(type, listener, options) {
    if (type === 'click' && typeof listener === 'function' && this instanceof HTMLButtonElement) {
      const wrapped = wrappedListeners.get(this)?.get(listener);
      if (wrapped) return nativeRemove.call(this, type, wrapped, options);
    }
    return nativeRemove.call(this, type, listener, options);
  };

  const descriptor = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'onclick');
  if (descriptor && typeof descriptor.get === 'function' && typeof descriptor.set === 'function') {
    Object.defineProperty(HTMLElement.prototype, 'onclick', {
      configurable: true,
      enumerable: descriptor.enumerable,
      get() {
        return descriptor.get.call(this);
      },
      set(handler) {
        if (
          typeof handler === 'function' &&
          this instanceof HTMLButtonElement &&
          PENDING_BUTTON_LABELS[this.id]
        ) {
          descriptor.set.call(this, wrap(this, handler));
          return;
        }
        descriptor.set.call(this, handler);
      },
    });
  }
}
installPendingButtonPatch();

const PANEL_RATIO_KEY = 'interview-assistant.ui.transcriptRatio';
const PANEL_RATIO_DEFAULT = 0.36;
const PANEL_MIN_TRANSCRIPT = 64;
const PANEL_MIN_ANSWER = 96;
// 极简窗口更矮，两个面板的最小高度跟着放宽（否则面板区会被撑出滚动条）
const MINIMAL_PANEL_MIN_TRANSCRIPT = 38;
const MINIMAL_PANEL_MIN_ANSWER = 54;
const panelMinimums = () =>
  document.body.classList.contains('overlay-minimal')
    ? [MINIMAL_PANEL_MIN_TRANSCRIPT, MINIMAL_PANEL_MIN_ANSWER]
    : [PANEL_MIN_TRANSCRIPT, PANEL_MIN_ANSWER];
let panelResizerApply = null;

// 上下两个面板之间的拖拽条：只改两个面板的比例，不改窗口大小。
// 比例记在 localStorage（纯界面偏好，不进配置文件）。
function installPanelResizer() {
  const panels = document.querySelector('main.panels');
  const transcript = panels?.querySelector('.panel.transcript');
  const answer = panels?.querySelector('.panel.answer');
  const handle = $('panelResizer');
  if (!panels || !transcript || !answer || !handle) return;

  let ratio = PANEL_RATIO_DEFAULT;
  try {
    const saved = Number(window.localStorage?.getItem(PANEL_RATIO_KEY));
    if (Number.isFinite(saved) && saved > 0.02 && saved < 0.98) ratio = saved;
  } catch {
    /* localStorage 不可用就用缺省比例 */
  }

  // 两个面板可用的总高度 = 面板区内容高度 - 内边距 - 面板之间的间距
  const totalHeight = () => {
    const style = window.getComputedStyle(panels);
    const pad = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
    const gap = parseFloat(style.rowGap) || 0;
    const gaps = gap * Math.max(0, panels.children.length - 1);
    const total = panels.clientHeight - pad - gaps;
    return Number.isFinite(total) && total > 0 ? total : 0;
  };
  const clamp = (height, total) => {
    const [minTranscript, minAnswer] = panelMinimums();
    const max = Math.max(minTranscript, total - minAnswer);
    return Math.min(Math.max(height, minTranscript), max);
  };
  const apply = () => {
    const total = totalHeight();
    if (total <= 0) return; // 面板区当前不可见（工作台模式下 .shell 整体隐藏）
    const height = clamp(ratio * total, total);
    const basis = Math.round(height) + 'px';
    // 极矮窗口的 88px 上限不再拦住拖拽（clamp 已保证答案区 >= 96px）
    if (transcript.style.flexBasis !== basis) transcript.style.flexBasis = basis;
    if (transcript.style.maxHeight !== 'none') transcript.style.maxHeight = 'none';
    const [minTranscript, minAnswer] = panelMinimums();
    handle.setAttribute('aria-valuemin', String(minTranscript));
    handle.setAttribute(
      'aria-valuemax',
      String(Math.max(minTranscript, Math.round(total - minAnswer))),
    );
    handle.setAttribute('aria-valuenow', String(Math.round(height)));
  };
  const commit = (height) => {
    const total = totalHeight();
    if (total <= 0) return;
    const next = clamp(height, total);
    ratio = Math.min(0.95, Math.max(0.05, next / total));
    apply();
  };
  const persist = () => {
    try {
      window.localStorage?.setItem(PANEL_RATIO_KEY, String(Number(ratio.toFixed(4))));
    } catch {
      /* 存不了就只在本次运行内生效 */
    }
  };

  let drag = null;
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return;
    if (totalHeight() <= 0) return;
    event.preventDefault();
    drag = {
      pointerId: event.pointerId,
      startY: event.clientY,
      startHeight: transcript.getBoundingClientRect().height,
    };
    handle.classList.add('dragging');
    document.body.classList.add('panel-resizing');
    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      /* 合成事件没有真实指针，忽略即可 */
    }
  });
  handle.addEventListener('pointermove', (event) => {
    if (!drag || event.pointerId !== drag.pointerId) return;
    commit(drag.startHeight + (event.clientY - drag.startY));
  });
  const endDrag = (event) => {
    if (!drag) return;
    if (event && event.pointerId !== undefined && event.pointerId !== drag.pointerId) return;
    try {
      handle.releasePointerCapture(drag.pointerId);
    } catch {
      /* 同上 */
    }
    drag = null;
    handle.classList.remove('dragging');
    document.body.classList.remove('panel-resizing');
    persist();
  };
  handle.addEventListener('pointerup', endDrag);
  handle.addEventListener('pointercancel', endDrag);
  handle.addEventListener('lostpointercapture', endDrag);

  handle.addEventListener('keydown', (event) => {
    const step = event.shiftKey ? 48 : 16;
    const current = transcript.getBoundingClientRect().height;
    if (event.key === 'ArrowUp') commit(current - step);
    else if (event.key === 'ArrowDown') commit(current + step);
    else if (event.key === 'Home') commit(panelMinimums()[0]);
    else if (event.key === 'End') commit(totalHeight() - panelMinimums()[1]);
    else return;
    event.preventDefault();
    persist();
  });
  handle.addEventListener('dblclick', () => {
    ratio = PANEL_RATIO_DEFAULT;
    apply();
    persist();
  });

  // 面板区尺寸变化时重新按比例换算；放到下一帧再改，避免 ResizeObserver 回调里改布局触发循环告警
  let scheduled = false;
  const scheduleApply = () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(() => {
      scheduled = false;
      apply();
    });
  };
  if (typeof ResizeObserver === 'function') {
    new ResizeObserver(scheduleApply).observe(panels);
  }
  window.addEventListener('resize', scheduleApply);
  panelResizerApply = apply;
  apply();
}
installPanelResizer();

// ============ 极简窗口：只留「面试官提问」「答案」与收音按钮 ============
// 触发：窗口宽度 < MINIMAL_WIDTH 自动进入；标题栏 #btnMinimal 任何大小都能手动切换并记住。
// 手动选择优先于自动；「设置 → 系统快捷键 → 窗口」里的开关可以恢复自动。
const MINIMAL_MODE_KEY = 'interview-assistant.ui.minimalMode'; // 'auto' | 'on' | 'off'
const MINIMAL_AUTO_KEY = 'interview-assistant.ui.minimalAuto'; // '1' | '0'
const MINIMAL_WIDTH = 340;
let setMinimalInputOpen = null;
let syncMinimalSettings = null;

function installMinimalMode() {
  if (WORKSPACE_MODE) return; // 工作台是大窗口，不参与极简
  const btn = $('btnMinimal');
  const inputToggle = $('btnInputToggle');
  const autoBox = $('minimalAuto');
  const read = (key, fallback) => {
    try {
      return window.localStorage?.getItem(key) ?? fallback;
    } catch {
      return fallback;
    }
  };
  const write = (key, value) => {
    try {
      window.localStorage?.setItem(key, value);
    } catch {
      /* 存不了就只在本次运行内生效 */
    }
  };

  let pref = read(MINIMAL_MODE_KEY, 'auto');
  if (pref !== 'on' && pref !== 'off') pref = 'auto';
  let auto = read(MINIMAL_AUTO_KEY, '1') !== '0';
  let effective = null;

  const compute = () => {
    if (pref === 'on') return true;
    if (pref === 'off') return false;
    return auto && window.innerWidth < MINIMAL_WIDTH;
  };
  const setInputOpen = (open) => {
    document.body.classList.toggle('minimal-input-open', Boolean(open));
    inputToggle?.setAttribute('aria-expanded', String(Boolean(open)));
    panelResizerApply?.();
  };
  const apply = () => {
    const next = compute();
    if (next !== effective) {
      effective = next;
      document.body.classList.toggle('overlay-minimal', next);
      btn?.classList.toggle('on', next);
      btn?.setAttribute('aria-pressed', String(next));
      if (btn) {
        btn.title = next ? '退出极简窗口（恢复完整界面）' : '极简窗口（只留提问、答案与收音）';
      }
      setInputOpen(false);
    }
    panelResizerApply?.();
  };

  btn?.addEventListener('click', () => {
    pref = effective ? 'off' : 'on';
    write(MINIMAL_MODE_KEY, pref);
    apply();
    toast(effective ? '已切换到极简窗口（标题栏按钮可退出）' : '已恢复完整窗口');
  });
  inputToggle?.addEventListener('click', () => {
    const open = !document.body.classList.contains('minimal-input-open');
    setInputOpen(open);
    if (open) els.question?.focus();
  });
  autoBox?.addEventListener('change', (event) => {
    event.stopPropagation(); // 界面偏好，不算「设置未保存」
    auto = autoBox.checked;
    write(MINIMAL_AUTO_KEY, auto ? '1' : '0');
    if (auto) {
      pref = 'auto';
      write(MINIMAL_MODE_KEY, 'auto');
    }
    apply();
  });
  let scheduled = false;
  window.addEventListener('resize', () => {
    if (scheduled) return;
    scheduled = true;
    window.requestAnimationFrame(() => {
      scheduled = false;
      apply();
    });
  });

  setMinimalInputOpen = setInputOpen;
  syncMinimalSettings = () => {
    if (autoBox) autoBox.checked = auto;
  };
  apply();
}
installMinimalMode();

function escapeHtml(text) {
  return String(text)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;');
}

function inlineMarkdown(text) {
  const spans = [];
  const stash = (html) => `\u0000SPAN${spans.push(html) - 1}\u0000`;
  const formatText = (value) => escapeHtml(value)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/\u0000SPAN(\d+)\u0000/g, (_match, index) => spans[Number(index)] || '');
  const withCode = String(text).replace(/`([^`]+)`/g, (_match, code) =>
    stash(`<code>${escapeHtml(code)}</code>`),
  );
  const withLinks = withCode.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label, url) => {
    if (!/^https?:\/\//i.test(url) || /[\u0000-\u001f\u007f]/.test(url)) return label;
    try {
      const parsed = new URL(url);
      const href = escapeHtml(parsed.href).replaceAll('"', '&quot;');
      return stash(`<a href="${href}" target="_blank" rel="noreferrer noopener">${formatText(label)}</a>`);
    } catch {
      return label;
    }
  });
  return formatText(withLinks);
}

const LIST_ITEM_RE = /^(\s*)([-*]|\d+[.)])\s+(.+)$/;
const TABLE_ROW_RE = /^\s*\|.*\|\s*$/;
const TABLE_SEP_RE = /^\s*\|?[\s:]*-{2,}[\s:|-]*\|?\s*$/;
const HR_RE = /^\s*(?:-\s*){3,}$|^\s*(?:\*\s*){3,}$|^\s*(?:_\s*){3,}$/;
const QUOTE_RE = /^\s*>\s?/;

function splitTableRow(line) {
  return line
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function answerHtml(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  let html = '';
  let paragraph = [];
  let codeLines = [];
  let inCode = false;
  const listStack = [];

  const flushParagraph = () => {
    if (!paragraph.length) return;
    html += `<p>${paragraph.join('<br>')}</p>`;
    paragraph = [];
  };
  const closeList = () => {
    const entry = listStack.pop();
    if (!entry) return;
    if (entry.liOpen) html += '</li>';
    html += entry.type === 'ul' ? '</ul>' : '</ol>';
    const parent = listStack[listStack.length - 1];
    if (parent && parent.liOpen) {
      html += '</li>';
      parent.liOpen = false;
    }
  };
  const closeAllLists = () => {
    while (listStack.length) closeList();
  };
  const closeListsDeeperThan = (depth) => {
    while (listStack.length && listStack[listStack.length - 1].depth > depth) closeList();
  };
  const pushListItem = (type, depth, content) => {
    closeListsDeeperThan(depth);
    let top = listStack[listStack.length - 1];
    if (top && top.depth === depth && top.type !== type) {
      closeList();
      top = listStack[listStack.length - 1];
    }
    if (!top || top.depth < depth) {
      if (top && !top.liOpen) {
        html += '<li>';
        top.liOpen = true;
      }
      html += type === 'ul' ? '<ul>' : '<ol>';
      listStack.push({ type, depth, liOpen: false });
      top = listStack[listStack.length - 1];
    }
    if (top.liOpen) {
      html += '</li>';
      top.liOpen = false;
    }
    html += `<li>${content}`;
    top.liOpen = true;
  };
  const flushCode = () => {
    if (!inCode && !codeLines.length) return;
    html += `<div class="code-block"><button class="code-copy" type="button">复制代码</button><pre><code>${escapeHtml(codeLines.join('\n'))}</code></pre></div>`;
    codeLines = [];
    inCode = false;
  };

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (inCode) {
      if (/^\s*```/.test(line)) flushCode();
      else codeLines.push(line);
      continue;
    }
    if (/^\s*```/.test(line)) {
      flushParagraph();
      closeAllLists();
      inCode = true;
      codeLines = [];
      continue;
    }

    if (QUOTE_RE.test(line)) {
      const quoted = [];
      while (index < lines.length && QUOTE_RE.test(lines[index])) {
        quoted.push(lines[index].replace(QUOTE_RE, ''));
        index += 1;
      }
      index -= 1;
      flushParagraph();
      closeAllLists();
      html += `<blockquote>${quoted.map((item) => inlineMarkdown(item)).join('<br>')}</blockquote>`;
      continue;
    }

    if (TABLE_ROW_RE.test(line) && TABLE_SEP_RE.test(lines[index + 1] || '')) {
      const rows = [];
      while (index < lines.length && TABLE_ROW_RE.test(lines[index])) {
        rows.push(lines[index]);
        index += 1;
      }
      index -= 1;
      flushParagraph();
      closeAllLists();
      const header = splitTableRow(rows[0]);
      const body = rows.slice(2).map(splitTableRow);
      html += '<div class="table-wrap"><table><thead><tr>';
      html += header.map((cell) => `<th>${inlineMarkdown(cell)}</th>`).join('');
      html += '</tr></thead><tbody>';
      for (const row of body) {
        html += '<tr>';
        html += row.map((cell) => `<td>${inlineMarkdown(cell)}</td>`).join('');
        html += '</tr>';
      }
      html += '</tbody></table></div>';
      continue;
    }

    if (HR_RE.test(line)) {
      flushParagraph();
      closeAllLists();
      html += '<hr />';
      continue;
    }

    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      closeAllLists();
      const level = heading[1].length;
      const tag = level <= 2 ? 'h4' : level === 3 ? 'h5' : 'h6';
      html += `<${tag}>${inlineMarkdown(heading[2])}</${tag}>`;
      continue;
    }

    const item = LIST_ITEM_RE.exec(line);
    if (item) {
      flushParagraph();
      const indent = item[1].replace(/\t/g, '  ').length;
      const depth = Math.min(2, Math.floor(indent / 2));
      const type = /\d/.test(item[2]) ? 'ol' : 'ul';
      pushListItem(type, depth, inlineMarkdown(item[3]));
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      closeAllLists();
      continue;
    }

    closeAllLists();
    paragraph.push(inlineMarkdown(line));
  }

  flushParagraph();
  closeAllLists();
  if (inCode) flushCode();
  return html;
}

function ensureAnswerContent() {
  let content = els.answer.querySelector(':scope > .answer-content');
  if (!content) {
    els.answer.innerHTML = '';
    content = document.createElement('div');
    content.className = 'answer-content';
    els.answer.appendChild(content);
  }
  return content;
}

// 增量更新：只替换发生变化的尾部节点，保住用户选区、代码复制按钮与滚动位置。
function applyAnswerHtml(html, pending) {
  const content = ensureAnswerContent();
  content.classList.toggle('cursor', Boolean(pending));
  if (!html) {
    // 新一轮作答开始：先清掉上一条答案，等首字时用骨架屏占位
    content.replaceChildren();
    if (pending) showAnswerSkeleton();
    return;
  }
  content.querySelector(':scope > .answer-skeleton')?.remove();
  const template = document.createElement('template');
  template.innerHTML = html;
  const next = [...template.content.children];
  const current = [...content.children];
  const max = Math.min(next.length, current.length);
  let same = 0;
  while (same < max && current[same].outerHTML === next[same].outerHTML) same += 1;
  for (let index = current.length - 1; index >= same; index -= 1) current[index].remove();
  if (same < next.length) {
    const fragment = document.createDocumentFragment();
    for (let index = same; index < next.length; index += 1) fragment.appendChild(next[index]);
    content.appendChild(fragment);
  }
}

const KEY_HIGHLIGHT_STORAGE = 'interview-assistant.overlay.keyHighlight';
const KEY_LINE_PATTERN = /(一句话结论|结论[:：]|核心[:：]|重点[:：]|建议[:：]|注意[:：]|切记|关键在于|一定要)/;
let keyHighlightOn = (() => {
  try {
    return localStorage.getItem(KEY_HIGHLIGHT_STORAGE) === '1';
  } catch {
    return false;
  }
})();

function applyKeyHighlight() {
  const content = els.answer?.querySelector(':scope > .answer-content');
  if (content) {
    for (const node of content.querySelectorAll('p, li')) {
      node.classList.toggle('key-line', keyHighlightOn && KEY_LINE_PATTERN.test(node.textContent || ''));
    }
  }
  const button = $('btnKeyHighlight');
  if (button) button.setAttribute('aria-pressed', String(keyHighlightOn));
}

function currentAnswerFontSize() {
  return Math.min(22, Math.max(12, Number(state?.config?.window?.answerFontSize) || 14));
}

function renderAnswerFontSize(size) {
  document.documentElement.style.setProperty('--answer-font-size', `${size}px`);
  $('answerToolbarFontSize').value = `${size}px`;
}

async function setAnswerFontSize(size) {
  const clamped = Math.min(22, Math.max(12, Math.round(Number(size) || 14)));
  renderAnswerFontSize(clamped);
  if (els.fontSizeRange) els.fontSizeRange.value = String(clamped);
  if (els.fontSizeValue) els.fontSizeValue.textContent = `${clamped}px`;
  try {
    await window.api.setFlags({ answerFontSize: clamped });
  } catch {
    /* 字号只影响本机显示，失败不打断面试 */
  }
  return clamped;
}

function renderAnswer(text, { pending = false } = {}) {
  applyAnswerHtml(answerHtml(text), pending);
  applyKeyHighlight();
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= 24;
}

function scrollAnswerTo(top) {
  answerAutoScrollUntil = performance.now() + 160;
  els.answer.scrollTop = top;
}

function acceleratorToKeys(accelerator) {
  return String(accelerator || '')
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (part === 'CommandOrControl' || part === 'CmdOrCtrl' ? 'Ctrl' : part));
}

function renderIdleHint() {
  const empty = els.transcript.querySelector('.empty[data-idle-hint]');
  if (!empty) return;
  const keys = acceleratorToKeys(state?.shortcuts?.toggleAudio);
  if (!keys.length) return;
  empty.innerHTML = `按 ${keys.map((key) => `<kbd>${escapeHtml(key)}</kbd>`).join('+')} 开始收音`;
}

function markSettingsDirty() {
  settingsDirty = true;
}

/* ---------- 主题：auto 跟随系统，切换时只换 data-theme ---------- */
const THEME_VALUES = ['auto', 'light', 'dark'];
function normalizeTheme(value) {
  return THEME_VALUES.includes(value) ? value : 'auto';
}
function resolveTheme(value) {
  const theme = normalizeTheme(value);
  if (theme !== 'auto') return theme;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}
function applyTheme(value) {
  const resolved = resolveTheme(value);
  document.documentElement.dataset.theme = resolved;
  return resolved;
}
function currentThemeSetting() {
  return normalizeTheme(state?.config?.window?.theme);
}
window.matchMedia?.('(prefers-color-scheme: dark)')?.addEventListener?.('change', () => {
  if (currentThemeSetting() === 'auto') applyTheme('auto');
});

/* ---------- 常驻错误条 ---------- */
let alertRetryHandler = null;

// 失败后的一键恢复：按出错的服务选最合适的动作，而不是只把用户丢去设置页
function retryLlmAnswer() {
  if (els.btnRetryLlmPolish && !els.btnRetryLlmPolish.hidden) {
    els.btnRetryLlmPolish.click();
    return undefined;
  }
  if (els.btnForceLlmReask && !els.btnForceLlmReask.hidden) {
    els.btnForceLlmReask.click();
    return undefined;
  }
  return retryServiceCheck();
}

async function retryAudioCapture() {
  await window.api.setAudioActive(false);
  await window.api.setAudioActive(true);
}

async function retryServiceCheck() {
  const status = await window.api.verifyServices();
  renderServiceStatus(status);
  return status;
}

function showAlertBar({
  kind = 'service',
  tone = 'error',
  message = '',
  retryLabel = '',
  onRetry = null,
} = {}) {
  const text = String(message || '').trim();
  if (!text || !els.alertBar) return;
  alertBarKind = kind;
  els.alertText.textContent = text;
  els.alertBar.classList.toggle('warn', tone === 'warn');
  els.alertBar.hidden = false;
  alertRetryHandler = typeof onRetry === 'function' ? onRetry : null;
  if (els.btnAlertRetry) {
    els.btnAlertRetry.hidden = !alertRetryHandler;
    els.btnAlertRetry.textContent = retryLabel || '重试';
    els.btnAlertRetry.disabled = false;
  }
}
function hideAlertBar(kind = '') {
  if (!els.alertBar || els.alertBar.hidden) return;
  if (kind && alertBarKind && kind !== alertBarKind) return;
  alertBarKind = '';
  alertRetryHandler = null;
  if (els.btnAlertRetry) els.btnAlertRetry.hidden = true;
  els.alertBar.hidden = true;
  els.alertText.textContent = '';
}

/* ---------- 答案骨架屏 ---------- */
function showAnswerSkeleton() {
  const content = ensureAnswerContent();
  if (content.querySelector(':scope > .answer-skeleton')) return;
  const skeleton = document.createElement('div');
  skeleton.className = 'answer-skeleton';
  skeleton.setAttribute('aria-hidden', 'true');
  for (let index = 0; index < 5; index += 1) skeleton.appendChild(document.createElement('span'));
  content.appendChild(skeleton);
}

/* ---------- 应用内确认框（替代原生 confirm） ---------- */
let confirmReturnDetails = false;
function confirmDialog({
  title = '确认',
  message = '',
  confirmText = '确定',
  cancelText = '取消',
  danger = false,
  checkboxLabel = '',
  checkboxChecked = false,
  returnDetails = false,
} = {}) {
  if (!els.confirmModal) {
    const ok = window.confirm(message);
    return Promise.resolve(returnDetails ? { confirmed: ok, checked: Boolean(checkboxChecked) } : ok);
  }
  if (confirmResolver) settleConfirm(false);
  confirmReturnDetails = Boolean(returnDetails);
  els.confirmTitle.textContent = title;
  els.confirmMessage.textContent = String(message || '');
  if (els.confirmCheckRow && els.confirmCheckbox && els.confirmCheckboxLabel) {
    const hasCheck = Boolean(checkboxLabel);
    els.confirmCheckRow.hidden = !hasCheck;
    els.confirmCheckbox.checked = hasCheck ? Boolean(checkboxChecked) : false;
    els.confirmCheckboxLabel.textContent = hasCheck ? String(checkboxLabel) : '';
  }
  els.btnConfirmOk.textContent = confirmText;
  els.btnConfirmCancel.textContent = cancelText;
  els.btnConfirmOk.classList.toggle('danger', Boolean(danger));
  confirmPreviousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  els.confirmModal.hidden = false;
  els.btnConfirmOk.focus();
  return new Promise((resolve) => {
    confirmResolver = resolve;
  });
}
function settleConfirm(result) {
  if (!confirmResolver) return;
  const resolve = confirmResolver;
  const wantDetails = confirmReturnDetails;
  const checked = Boolean(els.confirmCheckbox?.checked);
  confirmResolver = null;
  confirmReturnDetails = false;
  els.confirmModal.hidden = true;
  if (els.confirmCheckRow) els.confirmCheckRow.hidden = true;
  const focusTarget = confirmPreviousFocus;
  confirmPreviousFocus = null;
  if (focusTarget && document.contains(focusTarget)) focusTarget.focus();
  resolve(wantDetails ? { confirmed: Boolean(result), checked } : Boolean(result));
}

/* ---------- 标题栏服务健康徽标 ---------- */
function renderServiceHealthPill(status) {
  if (!els.serviceHealthPill) return;
  const asr = status?.asr;
  const llm = status?.llm;
  if (!asr && !llm) {
    els.serviceHealthPill.hidden = true;
    return;
  }
  const down = [];
  if (asr && asr.ok === false) down.push('ASR');
  if (llm && llm.ok === false) down.push('LLM');
  const starting = asr?.state === 'starting' || llm?.state === 'starting';
  const unverified = (asr?.ok && asr.verified === false) || (llm?.ok && llm.verified === false);
  let tone = 'up';
  let label = '服务正常';
  if (down.length) {
    tone = 'down';
    label = `${down.join('·')} 异常`;
  } else if (starting) {
    tone = 'starting';
    label = '检查中';
  } else if (unverified) {
    tone = 'warn';
    label = '待验证';
  }
  els.serviceHealthPill.className = `health-pill ${tone}`;
  els.serviceHealthPill.hidden = false;
  els.serviceHealthLabel.textContent = label;
  const detail = [
    asr ? `ASR：${serviceHealthText(asr)}` : '',
    llm ? `LLM：${serviceHealthText(llm)}` : '',
  ]
    .filter(Boolean)
    .join('\n');
  els.serviceHealthPill.title = `${detail}\n点击打开工作台「模型配置」查看详情`;
}

function setStatus(kind, text) {
  els.dot.className = `dot ${kind}`;
  els.statusText.textContent = text;
}

function idleStatus() {
  return state?.audio?.active ? ['live', '收音中'] : ['', '待机'];
}

function shortcutInputs() {
  return [...document.querySelectorAll('.shortcut-input')];
}

function updateCaptureUi() {
  const region = els.captureScope.value === 'region';
  els.captureDisplay.disabled = region;
  els.captureDisplayRow.classList.toggle('disabled', region);
  if (state) {
    els.shot.title = region
      ? '按设置局部截图并答题；Shift+点击仅保存'
      : '按设置截取当前屏幕并答题；Shift+点击仅保存';
  }
}

function activateSettingsTab(tabName = 'models') {
  const target = String(tabName || 'models');
  for (const tab of document.querySelectorAll('#settingsTabs .settings-tab')) {
    const active = tab.dataset.tabTarget === target;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  }
  for (const fieldset of document.querySelectorAll('#settings fieldset[data-settings-tab]')) {
    if (fieldset.dataset.settingsTab === target) fieldset.removeAttribute('data-tab-hidden');
    else fieldset.setAttribute('data-tab-hidden', 'true');
  }
  const body = els.settings?.querySelector('.modal-body');
  if (body) body.scrollTop = 0;
}

function clearSettingsError() {
  els.settingsError.hidden = true;
  els.settingsError.textContent = '';
  for (const input of shortcutInputs()) input.classList.remove('invalid');
}

function showSettingsError(message) {
  const invalidEl = document.querySelector('#settings .invalid');
  const targetTab = invalidEl?.closest('fieldset[data-settings-tab]')?.dataset?.settingsTab;
  if (targetTab) {
    activateSettingsTab(targetTab);
    invalidEl.scrollIntoView({ block: 'nearest' });
  }
  els.settingsError.hidden = false;
  els.settingsError.textContent = message;
}

// 当前这道题的题目：优先用用户手动发出的问题，否则取转写列表里最后一条
function currentAnswerQuestion() {
  if (lastAskedQuestion) return lastAskedQuestion;
  const items = els.transcript?.querySelectorAll('.qitem[data-text]');
  const last = items && items.length ? items[items.length - 1] : null;
  return String(last?.dataset.text || '').trim();
}

// 只有「没命中题库」且已经有答案时才给「加入题库」：这是题库自我成长的入口
function syncAddToBankButton() {
  const button = els.btnAddToBank;
  if (!button) return;
  const qaHit = Boolean(activeRecallContext?.qaMatch);
  const question = currentAnswerQuestion();
  const hasAnswer = Boolean(String(answerBuffer || '').trim());
  const alreadyAdded = activeAnswerId
    ? bankAddedAnswerId === activeAnswerId
    : savedRestoredRows.has(els.transcript.querySelector('.qitem.current'));
  button.hidden = streaming || qaHit || !question || !hasAnswer || alreadyAdded;
}

function openAddToBankDialog() {
  const question = currentAnswerQuestion();
  const answer = String(answerBuffer || '').trim();
  const answerId = activeAnswerId;
  const restoredRow = answerId ? null : els.transcript.querySelector('.qitem.current');
  if (!question || !answer) {
    toast('没有可加入题库的问答');
    return;
  }
  const presets = Array.isArray(state?.config?.candidate?.presets) ? state.config.candidate.presets : [];
  const positionOptions =
    '<option value="">全部岗位通用</option>' +
    presets
      .map((item) => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.role ? `${item.name} · ${item.role}` : item.name)}</option>`)
      .join('');
  const dialog = document.createElement('dialog');
  dialog.className = 'bank-add-dialog';
  dialog.innerHTML = `
    <form class="bank-add-form" method="dialog">
      <h3>加入高频题库</h3>
      <label>题目
        <textarea id="bankAddQuestion" rows="2" maxlength="400"></textarea>
      </label>
      <label>标准答案
        <textarea id="bankAddAnswer" rows="8" maxlength="4000"></textarea>
      </label>
      <label>绑定岗位预设
        <select id="bankAddPosition"></select>
      </label>
      <p class="hint">选「全部岗位通用」时所有画像预设都能命中；绑定某个预设后只有它生效。保存后下次遇到相似问题会直接给出这份答案。</p>
      <div class="bank-add-actions">
        <button class="link" type="button" data-bank-act="cancel">取消</button>
        <button class="pill small-pill" type="button" data-bank-act="save">保存到题库</button>
      </div>
    </form>`;
  document.body.appendChild(dialog);
  dialog.querySelector('#bankAddQuestion').value = question;
  dialog.querySelector('#bankAddAnswer').value = answer;
  dialog.querySelector('#bankAddPosition').innerHTML = positionOptions;
  const close = () => dialog.remove();
  dialog.addEventListener('click', (event) => {
    const act = event.target.closest('[data-bank-act]')?.dataset.bankAct;
    if (!act && event.target !== dialog) return;
    if (act === 'cancel' || !act) {
      close();
      return;
    }
    const nextQuestion = dialog.querySelector('#bankAddQuestion').value.trim();
    const nextAnswer = dialog.querySelector('#bankAddAnswer').value.trim();
    if (!nextQuestion || !nextAnswer) {
      toast('题目和答案都不能为空');
      return;
    }
    window.api
      .addQaItem({
        question: nextQuestion,
        answer: nextAnswer,
        positionId: dialog.querySelector('#bankAddPosition')?.value || '',
      })
      .then(() => {
        if (answerId && answerId === activeAnswerId) bankAddedAnswerId = answerId;
        if (restoredRow) savedRestoredRows.add(restoredRow);
        const positionId = dialog.querySelector('#bankAddPosition')?.value || '';
        const positionName = presets.find((item) => String(item.id) === String(positionId))?.name || '';
        toast(positionName ? `已加入高频题库（仅「${positionName}」预设生效）` : '已加入高频题库');
        close();
        syncAddToBankButton();
      })
      .catch((error) => toast(`加入题库失败：${error.message}`));
  });
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', 'open');
}

function syncAnswerControls() {
  if (els.btnStopAnswer) els.btnStopAnswer.hidden = !streaming;
  if (els.btnCopyAnswer) els.btnCopyAnswer.hidden = !answerBuffer.trim();
  syncAddToBankButton();
}

async function copyToClipboard(text, message = '已复制到剪贴板') {
  const value = String(text ?? '');
  if (!value.trim()) return false;
  try {
    const ok = await window.api.copyText(value);
    if (!ok) await navigator.clipboard?.writeText(value);
    toast(message);
    return true;
  } catch (error) {
    try {
      await navigator.clipboard?.writeText(value);
      toast(message);
      return true;
    } catch {
      toast(`复制失败：${error.message}`);
      return false;
    }
  }
}

function applyState(next) {
  const stoppedAudio = state?.audio?.active && !next.audio?.active;
  const answerModeChanged = state?.config?.llm?.answerMode !== next.config?.llm?.answerMode;
  state = next;
  if (stoppedAudio && !els.historyModal?.hidden) void loadRecordings();
  renderIdleHint();
  const { window: win, audio } = next;
  for (const [id, enabled] of [
    ['btnPin', win.alwaysOnTop],
    ['btnShield', win.contentProtection],
    ['btnThrough', win.clickThrough],
    ['btnPromptMode', win.teleprompter],
  ]) {
    const button = $(id);
    button.classList.toggle('on', Boolean(enabled));
    button.setAttribute('aria-pressed', String(Boolean(enabled)));
  }
  els.shell?.classList.toggle('click-through', Boolean(win.clickThrough));
  els.shell?.classList.toggle('teleprompter', Boolean(win.teleprompter));
  if (els.btnPromptMode) {
    // 极简里按钮只剩图标，文字写在 .tool-label 里
    const promptLabel = els.btnPromptMode.querySelector('.tool-label');
    const promptText = win.teleprompter ? '退出提词' : '提词';
    if (promptLabel) promptLabel.textContent = promptText;
    else els.btnPromptMode.textContent = promptText;
  }
  const fontSize = Math.min(22, Math.max(12, Number(win.answerFontSize) || 14));
  renderAnswerFontSize(fontSize);
  if (els.throughTag) {
    els.throughTag.hidden = !win.clickThrough;
    const shortcut = next.shortcuts?.toggleClickThrough || 'Ctrl+Shift+T';
    els.throughTag.title = `鼠标穿透已开启；按 ${shortcut} 或从系统托盘关闭`;
  }
  if (els.ephemeralTag) {
    els.ephemeralTag.hidden = !next.session?.ephemeral;
  }
  if (els.ephemeralNotice) {
    const sessionId = String(next.session?.id || '');
    // 关闭按钮只对当前临时场次生效：换场次或退出临时窗口后提示重新出现
    if (!next.session?.ephemeral || sessionId !== ephemeralNoticeDismissedFor) {
      ephemeralNoticeDismissedFor = '';
    }
    els.ephemeralNotice.hidden = !next.session?.ephemeral || Boolean(ephemeralNoticeDismissedFor);
  }

  els.audio.classList.toggle('live', audio.active);
  if (els.audioBtnLabel) {
    els.audioBtnLabel.textContent = audio.restartPending
      ? '取消重启'
      : audio.active
        ? '停止收音'
        : '开始收音';
  } else {
    els.audio.textContent = audio.restartPending
      ? '取消重启'
      : audio.active
        ? '停止收音'
        : '开始收音';
  }
  const manualMode = audio.captureMode === 'single-manual';
  // 轻量化后收音模式不在悬浮窗里选了：「面试官发言」按钮常驻底部操作栏，手动门控时才显示
  document.body.classList.toggle('capture-manual', manualMode);
  const holdTrigger = audio.triggerMode === 'hold';
  const captureSelect = $('audioCaptureMode');
  if (captureSelect && document.activeElement !== captureSelect) {
    captureSelect.value = manualMode ? 'single-manual' : 'channel';
  }
  if (els.interviewer) {
    els.interviewer.hidden = !manualMode;
    const winActive = Boolean(audio.interviewerWindow?.active);
    const cooling = !winActive && Number(audio.interviewerCooldownUntil) > Date.now();
    els.interviewer.classList.toggle('live', winActive);
    els.interviewer.classList.toggle('cooldown', cooling);
    els.interviewer.setAttribute('aria-pressed', winActive ? 'true' : 'false');
    els.interviewer.title = winActive
      ? '正在监听面试官发言：再点一下（或按快捷键）结束'
      : holdTrigger
        ? '按住说话：只有按住期间的声音会被当作问题'
        : '点一下开始；命中问题开始作答会自动结束';
    if (els.interviewerBtnLabel) {
      els.interviewerBtnLabel.textContent = winActive
        ? '发言中'
        : cooling
          ? '冷却中'
          : !audio.active
            ? '先开收音'
            : holdTrigger
              ? '按住说话'
              : '面试官发言';
    }
    clearTimeout(interviewerCooldownTimer);
    interviewerCooldownTimer = null;
    if (cooling) {
      const remain = Math.max(0, Number(audio.interviewerCooldownUntil) - Date.now());
      interviewerCooldownTimer = setTimeout(() => {
        interviewerCooldownTimer = null;
        if (state) applyState(state);
      }, remain + 60);
    }
  }
  if (audio.state === 'starting') setStatus('busy', '启动收音中');
  else if (audio.state === 'stopping') setStatus('busy', audio.restartPending ? '等待重新收音' : '正在停止收音');
  else if (audio.state === 'error') setStatus('err', '收音失败');
  else if (audio.active) setStatus('live', '收音中');
  else if (!streaming) setStatus('', '待机');

  if (document.activeElement !== els.opacityRange) {
    els.opacityRange.value = String(win.opacity);
  }
  els.opacityValue.textContent = Number(win.opacity).toFixed(2);
  if (els.fontSizeRange && document.activeElement !== els.fontSizeRange) {
    els.fontSizeRange.value = String(fontSize);
  }
  if (els.fontSizeValue) {
    els.fontSizeValue.textContent = `${fontSize}px`;
  }
  if (audio.active) audioDisconnected = false;
  renderAudioTelemetry();
  updateCaptureUi();
  if (next.services) renderServiceStatus(next.services);
  if (next.config) {
    applyTheme(next.config.window?.theme);
    renderNetworkHint(next.config);
    renderAnswerModeSelect(next.config, answerModeChanged);
    renderCandidateSelect(next.config);
    renderLiteSummary(next.config);
  }
  if (!els.historyModal?.hidden) renderHistoryObserver();
}

function renderAnswerModeSelect(config, modeChanged, force = false) {
  const mode = normalizeAnswerMode(config?.llm?.answerMode);
  const overlaySelect = els.answerModeSelect;
  const settingsSelect = $('llmAnswerMode');
  if (force || (answerModeSaving === 0 && document.activeElement !== overlaySelect)) overlaySelect.value = mode;
  overlaySelect.title = ANSWER_MODES[normalizeAnswerMode(overlaySelect.value || mode)].description;
  $('settingsAnswerModeValue').value = answerModeOptionLabel(mode);
  if ((WORKSPACE_MODE || modeChanged || els.settings.hidden) &&
      (force || document.activeElement !== settingsSelect)) {
    settingsSelect.value = mode;
    $('llmAnswerModeHelp').textContent = ANSWER_MODES[mode].description;
  }
}

function renderCandidateSelect(config) {
  const select = els.candidateSelect;
  if (!select) return;
  const presets = Array.isArray(config?.candidate?.presets) ? config.candidate.presets : [];
  const activeId = String(config?.candidate?.activePresetId || '');
  select.innerHTML = '<option value="">未启用画像</option>';
  for (const preset of presets) {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent = preset.role ? `${preset.name} · ${preset.role}` : preset.name;
    select.appendChild(option);
  }
  select.value = presets.some((item) => item.id === activeId) ? activeId : '';
  const activePreset = presets.find((item) => item.id === select.value);
  select.title = activePreset
    ? `当前画像：${activePreset.name}${activePreset.role ? `（${activePreset.role}）` : ''}`
    : '切换个人简历 / 目标岗位预设';
}

// 悬浮窗轻量化后的只读摘要：回答模式 · 画像 · 收音模式（要改这三项去工作台主页）
function renderLiteSummary(config) {
  const el = $('liteSummary');
  if (!el) return;
  const spec = ANSWER_MODES[normalizeAnswerMode(config?.llm?.answerMode)];
  const presets = Array.isArray(config?.candidate?.presets) ? config.candidate.presets : [];
  const activeId = String(config?.candidate?.activePresetId || '');
  const preset = presets.find((item) => item.id === activeId);
  const capture = config?.audio?.captureMode === 'single-manual' ? '同房间门控' : '双轨分离';
  el.textContent = [spec?.shortLabel || '召回+润色', preset ? preset.name : '未启用画像', capture].join(' · ');
  el.title = '收音模式 / 画像预设 / 回答模式 在工作台主页调整';
}

function levelToPercent(rms) {
  return Math.min(100, Math.round(Math.sqrt(Math.max(0, Number(rms) || 0)) * 320));
}

function audioSourceLabel(source) {
  if (source === 'loopback') return '系统声';
  if (source === 'microphone') return '麦克风';
  return '';
}

function updateAudioManualUi() {
  const manual = ($('audioCaptureMode')?.value || 'channel') === 'single-manual';
  for (const id of ['audioTriggerRow', 'audioCooldownRow', 'audioAutoExitRow']) {
    const el = $(id);
    if (el) el.hidden = !manual;
  }
  if ($('audioManualHelp')) $('audioManualHelp').hidden = !manual;
  if ($('audioInterviewerRow')) $('audioInterviewerRow').hidden = manual;
}

function renderAudioTelemetry() {
  if (!els.audioChannels) return;
  const active = Boolean(state?.audio?.active || activeAudioSources.length);
  const source = state?.audio?.source || 'loopback';
  const fallbackSources =
    Array.isArray(state?.audio?.actualSources) && state.audio.actualSources.length
      ? state.audio.actualSources
      : source === 'mixed'
        ? ['loopback', 'microphone']
        : [source];
  const sources = activeAudioSources.length ? activeAudioSources : fallbackSources;
  const showChannels = active;
  if (els.chLoopback) els.chLoopback.hidden = !(showChannels && sources.includes('loopback'));
  if (els.chMic) els.chMic.hidden = !(showChannels && sources.includes('microphone'));
  const interviewer = state?.audio?.interviewerSource === 'microphone' ? 'microphone' : 'loopback';
  const showSwitch = showChannels && (sources.length > 1 || source === 'mixed');
  if (els.btnSwitchInterviewer) {
    els.btnSwitchInterviewer.hidden = !showSwitch;
    els.btnSwitchInterviewer.textContent =
      interviewer === 'microphone' ? '面试官: 麦 ⇄' : '面试官: 系统声 ⇄';
  }
  const degraded = Boolean(audioDegradedInfo.degraded || state?.audio?.degraded);
  if (els.audioDegradedTag) {
    els.audioDegradedTag.hidden = !(showChannels && degraded);
    if (showChannels && degraded) {
      if (sources.includes('microphone') && !sources.includes('loopback')) {
        els.audioDegradedTag.textContent =
          source === 'loopback' ? '系统声不可用 · 已降级仅麦克风' : '系统声不可用 · 仅麦克风';
      } else if (sources.includes('loopback') && !sources.includes('microphone')) {
        els.audioDegradedTag.textContent = '麦克风不可用 · 仅系统声';
      } else {
        els.audioDegradedTag.textContent = '音频源已降级';
      }
    }
  }
  if (els.btnReconnectAudio) els.btnReconnectAudio.hidden = !audioDisconnected || active;
  els.audioChannels.hidden = !showChannels && !audioDisconnected;
  if (!active) {
    if (els.level) els.level.style.width = '0%';
    if (els.levelLoopback) els.levelLoopback.style.width = '0%';
    if (els.levelMic) els.levelMic.style.width = '0%';
  }
}

function loadRecallPreference() {
  try {
    const raw = window.localStorage?.getItem(RECALL_PREF_KEY);
    if (raw === '1') return true;
    if (raw === '0') return false;
  } catch {
    // 本地存储不可用：退化为仅本次会话内记忆
  }
  return null;
}

function rememberRecallPreference(expanded) {
  const next = Boolean(expanded);
  const changed = recallExpandedPreference !== next;
  recallExpandedPreference = next;
  try {
    window.localStorage?.setItem(RECALL_PREF_KEY, next ? '1' : '0');
  } catch {
    // 写入失败时本次会话内仍然生效
  }
  if (changed) {
    toast(`已记住：后续回答默认${next ? '展开' : '收起'}召回`);
  }
}

function syncRecallToggleButton() {
  if (!els.btnToggleRecallBox || !els.answerCitations) return;
  const hasDetails = !els.answerCitations.hidden;
  els.btnToggleRecallBox.hidden = !hasDetails;
  if (hasDetails) {
    const open = Boolean(els.answerCitations.open);
    const count = recallCardCount > 0 ? `（${recallCardCount} 条）` : '';
    els.btnToggleRecallBox.textContent = `${open ? '收起召回' : '展开召回'}${count}`;
    els.btnToggleRecallBox.setAttribute('aria-expanded', String(open));
    els.btnToggleRecallBox.title =
      recallExpandedPreference === null
        ? '首次使用默认收起；点击后记住你的选择'
        : `已记住：后续回答默认${recallExpandedPreference ? '展开' : '收起'}召回`;
  }
}

function formatRecallStatusText({
  phase = 'done',
  answerMode = '',
  knowledgeMode = '',
  hasRecall = false,
  errorMessage = '',
  ragDegraded = false,
  ragMissed = false,
}) {
  if (phase === 'error') {
    if (hasRecall) {
      return errorMessage
        ? `大模型异常（${errorMessage}），已自动保留召回原文`
        : '大模型异常，已自动保留召回原文';
    }
    return errorMessage || '大模型请求失败';
  }
  if (ragDegraded) {
    return hasRecall ? '向量服务不可用 · 已退回关键词检索' : '向量服务不可用 · 关键词检索未命中';
  }
  if (ragMissed) {
    return phase === 'streaming'
      ? '本地知识库未命中，直接生成中…'
      : '本地知识库未命中（依据简历与通用知识）';
  }
  if (phase === 'streaming') {
    if (answerMode === 'rag-llm' && knowledgeMode !== 'qa-direct' && hasRecall) {
      return '已秒级召回完整原文，大模型润色中…';
    }
    if (knowledgeMode === 'profile-only') return '未查本地库，直接由大模型作答…';
    if (answerMode === 'local-recall') return '纯本地混合检索完成';
    return '';
  }
  if (answerMode === 'rag-llm' && hasRecall) return '大模型已结合召回原文润色';
  if (answerMode === 'local-recall') {
    return knowledgeMode === 'local-empty' ? '本地未命中（可改用大模型）' : '纯本地召回完成（未调用大模型）';
  }
  if (knowledgeMode === 'profile-only') return '已结合简历与岗位画像直接作答';
  return '';
}

function buildRecallItemsHtml(sources, qaMatch, qaHintAnswer) {
  const cards = [];
  if (qaHintAnswer) {
    const pctTag = qaMatch?.score ? ` · 匹配度 ${Math.round(Number(qaMatch.score) * 100)}%` : '';
    const qTitle = qaMatch?.question ? `：${qaMatch.question}` : '';
    cards.push(`
      <div class="rag-citation-item recall-item-hint">
        <div class="rag-citation-head">高频题库参考${escapeHtml(pctTag)}${escapeHtml(qTitle)}</div>
        <div class="rag-citation-snippet recall-item-body">${escapeHtml(qaHintAnswer)}</div>
      </div>
    `);
  }
  sources.forEach((src, idx) => {
    const sec = src.chunkTitle && src.chunkTitle !== src.docTitle ? ` · ${src.chunkTitle}` : '';
    const chTag =
      src.retrievalChannel === 'hybrid'
        ? ' · 混合'
        : src.retrievalChannel === 'semantic'
          ? ' · 语义'
          : '';
    const body = String(src.text || src.snippet || '').trim();
    cards.push(`
      <div class="rag-citation-item">
        <div class="rag-citation-head">[${idx + 1}] 《${escapeHtml(src.docTitle || '未命名文档')}》${escapeHtml(sec)} · 相关度 ${Number(src.score || 0).toFixed(2)}${escapeHtml(chTag)}</div>
        ${body ? `<div class="rag-citation-snippet recall-item-body">${escapeHtml(body)}</div>` : ''}
      </div>
    `);
  });
  return cards;
}

function renderAnswerKnowledgeMeta(meta = {}, { phase = 'done', errorMessage = '' } = {}) {
  const bar = els.answerKnowledgeBar;
  if (!bar) return;
  const answerMode = String(meta?.answerMode || '');
  const knowledgeMode = String(meta?.knowledgeMode || '');
  const ragChannel = String(meta?.ragChannel || '');
  const qaMatch = meta?.qaMatch || null;
  const qaHintAnswer = String(meta?.qaHintAnswer || '').trim();
  const sources = Array.isArray(meta?.ragSources) ? meta.ragSources : [];
  const hasRecall =
    sources.length > 0 || (Boolean(qaHintAnswer) && knowledgeMode !== 'qa-direct');
  const ragFallbackReason = String(meta?.ragFallbackReason || '').trim();
  const ragModeActive = answerMode === 'rag-llm' || answerMode === 'local-recall';
  // 向量服务不可用：本次检索已从混合检索退回纯关键词检索。
  const ragDegraded = ragModeActive && Boolean(ragFallbackReason) && knowledgeMode !== 'qa-direct';
  // 走了本地检索但一条都没命中：此前界面完全静默，用户无法区分「没文档」和「检索坏了」。
  const ragMissed =
    ragModeActive &&
    !hasRecall &&
    knowledgeMode !== 'qa-direct' &&
    knowledgeMode !== 'profile-only' &&
    phase !== 'error';

  if (
    !knowledgeMode &&
    !qaMatch &&
    !hasRecall &&
    !ragDegraded &&
    !ragMissed &&
    phase !== 'error'
  ) {
    activeRecallContext = null;
    recallManuallyToggled = false;
    bar.hidden = true;
    bar.classList.remove('fallback');
    if (els.answerKnowledgeBadge) {
      els.answerKnowledgeBadge.textContent = '';
      els.answerKnowledgeBadge.className = 'knowledge-badge';
      els.answerKnowledgeBadge.removeAttribute('title');
    }
    if (els.recallStatusText) els.recallStatusText.textContent = '';
    if (els.btnToggleRecallBox) els.btnToggleRecallBox.hidden = true;
    if (els.btnRetryLlmPolish) els.btnRetryLlmPolish.hidden = true;
    if (els.btnForceLlmReask) els.btnForceLlmReask.hidden = true;
    if (els.answerCitations) {
      els.answerCitations.hidden = true;
      els.answerCitations.open = false;
    }
    if (els.answerCitationsList) els.answerCitationsList.innerHTML = '';
    return;
  }

  activeRecallContext = {
    answerMode,
    knowledgeMode,
    ragChannel,
    ragFallbackReason,
    qaMatch,
    qaHintAnswer,
    ragSources: sources,
  };
  bar.hidden = false;
  bar.classList.toggle('fallback', (phase === 'error' && hasRecall) || ragDegraded);

  if (ragDegraded) {
    showAlertBar({
      kind: 'embedding',
      tone: 'warn',
      message: `向量服务不可用（${ragFallbackReason.slice(0, 60) || '连接失败'}），已退回关键词检索，召回可能不完整`,
    });
  } else if (phase === 'done') {
    hideAlertBar('embedding');
  }

  if (els.answerKnowledgeBadge) {
    if (knowledgeMode === 'qa-direct') {
      const pct = Math.round(Number(qaMatch?.score || 1) * 100);
      els.answerKnowledgeBadge.textContent = `高频题库直出 · ${pct}%`;
      els.answerKnowledgeBadge.className = 'knowledge-badge qa-direct';
      els.answerKnowledgeBadge.title = qaMatch?.question
        ? `命中题库：${qaMatch.question}`
        : '命中本地高频题库直接作答（已跳过 LLM）';
    } else if (knowledgeMode === 'local-recall') {
      const chPrefix = ragChannel === 'hybrid' ? '纯本地混合召回' : '纯本地召回';
      const itemCount = sources.length + (qaHintAnswer ? 1 : 0);
      els.answerKnowledgeBadge.textContent = `${chPrefix} · ${itemCount} 条`;
      els.answerKnowledgeBadge.className = 'knowledge-badge local-recall';
      els.answerKnowledgeBadge.title = '纯本地召回输出，未调用远程或本地 LLM';
    } else if (knowledgeMode === 'local-empty') {
      els.answerKnowledgeBadge.textContent = '纯本地召回 · 暂无命中';
      els.answerKnowledgeBadge.className = 'knowledge-badge local-recall';
      els.answerKnowledgeBadge.title = '当前为纯本地召回模式，知识库暂未检索到匹配片段';
    } else if (knowledgeMode === 'profile-only') {
      els.answerKnowledgeBadge.textContent = ANSWER_MODES['profile-llm'].shortLabel;
      els.answerKnowledgeBadge.className = 'knowledge-badge profile-only';
      els.answerKnowledgeBadge.title = '仅使用候选人简历/岗位画像与对话上下文作答，未查本地文档';
    } else if (ragDegraded && !sources.length) {
      els.answerKnowledgeBadge.textContent = '向量服务不可用 · 未命中';
      els.answerKnowledgeBadge.className = 'knowledge-badge degraded';
      els.answerKnowledgeBadge.title = `向量检索失败（${ragFallbackReason || '未知原因'}），已退回关键词检索但未达到相关度阈值；恢复向量服务后自动回到混合检索`;
    } else if (ragMissed) {
      els.answerKnowledgeBadge.textContent = '本地知识库未命中';
      els.answerKnowledgeBadge.className = 'knowledge-badge missed';
      els.answerKnowledgeBadge.title =
        '本次提问未检索到相关度达标的本地文档片段，回答依据简历画像与通用知识';
    } else if (sources.length) {
      const qaText = qaMatch ? ` · 含题库参考 ${Math.round(Number(qaMatch.score || 0) * 100)}%` : '';
      const modeLabel = ragDegraded
        ? '关键词检索（向量不可用）'
        : ragChannel === 'hybrid'
          ? '混合检索 RAG'
          : '离线 RAG';
      els.answerKnowledgeBadge.textContent = `${modeLabel} 命中 ${sources.length} 条${qaText}`;
      els.answerKnowledgeBadge.className = ragDegraded ? 'knowledge-badge degraded' : 'knowledge-badge';
      els.answerKnowledgeBadge.title = ragDegraded
        ? `向量检索失败（${ragFallbackReason || '未知原因'}），以下片段来自关键词检索`
        : ragChannel === 'hybrid'
          ? '结合 BM25 词法与语义向量 RRF 融合检索，以下完整片段已展示并注入上下文'
          : '以下本地文档片段已展示并注入本次回答';
    } else if (qaMatch) {
      const pct = Math.round(Number(qaMatch.score || 0) * 100);
      els.answerKnowledgeBadge.textContent = `题库参考已注入 · ${pct}%`;
      els.answerKnowledgeBadge.className = 'knowledge-badge';
      els.answerKnowledgeBadge.title = qaMatch.question ? `题库参考：${qaMatch.question}` : '';
    } else if (phase === 'error') {
      els.answerKnowledgeBadge.textContent = 'LLM 请求失败';
      els.answerKnowledgeBadge.className = 'knowledge-badge qa-direct';
      els.answerKnowledgeBadge.title = errorMessage || '大模型请求失败';
    }
  }

  if (els.recallStatusText) {
    els.recallStatusText.textContent = formatRecallStatusText({
      phase,
      answerMode,
      knowledgeMode,
      hasRecall,
      errorMessage,
      ragDegraded,
      ragMissed,
    });
  }

  if (els.btnForceLlmReask) {
    const canSwitchToLlm =
      phase !== 'error' && ['qa-direct', 'local-recall', 'local-empty'].includes(knowledgeMode);
    els.btnForceLlmReask.hidden = !canSwitchToLlm;
    els.btnForceLlmReask.disabled = false;
    els.btnForceLlmReask.textContent = '改用 LLM 重答';
  }

  if (els.btnRetryLlmPolish) {
    els.btnRetryLlmPolish.hidden = phase !== 'error';
    els.btnRetryLlmPolish.disabled = false;
    els.btnRetryLlmPolish.textContent = hasRecall ? '重试润色' : '重试作答';
  }

  if (els.answerCitations && els.answerCitationsList && els.answerCitationsSummary) {
    const hintForBox =
      knowledgeMode !== 'qa-direct' || phase === 'error' ? qaHintAnswer : '';
    const cards = buildRecallItemsHtml(sources, qaMatch, hintForBox);
    recallCardCount = cards.length;
    if (!cards.length) {
      els.answerCitations.hidden = true;
      els.answerCitations.open = false;
      els.answerCitationsList.innerHTML = '';
      syncRecallToggleButton();
    } else {
      els.answerCitationsSummary.textContent = `召回参考原文（${cards.length} 条）`;
      els.answerCitationsList.innerHTML = cards.join('');
      els.answerCitations.hidden = false;
      if (phase === 'error') {
        // 大模型失败时始终展开召回原文，作为兜底答案
        els.answerCitations.open = true;
      } else if (recallExpandedPreference !== null) {
        // 用户点击过展开/收起：后续回答沿用该默认状态
        els.answerCitations.open = recallExpandedPreference;
      } else if (!recallManuallyToggled) {
        // 用户从没点过：默认收起，别让召回原文抢走答案区（点一次之后才会记住状态）
        els.answerCitations.open = false;
      }
      syncRecallToggleButton();
    }
  }
}

function showRestoredAnswer(row, entry, hint = '历史载入') {
  streaming = false;
  activeAnswerId = 0;
  lastAskedQuestion = String(entry.question || '');
  answerBuffer = String(entry.answer || entry.message || '');
  visionContext = null;
  $('btnVisionSource').hidden = true;
  closeVisionModal();
  renderAnswerKnowledgeMeta();
  markCurrentTranscriptItem(row);
  els.answerHint.textContent = hint;
  els.answerHint.removeAttribute('title');
  if (answerBuffer) renderAnswer(answerBuffer);
  else els.answer.innerHTML = '<p class="empty">该问题没有保存答案</p>';
  scrollAnswerTo(0);
  syncAnswerControls();
}

function addRestoredTranscript(entry) {
  const row = addTranscript(String(entry.question), 0, { history: true, historyAt: entry.at || '' });
  restoredEntriesByRow.set(row, entry);
  return row;
}

// 主进程恢复/切换场次后回放：mode = session（本场历史）/ new（全新场次）/ ephemeral（临时窗口）
function renderRestoredConversation({ mode = 'session', session = null, entries = [] } = {}) {
  const list = Array.isArray(entries) ? entries.filter((item) => item && item.question) : [];
  clearPartialTranscript();
  answerBuffer = '';
  streaming = false;
  activeAnswerId = 0;
  lastAskedQuestion = '';
  pendingTranscriptItem = null;
  visionContext = null;
  if ($('btnVisionSource')) $('btnVisionSource').hidden = true;
  closeVisionModal();
  els.transcript.innerHTML = '';
  if (mode === 'ephemeral') {
    els.transcript.innerHTML = '<p class="empty">临时窗口：从零开始，不载入历史。</p>';
  } else if (!list.length) {
    els.transcript.innerHTML =
      mode === 'new'
        ? `<p class="empty">已开启新场次：${escapeHtml(session?.title || '')}</p>`
        : '<p class="empty">本场暂无问答</p>';
  } else {
    for (const item of list) {
      addRestoredTranscript(item);
    }
  }
  const latest = list[list.length - 1];
  if (latest) {
    showRestoredAnswer(els.transcript.lastElementChild, latest, `历史载入 · 共 ${list.length} 轮`);
  } else {
    els.answerHint.textContent = '';
    renderAnswerKnowledgeMeta();
    els.answer.innerHTML = '<p class="empty">等待下一个问题</p>';
  }
  syncAnswerControls();
  setStatus(...idleStatus());
}

function resetConversationUi(emptyText = '已清空') {
  clearPartialTranscript();
  lastAskedQuestion = '';
  pendingTranscriptItem = null;
  answerBuffer = '';
  streaming = false;
  activeAnswerId = 0;
  els.answerHint.textContent = '';
  renderAnswerKnowledgeMeta();
  syncAnswerControls();
  setStatus(...idleStatus());
  els.transcript.innerHTML = `<p class="empty">${escapeHtml(emptyText)}</p>`;
  els.answer.innerHTML = '<p class="empty">等待下一个问题</p>';
  visionContext = null;
  $('btnVisionSource').hidden = true;
  closeVisionModal();
}

const HISTORY_SOURCE_LABELS = {
  voice: '语音',
  manual: '手动',
  screenshot: '截图',
  tray: '托盘',
};

const HISTORY_STATUS_LABELS = {
  ok: '已回答',
  skipped: '未识别题目',
};

function formatHistoryTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value || '');
  return date.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}

function serviceHealthText(item) {
  if (!item || item.state === 'unknown' || item.ok == null) return '未检查';
  const model = String(item.model || '').trim();
  const modelTag = model ? ` · ${model}` : '';
  if (item.state === 'starting') return model ? `检查中${modelTag}` : '启动中…';
  if (item.ok) {
    const latency = Number(item.latencyMs) || 0;
    if (item.verified === false) return `端口可达 ${latency}ms${modelTag}`;
    const models = Number(item.modelsCount) > 0 ? `（${item.modelsCount} 模型）` : '';
    return `已验证 ${latency}ms${modelTag}${models}`;
  }
  return item.error || '不可达';
}

function serviceHealthClass(item) {
  if (!item || item.state === 'unknown' || item.ok == null) return 'health unknown';
  if (item.state === 'starting') return 'health starting';
  if (item.ok && item.verified === false) return 'health up warn';
  return item.ok ? 'health up' : 'health down';
}

function serviceIssueText(label, item) {
  if (!item) return '';
  const error = String(item.error || '不可达').replace(/^(ASR|LLM)\s*/i, '');
  return `${label}：${error}${item.hint ? ` ${item.hint}` : ''}`;
}

function renderServiceStatus(status) {
  const asr = status?.asr;
  const llm = status?.llm;
  for (const [id, item] of [
    ['asrHealth', asr],
    ['llmHealth', llm],
  ]) {
    const el = $(id);
    if (!el) continue;
    el.className = serviceHealthClass(item);
    el.textContent = serviceHealthText(item);
    el.title = serviceHealthText(item);
  }
  const hint = $('serviceHint');
  if (!hint) return;
  const issues = [];
  if (asr && asr.ok === false) {
    issues.push(serviceIssueText('ASR', asr));
  }
  if (llm && llm.ok === false) {
    issues.push(serviceIssueText('LLM', llm));
  }
  const unverified = [];
  if (asr?.ok && asr.verified === false) unverified.push('ASR');
  if (llm?.ok && llm.verified === false) unverified.push('LLM');
  hint.textContent = issues.length
    ? issues.join(' ')
    : asr?.ok && llm?.ok
      ? unverified.length
        ? `ASR 与 LLM 端口均可达。${unverified.join('、')} 仅确认了 TCP 连通，接口身份、鉴权和模型尚未验证。`
        : 'ASR 与 LLM 接口均已验证可用。'
      : '应用启动时会检查本地 ASR 和 LLM 是否可达；失败时会给出具体处理建议。';
  renderServiceHealthPill(status);
  if (status?.asr?.ok && status?.llm?.ok) hideAlertBar('service');
}

function setKeyStatus(service, config) {
  const status = $(`${service}KeyStatus`);
  if (!status) return;
  if (pendingKeyClears[service]) {
    status.textContent = '保存后清除';
    return;
  }
  const isEmbedding = service === 'embedding';
  const section = isEmbedding ? config?.knowledge : config?.[service];
  const hasKey = isEmbedding ? section?.hasEmbeddingApiKey : section?.hasApiKey;
  const keyOrigin = isEmbedding ? section?.embeddingApiKeyOrigin : section?.apiKeyOrigin;
  const envName = String(section?.envKey || '').trim();
  const envState = section?.apiKeyEnvState || 'none';
  if (envName) {
    status.dataset.envState = envState;
    status.textContent =
      envState === 'active'
        ? `使用环境变量 ${envName}（已授权，Key 不落盘）`
        : envState === 'pending'
          ? `已识别环境变量 ${envName}，授权后启用（见「模型配置」页）`
          : `环境变量 ${envName} 在本机不存在，请先设置或改填 API Key`;
    return;
  }
  delete status.dataset.envState;
  status.textContent = hasKey
    ? `已保存（加密）${keyOrigin ? ` · ${keyOrigin}` : ''}`
    : isEmbedding
      ? '未配置 Key（本机 Ollama 无需填写）'
      : '未配置 Key';
}

function renderNetworkHint(config) {
  const hint = $('networkHint');
  if (!hint) return;
  const localOnly = config?.network?.localOnly === true;
  const warning = state?.security?.warning;
  const origin = (value) => {
    try {
      const url = new URL(String(value || '').trim());
      return url.origin;
    } catch {
      return String(value || '').trim() || '未配置';
    }
  };
  const destinations =
    `LLM ${origin(config?.llm?.baseUrl)}；ASR ${origin(config?.asr?.url)}；` +
    `视觉 ${origin(config?.vision?.baseUrl || config?.llm?.baseUrl)}`;
  if (warning) {
    hint.textContent = `安全存储提示：${warning}。当前目的地：${destinations}。`;
    return;
  }
  hint.textContent = localOnly
    ? `当前只允许回环地址；本机代理的上游仍需自行确认。当前目的地：${destinations}。`
    : `当前允许外发；外部地址必须为 HTTPS，密钥不会在状态/IPC 中回传。当前目的地：${destinations}。`;
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  if (value < 1024 * 1024 * 1024) return `${(value / (1024 * 1024)).toFixed(1)} MB`;
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

function describeRecordingFiles(files = []) {
  return files
    .map((file) => `${recordingSourceLabel(file.source)} ${formatBytes(file.bytes)} / ${formatRecordingDuration(file.durationMs)}`)
    .join('；');
}

let recordingEngines = [];
let recordingJob = null;

// 自动清理关掉时收起场次数 / 天数：默认不删用户明确要保留的录音
function syncRecordingPruneOptions() {
  const options = $('recordingPruneOptions');
  if (!options) return;
  const on = $('recordingAutoPrune')?.checked === true;
  options.hidden = !on;
  for (const id of ['recordingKeepSessions', 'recordingRetentionDays']) {
    const input = $(id);
    if (input) input.disabled = !on;
  }
}

async function clearRecordingsFromUi() {
  const ok = await confirmDialog({
    title: '清空全部录音？',
    message: '录音目录与转写目录里的所有文件都会被删除，无法恢复。',
    confirmText: '清空',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  const button = $('btnClearRecordings');
  if (button) button.disabled = true;
  try {
    const result = await window.api.clearRecordings();
    if (!result?.ok) throw new Error(result?.error || '清空失败');
    toast(`已删除 ${result?.removed?.length ?? 0} 个文件`);
    void refreshRecordingHint();
    void loadRecordings();
  } catch (error) {
    toast(`清空失败：${error.message}`);
  } finally {
    if (button) button.disabled = false;
  }
}

async function refreshRecordingHint() {
  const hint = $('recordingHint');
  if (!hint) return;
  let status = null;
  try {
    status = await window.api.recordingStatus();
  } catch (error) {
    hint.textContent = `读取录音状态失败：${error.message}`;
    return;
  }
  const parts = [];
  if (!status.audio) {
    parts.push('录音已关闭（转写按需触发）');
  } else {
    const current = status.current?.[0];
    const target = current || status.last;
    if (target) {
      const files = target.files?.length ? describeRecordingFiles(target.files) : '暂无音频';
      parts.push(`${current ? '进行中' : '上一场'}：${files}`);
    } else {
      parts.push('本次运行尚未开始收音');
    }
  }
  parts.push(
    status.autoPrune
      ? `自动清理：保留最近 ${status.keepSessions} 场${status.retentionDays > 0 ? ` / ${status.retentionDays} 天` : ''}`
      : '自动清理已关闭：录音一直保留',
  );
  hint.textContent = parts.join(' ｜ ');
}

function setRecordingProgress(text = '', { running = false } = {}) {
  const el = $('recordingProgress');
  if (!el) return;
  if (!text) {
    el.hidden = true;
    el.replaceChildren();
    return;
  }
  el.hidden = false;
  el.innerHTML = `${escapeHtml(text)}${running ? ' <button class="link" data-act="cancel-transcribe" type="button">取消</button>' : ''}`;
}

function renderRecordingEngines(engines = []) {
  const select = $('recordingEngineSelect');
  if (!select) return;
  const previous = select.value;
  select.replaceChildren();
  for (const engine of engines) {
    const option = document.createElement('option');
    option.value = engine.id;
    option.textContent = engine.label;
    select.appendChild(option);
  }
  if (previous && engines.some((engine) => engine.id === previous)) select.value = previous;
  else if (engines.some((engine) => engine.id === 'current')) select.value = 'current';
}

function renderRecordingList(sessions = []) {
  const list = $('recordingList');
  if (!list) return;
  if (!sessions.length) {
    list.innerHTML = '<p class="empty">暂无录音</p>';
    return;
  }
  list.innerHTML = sessions
    .map((session) => {
      const files = session.files || [];
      const transcripts = session.transcripts || [];
      const transcriptText = transcripts.length
        ? transcripts
            .map(
              (item) =>
                `${recordingSourceLabel(item.source)} ${item.lines} 条${item.model ? ` · ${item.model}` : ''}`,
            )
            .join('；')
        : '未转写';
      const buttons = files
        .map(
          (file) =>
            `<button class="link" data-act="transcribe" data-base="${escapeHtml(session.base)}" data-source="${escapeHtml(file.source)}" type="button">转写${escapeHtml(recordingSourceLabel(file.source))}</button>`,
        )
        .join('');
      return `
        <div class="recording-row" data-base="${escapeHtml(session.base)}">
          <div class="meta">
            <div>${escapeHtml(session.title || session.base)} · ${escapeHtml(formatHistoryTime(session.startedAt))}</div>
            <div>${escapeHtml(files.length ? describeRecordingFiles(files) : '暂无音频')}</div>
            <div>转写：${escapeHtml(transcriptText)}</div>
          </div>
          <div class="actions">
            ${buttons}
            <button class="link row-delete" data-act="delete" data-base="${escapeHtml(session.base)}" type="button">删除</button>
          </div>
        </div>`;
    })
    .join('');
}

async function loadRecordings() {
  const list = $('recordingList');
  if (!list) return;
  try {
    const result = await window.api.listRecordings();
    recordingEngines = Array.isArray(result?.engines) ? result.engines : [];
    renderRecordingEngines(recordingEngines);
    renderRecordingList(Array.isArray(result?.sessions) ? result.sessions : []);
    const job = result?.job;
    if (job && !recordingJob) {
      recordingJob = { base: job.base, source: job.source, engineLabel: job.engineLabel };
      setRecordingProgress(`正在转写（${job.engineLabel}）：${job.done}/${job.total} 段`, { running: true });
    }
  } catch (error) {
    list.innerHTML = `<p class="empty">读取录音列表失败：${escapeHtml(error.message)}</p>`;
  }
}

async function startRecordingTranscribe(base, source) {
  if (recordingJob) {
    toast('已有转写任务在进行，请先等待或取消');
    return;
  }
  const engineId = $('recordingEngineSelect')?.value || 'current';
  const label = recordingEngines.find((engine) => engine.id === engineId)?.label || engineId;
  const confirmed = await confirmDialog({
    title: '开始转写',
    message: `将使用「${label}」重新转写${recordingSourceLabel(source)}录音。\n静音段会自动跳过；转写会消耗所选模型的额度，并覆盖该音源已有的转写。`,
    confirmText: '开始转写',
  });
  if (!confirmed) return;
  recordingJob = { base, source, engineLabel: label };
  setRecordingProgress(`正在转写（${label}）…`, { running: true });
  try {
    const result = await window.api.transcribeRecording({ base, source, engineId });
    if (!result?.ok) throw new Error(result?.error || '转写失败');
    setRecordingProgress(
      `转写完成：${result.transcribed} 段 / ${result.chars} 字，跳过静音 ${result.skippedSilent} 段（${result.engineLabel}）`,
    );
    toast('转写完成');
  } catch (error) {
    setRecordingProgress(`转写失败：${error.message}`);
    toast(`转写失败：${error.message}`);
  } finally {
    recordingJob = null;
    await loadRecordings();
  }
}

async function cancelRecordingTranscribe() {
  try {
    const ok = await window.api.cancelRecordingTranscribe();
    toast(ok ? '已请求取消转写' : '当前没有转写任务');
  } catch (error) {
    toast(`取消失败：${error.message}`);
  }
}

async function deleteRecording(base) {
  const confirmed = await confirmDialog({
    title: '删除录音',
    message: '将删除该场的全部录音与转写文件，此操作不可撤销。',
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const result = await window.api.deleteRecording(base);
    if (!result?.ok) throw new Error(result?.error || '删除失败');
    toast(`已删除 ${result.removed} 个文件`);
  } catch (error) {
    toast(`删除失败：${error.message}`);
  }
  await loadRecordings();
}

function handleRecordingListClick(event) {
  const button = event.target.closest('button[data-act]');
  if (!button) return;
  const base = button.dataset.base || '';
  if (button.dataset.act === 'transcribe') void startRecordingTranscribe(base, button.dataset.source || 'loopback');
  else if (button.dataset.act === 'delete') void deleteRecording(base);
}

function handleRecordingProgressClick(event) {
  const button = event.target.closest('button[data-act="cancel-transcribe"]');
  if (button) void cancelRecordingTranscribe();
}

async function openRecordingDir(kind) {
  try {
    const result = await window.api.openRecordingDir(kind);
    if (!result?.ok) toast(`无法打开目录：${result?.error || '未知错误'}`);
  } catch (error) {
    toast(`无法打开目录：${error.message}`);
  }
}

async function loadStorageStats() {
  const hint = $('storageHint');
  if (!hint) return;
  try {
    const stats = await window.api.getStorageStats();
    hint.textContent =
      `截图 ${stats.screenshots.count} 张 / ${formatBytes(stats.screenshots.bytes)}；` +
      `日志 ${stats.logs.count} 个 / ${formatBytes(stats.logs.bytes)}`;
  } catch (error) {
    hint.textContent = `读取留存统计失败：${error.message}`;
  }
}

async function cleanupStorage(target) {
  const labels = target === 'logs' ? '过期日志' : '过期/超限截图';
  const confirmed = await confirmDialog({
    title: '清理留存文件',
    message: `确定按当前保留策略清理应用托管的${labels}？此操作不可撤销。`,
    confirmText: '清理',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const result = await window.api.cleanupStorage(target);
    if (!result?.ok) throw new Error(result?.error || '清理失败');
    const item = target === 'logs' ? result.logs : result.screenshots;
    toast(
      item.deleted > 0
        ? `已清理 ${item.deleted} 个${labels}文件`
        : `没有超出保留策略的${labels}`,
    );
    await loadStorageStats();
    if (target !== 'logs') await loadHistory();
  } catch (error) {
    toast(`清理失败：${error.message}`);
  }
}

async function checkServices(showToast = false) {
  try {
    const status = await window.api.checkServices();
    renderServiceStatus(status);
    if (showToast) toast('端口检查完成');
    return status;
  } catch (error) {
    const hint = $('serviceHint');
    if (hint) hint.textContent = `服务检查失败：${error.message}`;
    if (showToast) toast(`服务检查失败：${error.message}`);
    return null;
  }
}

function hasUnsavedServiceEdits() {
  if (els.settings?.hidden || !state?.config) return false;
  const cfg = state.config;
  const llmChanged =
    $('llmBaseUrl')?.value.trim() !== (cfg.llm?.baseUrl || '') ||
    $('llmModel')?.value.trim() !== (cfg.llm?.model || '') ||
    Boolean($('llmApiKey')?.value.trim()) ||
    pendingKeyClears.llm;
  const asrChanged =
    ($('asrProtocol')?.value || 'auto') !== (cfg.asr?.protocol || 'auto') ||
    $('asrUrl')?.value.trim() !== (cfg.asr?.url || '') ||
    $('asrModel')?.value.trim() !== (cfg.asr?.model || '') ||
    $('asrAppId')?.value.trim() !== (cfg.asr?.appId || '') ||
    $('asrResourceId')?.value.trim() !== (cfg.asr?.resourceId || '') ||
    Boolean($('asrApiKey')?.value.trim()) ||
    pendingKeyClears.asr;
  return llmChanged || asrChanged;
}

async function verifyServicesFromUi() {
  const button = $('btnVerifyServices');
  if (button) {
    button.disabled = true;
    button.textContent = '验证中…';
  }
  try {
    const unsaved = hasUnsavedServiceEdits();
    const savedConfig = state?.config;
    const testingModels = [
      savedConfig?.llm?.model ? `LLM ${savedConfig.llm.model}` : '',
      savedConfig?.asr?.model ? `ASR ${savedConfig.asr.model}` : '',
    ]
      .filter(Boolean)
      .join('；');
    const testingHint = $('serviceHint');
    if (testingHint && testingModels) {
      testingHint.textContent = `正在验证接口：${testingModels}…`;
    }
    const status = await window.api.verifyServices();
    renderServiceStatus(status);
    if (unsaved) {
      const hint = $('serviceHint');
      if (hint) {
        hint.textContent = `${hint.textContent ? `${hint.textContent} ` : ''}（提示：表单中有未保存修改，验证使用的是已保存配置；请先点击“保存”再验证）`;
      }
      toast('检测到未保存修改，已按当前已保存配置完成验证；请先点“保存”');
      return status;
    }
    if (status?.asr?.ok && status?.llm?.ok) {
      toast(
        status.asr.verified && status.llm.verified
          ? 'ASR 与 LLM 接口均已验证可用'
          : '接口验证完成（部分未提供元数据端点）',
      );
    } else {
      toast('接口验证发现异常，请查看服务状态说明');
    }
    return status;
  } catch (error) {
    const hint = $('serviceHint');
    if (hint) hint.textContent = `接口验证失败：${error.message}`;
    toast(`接口验证失败：${error.message}`);
    return null;
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = '验证接口';
    }
  }
}

function isLoopbackInputUrl(rawUrl) {
  try {
    const host = new URL(String(rawUrl || '').trim()).hostname.toLowerCase();
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

const ASR_PRESETS = {
  dashscope: {
    protocol: 'dashscope-realtime',
    url: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    urlPattern: /(aliyuncs\.com|dashscope|^wss?:)/i,
    model: 'qwen3-asr-flash-realtime',
    modelPattern: /qwen|realtime/i,
    cloud: true,
  },
  local: {
    protocol: 'whisper-http',
    url: 'http://127.0.0.1:8080/inference',
    urlPattern: /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$).*\/inference$/i,
    model: 'large-v3-turbo',
    modelPattern: /^(whisper|large-v|medium|small|base|tiny|ggml)/i,
    cloud: false,
  },
  'openai-realtime': {
    protocol: 'openai-realtime',
    url: 'wss://api.openai.com/v1/realtime?intent=transcription',
    urlPattern: /api\.openai\.com\S*realtime|intent=transcription/i,
    model: 'gpt-live-transcribe',
    modelPattern: /transcribe|realtime/i,
    cloud: true,
  },
  'volcengine-realtime': {
    protocol: 'volcengine-realtime',
    url: 'wss://openspeech.bytedance.com/api/v3/sauc/bigmodel',
    urlPattern: /openspeech\.bytedance\.com|\/api\/v\d+\/sauc\//i,
    model: 'bigmodel',
    modelPattern: /bigmodel|seed/i,
    cloud: true,
  },
  'xfyun-realtime': {
    protocol: 'xfyun-realtime',
    url: 'wss://rtasr.xfyun.cn/v1/ws',
    urlPattern: /xfyun\.cn/i,
    model: '',
    modelPattern: /^$/,
    cloud: true,
    needsAppId: true,
  },
};

const ASR_PRESET_MODELS = new Set([
  'qwen3-asr-flash-realtime',
  'large-v3-turbo',
  'whisper-1',
  'gpt-live-transcribe',
  'bigmodel',
]);

/** 转写协议下拉的文字以 shared/asr-protocol.mjs 为准（推荐 / 实验性 标记不写死在 HTML 里） */
function syncAsrProtocolOptions() {
  const select = $('asrProtocol');
  if (!select) return;
  for (const option of Array.from(select.options)) {
    const text = asrProtocolOptionLabel(option.value);
    if (text && option.textContent !== text) option.textContent = text;
  }
}

function updateAsrProtocolUi(configOverride = null) {
  syncAsrProtocolOptions();
  const banner = $('asrProtocolHint');
  const urlInput = $('asrUrl');
  const modelInput = $('asrModel');
  const protocol = $('asrProtocol')?.value || 'auto';
  const url = urlInput?.value.trim() || '';
  const model = modelInput?.value.trim() || '';
  const inputKey = $('asrApiKey')?.value.trim() || '';
  const activeCfg = configOverride && configOverride.asr ? configOverride : state?.config;
  const hasRetainedKey = Boolean(activeCfg?.asr?.hasApiKey) && !pendingKeyClears.asr;
  const draftAsr = {
    protocol,
    url,
    model,
    appId: $('asrAppId')?.value.trim() || String(activeCfg?.asr?.appId || ''),
    resourceId: $('asrResourceId')?.value.trim() || String(activeCfg?.asr?.resourceId || ''),
    apiKey: inputKey || (hasRetainedKey ? '__retained__' : ''),
  };

  const resolved = resolveAsrProtocol(draftAsr);
  const realtime = isRealtimeAsrConfig(draftAsr);
  const showAppId = resolved === 'xfyun-realtime' || resolved === 'volcengine-realtime';
  const showResourceId = resolved === 'volcengine-realtime';
  const extraRow = $('asrExtraFieldsRow');
  const appIdField = $('asrAppIdField');
  const resourceIdField = $('asrResourceIdField');
  const extraHint = $('asrExtraFieldsHint');
  if (extraRow) extraRow.hidden = !showAppId;
  if (appIdField) appIdField.hidden = !showAppId;
  if (resourceIdField) resourceIdField.hidden = !showResourceId;
  if (extraHint) {
    extraHint.hidden = !showAppId;
    if (resolved === 'xfyun-realtime') {
      extraHint.textContent = '讯飞实时（实验性）需要填写控制台 AppID（签名使用 AppID + API Key）。';
    } else if (resolved === 'volcengine-realtime') {
      extraHint.textContent = '火山豆包实时（实验性）：新版控制台只填 API Key；旧版需补填 AppID 与资源 ID（留空默认 volc.bigasr.sauc.duration）。';
    }
  }
  if (urlInput) {
    urlInput.placeholder = realtime ? 'wss:// 实时地址，或服务商 Base URL' : 'http://127.0.0.1:8080/inference';
  }
  if (modelInput) {
    modelInput.placeholder = realtime
      ? 'qwen3-asr-flash-realtime / gpt-live-transcribe / bigmodel'
      : 'large-v3-turbo 或 whisper-1';
  }
  if (!banner) return;

  const savedAsr = activeCfg?.asr || {};
  const unsaved =
    protocol !== (savedAsr.protocol || 'auto') ||
    url !== (savedAsr.url || '') ||
    model !== (savedAsr.model || '') ||
    (draftAsr.appId || '') !== String(savedAsr.appId || '') ||
    (draftAsr.resourceId || '') !== String(savedAsr.resourceId || '') ||
    Boolean(inputKey) ||
    pendingKeyClears.asr;

  const experimentalNote = isExperimentalAsrProtocol(resolved)
    ? '实验性协议：只验证过协议帧，尚未跑通端到端，建议先点“验证接口”确认。'
    : '';

  if (realtime) {
    const setup = validateRealtimeAsrSetup(draftAsr);
    if (!setup.ok) {
      banner.className = 'asr-protocol-banner warn';
      banner.textContent = `${setup.error}。${setup.hint}${experimentalNote ? ` ${experimentalNote}` : ''}`;
      return;
    }
    banner.className = experimentalNote ? 'asr-protocol-banner ok exp' : 'asr-protocol-banner ok';
    banner.textContent = `${asrProtocolShortLabel(resolved)}将连接：${setup.wsUrl}${
      unsaved ? '（已修改，请点击下方“保存连接设置”后生效）' : '（配置格式有效，可直接收音或点击下方“验证接口”）'
    }${experimentalNote ? ` ${experimentalNote}` : ''}`;
    return;
  }

  if (
    /(aliyuncs\.com|dashscope|bytedance\.com|xfyun\.cn|intent=transcription|^wss?:)/i.test(url) ||
    /qwen.*asr|realtime|gpt-live-transcribe|bigmodel/i.test(model)
  ) {
    banner.className = 'asr-protocol-banner warn';
    banner.textContent =
      '当前协议为 Whisper HTTP，但接口地址或模型像是实时流式协议；如需流式转写，请把转写协议切到对应厂商或“自动识别”。';
    return;
  }

  banner.className = 'asr-protocol-banner';
  banner.textContent = `当前使用 Whisper HTTP（分段上传）：${url || '未填写接口地址'}${
    unsaved ? '（已修改，请点击右下角“保存”后生效）' : ''
  }`;
}

function applyAsrPreset(preset, provider = null) {
  markSettingsDirty();
  const urlInput = $('asrUrl');
  const modelInput = $('asrModel');
  const url = urlInput?.value.trim() || '';
  const model = modelInput?.value.trim() || '';
  const spec = ASR_PRESETS[preset] || null;

  if (!spec) {
    // 只带默认模型的 HTTP 服务商（Groq / 硅基流动 / faster-whisper-server …）
    if ($('asrProtocol')) $('asrProtocol').value = 'whisper-http';
    const fallbackModel = String(provider?.model || '').trim();
    if (fallbackModel && (!model || ASR_PRESET_MODELS.has(model))) {
      modelInput.value = fallbackModel;
    }
    $('asrAutoStartLocal').checked = isLoopbackInputUrl(url);
    updateAsrProtocolUi();
    toast('已填入该服务商的默认参数，请核对后点击保存');
    return;
  }

  if ($('asrProtocol')) $('asrProtocol').value = spec.protocol;
  if (!spec.urlPattern.test(url)) urlInput.value = spec.url;
  syncModelLists();
  if (spec.model === '') modelInput.value = '';
  else if (!spec.modelPattern.test(model)) modelInput.value = spec.model;
  if (!$('asrLanguage').value.trim()) $('asrLanguage').value = 'zh';
  $('asrAutoStartLocal').checked = !spec.cloud;
  if (spec.cloud) $('networkLocalOnly').checked = false;
  renderNetworkHint({
    ...(state?.config || {}),
    llm: { ...(state?.config?.llm || {}), baseUrl: $('llmBaseUrl').value.trim() },
    asr: { ...(state?.config?.asr || {}), url: $('asrUrl').value.trim() },
    vision: { ...(state?.config?.vision || {}), baseUrl: $('visionBaseUrl').value.trim() },
    network: { ...(state?.config?.network || {}), localOnly: !spec.cloud },
  });
  updateAsrProtocolUi();

  const hasKey =
    Boolean($('asrApiKey').value.trim()) ||
    (Boolean(state?.config?.asr?.hasApiKey) && !pendingKeyClears.asr);
  if (spec.needsAppId && !$('asrAppId')?.value.trim()) {
    $('asrAppId')?.focus();
    toast('已填入讯飞实时默认参数；还需要填写 AppID 与 API Key 后点击保存');
    return;
  }
  if (spec.cloud && !hasKey) {
    $('asrApiKey')?.focus();
    toast('已填入默认参数；请填入 API Key 后点击保存');
    return;
  }
  toast('已切换默认参数，请核对接口地址后点击保存');
}

/* ---------- Base URL 候选（服务商小表）与「获取可用模型」 ---------- */
const MODEL_FETCH_FIELDS = [
  {
    service: 'llm',
    urlId: 'llmBaseUrl',
    keyId: 'llmApiKey',
    modelId: 'llmModel',
    btnId: 'btnFetchLlmModels',
    hintId: 'llmModelsHint',
    purpose: '对话',
  },
  {
    service: 'asr',
    urlId: 'asrUrl',
    keyId: 'asrApiKey',
    modelId: 'asrModel',
    btnId: 'btnFetchAsrModels',
    hintId: 'asrModelsHint',
    purpose: '语音识别',
  },
  {
    service: 'vision',
    urlId: 'visionBaseUrl',
    keyId: 'visionApiKey',
    modelId: 'visionModel',
    btnId: 'btnFetchVisionModels',
    hintId: 'visionModelsHint',
    purpose: '视觉',
  },
  {
    service: 'embedding',
    urlId: 'knowledgeEmbeddingBaseUrl',
    keyId: 'knowledgeEmbeddingApiKey',
    modelId: 'knowledgeEmbeddingModel',
    btnId: 'btnFetchEmbeddingModels',
    hintId: 'embeddingModelsHint',
    purpose: '向量',
  },
];

const modelLists = new Map();

function modelListBaseUrl(field) {
  const url = $(field.urlId)?.value.trim() || '';
  if (url || field.service !== 'vision') return url;
  return $('llmBaseUrl')?.value.trim() || '';
}

function syncModelLists() {
  for (const field of MODEL_FETCH_FIELDS) {
    const entry = modelLists.get(field.service);
    if (!entry || entry.baseUrl === modelListBaseUrl(field)) continue;
    modelLists.delete(field.service);
    field.closeModelList?.();
    setModelsHint(field, '');
  }
}

const URL_EMPTY_TEXT = '没有匹配的服务商，可以直接输入地址';
const MODEL_EMPTY_TEXT = '没有匹配的模型，可以直接输入模型名';

function isLoopbackUrl(url) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])([:/]|$)/i.test(String(url || ''));
}

const CANDIDATE_GROUP_ORDER = ['云端', '本机'];

/** 服务商小表 → 自绘下拉的选项：名称在左，地址灰色小字在右，云端 / 本机分组 */
function baseUrlOptions(kind) {
  return providerOptions(kind)
    .map((item) => ({
      value: item.baseUrl,
      title: item.name,
      badge: item.badge || '',
      hint: shortUrl(item.baseUrl),
      group: isLoopbackUrl(item.baseUrl) ? '本机' : '云端',
      keywords: [item.name, ...(item.aliases || []), item.baseUrl].join(' '),
    }))
    .sort(
      (left, right) =>
        CANDIDATE_GROUP_ORDER.indexOf(left.group) - CANDIDATE_GROUP_ORDER.indexOf(right.group),
    );
}

/** 给四个 Base URL 与四个模型输入框挂上自绘下拉 */
function setupComboboxes() {
  for (const id of ['llmBaseUrl', 'visionBaseUrl', 'knowledgeEmbeddingBaseUrl']) {
    createCombobox($(id), { getOptions: () => baseUrlOptions('chat'), emptyText: URL_EMPTY_TEXT });
  }
  createCombobox($('asrUrl'), { getOptions: () => baseUrlOptions('asr'), emptyText: URL_EMPTY_TEXT });
  for (const field of MODEL_FETCH_FIELDS) {
    field.closeModelList = createCombobox($(field.modelId), {
      getOptions: () => {
        const entry = modelLists.get(field.service);
        return entry && entry.baseUrl === modelListBaseUrl(field) ? entry.options : [];
      },
      emptyText: MODEL_EMPTY_TEXT,
    });
    $(field.urlId)?.addEventListener('input', syncModelLists);
    $(field.urlId)?.addEventListener('change', syncModelLists);
  }
}

function setModelsHint(field, text, bad = false) {
  const hint = $(field.hintId);
  if (!hint) return;
  hint.textContent = text;
  hint.classList.toggle('bad', bad);
}

/**
 * 用表单里当前的地址和 Key 拉取可用模型，填进模型输入框的候选列表。
 * 已保存的 Key 要发到别的地址时，主进程先返回 needsConfirm，这里确认后再重试。
 */
async function fetchModelsFor(field) {
  syncModelLists();
  const baseUrl = modelListBaseUrl(field);
  const readKey = () => $(field.keyId)?.value.trim() || '';
  const apiKey = readKey();
  if (!baseUrl) {
    setModelsHint(field, '请先填写接口地址', true);
    $(field.urlId)?.focus();
    return;
  }
  const { service } = field;
  const request = { baseUrl, options: modelLists.get(service)?.options || [] };
  modelLists.set(service, request);
  const isCurrent = () =>
    modelLists.get(service) === request &&
    baseUrl === modelListBaseUrl(field) &&
    apiKey === readKey();
  setModelsHint(field, '正在获取模型列表…');
  try {
    let res = await window.api.listServiceModels({ service, baseUrl, apiKey });
    if (!isCurrent()) return;
    if (res?.needsConfirm) {
      const ok = await confirmDialog({
        title: '把 API Key 发送到新的地址？',
        message: `${res.error}\n\n只有确认后才会发送；取消则不会发起任何请求。`,
        confirmText: '继续发送',
        cancelText: '取消',
        danger: true,
      });
      if (!isCurrent()) return;
      if (!ok) {
        setModelsHint(field, '已取消，没有发起请求');
        return;
      }
      res = await window.api.listServiceModels({ service, baseUrl, apiKey, confirmed: true });
      if (!isCurrent()) return;
    }
    if (!res?.ok) {
      setModelsHint(field, res?.error || '获取失败', true);
      return;
    }
    request.options = res.models.map((id) => ({ value: id, title: id, keywords: id }));
    field.closeModelList?.();
    const modelInput = $(field.modelId);
    if (modelInput && !modelInput.value.trim() && res.models.length === 1) {
      modelInput.value = res.models[0];
      markSettingsDirty();
    }
    const parts = [`已获取 ${res.total} 个模型`];
    if (res.filtered) parts.push(`其中 ${res.matched} 个符合「${field.purpose}」用途`);
    if (res.truncated) parts.push('列表过长，只显示前 400 个');
    setModelsHint(field, `${parts.join('，')}；点模型输入框可选择，也可以手动填写。`);
  } catch (error) {
    if (isCurrent()) setModelsHint(field, `获取失败：${error.message}`, true);
  }
}

function applyLocalServicePreset() {
  markSettingsDirty();
  if (!isLoopbackInputUrl($('llmBaseUrl').value)) {
    $('llmBaseUrl').value = 'http://127.0.0.1:3425/v1';
  }
  if ($('asrProtocol')) $('asrProtocol').value = 'whisper-http';
  if (!isLoopbackInputUrl($('asrUrl').value) || !/\/inference$/i.test($('asrUrl').value.trim())) {
    $('asrUrl').value = 'http://127.0.0.1:8080/inference';
  }
  if (!$('asrModel').value.trim() || /qwen|realtime/i.test($('asrModel').value.trim())) {
    $('asrModel').value = 'large-v3-turbo';
  }
  const visionUrl = $('visionBaseUrl').value.trim();
  if (visionUrl && !isLoopbackInputUrl(visionUrl)) {
    $('visionBaseUrl').value = '';
  }
  if ($('uploadMode') && $('uploadMode').value === 'http' && !isLoopbackInputUrl($('uploadUrl')?.value || '')) {
    $('uploadMode').value = 'local';
  }
  $('asrAutoStartLocal').checked = true;
  $('asrAutoStopLocal').checked = true;
  $('networkLocalOnly').checked = true;
  syncModelLists();
  renderNetworkHint({
    ...(state?.config || {}),
    llm: { ...(state?.config?.llm || {}), baseUrl: $('llmBaseUrl').value.trim() },
    asr: { ...(state?.config?.asr || {}), url: $('asrUrl').value.trim() },
    vision: { ...(state?.config?.vision || {}), baseUrl: $('visionBaseUrl').value.trim() },
    network: { ...(state?.config?.network || {}), localOnly: true },
  });
  updateAsrProtocolUi();
  toast('已填入本机回环预设，请确认端口后点击保存');
}

function renderServiceProfileOptions(config) {
  const select = $('serviceProfileSelect');
  if (!select) return;
  const items = Array.isArray(config?.serviceProfiles?.items) ? config.serviceProfiles.items : [];
  const activeId = String(config?.serviceProfiles?.activeProfileId || '');
  const previous = items.some((item) => item.id === select.value) ? select.value : activeId;
  select.innerHTML = '<option value="">未选择配置档</option>';
  for (const profile of items) {
    const option = document.createElement('option');
    option.value = profile.id;
    const tag = profile.network?.localOnly ? '回环' : '外发';
    option.textContent = `${profile.name} (${tag})`;
    select.appendChild(option);
  }
  select.value = items.some((item) => item.id === previous) ? previous : '';
  const selected = items.find((item) => item.id === select.value);
  if ($('serviceProfileName') && selected) {
    $('serviceProfileName').value = selected.name;
  }
}

async function ensureLocalAsr() {
  const button = $('btnEnsureAsr');
  setServiceActionState('正在启动本地 ASR…（首次启动要加载模型，可能需要几十秒）', 'pending');
  return withPendingButton(button, '启动中…', async () => {
    try {
      const result = await window.api.ensureLocalAsr();
      await checkServices(false);
      const endpoint = result?.health?.endpoint ? `（${result.health.endpoint}）` : '';
      if (result?.skipped) {
        const message =
          result.reason === 'realtime-protocol'
            ? result.error || '当前转写协议为百炼实时，不会启动本机 Whisper'
            : result.reason === 'remote-asr'
              ? '当前 ASR 是远程地址，不需要启动本地服务'
              : '已跳过本地 ASR 启动';
        setServiceActionState(result?.hint ? `${message} ${result.hint}` : message, 'bad');
        toast(message);
        return result;
      }
      if (result?.ok) {
        const message = result.started ? '本地 ASR 启动成功' : '本地 ASR 已在运行';
        setServiceActionState(`${message}${endpoint}`, 'good');
        toast(message);
        return result;
      }
      const failure = `ASR 启动失败：${result?.error || '未知错误'}`;
      setServiceActionState(result?.hint ? `${failure} ${result.hint}` : failure, 'bad');
      toast(failure);
      return result;
    } catch (error) {
      const failure = `ASR 启动失败：${error.message}`;
      setServiceActionState(failure, 'bad');
      toast(failure);
      return null;
    }
  });
}

function renderRegionMemoryHint(regions) {
  const count = Array.isArray(regions) ? regions.length : 0;
  const hint = $('regionMemoryHint');
  if (hint) {
    hint.textContent = count ? `已记忆 ${count} 块屏幕的选区` : '暂无选区记忆';
  }
}

function currentHistoryFilters() {
  return {
    limit: 150,
    query: $('historySearch')?.value?.trim() || '',
    source: $('historySourceFilter')?.value || 'all',
    status: $('historyStatusFilter')?.value || 'all',
    starredOnly: historyStarredOnly,
    sessionId: $('historySessionFilter')?.value || 'all',
  };
}

function formatObserverBreakdown(counts = {}) {
  const discardMap = counts.discardByReason || {};
  const filterMap = counts.filterByReason || {};
  const labels = {
    'below-min-segment': '过短音段',
    'queue-overflow': '队列满淘汰',
    'stale-in-queue': '排队过期',
    'stale-after-asr': '识别后过期',
    'stale-cleared': '清空废弃',
    'empty-or-noise': '噪声空段',
    'duplicate-question': '去重跳过',
    'not-a-question': '非问题',
    'non-interviewer-source': '非面试官',
    'answer-in-progress': '并发跳过',
    '语气词或确认语': '语气词',
  };
  const topReasons = [...Object.entries(discardMap), ...Object.entries(filterMap)]
    .filter(([, v]) => Number(v) > 0)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 4)
    .map(([key, count]) => `${labels[key] || key} ${count}`);
  return topReasons.length ? `（${topReasons.join(' · ')}）` : '';
}

function renderHistorySessionsSelect(sessions) {
  const select = $('historySessionFilter');
  if (!select) return;
  const previous = select.value || 'all';
  select.innerHTML = '<option value="all">全部面试场次</option>';
  for (const sess of sessions) {
    const opt = document.createElement('option');
    opt.value = sess.id;
    const tag = sess.id === state?.session?.id ? '当前 · ' : '';
    const when = sess.startedAt ? ` · ${formatHistoryTime(sess.startedAt)}` : '';
    opt.textContent = `${tag}${sess.title} (${sess.qaCount}题${when})`;
    select.appendChild(opt);
  }
  const hasPrev = [...select.options].some((o) => o.value === previous);
  select.value = hasPrev ? previous : 'all';
  const switchBtn = $('btnSwitchSession');
  if (switchBtn) {
    const val = select.value;
    switchBtn.hidden =
      !val || val === 'all' || val === 'default' || val === state?.session?.id;
  }
}

function renderHistoryObserver() {
  const summaryEl = $('historySessionSummary');
  const statsEl = $('historyTelemetryStats');
  if (!summaryEl || !statsEl) return;

  const selectedSessionId = $('historySessionFilter')?.value || 'all';
  const matchedSession =
    selectedSessionId && selectedSessionId !== 'all'
      ? historySessions.find((item) => item.id === selectedSessionId)
      : null;

  const activeSession = state?.session;
  const liveTelemetry = state?.telemetry;
  const counts = matchedSession?.observer || liveTelemetry?.counts;
  const timingSource = matchedSession?.averages || liveTelemetry?.averages || null;
  const timingSummary = formatStageTimingSummary(timingSource, { includeVad: true });

  if (matchedSession) {
    const endLabel =
      matchedSession.id === activeSession?.id
        ? '进行中'
        : formatHistoryTime(matchedSession.endedAt || matchedSession.lastAt);
    summaryEl.textContent = `${matchedSession.title} · ${matchedSession.qaCount} 题 · ${formatHistoryTime(matchedSession.startedAt)} ~ ${endLabel}`;
  } else {
    const title = activeSession?.title || '当前面试场次';
    const qaCount = Number(activeSession?.qaCount) || 0;
    summaryEl.textContent = `当前场次：${title}（本轮已归档 ${qaCount} 题 · 共 ${historySessions.length} 个场次）`;
  }

  const lines = [];
  if (timingSummary) {
    lines.push(`平均阶段耗时：${timingSummary}`);
  } else if (liveTelemetry?.latest) {
    const latestStr = formatStageTimingSummary(liveTelemetry.latest, { includeVad: true });
    if (latestStr) lines.push(`最近一次：${latestStr}`);
  }
  if (counts) {
    const breakdown = formatObserverBreakdown(counts);
    const kbTag =
      counts.qaDirectHits || counts.ragHits
        ? ` · 题库直出 ${counts.qaDirectHits || 0} / RAG ${counts.ragHits || 0}`
        : '';
    lines.push(
      `本场统计：转写 ${counts.transcribed || 0} 次 · 拼接 ${counts.merged || 0} 次 · 作答 ${counts.answered || 0} 题${kbTag} · 丢弃 ${counts.discardsTotal || 0} / 过滤 ${counts.filteredTotal || 0}${breakdown}`,
    );
  }
  statsEl.textContent = lines.join(' ｜ ') || '开始语音或提问后将自动记录各阶段耗时与场次统计。';
}

async function loadHistory() {
  if (!els.historyList) return;
  try {
    const result = await window.api.listHistory(currentHistoryFilters());
    historyEntries = Array.isArray(result?.entries) ? result.entries : [];
    historySessions = Array.isArray(result?.sessions) ? result.sessions : [];
    renderHistorySessionsSelect(historySessions);
    renderHistoryObserver();
    const total = Number(result?.total) || 0;
    const matched = Number.isFinite(Number(result?.matched)) ? Number(result.matched) : total;
    if (selectedHistoryId && !historyEntries.some((entry) => entry.id === selectedHistoryId)) {
      selectedHistoryId = '';
      selectedHistoryEntry = null;
      els.historyDetail.hidden = true;
    }
    $('historyCount').textContent = !total
      ? '暂无记录'
      : matched === total
        ? `${total} 条记录`
        : `匹配 ${matched} / ${total} 条`;
    $('historyPath').textContent = result?.path || '';
    void loadRecordings();
    if (!historyEntries.length) {
      selectedHistoryId = '';
      selectedHistoryEntry = null;
      els.historyList.innerHTML = `<p class="empty">${total ? '没有符合筛选条件的历史记录' : '暂无历史记录'}</p>`;
      els.historyDetail.hidden = true;
      return;
    }
    els.historyList.innerHTML = historyEntries
      .map(
        (entry) => `
          <div class="history-item${entry.id === selectedHistoryId ? ' active' : ''}" data-history-id="${escapeHtml(entry.id)}" role="button" tabindex="0">
            <div class="history-item-top">
              <span class="history-item-time">${escapeHtml(formatHistoryTime(entry.at))} · ${escapeHtml(HISTORY_SOURCE_LABELS[entry.source] || entry.source || '未知')} · ${escapeHtml(HISTORY_STATUS_LABELS[entry.status] || entry.status || '')}${entry.timingSummary ? ` · ${escapeHtml(entry.timingSummary)}` : ''}</span>
              <span class="history-item-meta-right">
                <span class="history-item-badge">${escapeHtml(entry.templateLabel || entry.kind || '')}${entry.knowledgeMode === 'qa-direct' ? ' · 题库' : entry.knowledgeMode === 'local-recall' ? ' · 本地召回' : entry.knowledgeMode === 'profile-only' ? ' · 仅简历' : entry.ragSourceCount ? ` · RAG(${entry.ragSourceCount})` : ''}</span>
                <button class="history-star-btn${entry.starred ? ' starred' : ''}" data-star-id="${escapeHtml(entry.id)}" type="button" title="${entry.starred ? '取消收藏' : '收藏'}">${entry.starred ? '★' : '☆'}</button>
              </span>
            </div>
            <div class="history-item-question">${escapeHtml(entry.questionPreview || '（无问题）')}</div>
            <div class="history-item-preview">${escapeHtml(entry.answerPreview || '（未生成答案）')}</div>
          </div>
        `,
      )
      .join('');
    if (!selectedHistoryId) {
      els.historyDetail.hidden = true;
    }
  } catch (error) {
    historyEntries = [];
    historySessions = [];
    selectedHistoryId = '';
    selectedHistoryEntry = null;
    els.historyDetail.hidden = true;
    $('historyCount').textContent = '无法读取历史';
    $('historyPath').textContent = '';
    els.historyList.innerHTML = `<p class="empty">历史读取失败：${escapeHtml(error.message)}</p>`;
  }
}

async function showHistoryDetail(id) {
  selectedHistoryId = String(id);
  for (const item of els.historyList.querySelectorAll('.history-item')) {
    item.classList.toggle('active', item.dataset.historyId === selectedHistoryId);
  }
  try {
    const entry = await window.api.getHistory(selectedHistoryId);
    if (!entry) return;
    selectedHistoryEntry = entry;
    const source = HISTORY_SOURCE_LABELS[entry.source] || entry.source || '未知';
    const status = HISTORY_STATUS_LABELS[entry.status] || entry.status || '';
    const template = entry.templateLabel ? ` · ${entry.templateLabel}` : '';
    const star = entry.starred ? ' · ★ 已收藏' : '';
    const sessionTag = entry.sessionTitle ? ` · ${entry.sessionTitle}` : '';
    $('historyDetailMeta').textContent = `${formatHistoryTime(entry.at)} · ${source} · ${status}${template}${star}${sessionTag}`;
    const metricsEl = $('historyMetrics');
    if (metricsEl) {
      const summary = formatStageTimingSummary(entry.timing, { includeVad: true });
      if (summary) {
        metricsEl.textContent = `阶段耗时：${summary}`;
        metricsEl.hidden = false;
      } else {
        metricsEl.textContent = '';
        metricsEl.hidden = true;
      }
    }
    const citationsEl = $('historyCitations');
    if (citationsEl) {
      const parts = [];
      if (entry.knowledgeMode === 'qa-direct') {
        const pct = entry.qaMatch?.score ? `（匹配度 ${Math.round(entry.qaMatch.score * 100)}%）` : '';
        parts.push(`<strong>高频题库直出</strong>${pct}`);
      } else if (entry.knowledgeMode === 'local-recall') {
        parts.push(`<strong>${ANSWER_MODES['local-recall'].shortLabel}</strong>`);
      } else if (entry.knowledgeMode === 'profile-only') {
        parts.push(ANSWER_MODES['profile-llm'].shortLabel);
      } else if (entry.qaMatch) {
        parts.push(`题库参考（${Math.round(Number(entry.qaMatch.score || 0) * 100)}%）`);
      }
      if (Array.isArray(entry.ragSources) && entry.ragSources.length) {
        const refs = entry.ragSources
          .map((src, idx) => {
            const sec =
              src.chunkTitle && src.chunkTitle !== src.docTitle ? ` · ${src.chunkTitle}` : '';
            return `[${idx + 1}] 《${escapeHtml(src.docTitle || '文档')}》${escapeHtml(sec)}（${Number(src.score || 0).toFixed(2)}）`;
          })
          .join('<br>');
        parts.push(`<div>参考来源：<br>${refs}</div>`);
      }
      if (parts.length) {
        citationsEl.innerHTML = parts.join('');
        citationsEl.hidden = false;
      } else {
        citationsEl.innerHTML = '';
        citationsEl.hidden = true;
      }
    }
    const fileEl = $('historyFile');
    if (fileEl) {
      if (entry.filePath) {
        fileEl.textContent = `截图路径：${entry.filePath}`;
        fileEl.className = 'history-file';
        fileEl.hidden = false;
      } else if (entry.screenshotMissing) {
        fileEl.textContent = '原截图文件已被清理或删除';
        fileEl.className = 'history-file missing';
        fileEl.hidden = false;
      } else {
        fileEl.textContent = '';
        fileEl.hidden = true;
      }
    }
    $('historyQuestion').textContent = entry.question || '（无问题）';
    $('historyAnswer').textContent = entry.answer || entry.message || '（未生成答案）';
    els.historyDetail.hidden = false;
  } catch (error) {
    toast(`历史详情读取失败：${error.message}`);
  }
}

async function deleteSelectedHistoryItem() {
  if (!selectedHistoryId) return;
  const confirmed = await confirmDialog({
    title: '删除历史记录',
    message: '确定删除这条历史记录？此操作不可撤销。',
    confirmText: '删除',
    danger: true,
  });
  if (!confirmed) return;
  try {
    const deleted = await window.api.deleteHistory(selectedHistoryId);
    if (!deleted) {
      toast('未找到该历史记录');
      return;
    }
    selectedHistoryId = '';
    selectedHistoryEntry = null;
    els.historyDetail.hidden = true;
    await loadHistory();
    toast('已删除该条历史');
  } catch (error) {
    toast(`删除失败：${error.message}`);
  }
}

async function exportHistoryFromUi() {
  try {
    const res = await window.api.exportHistoryMarkdown({
      ...currentHistoryFilters(),
      saveToFile: true,
    });
    if (res?.cancelled) return;
    if (!res?.ok) {
      toast(res?.error || '没有可导出的记录');
      return;
    }
    toast(`已导出 ${res.count} 条记录为 Markdown`);
  } catch (error) {
    toast(`导出失败：${error.message}`);
  }
}

async function loadSelectedHistoryToMain() {
  if (!selectedHistoryId) return;
  try {
    const res = await window.api.loadHistoryContext(selectedHistoryId);
    if (!res?.ok || !res.entry) {
      toast(res?.error || '载入失败');
      return;
    }
    const { entry } = res;
    clearPartialTranscript();
    els.transcript.innerHTML = '';
    pendingTranscriptItem = null;
    const row = entry.question ? addRestoredTranscript(entry) : null;
    if (!row) els.transcript.innerHTML = '<p class="empty">已载入历史回答</p>';
    showRestoredAnswer(row, entry);
    closeHistory();
    els.question.focus();
    toast('已载入到主面板，可直接继续追问');
  } catch (error) {
    toast(`载入失败：${error.message}`);
  }
}

async function clearHistoryFromUi() {
  if (!historyEntries.length) {
    toast('暂无历史记录');
    return;
  }
  const confirmed = await confirmDialog({
    title: '清空问答历史',
    message:
      '确定清空所有问答历史？此操作不可撤销。\n已保存截图、日志和服务方副本不会随之删除。',
    confirmText: '清空',
    danger: true,
  });
  if (!confirmed) return;
  try {
    await window.api.clearHistory();
    selectedHistoryId = '';
    selectedHistoryEntry = null;
    historyEntries = [];
    await loadHistory();
    toast('历史记录已清空');
  } catch (error) {
    toast(`清空历史失败：${error.message}`);
  }
}

function bindAnswerMoreMenu() {
  const trigger = $('btnAnswerMore');
  const menu = $('answerMoreMenu');
  const items = () => Array.from(menu.querySelectorAll('[role="menuitem"]:not([hidden])'));

  menu.addEventListener('beforetoggle', (event) => {
    trigger.setAttribute('aria-expanded', String(event.newState === 'open'));
  });
  menu.addEventListener('toggle', (event) => {
    if (event.newState === 'open' && !menu.contains(document.activeElement)) items()[0]?.focus();
  });
  trigger.addEventListener('keydown', (event) => {
    if (!['Enter', ' ', 'ArrowDown', 'ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    if (event.repeat) return;
    if (!menu.matches(':popover-open')) menu.showPopover({ source: trigger });
    const options = items();
    (event.key === 'ArrowUp' ? options.at(-1) : options[0])?.focus();
  });
  menu.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      menu.hidePopover();
      trigger.focus();
      return;
    }
    const options = items();
    const index = options.indexOf(document.activeElement);
    const next = {
      ArrowDown: (index + 1) % options.length,
      ArrowUp: (index - 1 + options.length) % options.length,
      Home: 0,
      End: options.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    options[next]?.focus();
  });
  menu.addEventListener('focusout', (event) => {
    if (event.relatedTarget && event.relatedTarget !== trigger && !menu.contains(event.relatedTarget) && menu.matches(':popover-open')) {
      menu.hidePopover();
    }
  });
  menu.addEventListener('click', (event) => {
    if (!event.target.closest('[role="menuitem"]') || !menu.matches(':popover-open')) return;
    menu.hidePopover();
    trigger.focus();
  }, { capture: true });
}

function openHistory() {
  els.historyModal.hidden = false;
  void loadHistory();
}

function closeHistory() {
  els.historyModal.hidden = true;
}

async function clearRegionMemory() {
  if (!state?.config?.capture?.regions?.length) {
    toast('暂无选区记忆');
    return;
  }
  try {
    await window.api.clearCaptureRegions();
    const next = await window.api.getState();
    applyState(next);
    renderRegionMemoryHint(next?.config?.capture?.regions);
    toast('选区记忆已清除');
  } catch (error) {
    toast(`清除选区记忆失败：${error.message}`);
  }
}

function showServiceAlert(payload) {
  const isLlm = payload?.kind === 'llm';
  const service = isLlm ? 'LLM' : 'ASR';
  const message = payload?.message || '服务不可用';
  const hint = payload?.hint ? ` ${payload.hint}` : '';
  const serviceHint = $('serviceHint');
  if (serviceHint) serviceHint.textContent = `${message}${hint}`;
  // 服务异常不该只靠几秒的 toast：常驻错误条会一直留到恢复或被忽略，并给出「重试」
  showAlertBar({
    kind: payload?.kind || 'service',
    tone: 'error',
    message: `${service}：${message}${hint}`,
    retryLabel: isLlm ? '重试作答' : '重新开始收音',
    onRetry: isLlm ? retryLlmAnswer : retryAudioCapture,
  });
}

function renderTranscriptItemContent(
  p,
  text,
  elapsedMs,
  {
    filtered = false,
    filterReason = '',
    source = '',
    utteranceId = 0,
    merging = false,
    mergedCount = 1,
    history = false,
    historyAt = '',
    reask = false,
  } = {},
) {
  const classes = ['qitem'];
  if (p.getAttribute('aria-current') === 'true') classes.push('current');
  if (history) classes.push('history');
  if (source === 'microphone') classes.push('src-mic');
  else if (source === 'loopback') classes.push('src-loopback');
  if (filtered) classes.push('filtered');
  if (merging) classes.push('merging');
  p.className = classes.join(' ');
  p.dataset.text = text;
  if (source) p.dataset.source = source;
  else delete p.dataset.source;
  const id = Number(utteranceId) || 0;
  if (id) p.dataset.utteranceId = String(id);
  else delete p.dataset.utteranceId;

  if (merging) {
    p.title = '短句等待拼接中，可随时点击右侧“作答”立即提问';
  } else if (filtered) {
    const reason = {
      'not-a-question': '未检测到提问',
      'answer-in-progress': '已有答题正在进行',
      'non-interviewer-source': '来自非面试官通道',
      'interviewer-switched': '通道切换前采集的片段',
      'superseded-by-newer': '已有更新语音触发作答',
      'stale-cleared': '上下文清空前采集的片段',
      'duplicate-question': '30 秒内相似提问已自动去重',
      'auto-answer-off': '当前已关闭自动作答',
      '语气词或确认语': '纯语气词或确认语',
    }[filterReason];
    p.title = `${reason ? `${reason}，` : ''}未自动作答。可点击右侧“作答”补答`;
  } else {
    p.removeAttribute('title');
  }

  const sourceLabel = audioSourceLabel(source);
  const sourceTag = sourceLabel
    ? `<span class="meta src ${source === 'microphone' ? 'mic' : 'loopback'}">${sourceLabel}</span>`
    : '';
  const mergingTag = merging ? '<span class="meta merging">待拼接</span>' : '';
  const mergedTag =
    !merging && mergedCount > 1
      ? `<span class="meta merged">已拼接(${mergedCount})</span>`
      : '';
  const filteredText =
    {
      'non-interviewer-source': '非面试官',
      'interviewer-switched': '已切换',
      'duplicate-question': '重复跳过',
    }[filterReason] || '未作答';
  const filteredTag = filtered ? `<span class="meta filtered">${filteredText}</span>` : '';
  const historyTag = history
    ? `<span class="meta history">历史${historyAt ? ` · ${escapeHtml(formatHistoryTime(historyAt))}` : ''}</span>`
    : '';
  const reaskTag = reask ? '<span class="meta reask">重答</span>' : '';
  const elapsedTag = elapsedMs
    ? `<span class="meta">${(elapsedMs / 1000).toFixed(1)}s</span>`
    : '';
  const actions =
    '<span class="qitem-actions">' +
    '<button class="qitem-btn" data-action="ask" type="button" title="直接向 LLM 提问这句">作答</button>' +
    '<button class="qitem-btn append" data-action="append" type="button" title="拼接到下方输入框">+拼接</button>' +
    '</span>';
  const question = history
    ? `<button class="qitem-history-question" type="button" title="查看历史答案">${escapeHtml(text)}</button>`
    : escapeHtml(text);
  p.innerHTML = `${question}${historyTag}${reaskTag}${sourceTag}${mergingTag}${mergedTag}${filteredTag}${elapsedTag}${actions}`;
}

function addTranscript(text, elapsedMs, options = {}) {
  const empty = els.transcript.querySelector('.empty');
  if (empty) empty.remove();
  const p = document.createElement('p');
  renderTranscriptItemContent(p, text, elapsedMs, options);
  els.transcript.appendChild(p);
  const maxTranscriptItems = 250;
  const items = els.transcript.querySelectorAll('.qitem:not(.partial)');
  for (let index = 0; index < items.length - maxTranscriptItems; index += 1) {
    items[index].remove();
  }
  els.transcript.scrollTop = els.transcript.scrollHeight;
  return p;
}

function markCurrentTranscriptItem(item) {
  const current = els.transcript.querySelector('.qitem.current');
  if (current === item) return;
  current?.classList.remove('current');
  current?.removeAttribute('aria-current');
  item?.classList.add('current');
  item?.setAttribute('aria-current', 'true');
}

function findTranscriptItemByUtteranceId(utteranceId, source = '') {
  const targetId = Number(utteranceId) || 0;
  if (!targetId) return null;
  const normalizedSource = source || '';
  const items = els.transcript.querySelectorAll(`.qitem:not(.partial)[data-utterance-id="${targetId}"]`);
  for (const el of items) {
    if (!normalizedSource || (el.dataset.source || '') === normalizedSource) {
      return el;
    }
  }
  return null;
}

function updateTranscriptStatus({
  filtered = false,
  filterReason = '',
  merging = false,
  mergedCount = 1,
} = {}) {
  if (streaming || filterReason === 'answer-in-progress') return;
  if (merging) {
    setStatus(state?.audio?.active ? 'live' : '', '等待短句拼接…');
    return;
  }
  if (filtered) {
    const label =
      {
        'non-interviewer-source': '已忽略非面试官语音',
        'duplicate-question': '已跳过重复提问',
        'interviewer-switched': '已切换面试官通道',
      }[filterReason] || '已过滤非问题';
    setStatus(state?.audio?.active ? 'live' : '', label);
    return;
  }
  setStatus('busy', mergedCount > 1 ? '已拼接并转写' : '已转写');
}

function applyMergedTranscript(payload = {}) {
  const {
    text = '',
    elapsedMs = 0,
    filtered = false,
    filterReason = '',
    utteranceId = 0,
    latestUtteranceId = 0,
    utteranceIds = [],
    mergedCount = 1,
    source = '',
  } = payload;
  const primaryId = Number(utteranceId) || Number(utteranceIds[0]) || 0;
  const latestId = Math.max(primaryId, Number(latestUtteranceId) || 0);
  const sourceKey = source || 'default';
  if (latestId) {
    lastFinalUtteranceBySource.set(
      sourceKey,
      Math.max(lastFinalUtteranceBySource.get(sourceKey) || 0, latestId),
    );
  }
  const allIds = Array.isArray(utteranceIds) && utteranceIds.length ? utteranceIds : [primaryId];
  for (const id of allIds) {
    clearPartialTranscript(id, source);
    const numId = Number(id) || 0;
    if (numId && numId !== primaryId) {
      findTranscriptItemByUtteranceId(numId, source)?.remove();
    }
  }

  const target = findTranscriptItemByUtteranceId(primaryId, source);
  const renderOpts = {
    filtered,
    filterReason,
    source,
    utteranceId: primaryId,
    merging: false,
    mergedCount: Number(mergedCount) || 1,
  };
  if (target) {
    renderTranscriptItemContent(target, text, elapsedMs, renderOpts);
  } else {
    addTranscript(text, elapsedMs, renderOpts);
  }
  els.transcript.scrollTop = els.transcript.scrollHeight;
  updateTranscriptStatus({
    filtered,
    filterReason,
    merging: false,
    mergedCount: Number(mergedCount) || 1,
  });
}

function clearPartialTranscript(utteranceId = null, source = '') {
  if (utteranceId === null || !Number.isFinite(Number(utteranceId))) {
    if (source) {
      const entry = partialItemsBySource.get(source);
      if (entry) {
        entry.el.remove();
        partialItemsBySource.delete(source);
      }
      return;
    }
    for (const entry of partialItemsBySource.values()) entry.el.remove();
    partialItemsBySource.clear();
    return;
  }

  const targetId = Number(utteranceId);
  if (source) {
    const entry = partialItemsBySource.get(source);
    if (entry && entry.utteranceId === targetId) {
      entry.el.remove();
      partialItemsBySource.delete(source);
    }
    return;
  }

  for (const [key, entry] of partialItemsBySource.entries()) {
    if (entry.utteranceId === targetId) {
      entry.el.remove();
      partialItemsBySource.delete(key);
    }
  }
}

function showPartialTranscript({ text, elapsedMs = 0, utteranceId = 0, windowStartMs = 0, source = '' }) {
  const normalizedId = Number(utteranceId) || 0;
  const sourceKey = source || 'default';
  const lastFinalId = lastFinalUtteranceBySource.get(sourceKey) || 0;
  if (normalizedId && normalizedId <= lastFinalId) return;
  if (!text) return;

  let entry = partialItemsBySource.get(sourceKey);
  if (!entry || (normalizedId && normalizedId !== entry.utteranceId)) {
    if (entry) entry.el.remove();
    const empty = els.transcript.querySelector('.empty');
    if (empty) empty.remove();
    const el = document.createElement('p');
    const classes = ['qitem', 'partial'];
    if (source === 'microphone') classes.push('src-mic');
    else if (source === 'loopback') classes.push('src-loopback');
    el.className = classes.join(' ');
    if (source) el.dataset.source = source;
    els.transcript.appendChild(el);
    entry = { el, utteranceId: normalizedId };
    partialItemsBySource.set(sourceKey, entry);
  }

  const sourceLabel = audioSourceLabel(source);
  const sourceTag = sourceLabel
    ? `<span class="meta src ${source === 'microphone' ? 'mic' : 'loopback'}">${sourceLabel}</span>`
    : '';
  const elapsedTag = elapsedMs
    ? `<span class="meta">${(elapsedMs / 1000).toFixed(1)}s</span>`
    : '';
  const prefix = Number(windowStartMs) > 150 ? '… ' : '';
  entry.el.innerHTML = `${prefix}${escapeHtml(text)}${sourceTag}<span class="meta live">实时</span>${elapsedTag}`;
  els.transcript.scrollTop = els.transcript.scrollHeight;
  if (!streaming) setStatus('live', '实时转写');
}

function renderAudioDeviceOptions(preferred = '') {
  const select = $('audioDevice');
  const wanted = preferred || select.value || '';
  select.innerHTML = '<option value="">系统默认</option>';
  let matched = false;
  for (const device of audioInputDevices) {
    if (!device.deviceId || device.deviceId === 'default') continue;
    const option = document.createElement('option');
    option.value = device.deviceId;
    option.textContent = device.label;
    if (device.deviceId === wanted) {
      option.selected = true;
      matched = true;
    }
    select.appendChild(option);
  }
  if (wanted && !matched) {
    const option = document.createElement('option');
    option.value = wanted;
    option.textContent = '已保存设备（当前不可用）';
    option.selected = true;
    select.appendChild(option);
  }
}

async function loadAudioDevices(requestPermission = false) {
  const hint = $('audioDeviceHint');
  const previous = $('audioDevice').value || state?.config?.audio?.inputDeviceId || '';
  hint.textContent = requestPermission ? '正在请求麦克风访问…' : '正在枚举设备…';
  try {
    const result = await window.api.listAudioDevices({ requestPermission });
    audioInputDevices = Array.isArray(result?.inputs) ? result.inputs : [];
    renderAudioDeviceOptions(previous);
    hint.textContent = result?.permissionError
      ? `设备名称受限：${result.permissionError}`
      : `${audioInputDevices.length} 个麦克风；系统声音使用 Windows 默认播放设备`;
  } catch (error) {
    hint.textContent = `枚举失败：${error.message}`;
  }
}

function updateAudioDeviceHint() {
  if (!audioInputDevices.length) return;
  const source = $('audioSource').value;
  $('audioDeviceHint').textContent =
    source === 'loopback'
      ? `${audioInputDevices.length} 个麦克风；系统声音使用 Windows 默认播放设备`
      : `${audioInputDevices.length} 个麦克风；当前输入源会使用所选设备`;
}

async function sendQuestion() {
  const question = els.question.value.trim();
  if (!question) return;
  els.question.value = '';
  lastAskedQuestion = question;
  await window.api.ask(question);
  setMinimalInputOpen?.(false); // 极简里发完就把输入框收起来
}

function loadSelectedCandidateInputs() {
  const preset = (draftCandidate.presets || []).find(
    (item) => item.id === selectedCandidatePresetId,
  );
  const disabled = !preset;
  for (const id of [
    'candidatePresetName',
    'candidatePresetRole',
    'candidateResume',
    'candidateJd',
    'candidateAsrPrompt',
    'candidateUsePreset',
  ]) {
    if ($(id)) $(id).disabled = disabled;
  }
  if ($('btnGenHotwords')) $('btnGenHotwords').disabled = disabled || generatingHotwords;
  if (!preset) {
    $('candidatePresetName').value = '';
    $('candidatePresetRole').value = '';
    $('candidateResume').value = '';
    $('candidateJd').value = '';
    $('candidateAsrPrompt').value = '';
    $('candidateUsePreset').checked = false;
    return;
  }
  $('candidatePresetName').value = preset.name || '';
  $('candidatePresetRole').value = preset.role || '';
  $('candidateResume').value = preset.resume || '';
  $('candidateJd').value = preset.jobDescription || '';
  $('candidateAsrPrompt').value = preset.asrPrompt || '';
  $('candidateUsePreset').checked = draftCandidate.activePresetId === preset.id;
}

function renderCandidatePresetOptions() {
  const select = $('candidatePresetSelect');
  if (!select) return;
  const presets = draftCandidate.presets || [];
  select.innerHTML = '';
  if (!presets.length) {
    select.innerHTML = '<option value="">暂无预设，请点右侧新建</option>';
    selectedCandidatePresetId = '';
    return;
  }
  for (const preset of presets) {
    const option = document.createElement('option');
    option.value = preset.id;
    option.textContent =
      draftCandidate.activePresetId === preset.id ? `${preset.name}（当前启用）` : preset.name;
    select.appendChild(option);
  }
  if (!presets.some((item) => item.id === selectedCandidatePresetId)) {
    selectedCandidatePresetId = draftCandidate.activePresetId || presets[0].id;
  }
  select.value = selectedCandidatePresetId;
}

function syncDraftCandidateFromInputs() {
  const preset = (draftCandidate.presets || []).find(
    (item) => item.id === selectedCandidatePresetId,
  );
  if (!preset) return;
  preset.name = $('candidatePresetName').value.trim() || preset.name || '未命名预设';
  preset.role = $('candidatePresetRole').value.trim();
  preset.resume = $('candidateResume').value;
  preset.jobDescription = $('candidateJd').value;
  preset.asrPrompt = $('candidateAsrPrompt')?.value || '';
  if ($('candidateUsePreset').checked) {
    draftCandidate.activePresetId = preset.id;
  } else if (draftCandidate.activePresetId === preset.id) {
    draftCandidate.activePresetId = '';
  }
}

const HOTWORDS_HINT = '会把当前画像的简历 / JD 摘要发给你配置的 LLM；结果可以再改，保存设置后生效。';

/** LLM 返回的术语列表 → 最多 30 个、200 字、去重、用中文逗号连接 */
function normalizeHotwords(text) {
  const seen = new Set();
  const terms = [];
  const list = String(text || '').replace(/(^|[\r\n，,、;；])\s*\d+、\s*/g, '$1');
  for (const raw of list.split(/[\r\n，,、;；]+/)) {
    const term = raw
      .replace(/^\s*(?:[-*·•]\s*|[（(]?\d+[)）]\s*|\d+[.．]\s+)/, '')
      .replace(/[。.;；:：]+$/, '')
      .trim()
      .slice(0, 40);
    if (!term) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
    if (terms.length >= 30) break;
  }
  return terms.join('，').slice(0, 200);
}

async function generateHotwordsFromProfile() {
  if (generatingHotwords) return;
  syncDraftCandidateFromInputs();
  const preset = (draftCandidate.presets || []).find(
    (item) => item.id === selectedCandidatePresetId,
  );
  if (!preset) return;
  const source = [preset.resume || '', preset.jobDescription || ''].join('\n').trim();
  if (!source) {
    toast('先填写简历或 JD，再生成热词');
    return;
  }
  const button = $('btnGenHotwords');
  const hint = $('hotwordsHint');
  const { resume, jobDescription, asrPrompt } = preset;
  generatingHotwords = true;
  if (button) button.disabled = true;
  if (hint) hint.textContent = '正在让 LLM 提取术语…';
  try {
    const res = await window.api.llmComplete({
      system:
        '你是面试辅助工具的术语提取器。只输出专有名词、技术术语、项目名与英文缩写，用中文逗号分隔，不要解释、不要序号、不要换行，最多 30 个。',
      prompt: `从下面的简历与岗位要求里，提取面试中容易听错或需要准确识别的术语：\n\n${source.slice(0, 3000)}`,
    });
    if (els.settings.hidden) return;
    const selected = draftCandidate.presets.find((item) => item.id === selectedCandidatePresetId);
    if (
      selected !== preset ||
      $('candidateResume').value !== resume ||
      $('candidateJd').value !== jobDescription ||
      $('candidateAsrPrompt').value !== asrPrompt
    ) {
      toast('画像或输入已改变，请重新生成热词');
      return;
    }
    if (!res?.ok) throw new Error(res?.error || '生成失败');
    const terms = normalizeHotwords(res.text);
    if (!terms) throw new Error('没有提取到术语');
    $('candidateAsrPrompt').value = terms;
    markSettingsDirty();
    toast(`已填入 ${terms.split('，').length} 个热词，保存设置后生效`);
  } catch (error) {
    toast(`生成热词失败：${error.message}`);
  } finally {
    generatingHotwords = false;
    if (button) button.disabled = !draftCandidate.presets.some((item) => item.id === selectedCandidatePresetId);
    if (hint) hint.textContent = HOTWORDS_HINT;
  }
}

function populateSettingsForm(cfg) {
  if (!cfg) return;
  for (const key of Object.keys(pendingKeyClears)) pendingKeyClears[key] = false;
  $('llmBaseUrl').value = cfg.llm.baseUrl;
  $('llmApiKey').value = '';
  setKeyStatus('llm', cfg);
  $('llmModel').value = cfg.llm.model;
  renderAnswerModeSelect(cfg, true);
  $('llmAnswerTemplate').value = cfg.llm.answerTemplate || 'auto';
  $('llmAuto').checked = Boolean(cfg.llm.autoAnswer);
  $('llmOnlyQuestions').checked = cfg.llm.answerOnlyQuestions !== false;
  $('llmDedup').checked = cfg.llm.dedupEnabled !== false;
  $('llmPrompt').value = cfg.llm.systemPrompt;
  const kb = cfg.knowledge || {};
  const kbToggles = resolveKnowledgeToggles(kb);
  if ($('bankQaEnabled')) $('bankQaEnabled').checked = kbToggles.qaEnabled;
  if ($('bankRagEnabled')) $('bankRagEnabled').checked = kbToggles.ragEnabled;
  if ($('knowledgeQaDirect')) $('knowledgeQaDirect').checked = kb.qaDirectHit !== false;
  if ($('knowledgeQaSimilarity')) $('knowledgeQaSimilarity').value = String(kb.qaMinSimilarity ?? 0.72);
  document.dispatchEvent(new CustomEvent('bank:config', { detail: cfg }));
  if ($('knowledgeRagMode')) $('knowledgeRagMode').value = kb.ragMode || 'hybrid';
  if ($('knowledgeRagTopK')) $('knowledgeRagTopK').value = String(kb.ragTopK ?? 3);
  if ($('knowledgeRagMaxChars')) $('knowledgeRagMaxChars').value = String(kb.ragMaxChars ?? 1400);
  if ($('knowledgeEmbeddingTimeoutMs')) {
    $('knowledgeEmbeddingTimeoutMs').value = String(kb.embeddingTimeoutMs ?? 800);
  }
  if ($('knowledgeEmbeddingEnabled')) {
    $('knowledgeEmbeddingEnabled').checked = kb.embeddingEnabled !== false;
  }
  if ($('knowledgeEmbeddingBaseUrl')) {
    $('knowledgeEmbeddingBaseUrl').value = kb.embeddingBaseUrl ?? 'http://127.0.0.1:11434/v1';
  }
  if ($('knowledgeEmbeddingModel')) {
    $('knowledgeEmbeddingModel').value = kb.embeddingModel ?? 'bge-m3';
  }
  if ($('knowledgeEmbeddingApiKey')) $('knowledgeEmbeddingApiKey').value = '';
  if ($('knowledgeEmbeddingReuseLlmKey')) {
    $('knowledgeEmbeddingReuseLlmKey').checked = kb.embeddingReuseLlmKey === true;
  }
  setKeyStatus('embedding', cfg);
  draftCandidate = {
    activePresetId: String(cfg.candidate?.activePresetId || ''),
    presets: structuredClone(Array.isArray(cfg.candidate?.presets) ? cfg.candidate.presets : []),
  };
  // 老配置：把全局热词迁到当前启用的预设里，之后热词随预设走
  const legacyAsrPrompt = String(cfg.asr?.prompt || '');
  for (const preset of draftCandidate.presets) {
    if (typeof preset.asrPrompt !== 'string') {
      preset.asrPrompt = preset.id === draftCandidate.activePresetId ? legacyAsrPrompt : '';
    }
  }
  selectedCandidatePresetId =
    draftCandidate.activePresetId || draftCandidate.presets[0]?.id || '';
  renderCandidatePresetOptions();
  loadSelectedCandidateInputs();
  renderServiceProfileOptions(cfg);
  $('asrProtocol').value = cfg.asr.protocol || 'auto';
  $('asrUrl').value = cfg.asr.url;
  $('asrApiKey').value = '';
  setKeyStatus('asr', cfg);
  $('asrModel').value = cfg.asr.model;
  $('asrAppId').value = cfg.asr.appId || '';
  $('asrResourceId').value = cfg.asr.resourceId || '';
  $('asrLanguage').value = cfg.asr.language;
  $('asrMergeShort').checked = cfg.asr.mergeShortSegments !== false;
  $('asrHallucinationFilter').checked = cfg.asr.hallucinationFilter !== false;
  $('asrAutoStartLocal').checked = cfg.asr.autoStartLocal !== false;
  $('asrAutoStopLocal').checked = cfg.asr.autoStopLocal !== false;
  $('audioSource').value = cfg.audio.source || 'loopback';
  $('audioInterviewerSource').value = cfg.audio.interviewerSource || 'loopback';
  $('audioCaptureMode').value = cfg.audio.captureMode === 'single-manual' ? 'single-manual' : 'channel';
  $('audioTriggerMode').value = cfg.audio.triggerMode === 'hold' ? 'hold' : 'toggle';
  $('audioAnswerCooldown').value = String(cfg.audio.answerCooldownMs ?? 3000);
  $('audioManualAutoExit').value = String(cfg.audio.manualAutoExitMs ?? 0);
  updateAudioManualUi();
  renderAudioDeviceOptions(cfg.audio.inputDeviceId || '');
  $('audioPartial').checked = cfg.audio.partialTranscription !== false;
  $('audioPartialInterval').value = String(cfg.audio.partialIntervalMs || 900);
  $('audioEcho').checked = cfg.audio.echoCancellation !== false;
  $('vadThreshold').value = cfg.audio.vadThreshold;
  $('visionMode').value = cfg.vision.mode || 'ocr';
  $('visionBaseUrl').value = cfg.vision.baseUrl || '';
  $('visionApiKey').value = '';
  setKeyStatus('vision', cfg);
  $('visionReuseLlmKey').checked = cfg.vision.reuseLlmKey === true;
  $('visionModel').value = cfg.vision.model || '';
  $('visionLanguage').value = cfg.vision.language || 'zh-Hans-CN';
  $('visionQuestionGate').checked = cfg.vision.questionGate !== false;
  els.captureScope.value = cfg.capture?.scope || 'region';
  els.captureDisplay.value = cfg.capture?.display || 'cursor';
  $('captureSaveScreenshots').checked = cfg.capture?.saveScreenshots !== false;
  $('captureRememberRegion').checked = cfg.capture?.rememberRegion !== false;
  renderRegionMemoryHint(cfg.capture?.regions);
  $('historyEnabled').checked = cfg.history?.enabled !== false;
  if ($('recordingAutoPrune')) $('recordingAutoPrune').checked = cfg.recording?.autoPrune === true;
  $('recordingKeepSessions').value = String(cfg.recording?.keepSessions ?? 5);
  $('recordingRetentionDays').value = String(cfg.recording?.retentionDays ?? 30);
  syncRecordingPruneOptions();
  void refreshRecordingHint();
  $('networkLocalOnly').checked = cfg.network?.localOnly === true;
  $('storageScreenshotDays').value = String(cfg.storage?.screenshotRetentionDays ?? 14);
  $('storageMaxScreenshots').value = String(cfg.storage?.maxScreenshots ?? 200);
  $('storageLogDays').value = String(cfg.storage?.logRetentionDays ?? 14);
  renderNetworkHint(cfg);
  els.opacityRange.value = String(cfg.window.opacity);
  els.opacityValue.textContent = Number(cfg.window.opacity).toFixed(2);
  const fontSize = Math.min(22, Math.max(12, Number(cfg.window.answerFontSize) || 14));
  if (els.fontSizeRange) els.fontSizeRange.value = String(fontSize);
  if (els.themeSelect) els.themeSelect.value = normalizeTheme(cfg.window?.theme);
  if (els.fontSizeValue) els.fontSizeValue.textContent = `${fontSize}px`;
  for (const input of shortcutInputs()) {
    input.value = cfg.shortcuts?.[input.dataset.shortcutKey] || '';
  }
  updateCaptureUi();
  updateAsrProtocolUi();
  syncModelLists();
  renderKnowledgePositionOptions();
}

const KNOWLEDGE_CATEGORY_LABELS = {
  resume: '简历/项目',
  notes: '面经/八股',
  jd: '岗位JD',
  other: '其他资料',
};
let knowledgeSearchTimer = null;
const qaSelection = new Set(); // 题库页批量操作：选中的题目 id

function renderKnowledgePositionOptions() {
  const presets = Array.isArray(draftCandidate?.presets) && draftCandidate.presets.length
    ? draftCandidate.presets
    : Array.isArray(state?.config?.candidate?.presets)
      ? state.config.candidate.presets
      : [];
  for (const id of ['qaPositionSelect', 'qaImportPositionSelect', 'ragDocPositionSelect']) {
    const select = $(id);
    if (!select) continue;
    const prev = select.value;
    select.innerHTML = '<option value="">全部岗位通用</option>';
    for (const preset of presets) {
      const option = document.createElement('option');
      option.value = preset.id;
      option.textContent = preset.name || preset.id;
      select.appendChild(option);
    }
    select.value = presets.some((p) => p.id === prev) ? prev : '';
  }
}

let knowledgeSnapshot = null;

// 题库页操作面板：默认只显示按钮，点开才出现具体设置；同一时间只开一个
const qaPanels = { import: false, add: false };
const QA_PANEL_IDS = { import: 'qaPanelImport', add: 'qaPanelAdd' };
const QA_PANEL_TOGGLES = { import: 'btnQaToggleImport', add: 'btnQaToggleAdd' };

// 离线文档的导入面板：默认折叠，点「导入文档」才展开
const ragPanels = { import: false };
const RAG_PANEL_IDS = { import: 'ragPanelImport' };
const RAG_PANEL_TOGGLES = { import: 'btnRagToggleImport' };

function syncPanels(panels, ids, toggles) {
  for (const [key, id] of Object.entries(ids)) {
    const el = $(id);
    if (!el) continue;
    const open = Boolean(panels[key]);
    el.hidden = !open;
    $(toggles[key])?.setAttribute('aria-expanded', open ? 'true' : 'false');
  }
}

function setPanel(panels, ids, toggles, key, open, focusId) {
  if (!(key in panels)) return;
  for (const other of Object.keys(panels)) panels[other] = other === key ? Boolean(open) : false;
  syncPanels(panels, ids, toggles);
  if (panels[key] && focusId) $(focusId)?.focus();
}

const syncQaPanels = () => syncPanels(qaPanels, QA_PANEL_IDS, QA_PANEL_TOGGLES);
const syncRagPanels = () => syncPanels(ragPanels, RAG_PANEL_IDS, RAG_PANEL_TOGGLES);
const setQaPanel = (key, open) =>
  setPanel(qaPanels, QA_PANEL_IDS, QA_PANEL_TOGGLES, key, open, key === 'add' ? 'qaQuestionInput' : '');
const setRagPanel = (key, open) =>
  setPanel(ragPanels, RAG_PANEL_IDS, RAG_PANEL_TOGGLES, key, open, key === 'import' ? 'ragDocTitleInput' : '');

// 文档行的行内状态：预览展开 / 预设编辑；题库行展开状态
let ragPreviewId = '';
let ragPreviewText = '';
let ragMetaEditId = '';
let qaExpandedId = '';
let latestQaItems = [];

function knowledgePositionPresets() {
  return Array.isArray(draftCandidate?.presets) && draftCandidate.presets.length
    ? draftCandidate.presets
    : Array.isArray(state?.config?.candidate?.presets)
      ? state.config.candidate.presets
      : [];
}

function positionOptionsHtml(selectedId = '') {
  const options = ['<option value="">全部岗位通用</option>'];
  for (const preset of knowledgePositionPresets()) {
    const selected = preset.id === selectedId ? ' selected' : '';
    options.push(
      `<option value="${escapeHtml(preset.id)}"${selected}>${escapeHtml(preset.name || preset.id)}</option>`,
    );
  }
  return options.join('');
}

function categoryOptionsHtml(selectedId = '') {
  return Object.entries(KNOWLEDGE_CATEGORY_LABELS)
    .map(
      ([id, label]) =>
        `<option value="${escapeHtml(id)}"${id === selectedId ? ' selected' : ''}>${escapeHtml(label)}</option>`,
    )
    .join('');
}

function syncQaBatchBar() {
  const count = qaSelection.size;
  const countEl = $('qaBatchCount');
  if (countEl) {
    countEl.textContent = count ? `已选 ${count} 题` : '';
    countEl.hidden = !count;
  }
  for (const id of ['btnDeleteSelectedQa', 'btnClearQaSelection']) {
    const button = $(id);
    if (button) button.hidden = button.disabled = !count;
  }
  const all = $('qaSelectAll');
  const boxes = Array.from($('qaItemList')?.querySelectorAll('input[data-qa-select]') || []);
  if (all) {
    all.disabled = !boxes.length;
    all.checked = boxes.length > 0 && boxes.every((box) => box.checked);
    all.indeterminate = count > 0 && !all.checked;
  }
}

function renderKnowledgeSnapshot(snapshot) {
  knowledgeSnapshot = snapshot;
  document.dispatchEvent(new CustomEvent('bank:knowledge', { detail: snapshot }));
  syncQaPanels();
  syncRagPanels();
  const stats = snapshot?.stats || { qaCount: 0, docCount: 0, chunkCount: 0, embeddedCount: 0 };
  const hintEl = $('knowledgeStatsHint');
  if (hintEl) {
    const model = stats.embeddingModel || $('knowledgeEmbeddingModel')?.value?.trim() || 'bge-m3';
    const vecPart =
      stats.chunkCount > 0
        ? ` · 已向量化 ${stats.embeddedCount || 0}/${stats.chunkCount} 块（模型 ${model}）`
        : '';
    hintEl.textContent =
      `已收录 ${stats.qaCount} 道高频题 · ${stats.docCount} 份文档（共 ${stats.chunkCount} 个检索分块${vecPart}）。` +
      '支持 DOCX/MD/TXT/JSON；题库命中秒回，Hybrid RAG 兼顾关键词与语义同义检索。';
  }
  const presets = Array.isArray(state?.config?.candidate?.presets)
    ? state.config.candidate.presets
    : [];
  const posName = (posId) => {
    if (!posId) return '全部岗位';
    return presets.find((p) => p.id === posId)?.name || posId;
  };

  const qaList = $('qaItemList');
  if (qaList) {
    const qaItems = Array.isArray(snapshot?.qaItems) ? snapshot.qaItems : [];
    latestQaItems = qaItems;
    if (!qaItems.length) {
      qaList.innerHTML = '<p class="empty">题库还没有题目：点「导入题库」或「添加题目」</p>';
    } else {
      const visibleItems = [...qaItems].reverse().slice(0, 200);
      const visibleIds = new Set(visibleItems.map((item) => String(item.id)));
      for (const id of [...qaSelection]) {
        if (!visibleIds.has(id)) qaSelection.delete(id);
      }
      qaList.innerHTML = visibleItems
        .map((item) => {
          const itemId = String(item.id);
          const previewAns = String(item.answer || '').replace(/\s+/g, ' ').trim();
          const clippedAns =
            previewAns.length > 96 ? `${previewAns.slice(0, 96)}…` : previewAns;
          const selected = qaSelection.has(itemId);
          const expanded = qaExpandedId === itemId;
          return `
            <div class="knowledge-row${selected ? ' is-selected' : ''}${expanded ? ' is-expanded' : ''}" data-qa-row-id="${escapeHtml(itemId)}">
              <label class="qa-row-check"><input type="checkbox" data-qa-select="${escapeHtml(itemId)}"${selected ? ' checked' : ''} aria-label="选择这道题" /></label>
              <div class="knowledge-row-main qa-row-toggle" role="button" tabindex="0" aria-expanded="${expanded}" data-toggle-qa-id="${escapeHtml(itemId)}" title="点击展开或收起完整答案">
                <div class="knowledge-row-title">${escapeHtml(item.question)}</div>
                <div class="knowledge-row-meta">${escapeHtml(posName(item.positionId))} · ${escapeHtml(item.sourceName || '题库')}${expanded ? '' : ` · ${escapeHtml(clippedAns)}`}</div>
                ${expanded ? `<div class="qa-answer-full">${answerHtml(item.answer || '')}</div>` : ''}
              </div>
              <div class="knowledge-row-actions">
                <button class="link" type="button" data-edit-qa-id="${escapeHtml(itemId)}">编辑</button>
                <button class="link row-delete" type="button" data-del-qa-id="${escapeHtml(itemId)}">删除</button>
              </div>
            </div>
          `;
        })
        .join('');
    }
    syncQaBatchBar();
  }

  const docList = $('ragDocList');
  if (docList) {
    const ragDocs = Array.isArray(snapshot?.ragDocs) ? snapshot.ragDocs : [];
    if (!ragDocs.length) {
      docList.innerHTML = '<p class="empty">暂无离线文档：点「导入文档」粘贴内容或导入 MD / TXT / JSON / DOCX</p>';
    } else {
      docList.innerHTML = [...ragDocs]
        .reverse()
        .map((doc) => {
          const catLabel = KNOWLEDGE_CATEGORY_LABELS[doc.category] || '资料';
          const id = escapeHtml(doc.id);
          const previewOpen = ragPreviewId === doc.id;
          const editing = ragMetaEditId === doc.id;
          const hasSource = Boolean(doc.sourcePath);
          const editor = editing
            ? `
                <div class="rag-meta-editor">
                  <select data-rag-meta-category title="文档分类">${categoryOptionsHtml(doc.category)}</select>
                  <select data-rag-meta-position title="绑定岗位预设">${positionOptionsHtml(doc.positionId || '')}</select>
                  <button class="pill small-pill" type="button" data-rag-act="meta-save" data-rag-id="${id}">保存</button>
                  <button class="link" type="button" data-rag-act="meta-cancel" data-rag-id="${id}">取消</button>
                </div>
              `
            : '';
          const preview = previewOpen
            ? `<pre class="rag-preview">${escapeHtml(ragPreviewText)}</pre>`
            : '';
          const openAttr = hasSource
            ? ''
            : ' disabled title="这份文档是粘贴导入的，没有原文件可打开"';
          return `
            <div class="knowledge-row knowledge-row-doc">
              <div class="knowledge-row-main">
                <div class="knowledge-row-title">《${escapeHtml(doc.title)}》</div>
                <div class="knowledge-row-meta">${escapeHtml(catLabel)} · ${escapeHtml(posName(doc.positionId))} · ${doc.chunkCount || 0} 块 · ${doc.charCount || 0} 字${hasSource ? ' · 有原文件' : ''}</div>
                ${editor}
                ${preview}
              </div>
              <div class="knowledge-row-actions">
                <button class="link" type="button" data-rag-act="preview" data-rag-id="${id}" aria-expanded="${previewOpen ? 'true' : 'false'}">${previewOpen ? '收起预览' : '预览'}</button>
                <button class="link" type="button" data-rag-act="open" data-rag-id="${id}"${openAttr}>打开原文件</button>
                <button class="link" type="button" data-rag-act="meta" data-rag-id="${id}">更改预设</button>
                <button class="link" type="button" data-rag-act="replace" data-rag-id="${id}">更新</button>
                <button class="link row-delete" type="button" data-del-rag-id="${id}">删除</button>
              </div>
            </div>
          `;
        })
        .join('');
    }
  }
}

async function loadKnowledgePanel() {
  renderKnowledgePositionOptions();
  try {
    const query = $('qaSearchInput')?.value?.trim() || '';
    const snapshot = await window.api.getKnowledge({ query });
    renderKnowledgeSnapshot(snapshot);
  } catch (error) {
    toast(`读取知识库失败：${error.message}`);
  }
}

async function openSettings() {
  const cfg = state?.config;
  if (!cfg) return;
  clearSettingsError();
  settingsDirty = false;
  populateSettingsForm(cfg);
  syncMinimalSettings?.();
  activateSettingsTab('models');
  els.settings.hidden = false;
  renderServiceStatus(state?.services || {});
  void checkServices(false);
  void loadStorageStats();
  void loadKnowledgePanel();
  await loadAudioDevices(false);
}

async function closeSettings({ force = false } = {}) {
  if (!force && settingsDirty && !els.settings.hidden) {
    const confirmed = await confirmDialog({
      title: '放弃未保存的修改？',
      message: '设置中有未保存的修改，确定放弃并关闭吗？',
      confirmText: '放弃修改',
      cancelText: '继续编辑',
      danger: true,
    });
    if (!confirmed) return;
  }
  settingsDirty = false;
  els.settings.hidden = true;
}

// 题库页：单个知识库开关 / 策略项即时保存（只写 knowledge 的指定键，不经过设置页的整页保存）
async function saveKnowledgeKeys(patch) {
  try {
    const saved = await window.api.saveConfig({ knowledge: patch });
    if (saved?.config) populateSettingsForm(saved.config);
    return { ok: true };
  } catch (error) {
    return { ok: false, error: error?.message || String(error) };
  }
}

async function saveSettingsFromUi({ closeAfter = true } = {}) {
  clearSettingsError();
  syncDraftCandidateFromInputs();
  const shortcuts = {};
  for (const input of shortcutInputs()) {
    shortcuts[input.dataset.shortcutKey] = normalizeAccelerator(input.value);
  }
  const shortcutErrors = validateShortcutMap(shortcuts);
  const errorEntries = Object.entries(shortcutErrors);
  if (errorEntries.length) {
    for (const key of Object.keys(shortcutErrors)) {
      const input = document.querySelector(`.shortcut-input[data-shortcut-key="${key}"]`);
      input?.classList.add('invalid');
    }
    const [key, message] = errorEntries[0];
    showSettingsError(`${SHORTCUT_LABELS[key] || key}：${message}`);
    return false;
  }

  const origin = (value, { mapWsToHttp = false } = {}) => {
    try {
      const parsed = new URL(String(value || '').trim());
      if (mapWsToHttp) {
        if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
        else if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
      }
      return parsed.origin;
    } catch {
      return String(value || '').trim();
    }
  };
  const llmKey = $('llmApiKey').value.trim();
  const asrKey = $('asrApiKey').value.trim();
  const visionKey = $('visionApiKey').value.trim();
  const embeddingKey = $('knowledgeEmbeddingApiKey')?.value?.trim() || '';
  const destinationChanges = [];
  if (state?.config) {
    const pairs = [
      [
        'LLM',
        state.config.llm?.baseUrl,
        $('llmBaseUrl').value,
        Boolean(state.config.llm?.hasApiKey) && !llmKey && !pendingKeyClears.llm,
        false,
      ],
      [
        'ASR',
        state.config.asr?.url,
        $('asrUrl').value,
        Boolean(state.config.asr?.hasApiKey) && !asrKey && !pendingKeyClears.asr,
        true,
      ],
      [
        '视觉服务',
        state.config.vision?.baseUrl || state.config.llm?.baseUrl,
        $('visionBaseUrl').value.trim() || $('llmBaseUrl').value,
        Boolean(state.config.vision?.hasApiKey) && !visionKey && !pendingKeyClears.vision,
        false,
      ],
      [
        '向量服务',
        state.config.knowledge?.embeddingBaseUrl,
        $('knowledgeEmbeddingBaseUrl')?.value?.trim() || '',
        Boolean(state.config.knowledge?.hasEmbeddingApiKey) &&
          !embeddingKey &&
          !pendingKeyClears.embedding,
        false,
      ],
    ];
    for (const [label, oldValue, nextValue, hasRetainedKey, mapWsToHttp] of pairs) {
      if (
        hasRetainedKey &&
        origin(oldValue, { mapWsToHttp }) !== origin(nextValue, { mapWsToHttp })
      ) {
        destinationChanges.push(
          `${label} ${origin(oldValue, { mapWsToHttp })} → ${origin(nextValue, { mapWsToHttp })}`,
        );
      }
    }
  }
  if (destinationChanges.length) {
    const confirmed = await confirmDialog({
      title: '服务目的地已改变',
      message: `已保存的对应 API Key 不会自动复用：\n${destinationChanges.join('\n')}\n\n继续保存？`,
      confirmText: '继续保存',
    });
    if (!confirmed) return false;
  }

  const llmPatch = {
    baseUrl: $('llmBaseUrl').value.trim(),
    model: $('llmModel').value.trim(),
    ...(!WORKSPACE_MODE && { answerMode: normalizeAnswerMode($('llmAnswerMode').value) }),
    answerTemplate: $('llmAnswerTemplate').value,
    autoAnswer: $('llmAuto').checked,
    answerOnlyQuestions: $('llmOnlyQuestions').checked,
    dedupEnabled: $('llmDedup').checked,
    systemPrompt: $('llmPrompt').value,
  };
  const asrPatch = {
    protocol: $('asrProtocol').value,
    url: $('asrUrl').value.trim(),
    model: $('asrModel').value.trim(),
    appId: $('asrAppId').value.trim(),
    resourceId: $('asrResourceId').value.trim(),
    language: $('asrLanguage').value.trim(),
    mergeShortSegments: $('asrMergeShort').checked,
    hallucinationFilter: $('asrHallucinationFilter').checked,
    autoStartLocal: $('asrAutoStartLocal').checked,
    autoStopLocal: $('asrAutoStopLocal').checked,
  };
  const visionPatch = {
    mode: $('visionMode').value,
    baseUrl: $('visionBaseUrl').value.trim(),
    model: $('visionModel').value.trim(),
    language: $('visionLanguage').value.trim() || 'zh-Hans-CN',
    questionGate: $('visionQuestionGate').checked,
    reuseLlmKey: $('visionReuseLlmKey').checked,
  };
  if (llmKey) {
    llmPatch.apiKey = llmKey;
    llmPatch.apiKeyAction = 'replace';
  } else if (pendingKeyClears.llm) {
    llmPatch.apiKey = '';
    llmPatch.apiKeyAction = 'clear';
  }
  if (asrKey) {
    asrPatch.apiKey = asrKey;
    asrPatch.apiKeyAction = 'replace';
  } else if (pendingKeyClears.asr) {
    asrPatch.apiKey = '';
    asrPatch.apiKeyAction = 'clear';
  }
  if (visionKey) {
    visionPatch.apiKey = visionKey;
    visionPatch.apiKeyAction = 'replace';
  } else if (pendingKeyClears.vision) {
    visionPatch.apiKey = '';
    visionPatch.apiKeyAction = 'clear';
  }
  const nextAudio = {
    source: $('audioSource').value,
    interviewerSource: $('audioInterviewerSource').value,
    captureMode: $('audioCaptureMode')?.value === 'single-manual' ? 'single-manual' : 'channel',
    triggerMode: $('audioTriggerMode')?.value === 'hold' ? 'hold' : 'toggle',
    answerCooldownMs: Math.min(
      60000,
      Math.max(0, Math.round(Number($('audioAnswerCooldown')?.value) || 0)),
    ),
    manualAutoCloseOnAnswer: true,
    manualAutoExitMs: Math.min(
      600000,
      Math.max(0, Math.round(Number($('audioManualAutoExit')?.value) || 0)),
    ),
    inputDeviceId: $('audioDevice').value,
    echoCancellation: $('audioEcho').checked,
    partialTranscription: $('audioPartial').checked,
    partialIntervalMs: Math.min(
      3000,
      Math.max(400, Number($('audioPartialInterval').value) || 900),
    ),
    vadThreshold: Math.min(
      0.2,
      Math.max(0.001, Number($('vadThreshold').value) || 0.012),
    ),
  };
  const knowledgePatch = {
    qaEnabled: $('bankQaEnabled')
      ? $('bankQaEnabled').checked
      : resolveKnowledgeToggles(state?.config?.knowledge).qaEnabled,
    ragEnabled: $('bankRagEnabled')
      ? $('bankRagEnabled').checked
      : resolveKnowledgeToggles(state?.config?.knowledge).ragEnabled,
    qaDirectHit: $('knowledgeQaDirect') ? $('knowledgeQaDirect').checked : true,
    qaMinSimilarity: Math.min(
      1,
      Math.max(0.4, Number($('knowledgeQaSimilarity')?.value) || 0.72),
    ),
    ragMode: $('knowledgeRagMode')?.value === 'lexical' ? 'lexical' : 'hybrid',
    ragTopK: Math.min(8, Math.max(1, Math.round(Number($('knowledgeRagTopK')?.value) || 3))),
    ragMaxChars: Math.min(
      4000,
      Math.max(300, Math.round(Number($('knowledgeRagMaxChars')?.value) || 1400)),
    ),
    embeddingEnabled: $('knowledgeEmbeddingEnabled')
      ? $('knowledgeEmbeddingEnabled').checked
      : true,
    embeddingBaseUrl: $('knowledgeEmbeddingBaseUrl')?.value?.trim() || '',
    embeddingModel: $('knowledgeEmbeddingModel')?.value?.trim() || 'bge-m3',
    embeddingReuseLlmKey: $('knowledgeEmbeddingReuseLlmKey')?.checked === true,
    embeddingTimeoutMs: Math.min(
      10000,
      Math.max(150, Math.round(Number($('knowledgeEmbeddingTimeoutMs')?.value) || 800)),
    ),
  };
  if (embeddingKey) {
    knowledgePatch.embeddingApiKey = embeddingKey;
    knowledgePatch.embeddingApiKeyAction = 'replace';
  } else if (pendingKeyClears.embedding) {
    knowledgePatch.embeddingApiKey = '';
    knowledgePatch.embeddingApiKeyAction = 'clear';
  }
  const patch = {
    llm: llmPatch,
    knowledge: knowledgePatch,
    candidate: draftCandidate,
    asr: asrPatch,
    audio: nextAudio,
    vision: visionPatch,
    capture: {
      scope: els.captureScope.value,
      display: els.captureDisplay.value,
      saveScreenshots: $('captureSaveScreenshots').checked,
      uploadAnswerScreenshots: false,
      rememberRegion: $('captureRememberRegion').checked,
    },
    upload: {
      mode: 'local',
      url: '',
      method: 'PUT',
    },
    history: {
      enabled: $('historyEnabled').checked,
    },
    recording: {
        autoPrune: $('recordingAutoPrune')?.checked === true,
      keepSessions: Math.max(1, Math.min(50, Number($('recordingKeepSessions').value) || 5)),
      retentionDays: Math.max(0, Math.min(3650, Number($('recordingRetentionDays').value) || 0)),
    },
    network: {
      localOnly: $('networkLocalOnly').checked,
    },
    storage: {
      screenshotRetentionDays: Math.max(0, Number($('storageScreenshotDays').value) || 0),
      maxScreenshots: Math.max(1, Number($('storageMaxScreenshots').value) || 200),
      logRetentionDays: Math.max(0, Number($('storageLogDays').value) || 0),
    },
    window: {
      opacity: Number(els.opacityRange.value),
      answerFontSize: Math.min(22, Math.max(12, Number(els.fontSizeRange?.value) || 14)),
      theme: normalizeTheme(els.themeSelect?.value),
    },
    shortcuts,
  };
  try {
    const saved = await window.api.saveConfig(patch);
    for (const key of Object.keys(pendingKeyClears)) pendingKeyClears[key] = false;
    $('llmApiKey').value = '';
    $('asrApiKey').value = '';
    $('visionApiKey').value = '';
    if ($('knowledgeEmbeddingApiKey')) $('knowledgeEmbeddingApiKey').value = '';
    if (saved?.config) {
      setKeyStatus('llm', saved.config);
      setKeyStatus('asr', saved.config);
      setKeyStatus('vision', saved.config);
      setKeyStatus('embedding', saved.config);
      renderNetworkHint(saved.config);
      void refreshRecordingHint();
      renderServiceProfileOptions(saved.config);
      renderCandidatePresetOptions();
      updateAsrProtocolUi(saved.config);
    }
    const failed = saved?.shortcuts?.failed || [];
    if (failed.length) {
      const details = failed.map((item) => {
        const label = SHORTCUT_LABELS[item.key] || item.key;
        const reason =
          item.reason === 'occupied'
            ? '已被其他程序占用'
            : item.message || item.reason || '注册失败';
        return `${label}（${item.accelerator}）：${reason}`;
      });
      showSettingsError(`设置已保存，但这些快捷键未生效：${details.join('；')}`);
      toast('快捷键未全部生效，请检查设置');
      return false;
    }
    if (closeAfter) {
      closeSettings({ force: true });
      toast('设置已保存');
    }
    return true;
  } catch (error) {
    showSettingsError(`保存失败：${error.message}`);
    return false;
  }
}

async function saveSettings() {
  if (WORKSPACE_MODE) {
    // 工作台里「设置」是一整个页面，保存后保持打开
    const saved = await saveSettingsFromUi({ closeAfter: false });
    if (saved) toast('设置已保存');
    return saved;
  }
  return saveSettingsFromUi({ closeAfter: true });
}

function openVisionModal() {
  if (!visionContext) return;
  const labels = visionContext.mode === 'vision' ? '视觉模型直读' : '本地 OCR';
  const elapsed = visionContext.ocrElapsedMs
    ? ` · ${(visionContext.ocrElapsedMs / 1000).toFixed(2)}s`
    : '';
  const language = visionContext.ocrLanguage ? ` · ${visionContext.ocrLanguage}` : '';
  $('visionPreview').src = visionContext.previewDataUrl || '';
  $('visionMeta').textContent =
    `${labels} · ${visionContext.width}×${visionContext.height}${elapsed}${language}`;
  $('visionPath').textContent = visionContext.filePath || '';
  $('visionText').value = visionContext.ocrText || '';
  els.visionModal.hidden = false;
}

function closeVisionModal() {
  els.visionModal.hidden = true;
}

function markKeyForClear(service) {
  markSettingsDirty();
  pendingKeyClears[service] = true;
  $(`${service}ApiKey`).value = '';
  const status = $(`${service}KeyStatus`);
  if (status) status.textContent = '保存后清除';
  if (service === 'asr') updateAsrProtocolUi();
}

function bind() {
  const answerModeOptions = ANSWER_MODE_IDS.map((id) => `<option value="${id}">${escapeHtml(answerModeOptionLabel(id))}</option>`).join('');
  for (const select of [els.answerModeSelect, $('llmAnswerMode'), $('ovAnswerMode')]) {
    if (select) select.innerHTML = answerModeOptions;
  }
  $('llmAnswerMode').addEventListener('change', (event) => {
    $('llmAnswerModeHelp').textContent = ANSWER_MODES[normalizeAnswerMode(event.target.value)].description;
  });
  $('btnPin').onclick = () => window.api.setFlags({ alwaysOnTop: !state.window.alwaysOnTop });
  $('btnShield').onclick = () =>
    window.api.setFlags({ contentProtection: !state.window.contentProtection });
  $('btnThrough').onclick = () =>
    window.api.setFlags({ clickThrough: !state.window.clickThrough });
  $('btnHide').onclick = () => window.api.hideWindow();
  // 右上角不再放「打开工作台」「设置」：设置统一在工作台里改，悬浮窗只留「关闭悬浮窗」
  const btnCloseOverlay = $('btnCloseOverlay');
  if (btnCloseOverlay) {
    btnCloseOverlay.onclick = async () => {
      // 关闭悬浮窗并回到工作台；只想临时藏起来用左边的「隐藏」
      await window.api.hideWindow();
      if (state?.session?.ephemeral) {
        // 临时窗口：关闭即结束，录音 / 转写 / 历史 / 截图都不留
        await window.api.endEphemeralSession?.();
      }
      await window.api.openWorkspace();
    };
  }
  const openModelsConfig = () => {
    if (typeof window.api.openWorkspace === 'function') {
      void window.api.openWorkspace('models');
      return;
    }
    void openSettings();
  };
  if (els.serviceHealthPill) els.serviceHealthPill.onclick = openModelsConfig;
  if ($('btnAlertAction')) $('btnAlertAction').onclick = openModelsConfig;
  if ($('btnAlertClose')) $('btnAlertClose').onclick = () => hideAlertBar();
  if ($('btnAlertRetry')) {
    $('btnAlertRetry').onclick = () => {
      const handler = alertRetryHandler;
      if (!handler) return;
      const button = $('btnAlertRetry');
      button.disabled = true;
      Promise.resolve(handler())
        .catch((error) => toast(`重试失败：${error.message}`))
        .finally(() => {
          button.disabled = false;
        });
    };
  }
  if ($('btnConfirmOk')) $('btnConfirmOk').onclick = () => settleConfirm(true);
  if ($('btnConfirmCancel')) $('btnConfirmCancel').onclick = () => settleConfirm(false);
  els.confirmModal?.addEventListener('click', (event) => {
    if (event.target === els.confirmModal) settleConfirm(false);
  });
  els.themeSelect?.addEventListener('change', () => applyTheme(els.themeSelect.value));
  $('btnCloseSettings').onclick = () => closeSettings();
  const btnOpenModelsPage = $('btnOpenModelsPage');
  if (btnOpenModelsPage) {
    btnOpenModelsPage.onclick = async () => {
      const hint = $('modelsPageHint');
      try {
        await window.api.openWorkspace?.('models');
        if (hint) hint.textContent = '已在工作台打开「模型配置」页';
      } catch (error) {
        if (hint) hint.textContent = `打开失败：${error.message}`;
      }
    };
  }
  els.settingsTabs?.addEventListener('click', (event) => {
    const tab = event.target.closest('.settings-tab');
    if (tab?.dataset?.tabTarget) activateSettingsTab(tab.dataset.tabTarget);
  });
  $('btnHistory').onclick = () => {
    if (!WORKSPACE_MODE && typeof window.api.openWorkspace === 'function') {
      void window.api.openWorkspace('history');
      return;
    }
    openHistory();
  };
  bindAnswerMoreMenu();
  $('btnCloseHistory').onclick = closeHistory;
  $('btnCloseHistoryFoot').onclick = closeHistory;
  $('btnClearHistory').onclick = clearHistoryFromUi;
  $('btnClearHistorySettings').onclick = clearHistoryFromUi;
  $('btnExportHistory').onclick = exportHistoryFromUi;
  $('btnDeleteHistoryItem').onclick = deleteSelectedHistoryItem;
  $('btnLoadHistoryContext').onclick = loadSelectedHistoryToMain;
  $('btnCopyHistoryMd').onclick = () => {
    if (!selectedHistoryEntry) return;
    const q = selectedHistoryEntry.question || '';
    const a = selectedHistoryEntry.answer || selectedHistoryEntry.message || '';
    void copyToClipboard(`### 问题\n${q}\n\n### 答案\n${a}`, '已复制本条问答');
  };
  $('historySearch')?.addEventListener('input', () => {
    clearTimeout(historySearchTimer);
    historySearchTimer = setTimeout(() => void loadHistory(), 150);
  });
  $('historySourceFilter')?.addEventListener('change', () => void loadHistory());
  $('historyStatusFilter')?.addEventListener('change', () => void loadHistory());
  $('historySessionFilter')?.addEventListener('change', () => {
    const input = $('historySessionTitleInput');
    if (input) input.hidden = true;
    void loadHistory();
  });
  $('btnNewSession')?.addEventListener('click', async () => {
    try {
      const next = await window.api.newInterviewSession({ resetContext: true });
      const filter = $('historySessionFilter');
      if (filter) filter.value = 'all';
      clearPartialTranscript();
      els.transcript.innerHTML = `<p class="empty">已开启新场次：${escapeHtml(next?.title || '')}</p>`;
      answerBuffer = '';
      els.answerHint.textContent = '';
      renderAnswerKnowledgeMeta();
      syncAnswerControls();
      els.answer.innerHTML = '<p class="empty">转写完成后会自动生成答案，也可以手动输入问题。</p>';
      await loadHistory();
      toast(`已开启新面试场次：${next?.title || ''}`);
    } catch (error) {
      toast(`新建场次失败：${error.message}`);
    }
  });
  $('btnRenameSession')?.addEventListener('click', () => {
    const input = $('historySessionTitleInput');
    if (!input) return;
    if (!input.hidden) {
      input.hidden = true;
      return;
    }
    const selectedId = $('historySessionFilter')?.value || 'all';
    const selectedSess =
      selectedId !== 'all' ? historySessions.find((item) => item.id === selectedId) : null;
    input.dataset.targetSessionId = selectedSess?.id || state?.session?.id || '';
    input.value = selectedSess?.title || state?.session?.title || '';
    input.hidden = false;
    input.focus();
    input.select();
  });
  $('historySessionTitleInput')?.addEventListener('keydown', async (event) => {
    const input = event.target;
    if (event.key === 'Escape') {
      input.hidden = true;
      return;
    }
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const title = input.value.trim();
    if (!title) {
      toast('场次名称不能为空');
      return;
    }
    try {
      const res = await window.api.renameInterviewSession({
        id: input.dataset.targetSessionId || '',
        title,
      });
      if (!res?.ok) {
        toast(res?.error || '重命名失败');
        return;
      }
      input.hidden = true;
      await loadHistory();
      toast('已更新场次名称');
    } catch (error) {
      toast(`重命名失败：${error.message}`);
    }
  });
  $('btnSwitchSession')?.addEventListener('click', async () => {
    const sessionId = $('historySessionFilter')?.value || '';
    if (!sessionId || sessionId === 'all') return;
    try {
      const res = await window.api.switchInterviewSession(sessionId);
      if (!res?.ok) {
        toast(res?.error || '切换场次失败');
        return;
      }
      await loadHistory();
      closeHistory();
      toast(`已切回场次：${res.session?.title || sessionId}（恢复 ${res.restoredCount || 0} 轮上下文）`);
    } catch (error) {
      toast(`切换场次失败：${error.message}`);
    }
  });
  $('btnResetTelemetry')?.addEventListener('click', async () => {
    try {
      await window.api.resetTelemetry();
      renderHistoryObserver();
      toast('已清零当前场次观测计数');
    } catch (error) {
      toast(`重置失败：${error.message}`);
    }
  });
  $('btnHistoryStarFilter')?.addEventListener('click', () => {
    historyStarredOnly = !historyStarredOnly;
    const btn = $('btnHistoryStarFilter');
    if (btn) {
      btn.classList.toggle('on', historyStarredOnly);
      btn.textContent = historyStarredOnly ? '★ 仅收藏' : '☆ 收藏';
    }
    void loadHistory();
  });
  $('btnCheckServices').onclick = () =>
    withPendingButton($('btnCheckServices'), '检查中…', () => checkServices(true));
  $('btnVerifyServices').onclick = verifyServicesFromUi;
  $('btnLocalPreset').onclick = applyLocalServicePreset;
  $('btnEnsureAsr').onclick = ensureLocalAsr;
  $('btnAsrDashscopePreset')?.addEventListener('click', () => applyAsrPreset('dashscope'));
  $('btnAsrLocalPreset')?.addEventListener('click', () => applyAsrPreset('local'));
  setupComboboxes();
  for (const field of MODEL_FETCH_FIELDS) {
    $(field.btnId)?.addEventListener('click', () => void fetchModelsFor(field));
  }
  // 从候选里选中某个服务商时，连带把转写协议 / 默认模型等参数切过去
  $('asrUrl')?.addEventListener('change', () => {
    const provider = findProviderByUrl('asr', $('asrUrl')?.value || '');
    if (!provider) return;
    applyAsrPreset(provider.preset || 'http', provider);
  });
  $('asrProtocol')?.addEventListener('change', () => updateAsrProtocolUi());
  for (const id of ['asrUrl', 'asrApiKey', 'asrModel', 'asrAppId', 'asrResourceId']) {
    $(id)?.addEventListener('input', () => updateAsrProtocolUi());
  }
  els.answerModeSelect?.addEventListener('change', async () => {
    const answerMode = normalizeAnswerMode(els.answerModeSelect.value);
    answerModeSaving += 1;
    try {
      await window.api.saveConfig({ llm: { answerMode } });
      toast(`已切换：${ANSWER_MODES[answerMode].shortLabel}`);
    } catch (error) {
      toast(`切换失败：${error.message}`);
    } finally {
      answerModeSaving = Math.max(0, answerModeSaving - 1);
      // 保存结束后（含失败回滚）按配置重写一次下拉与面板
      renderAnswerModeSelect(state?.config, true, true);
      syncOverlaySettings(true);
    }
  });
  $('audioCaptureMode')?.addEventListener('change', async () => {
    const previousMode = state?.config?.audio?.captureMode === 'single-manual' ? 'single-manual' : 'channel';
    const captureMode = $('audioCaptureMode').value === 'single-manual' ? 'single-manual' : 'channel';
    if (state?.config?.audio) state.config.audio.captureMode = captureMode;
    if (state?.audio) state.audio.captureMode = captureMode;
    updateAudioManualUi();
    if (state) applyState(state);
    try {
      const res = await window.api.saveConfig({ audio: { captureMode } });
      if (res?.config && state) {
        state.config = res.config;
        applyState(state);
      }
      toast(captureMode === 'single-manual' ? '已切换：同房间手动门控' : '已切换：双轨分离');
    } catch (error) {
      if (state?.config?.audio) state.config.audio.captureMode = previousMode;
      if (state?.audio) state.audio.captureMode = previousMode;
      const select = $('audioCaptureMode');
      if (select) select.value = previousMode;
      updateAudioManualUi();
      if (state) applyState(state);
      toast(`切换收音模式失败：${error.message}`);
    }
  });
  els.candidateSelect?.addEventListener('change', async () => {
    const activePresetId = els.candidateSelect.value;
    await window.api.saveConfig({ candidate: { activePresetId } });
    const preset = (state?.config?.candidate?.presets || []).find(
      (item) => item.id === activePresetId,
    );
    toast(preset ? `已切换画像：${preset.name}` : '已关闭简历/岗位画像');
  });
  $('candidatePresetSelect')?.addEventListener('change', () => {
    syncDraftCandidateFromInputs();
    selectedCandidatePresetId = $('candidatePresetSelect').value;
    loadSelectedCandidateInputs();
  });
  $('btnGenHotwords')?.addEventListener('click', () => {
    void generateHotwordsFromProfile();
  });
  $('btnAddCandidatePreset').onclick = () => {
    syncDraftCandidateFromInputs();
    const presets = draftCandidate.presets || [];
    if (presets.length >= 12) {
      toast('最多只能保存 12 套候选人画像');
      return;
    }
    const id = `preset-${Date.now().toString(36)}`;
    const nextPreset = {
      id,
      name: `自定义画像 ${presets.length + 1}`,
      role: '',
      resume: '',
      jobDescription: '',
      asrPrompt: '',
    };
    presets.push(nextPreset);
    draftCandidate.presets = presets;
    draftCandidate.activePresetId = id;
    selectedCandidatePresetId = id;
    renderCandidatePresetOptions();
    loadSelectedCandidateInputs();
    markSettingsDirty();
    $('candidatePresetName')?.focus();
  };
  $('btnDeleteCandidatePreset').onclick = () => {
    const presets = draftCandidate.presets || [];
    if (!selectedCandidatePresetId || !presets.length) return;
    draftCandidate.presets = presets.filter((item) => item.id !== selectedCandidatePresetId);
    if (draftCandidate.activePresetId === selectedCandidatePresetId) {
      draftCandidate.activePresetId = '';
    }
    selectedCandidatePresetId = draftCandidate.presets[0]?.id || '';
    renderCandidatePresetOptions();
    loadSelectedCandidateInputs();
    markSettingsDirty();
  };
  $('btnClearRegions').onclick = clearRegionMemory;
  $('btnClearLlmKey').onclick = () => markKeyForClear('llm');
  $('btnClearAsrKey').onclick = () => markKeyForClear('asr');
  $('btnClearVisionKey').onclick = () => markKeyForClear('vision');
  $('btnOpenRecordings').onclick = () => openRecordingDir('recordings');
  $('btnOpenTranscripts').onclick = () => openRecordingDir('transcripts');
  $('recordingAutoPrune')?.addEventListener('change', syncRecordingPruneOptions);
  $('btnClearRecordings').onclick = clearRecordingsFromUi;
  $('btnRefreshRecordings').onclick = () => {
    void loadRecordings();
  };
  $('btnOpenRecordingsHistory').onclick = () => openRecordingDir('recordings');
  $('btnOpenTranscriptsHistory').onclick = () => openRecordingDir('transcripts');
  $('recordingList')?.addEventListener('click', handleRecordingListClick);
  $('recordingProgress')?.addEventListener('click', handleRecordingProgressClick);
  $('btnCleanupScreenshots').onclick = () => cleanupStorage('screenshots');
  $('btnCleanupLogs').onclick = () => cleanupStorage('logs');
  $('btnCloseVision').onclick = closeVisionModal;
  $('btnCloseVisionFoot').onclick = closeVisionModal;
  $('btnVisionReask').onclick = async () => {
    const edited = $('visionText').value.trim();
    if (!edited) {
      toast('请先输入或保留识别文本');
      return;
    }
    closeVisionModal();
    const res = await window.api.reaskScreenshot({ bypassGate: true, ocrText: edited });
    if (res && !res.ok && !res.aborted && res.error) {
      toast(`重答失败：${res.error}`);
    }
  };
  $('btnVisionSource').onclick = openVisionModal;
  if (els.btnToggleRecallBox && els.answerCitations) {
    const toggleRecallBox = () => {
      if (els.answerCitations.hidden) return;
      recallManuallyToggled = true;
      els.answerCitations.open = !els.answerCitations.open;
      rememberRecallPreference(els.answerCitations.open);
      syncRecallToggleButton();
    };
    els.btnToggleRecallBox.onclick = toggleRecallBox;
    if (els.answerCitationsSummary) {
      // 摘要行同样可点击展开/收起，保持与按钮一致的「记住默认状态」行为
      els.answerCitationsSummary.addEventListener('click', (event) => {
        event.preventDefault();
        toggleRecallBox();
      });
    }
    els.answerCitations.addEventListener('toggle', () => {
      syncRecallToggleButton();
    });
  }
  $('btnCloseEphemeralNotice')?.addEventListener('click', () => {
    ephemeralNoticeDismissedFor = String(state?.session?.id || '');
    if (els.ephemeralNotice) els.ephemeralNotice.hidden = true;
  });
  const triggerForceLlmRetry = async (button, { idleLabel, busyLabel, errorPrefix, answerMode }) => {
    if (!button || streaming) return;
    button.disabled = true;
    button.textContent = busyLabel;
    try {
      const res = await window.api.reaskForceLlm({
        answerMode: answerMode || 'rag-llm',
        bypassQaBank: true,
      });
      if (res && !res.ok && !res.aborted && res.error) {
        toast(`${errorPrefix}：${res.error}`);
      }
    } catch (error) {
      toast(`${errorPrefix}：${error.message}`);
    } finally {
      button.disabled = false;
      button.textContent = idleLabel;
    }
  };
  if (els.btnForceLlmReask) {
    els.btnForceLlmReask.onclick = () =>
      triggerForceLlmRetry(els.btnForceLlmReask, {
        idleLabel: '改用 LLM 重答',
        busyLabel: '正在改用 LLM…',
        errorPrefix: 'LLM 重答失败',
        answerMode: 'rag-llm',
      });
  }
  if (els.btnRetryLlmPolish) {
    els.btnRetryLlmPolish.onclick = () => {
      const configuredMode = normalizeAnswerMode(
        els.answerModeSelect?.value || state?.config?.llm?.answerMode,
      );
      const retryMode = configuredMode === 'profile-llm' ? 'profile-llm' : 'rag-llm';
      return triggerForceLlmRetry(els.btnRetryLlmPolish, {
        idleLabel: activeRecallContext?.ragSources?.length || activeRecallContext?.qaHintAnswer ? '重试润色' : '重试作答',
        busyLabel: '正在重试润色…',
        errorPrefix: '重试润色失败',
        answerMode: retryMode,
      });
    };
  }
  els.btnStopAnswer.onclick = () => window.api.abortAnswer();
  if (els.btnAddToBank) els.btnAddToBank.onclick = openAddToBankDialog;
  els.btnCopyAnswer.onclick = () => copyToClipboard(answerBuffer, '已复制答案');
  els.btnPromptMode.onclick = () =>
    window.api.setFlags({ teleprompter: !state?.window?.teleprompter });
  $('btnSaveSettings').onclick = saveSettings;
  $('btnClearEmbeddingKey')?.addEventListener('click', () => markKeyForClear('embedding'));
  $('btnEmbeddingOllamaPreset')?.addEventListener('click', () => {
    if ($('knowledgeRagMode')) $('knowledgeRagMode').value = 'hybrid';
    if ($('knowledgeEmbeddingEnabled')) $('knowledgeEmbeddingEnabled').checked = true;
    if ($('knowledgeEmbeddingBaseUrl')) {
      $('knowledgeEmbeddingBaseUrl').value = 'http://127.0.0.1:11434/v1';
    }
    syncModelLists();
    if ($('knowledgeEmbeddingModel')) $('knowledgeEmbeddingModel').value = 'bge-m3';
    if ($('knowledgeEmbeddingReuseLlmKey')) $('knowledgeEmbeddingReuseLlmKey').checked = false;
    markKeyForClear('embedding');
    if ($('embeddingTestHint')) {
      $('embeddingTestHint').textContent = '已填入本机 Ollama（bge-m3）默认配置，点击“保存”或“测试向量模型”即可生效。';
    }
    toast('已填入 Ollama (bge-m3) 默认向量配置');
  });
  $('btnTestEmbedding')?.addEventListener('click', async () => {
    const hint = $('embeddingTestHint');
    const btn = $('btnTestEmbedding');
    if (btn) btn.disabled = true;
    if (hint) hint.textContent = '正在测试向量模型连通性与延迟…';
    try {
      const override = {
        embeddingBaseUrl: $('knowledgeEmbeddingBaseUrl')?.value?.trim() || '',
        embeddingModel: $('knowledgeEmbeddingModel')?.value?.trim() || '',
        embeddingReuseLlmKey: $('knowledgeEmbeddingReuseLlmKey')?.checked === true,
        embeddingTimeoutMs: Math.min(
          10000,
          Math.max(150, Math.round(Number($('knowledgeEmbeddingTimeoutMs')?.value) || 800)),
        ),
      };
      const typedKey = $('knowledgeEmbeddingApiKey')?.value?.trim() || '';
      if (typedKey || pendingKeyClears.embedding) override.embeddingApiKey = typedKey;
      const res = await window.api.testEmbedding(override);
      if (hint) {
        hint.textContent = `向量接口可用：模型 ${res.model} · 维度 ${res.dimensions} · 延迟 ${res.latencyMs}ms`;
      }
      toast(`向量接口可用（${res.dimensions} 维，${res.latencyMs}ms）`);
    } catch (error) {
      if (hint) hint.textContent = `向量测试失败：${error.message}（若暂未开启，问答会自动降级词法 BM25）`;
      toast(`向量测试失败：${error.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('btnReindexRag')?.addEventListener('click', async () => {
    const btn = $('btnReindexRag');
    if (btn) btn.disabled = true;
    const saved = await saveSettingsFromUi({ closeAfter: false });
    if (!saved) {
      if (btn) btn.disabled = false;
      return;
    }
    try {
      const res = await window.api.reindexRag();
      await loadKnowledgePanel();
      if (res?.ok) {
        toast(`向量索引同步完成（新增 ${res.embedded} 块，总就绪 ${res.cached}/${res.totalChunks} 块）`);
      } else {
        toast(`向量索引未完成：${res?.error || '未启用或服务不可达'}`);
      }
    } catch (error) {
      toast(`重建向量索引失败：${error.message}`);
    } finally {
      if (btn) btn.disabled = false;
    }
  });
  $('qaSearchInput')?.addEventListener('input', () => {
    clearTimeout(knowledgeSearchTimer);
    knowledgeSearchTimer = setTimeout(() => void loadKnowledgePanel(), 150);
  });
  $('btnAddQaItem')?.addEventListener('click', async () => {
    const question = $('qaQuestionInput')?.value.trim() || '';
    const answer = $('qaAnswerInput')?.value.trim() || '';
    const positionId = $('qaPositionSelect')?.value || '';
    if (!question || !answer) {
      toast('请同时填写高频题目与预设答案');
      return;
    }
    try {
      const res = await window.api.addQaItem({ question, answer, positionId });
      if ($('qaQuestionInput')) $('qaQuestionInput').value = '';
      if ($('qaAnswerInput')) $('qaAnswerInput').value = '';
      renderKnowledgeSnapshot(res?.snapshot);
      toast(res?.updated ? '已更新同题库条目' : '已添加到本地高频题库');
    } catch (error) {
      toast(`添加题库失败：${error.message}`);
    }
  });
  $('btnImportQaFile')?.addEventListener('click', async () => {
    try {
      const positionId = $('qaImportPositionSelect')?.value || '';
      // 先预览：解析出多少题、哪些会覆盖更新，确认后才真正写入
      const preview = await window.api.previewQaBank({ positionId });
      if (!preview || preview.cancelled) return;
      const samples = (preview.samples || []).map((question, index) => `${index + 1}. ${question}`).join('\n');
      const confirmed = await confirmDialog({
        title: '导入题库预览',
        message:
          `文件「${preview.filename}」解析出 ${preview.total} 道题：新增 ${preview.added} 题，覆盖更新 ${preview.updated} 题（题目相同会自动覆盖）。` +
          (samples ? `\n\n前几题：\n${samples}` : ''),
        confirmText: '导入',
      });
      if (!confirmed) return;
      // 导入一律进入「所有题库」，自定义分组只能从里面挑题
      const res = await window.api.importQaBank({
        positionId,
        content: preview.content,
        filename: preview.filename,
      });
      if (!res || res.cancelled) return;
      await loadKnowledgePanel();
      setQaPanel('import', false);
      toast(`已导入 ${res.imported} 条（新增 ${res.added}，更新 ${res.updated}）`);
    } catch (error) {
      toast(`导入题库失败：${error.message}`);
    }
  });
  $('btnExportQaFile')?.addEventListener('click', async () => {
    try {
      const res = await window.api.exportQaBank({ saveToFile: true });
      if (res?.cancelled) return;
      if (!res?.ok) {
        toast(res?.error || '暂无可导出的题库');
        return;
      }
      toast(`已导出 ${res.count} 条题库 JSON`);
    } catch (error) {
      toast(`导出题库失败：${error.message}`);
    }
  });
  $('btnClearQaItems')?.addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: '清空高频题库',
      message: '确定清空所有本地高频题库条目？',
      confirmText: '清空',
      danger: true,
    });
    if (!confirmed) return;
    try {
      const snapshot = await window.api.clearQaItems();
      renderKnowledgeSnapshot(snapshot);
      toast('已清空高频题库');
    } catch (error) {
      toast(`清空题库失败：${error.message}`);
    }
  });
  $('qaItemList')?.addEventListener('click', async (event) => {
    const editBtn = event.target.closest('button[data-edit-qa-id]');
    if (editBtn) {
      const id = String(editBtn.dataset.editQaId || '');
      const item = latestQaItems.find((entry) => String(entry.id) === id);
      if (!item) return;
      setQaPanel('add', true);
      if ($('qaQuestionInput')) $('qaQuestionInput').value = item.question || '';
      if ($('qaAnswerInput')) $('qaAnswerInput').value = item.answer || '';
      if ($('qaPositionSelect')) $('qaPositionSelect').value = item.positionId || '';
      $('qaPanelAdd')?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      $('qaAnswerInput')?.focus();
      toast('已载入题目到编辑区，修改后点「添加到题库」即可覆盖更新');
      return;
    }
    const del = event.target.closest('button[data-del-qa-id]');
    if (del) {
      const id = del.dataset.delQaId;
      const question = del.closest('.knowledge-row')?.querySelector('.knowledge-row-title')?.textContent || '';
      const chars = Array.from(question);
      const preview = chars.slice(0, 30).join('') + (chars.length > 30 ? '…' : '');
      const confirmed = await confirmDialog({
        title: '删除题目',
        message: `确定删除「${preview}」？删除后无法恢复。`,
        confirmText: '删除',
        danger: true,
      });
      if (!confirmed) return;
      try {
        await window.api.deleteQaItem(id);
        qaSelection.delete(id);
        if (qaExpandedId === String(id)) qaExpandedId = '';
        await loadKnowledgePanel();
        toast('已删除该条题目');
      } catch (error) {
        toast(`删除失败：${error.message}`);
      }
      return;
    }
    const toggle = event.target.closest('[data-toggle-qa-id]');
    if (toggle && !event.target.closest('a, button, input')) {
      const id = String(toggle.dataset.toggleQaId || '');
      qaExpandedId = qaExpandedId === id ? '' : id;
      if (knowledgeSnapshot) renderKnowledgeSnapshot(knowledgeSnapshot);
    }
  });
  $('qaItemList')?.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const toggle = event.target.closest('[data-toggle-qa-id]');
    if (!toggle) return;
    event.preventDefault();
    const id = String(toggle.dataset.toggleQaId || '');
    qaExpandedId = qaExpandedId === id ? '' : id;
    if (knowledgeSnapshot) renderKnowledgeSnapshot(knowledgeSnapshot);
  });
  $('qaItemList')?.addEventListener('change', (event) => {
    const box = event.target.closest('input[data-qa-select]');
    if (!box) return;
    const id = String(box.dataset.qaSelect || '');
    if (!id) return;
    if (box.checked) qaSelection.add(id);
    else qaSelection.delete(id);
    box.closest('.knowledge-row')?.classList.toggle('is-selected', box.checked);
    syncQaBatchBar();
  });
  $('qaSelectAll')?.addEventListener('change', (event) => {
    const checked = Boolean(event.target.checked);
    const boxes = Array.from($('qaItemList')?.querySelectorAll('input[data-qa-select]') || []);
    qaSelection.clear();
    for (const box of boxes) {
      box.checked = checked;
      box.closest('.knowledge-row')?.classList.toggle('is-selected', checked);
      if (checked) qaSelection.add(String(box.dataset.qaSelect || ''));
    }
    syncQaBatchBar();
  });
  $('btnClearQaSelection')?.addEventListener('click', () => {
    qaSelection.clear();
    void loadKnowledgePanel();
  });
  $('btnDeleteSelectedQa')?.addEventListener('click', async () => {
    const ids = [...qaSelection];
    if (!ids.length) return;
    const confirmed = await confirmDialog({
      title: '删除所选题目',
      message: `确定删除选中的 ${ids.length} 道题？删除后无法恢复。`,
      confirmText: '删除',
      danger: true,
    });
    if (!confirmed) return;
    try {
      const res = await window.api.deleteQaItems(ids);
      qaSelection.clear();
      await loadKnowledgePanel();
      toast(`已删除 ${res?.deleted ?? ids.length} 道题`);
    } catch (error) {
      toast(`批量删除失败：${error.message}`);
    }
  });
  // 题库页操作面板：默认只显示按钮，点开才出现具体设置
  for (const [key, id] of Object.entries(QA_PANEL_TOGGLES)) {
    $(id)?.addEventListener('click', () => setQaPanel(key, !qaPanels[key]));
  }
  for (const [key, id] of Object.entries(RAG_PANEL_TOGGLES)) {
    $(id)?.addEventListener('click', () => setRagPanel(key, !ragPanels[key]));
  }
  document.addEventListener('click', (event) => {
    const close = event.target.closest?.('[data-qa-panel-close]');
    if (close) {
      setQaPanel(close.dataset.qaPanelClose, false);
      return;
    }
    const ragClose = event.target.closest?.('[data-rag-panel-close]');
    if (ragClose) setRagPanel(ragClose.dataset.ragPanelClose, false);
  });
  $('btnAddRagDoc')?.addEventListener('click', async () => {
    const title = $('ragDocTitleInput')?.value.trim() || '';
    const content = $('ragDocContentInput')?.value.trim() || '';
    const category = $('ragDocCategorySelect')?.value || 'notes';
    const positionId = $('ragDocPositionSelect')?.value || '';
    if (!title || !content) {
      toast('请填写文档标题和正文内容');
      return;
    }
    try {
      const res = await window.api.addRagDoc({ title, content, category, positionId });
      if ($('ragDocTitleInput')) $('ragDocTitleInput').value = '';
      if ($('ragDocContentInput')) $('ragDocContentInput').value = '';
      setRagPanel('import', false);
      renderKnowledgeSnapshot(res?.snapshot);
      toast(res?.updated ? `已更新文档《${title}》` : `已索引文档《${title}》`);
    } catch (error) {
      toast(`添加文档失败：${error.message}`);
    }
  });
  $('btnImportRagFile')?.addEventListener('click', async () => {
    try {
      const category = $('ragDocCategorySelect')?.value || 'notes';
      const positionId = $('ragDocPositionSelect')?.value || '';
      const res = await window.api.importRagDoc({ category, positionId });
      if (!res || res.cancelled) return;
      setRagPanel('import', false);
      renderKnowledgeSnapshot(res.snapshot);
      toast(`已导入并索引《${res.doc?.title || res.filename || '文档'}》`);
    } catch (error) {
      toast(`导入文档失败：${error.message}`);
    }
  });
  $('btnClearRagDocs')?.addEventListener('click', async () => {
    const confirmed = await confirmDialog({
      title: '清空离线参考文档',
      message: '确定清空所有离线 RAG 参考文档？',
      confirmText: '清空',
      danger: true,
    });
    if (!confirmed) return;
    try {
      const snapshot = await window.api.clearRagDocs();
      if ($('ragTestOutput')) $('ragTestOutput').hidden = true;
      renderKnowledgeSnapshot(snapshot);
      toast('已清空离线参考文档');
    } catch (error) {
      toast(`清空文档失败：${error.message}`);
    }
  });
  $('ragDocList')?.addEventListener('click', async (event) => {
    const del = event.target.closest('button[data-del-rag-id]');
    if (del) {
      const docId = del.dataset.delRagId;
      try {
        const res = await window.api.deleteRagDoc(docId);
        if (ragPreviewId === docId) {
          ragPreviewId = '';
          ragPreviewText = '';
        }
        if (ragMetaEditId === docId) ragMetaEditId = '';
        renderKnowledgeSnapshot(res?.snapshot);
        toast('已删除参考文档');
      } catch (error) {
        toast(`删除失败：${error.message}`);
      }
      return;
    }
    const btn = event.target.closest('button[data-rag-act]');
    if (!btn) return;
    const id = btn.dataset.ragId;
    const act = btn.dataset.ragAct;
    try {
      if (act === 'preview') {
        if (ragPreviewId === id) {
          ragPreviewId = '';
          ragPreviewText = '';
          renderKnowledgeSnapshot(knowledgeSnapshot);
          return;
        }
        const doc = await window.api.getRagDoc(id);
        ragPreviewId = id;
        ragPreviewText = String(doc?.content || '');
        renderKnowledgeSnapshot(knowledgeSnapshot);
        return;
      }
      if (act === 'open') {
        const res = await window.api.openRagDoc(id);
        if (res?.ok) return;
        const reasonText = {
          'no-source': '这份文档是粘贴导入的，没有原文件可打开',
          'file-missing': `原文件已不存在：${res?.path || ''}`,
          'open-failed': `打开失败：${res?.message || ''}`,
          'missing-doc': '文档不存在或已删除',
        };
        toast(reasonText[res?.reason] || '打开原文件失败');
        return;
      }
      if (act === 'meta') {
        ragMetaEditId = ragMetaEditId === id ? '' : id;
        renderKnowledgeSnapshot(knowledgeSnapshot);
        return;
      }
      if (act === 'meta-cancel') {
        ragMetaEditId = '';
        renderKnowledgeSnapshot(knowledgeSnapshot);
        return;
      }
      if (act === 'meta-save') {
        const row = btn.closest('.knowledge-row');
        const category = row?.querySelector('select[data-rag-meta-category]')?.value || 'notes';
        const positionId = row?.querySelector('select[data-rag-meta-position]')?.value || '';
        const res = await window.api.updateRagDocMeta({ id, category, positionId });
        ragMetaEditId = '';
        renderKnowledgeSnapshot(res?.snapshot);
        toast('已更新文档预设');
        return;
      }
      if (act === 'replace') {
        const res = await window.api.replaceRagDoc({ id });
        if (!res || res.cancelled) return;
        if (ragPreviewId === id) {
          ragPreviewId = '';
          ragPreviewText = '';
        }
        renderKnowledgeSnapshot(res.snapshot);
        toast(`已更新《${res.doc?.title || '文档'}》`);
      }
    } catch (error) {
      toast(`操作失败：${error.message}`);
    }
  });
  $('btnTestRag')?.addEventListener('click', async () => {
    const query = $('ragTestQueryInput')?.value.trim() || '';
    const out = $('ragTestOutput');
    if (!query) {
      toast('请先输入测试检索的问题');
      return;
    }
    try {
      const positionId = $('ragDocPositionSelect')?.value || state?.config?.candidate?.activePresetId || '';
      const topK = Math.min(8, Math.max(1, Math.round(Number($('knowledgeRagTopK')?.value) || 3)));
      const maxChars = Math.min(
        4000,
        Math.max(300, Math.round(Number($('knowledgeRagMaxChars')?.value) || 1400)),
      );
      const res = await window.api.queryRag({ query, positionId, topK, maxChars });
      if (!out) return;
      const hits = Array.isArray(res?.hits) ? res.hits : [];
      if (!hits.length) {
        out.innerHTML = '未命中相关片段（可适当增加面经文档内容或降低匹配门槛）';
      } else {
        out.innerHTML = hits
          .map((hit, idx) => {
            const sec =
              hit.chunkTitle && hit.chunkTitle !== hit.docTitle ? ` · ${hit.chunkTitle}` : '';
            return `<div><strong>[${idx + 1}] 《${escapeHtml(hit.docTitle)}》${escapeHtml(sec)}</strong>（相关度 ${Number(hit.score || 0).toFixed(2)}，耗时 ${res.ragMs ?? 0}ms）<br>${escapeHtml(hit.snippet || '')}</div>`;
          })
          .join('<hr style="border:0;border-top:1px solid rgba(20,20,19,0.08);margin:4px 0">');
      }
      out.hidden = false;
    } catch (error) {
      toast(`检索测试失败：${error.message}`);
    }
  });
  $('btnOpenFolder').onclick = () => window.api.openConfigFolder();
  $('btnImportConfig').onclick = async () => {
    try {
      const res = await window.api.importSanitizedConfig();
      if (!res || res.cancelled) return;
      if (res.ok && res.config) {
        for (const key of Object.keys(pendingKeyClears)) pendingKeyClears[key] = false;
        populateSettingsForm(res.config);
        void checkServices(false);
        const failed = res?.shortcuts?.failed || [];
        toast(
          failed.length
            ? '配置已导入，但部分快捷键未生效，请检查设置'
            : '已导入配置（不含 API Key；现有同源密钥已自动保留）',
        );
      }
    } catch (error) {
      showSettingsError(`导入配置失败：${error.message}`);
      toast(`导入配置失败：${error.message}`);
    }
  };
  $('btnExportConfig').onclick = async () => {
    try {
      const res = await window.api.exportSanitizedConfig({ saveToFile: true });
      if (res?.cancelled) return;
      if (res?.ok) toast('已导出脱敏配置 JSON（不含 API Key）');
    } catch (error) {
      toast(`导出配置失败：${error.message}`);
    }
  };
  els.btnReconnectAudio?.addEventListener('click', () => {
    audioDisconnected = false;
    renderAudioTelemetry();
    void window.api.setAudioActive(true);
  });
  els.btnSwitchInterviewer?.addEventListener('click', async () => {
    const current = state?.audio?.interviewerSource === 'microphone' ? 'microphone' : 'loopback';
    const next = current === 'microphone' ? 'loopback' : 'microphone';
    try {
      await window.api.setInterviewerSource(next);
      toast(`已切换面试官通道为：${next === 'microphone' ? '麦克风' : '系统声音'}`);
    } catch (error) {
      toast(`切换面试官通道失败：${error.message}`);
    }
  });
  $('btnRefreshAudioDevices').onclick = () =>
    withPendingButton($('btnRefreshAudioDevices'), '刷新中…', async () => {
      await loadAudioDevices(true);
      toast(`已刷新音频设备（${audioInputDevices.length} 个麦克风）`);
    });
  $('audioSource').addEventListener('change', updateAudioDeviceHint);
  $('audioCaptureMode')?.addEventListener('change', updateAudioManualUi);
  $('networkLocalOnly').addEventListener('change', () => {
    renderNetworkHint({
      ...(state?.config || {}),
      network: {
        ...(state?.config?.network || {}),
        localOnly: $('networkLocalOnly').checked,
      },
    });
  });
  for (const [service, inputId] of [
    ['llm', 'llmApiKey'],
    ['asr', 'asrApiKey'],
    ['vision', 'visionApiKey'],
    ['embedding', 'knowledgeEmbeddingApiKey'],
  ]) {
    $(inputId)?.addEventListener('input', () => {
      if ($(inputId).value.trim()) pendingKeyClears[service] = false;
      setKeyStatus(service, state?.config || {});
    });
  }
  els.captureScope.addEventListener('change', updateCaptureUi);
  const stopShortcutRecording = (input, { restore = false } = {}) => {
    if (!input) return;
    if (restore && typeof input.dataset.prevShortcut === 'string') {
      input.value = input.dataset.prevShortcut;
    }
    delete input.dataset.prevShortcut;
    input.classList.remove('recording');
    const btn = input.closest('.shortcut-control')?.querySelector('.shortcut-record');
    if (btn) btn.textContent = '录制';
  };
  const startShortcutRecording = (input) => {
    for (const other of shortcutInputs()) {
      if (other !== input && other.classList.contains('recording')) {
        stopShortcutRecording(other, { restore: true });
      }
    }
    input.dataset.prevShortcut = input.value;
    input.classList.add('recording');
    input.focus();
    input.select();
    const btn = input.closest('.shortcut-control')?.querySelector('.shortcut-record');
    if (btn) btn.textContent = '按组合键…';
  };
  for (const input of shortcutInputs()) {
    const control = input.closest('.shortcut-control');
    const recordBtn = control?.querySelector('.shortcut-record');
    const clearBtn = control?.querySelector('.shortcut-clear');
    recordBtn?.addEventListener('click', (event) => {
      event.preventDefault();
      if (input.classList.contains('recording')) stopShortcutRecording(input, { restore: true });
      else startShortcutRecording(input);
    });
    clearBtn?.addEventListener('click', (event) => {
      event.preventDefault();
      stopShortcutRecording(input, { restore: false });
      input.value = '';
      markSettingsDirty();
      input.classList.remove('invalid');
      if (els.settingsError.textContent) clearSettingsError();
    });
    input.addEventListener('keydown', (event) => {
      const isRecording = input.classList.contains('recording');
      const isClipboard =
        !isRecording &&
        (event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        !event.shiftKey &&
        ['a', 'c', 'v', 'x'].includes(String(event.key || '').toLowerCase());
      if (isClipboard) return;
      if (!isRecording && !event.ctrlKey && !event.metaKey && !event.altKey) return;

      const parsed = keyboardEventToAccelerator(event);
      if (parsed.status === 'modifier-only') {
        event.preventDefault();
        return;
      }
      if (parsed.status === 'cancel') {
        event.preventDefault();
        stopShortcutRecording(input, { restore: true });
        return;
      }
      if (parsed.status === 'clear') {
        if (!isRecording) return;
        event.preventDefault();
        stopShortcutRecording(input, { restore: false });
        input.value = '';
        markSettingsDirty();
        input.classList.remove('invalid');
        return;
      }
      if (parsed.status === 'need-modifier') {
        event.preventDefault();
        if (isRecording) toast('请按修饰键 + 主键组合，例如 Ctrl+Alt+S');
        return;
      }
      if (parsed.status === 'invalid') {
        event.preventDefault();
        input.classList.add('invalid');
        showSettingsError(parsed.error || '快捷键格式无效');
        return;
      }
      if (parsed.status === 'ok') {
        event.preventDefault();
        stopShortcutRecording(input, { restore: false });
        input.value = parsed.accelerator;
        markSettingsDirty();
        input.classList.remove('invalid');
        if (els.settingsError.textContent) clearSettingsError();
        toast(`已录制：${parsed.accelerator}`);
      }
    });
    input.addEventListener('blur', () => {
      if (input.classList.contains('recording')) stopShortcutRecording(input, { restore: true });
    });
    input.addEventListener('input', () => {
      input.classList.remove('invalid');
      if (els.settingsError.textContent) clearSettingsError();
    });
  }
  $('btnClear').onclick = () => void window.api.clearConversation();
  els.transcript.addEventListener('click', (event) => {
    const historyQuestion = event.target.closest('.qitem-history-question');
    if (historyQuestion) {
      if (streaming || pendingTranscriptItem) {
        toast('作答结束后可查看历史答案');
        return;
      }
      const row = historyQuestion.closest('.qitem');
      const entry = restoredEntriesByRow.get(row);
      if (entry) showRestoredAnswer(row, entry);
      return;
    }
    const button = event.target.closest('.qitem-btn');
    if (!button) return;
    const item = button.closest('.qitem');
    const text = item?.dataset.text || '';
    if (!text) return;
    if (button.dataset.action === 'ask') {
      lastAskedQuestion = text;
      pendingTranscriptItem = item;
      void window.api.ask(text).finally(() => {
        if (pendingTranscriptItem === item) pendingTranscriptItem = null;
      });
    } else if (button.dataset.action === 'append') {
      const existing = els.question.value.trim();
      els.question.value = existing ? `${existing} ${text}` : text;
      els.question.focus();
    }
  });
  els.answer.addEventListener('scroll', () => {
    if (performance.now() < answerAutoScrollUntil) return;
    answerUserScrolled = true;
    answerFollowTail = isNearBottom(els.answer);
  });
  els.answer.addEventListener('click', (event) => {
    const link = event.target.closest('a[href]');
    if (link) {
      event.preventDefault();
      const url = link.getAttribute('href') || '';
      if (/^https?:\/\//i.test(url) && typeof window.api.openExternal === 'function') {
        void window.api.openExternal(url);
      } else {
        toast('外部链接已阻止，可手动复制：' + url);
      }
      return;
    }
    const copyButton = event.target.closest('.code-copy');
    if (copyButton) {
      const code = copyButton.closest('.code-block')?.querySelector('code')?.textContent || '';
      void copyToClipboard(code, '已复制代码');
      return;
    }
    const retryButton = event.target.closest('#btnBypassGate');
    if (retryButton) {
      retryButton.disabled = true;
      retryButton.textContent = '正在重新作答…';
      void window.api.reaskScreenshot({ bypassGate: true }).then((res) => {
        if (res && !res.ok && !res.aborted && res.error) {
          toast(`重答失败：${res.error}`);
          retryButton.disabled = false;
          retryButton.textContent = '忽略闸门并作答';
        }
      });
    }
  });
  els.audio.onclick = () => window.api.setAudioActive(!(state.audio.active || state.audio.restartPending));
  if (els.interviewer) {
    const isHold = () => state?.audio?.triggerMode === 'hold';
    const audioLive = () => Boolean(state?.audio?.active);
    els.interviewer.addEventListener('click', () => {
      if (isHold()) return;
      if (!audioLive()) {
        toast('请先点“开始收音”');
        return;
      }
      window.api.toggleInterviewer();
    });
    let heldPointerId = null;
    els.interviewer.addEventListener('pointerdown', (event) => {
      if (!isHold() || event.button !== 0 || heldPointerId !== null) return;
      if (!audioLive()) {
        toast('请先点“开始收音”');
        return;
      }
      event.preventDefault();
      els.interviewer.setPointerCapture(event.pointerId);
      heldPointerId = event.pointerId;
      void window.api.setInterviewerWindow(true);
    });
    const release = (event) => {
      if (heldPointerId === null || ('pointerId' in event && event.pointerId !== heldPointerId)) return;
      const releasedPointerId = heldPointerId;
      heldPointerId = null;
      if (els.interviewer.hasPointerCapture(releasedPointerId)) {
        els.interviewer.releasePointerCapture(releasedPointerId);
      }
      void window.api.setInterviewerWindow(false);
    };
    els.interviewer.addEventListener('pointerup', release);
    els.interviewer.addEventListener('pointercancel', release);
    els.interviewer.addEventListener('lostpointercapture', release);
    window.addEventListener('blur', release);
  }
  els.shot.onclick = (event) =>
    event.shiftKey ? window.api.takeScreenshot() : window.api.captureAndAnswer();
  els.send.onclick = sendQuestion;
  els.question.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      sendQuestion();
    }
  });
  els.opacityRange.addEventListener('input', () => {
    els.opacityValue.textContent = Number(els.opacityRange.value).toFixed(2);
  });
  els.opacityRange.addEventListener('change', () => {
    window.api.setOpacity(Number(els.opacityRange.value));
  });
  els.fontSizeRange?.addEventListener('input', () => {
    const size = Math.min(22, Math.max(12, Number(els.fontSizeRange.value) || 14));
    els.fontSizeValue.textContent = `${size}px`;
    renderAnswerFontSize(size);
  });
  els.fontSizeRange?.addEventListener('change', () => {
    const size = Math.min(22, Math.max(12, Number(els.fontSizeRange.value) || 14));
    window.api.setFlags({ answerFontSize: size });
  });
  $('btnAnswerFontDown')?.addEventListener('click', () => {
    void setAnswerFontSize(currentAnswerFontSize() - 1);
  });
  $('btnAnswerFontUp')?.addEventListener('click', () => {
    void setAnswerFontSize(currentAnswerFontSize() + 1);
  });
  $('btnKeyHighlight')?.addEventListener('click', () => {
    keyHighlightOn = !keyHighlightOn;
    try {
      localStorage.setItem(KEY_HIGHLIGHT_STORAGE, keyHighlightOn ? '1' : '0');
    } catch {
      /* 无痕模式下忽略 */
    }
    applyKeyHighlight();
  });
  window.addEventListener('keydown', (event) => {
    if (!event.ctrlKey || !event.shiftKey || event.altKey || event.metaKey) return;
    if (event.key === 'ArrowUp') {
      event.preventDefault();
      void setAnswerFontSize(currentAnswerFontSize() + 1);
    } else if (event.key === 'ArrowDown') {
      event.preventDefault();
      void setAnswerFontSize(currentAnswerFontSize() - 1);
    }
  });
  applyKeyHighlight();
  els.settings.addEventListener('input', markSettingsDirty);
  els.settings.addEventListener('change', markSettingsDirty);
  els.settings.addEventListener('click', (event) => {
    if (event.target === els.settings) closeSettings();
  });
  els.visionModal.addEventListener('click', (event) => {
    if (event.target === els.visionModal) closeVisionModal();
  });
  els.historyModal.addEventListener('click', (event) => {
    if (event.target === els.historyModal) closeHistory();
  });
  els.historyList.addEventListener('click', async (event) => {
    const starBtn = event.target.closest('.history-star-btn');
    if (starBtn) {
      event.stopPropagation();
      const starId = starBtn.dataset.starId;
      if (!starId) return;
      try {
        const updated = await window.api.toggleHistoryStar(starId);
        await loadHistory();
        if (updated && selectedHistoryId === starId) {
          await showHistoryDetail(starId);
        }
        if (updated) toast(updated.starred ? '已加入收藏' : '已取消收藏');
      } catch (error) {
        toast(`收藏操作失败：${error.message}`);
      }
      return;
    }
    const item = event.target.closest('.history-item');
    if (item?.dataset.historyId) void showHistoryDetail(item.dataset.historyId);
  });
  els.historyList.addEventListener('keydown', (event) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    const item = event.target.closest('.history-item');
    if (item?.dataset.historyId && event.target === item) {
      event.preventDefault();
      void showHistoryDetail(item.dataset.historyId);
    }
  });
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return;
    if (document.body.classList.contains('minimal-input-open')) {
      setMinimalInputOpen?.(false);
      return;
    }
    if (els.confirmModal && !els.confirmModal.hidden) {
      settleConfirm(false);
      return;
    }
    if (!els.settings.hidden) {
      // 工作台里设置 / 历史是页面而不是弹窗，Esc 交给外壳处理（离开页面）
      if (WORKSPACE_MODE && workspaceEscapeHandler) {
        workspaceEscapeHandler();
        return;
      }
      closeSettings();
      return;
    }
    if (!els.visionModal.hidden) {
      closeVisionModal();
      return;
    }
    if (!els.historyModal.hidden) {
      if (WORKSPACE_MODE && workspaceEscapeHandler) {
        workspaceEscapeHandler();
        return;
      }
      closeHistory();
    }
  });
}

function subscribe() {
  window.api.onState(applyState);
  const matchesRecordingJob = (payload) =>
    recordingJob?.base === payload.base && recordingJob?.source === payload.source;
  window.api.onRecordingProgress?.((payload = {}) => {
    if (!recordingJob || !matchesRecordingJob(payload)) return;
    setRecordingProgress(
      `正在转写（${payload.engineLabel || recordingJob.engineLabel}）：${payload.done || 0}/${payload.total || 0} 段`,
      { running: true },
    );
  });
  window.api.onRecordingDone?.((payload = {}) => {
    if (matchesRecordingJob(payload)) recordingJob = null;
    setRecordingProgress(
      `转写完成：${payload.transcribed || 0} 段 / ${payload.chars || 0} 字，跳过静音 ${payload.skippedSilent || 0} 段（${payload.engineLabel || ''}）`,
    );
    void loadRecordings();
  });
  window.api.onRecordingError?.((payload = {}) => {
    if (matchesRecordingJob(payload)) recordingJob = null;
    setRecordingProgress(`转写失败：${payload.message || '未知错误'}`);
  });
  window.api.onPartialTranscript(showPartialTranscript);
  window.api.onTranscript((payload = {}) => {
    const {
      text = '',
      elapsedMs = 0,
      filtered = false,
      filterReason = '',
      utteranceId = 0,
      source = '',
      merging = false,
      mergedInto = 0,
    } = payload;
    const sourceKey = source || 'default';
    const id = Number(utteranceId) || 0;
    lastFinalUtteranceBySource.set(
      sourceKey,
      Math.max(lastFinalUtteranceBySource.get(sourceKey) || 0, id),
    );
    clearPartialTranscript(utteranceId, source);
    if (mergedInto) {
      updateTranscriptStatus({ filtered, filterReason, merging: true });
      return;
    }
    addTranscript(text, elapsedMs, {
      filtered,
      filterReason,
      source,
      utteranceId: id,
      merging,
    });
    hideAlertBar('asr');
    updateTranscriptStatus({ filtered, filterReason, merging });
  });
  window.api.onTranscriptMerged?.(applyMergedTranscript);
  window.api.onTranscriptDiscarded(({ utteranceId, reason, source = '' }) => {
    const sourceKey = source || 'default';
    const id = Number(utteranceId) || 0;
    lastFinalUtteranceBySource.set(
      sourceKey,
      Math.max(lastFinalUtteranceBySource.get(sourceKey) || 0, id),
    );
    clearPartialTranscript(utteranceId, source);
    if (streaming) return;
    if (reason === 'low-audio-energy') {
      setStatus(state?.audio?.active ? 'live' : '', '已忽略空音频');
    } else if (reason === 'below-min-segment') {
      if (state?.audio?.active) {
        setStatus('live', source === 'microphone' ? '麦克风语音过短或音量偏低' : '语音过短已忽略');
      }
    } else if (
      reason === 'queue-overflow' ||
      reason === 'stale-before-enqueue' ||
      reason === 'stale-in-queue' ||
      reason === 'stale-after-asr'
    ) {
      setStatus(state?.audio?.active ? 'live' : '', '已丢弃过期语音');
    } else if (
      reason !== 'session-stopped' &&
      reason !== 'session-inactive' &&
      reason !== 'stale-cleared' &&
      reason !== 'aborted'
    ) {
      setStatus(state?.audio?.active ? 'live' : '', '已过滤幻觉');
    }
  });
  window.api.onTranscriptionError(({ message, hint, meta }) => {
    clearPartialTranscript(meta?.utteranceId ?? null, meta?.source || '');
    showServiceAlert({ kind: 'asr', message: `转写失败：${message}`, hint });
    setStatus('err', '转写失败');
  });
  window.api.onAudioLevel((payload) => {
    const isObj = payload && typeof payload === 'object';
    const total = isObj ? Number(payload.total) || 0 : Number(payload) || 0;
    els.level.style.width = `${levelToPercent(total)}%`;
    if (isObj) {
      if (Array.isArray(payload.sources) && payload.sources.length) {
        activeAudioSources = payload.sources;
      }
      if (payload.loopback != null && els.levelLoopback) {
        els.levelLoopback.style.width = `${levelToPercent(payload.loopback)}%`;
      }
      if (payload.microphone != null && els.levelMic) {
        els.levelMic.style.width = `${levelToPercent(payload.microphone)}%`;
      }
      renderAudioTelemetry();
    }
  });
  window.api.onAudioStatus((payload) => {
    if (payload.state === 'starting') {
      audioDisconnected = false;
      activeAudioSources = [];
      audioDegradedInfo = { degraded: false, fallbackFrom: '', message: '' };
      renderAudioTelemetry();
      setStatus('busy', '启动收音中');
    }
    if (payload.state === 'started') {
      audioDisconnected = false;
      activeAudioSources = Array.isArray(payload.sources) ? payload.sources : [];
      audioDegradedInfo = {
        degraded: Boolean(payload.degraded),
        fallbackFrom: payload.fallbackFrom || '',
        message: payload.fallbackMessage || '',
      };
      renderAudioTelemetry();
      lastFinalUtteranceBySource.clear();
      clearPartialTranscript();
      setStatus('live', '收音中');
    }
    if (payload.state === 'stopping') setStatus('busy', '正在停止收音');
    if (payload.state === 'stopped') {
      activeAudioSources = [];
      audioDegradedInfo = { degraded: false, fallbackFrom: '', message: '' };
      renderAudioTelemetry();
      clearPartialTranscript();
      setStatus('', '待机');
    }
    if (payload.state === 'info' && payload.message) {
      if (payload.degraded) {
        audioDegradedInfo = {
          degraded: true,
          fallbackFrom: payload.fallbackFrom || '',
          message: payload.message,
        };
        if (Array.isArray(payload.sources) && payload.sources.length) {
          activeAudioSources = payload.sources;
        }
        renderAudioTelemetry();
      }
      toast(payload.message);
    }
    if (payload.state === 'error') {
      audioDisconnected = true;
      activeAudioSources = [];
      if (els.btnReconnectAudio) {
        els.btnReconnectAudio.textContent =
          payload.reason === 'track-ended'
            ? '音频设备已断开 · 点击重连'
            : '收音异常中断 · 点击重连';
      }
      renderAudioTelemetry();
      setStatus('err', '收音失败');
      toast(`收音失败：${payload.message}`);
    }
  });
  window.api.onConversationCleared(({ reason }) => {
    resetConversationUi(reason === 'button' ? '已清空' : '已清空上下文');
  });
  window.api.onConversationRestored?.((payload) => {
    renderRestoredConversation(payload || {});
  });
  window.api.onToast((payload) => {
    const message = typeof payload === 'string' ? payload : payload?.message;
    if (message) toast(message);
  });
  window.api.onServiceStatus(renderServiceStatus);
  window.api.onServiceAlert(showServiceAlert);
  window.api.onHistoryAdded(() => {
    if (!els.historyModal.hidden) void loadHistory();
  });
  window.api.onAnswerStart((payload) => {
    activeAnswerId = Number(payload?.id) || 0;
    // 题目以主进程广播为准：自动作答（语音触发）也能拿到正确的题目
    const asked = String(payload?.question || '').trim();
    if (asked) lastAskedQuestion = asked;
    const pending = pendingTranscriptItem;
    pendingTranscriptItem = null;
    const matchesQuestion = (item) => item?.dataset.text?.trim() === asked;
    // 在历史题目上点「作答」：不复用那一行（它绑着旧答案），新起一行并标「重答」
    const reask = Boolean(
      payload?.source === 'manual' && pending?.isConnected && restoredEntriesByRow.has(pending) && matchesQuestion(pending),
    );
    const transcriptItem = asked && (
      (payload?.source === 'manual' && pending?.isConnected && !restoredEntriesByRow.has(pending) && matchesQuestion(pending) ? pending : null) ||
      Array.from(els.transcript.querySelectorAll('.qitem[data-text]:not(.history)')).findLast((item) =>
        matchesQuestion(item) && (!payload?.audioChannel || item.dataset.source === payload.audioChannel),
      ) || addTranscript(asked, 0, reask ? { reask: true } : {})
    );
    markCurrentTranscriptItem(transcriptItem || null);
    streaming = true;
    answerBuffer = '';
    recallManuallyToggled = false;
    answerFollowTail = true;
    answerUserScrolled = false;
    renderAnswerKnowledgeMeta(payload || {}, { phase: 'streaming' });
    syncAnswerControls();
    const template = payload?.templateLabel ? ` · ${payload.templateLabel}` : '';
    const hasRecalled = Boolean(payload?.ragSources?.length || payload?.qaHintAnswer);
    activeStreamAnswerHintBase =
      payload?.knowledgeMode === 'qa-direct'
        ? '题库直出'
        : payload?.answerMode === 'local-recall'
          ? '纯本地混合召回'
          : payload?.source === 'screenshot'
            ? `识题中${template}`
            : (hasRecalled ? '已召回，润色中' : '生成中') + template;
    els.answerHint.textContent = activeStreamAnswerHintBase;
    els.answerHint.removeAttribute('title');
    setStatus(
      'busy',
      payload?.knowledgeMode === 'qa-direct'
        ? '题库命中'
        : payload?.answerMode === 'local-recall'
          ? '本地召回'
          : '思考中',
    );
    renderAnswer('', { pending: true });
  });
  window.api.onAnswerDelta((payload) => {
    if (!activeAnswerId || Number(payload?.id) !== activeAnswerId) return;
    answerBuffer += payload?.delta || '';
    if (payload?.ttftMs != null && activeStreamAnswerHintBase) {
      els.answerHint.textContent = `${activeStreamAnswerHintBase} · 首字 ${formatDurationCompact(payload.ttftMs)}`;
    }
    syncAnswerControls();
    renderAnswer(answerBuffer, { pending: true });
    if (answerFollowTail) scrollAnswerTo(els.answer.scrollHeight);
  });
  window.api.onAnswerDone((payload) => {
    if (!activeAnswerId || Number(payload?.id) !== activeAnswerId) return;
    streaming = false;
    hideAlertBar('llm');
    answerBuffer = payload?.answer ?? '';
    const doneQuestion = String(payload?.question || '').trim();
    if (doneQuestion) lastAskedQuestion = doneQuestion;
    const timing = payload?.timing || null;
    if (payload?.telemetry && state) state.telemetry = payload.telemetry;
    renderAnswerKnowledgeMeta(payload || {}, { phase: 'done' });
    const compactTiming = formatStageTimingSummary(timing, { compact: true });
    const modePrefix =
      payload?.knowledgeMode === 'qa-direct'
        ? '题库直出'
        : payload?.knowledgeMode === 'local-recall'
          ? '纯本地召回'
          : payload?.knowledgeMode === 'profile-only'
            ? '仅简历LLM'
            : '';
    els.answerHint.textContent = [modePrefix, compactTiming].filter(Boolean).join(' · ');
    if (timing) {
      els.answerHint.title = formatStageTimingSummary(timing, { includeVad: true });
    } else {
      els.answerHint.removeAttribute('title');
    }
    if (!els.historyModal?.hidden) renderHistoryObserver();
    syncAnswerControls();
    renderAnswer(answerBuffer);
    if (!answerUserScrolled) scrollAnswerTo(0);
    setStatus(state?.audio?.active ? 'live' : '', state?.audio?.active ? '收音中' : '待机');
  });
  window.api.onAnswerError((payload) => {
    if (!activeAnswerId || Number(payload?.id) !== activeAnswerId) return;
    streaming = false;
    const mergedSources = Array.isArray(payload?.ragSources)
      ? payload.ragSources
      : activeRecallContext?.ragSources || [];
    const mergedQaMatch = payload?.qaMatch ?? activeRecallContext?.qaMatch ?? null;
    const mergedHint =
      typeof payload?.qaHintAnswer === 'string'
        ? payload.qaHintAnswer
        : activeRecallContext?.qaHintAnswer || '';
    renderAnswerKnowledgeMeta(
      {
        ...(activeRecallContext || {}),
        ...(payload || {}),
        ragSources: mergedSources,
        qaMatch: mergedQaMatch,
        qaHintAnswer: mergedHint,
      },
      { phase: 'error', errorMessage: payload?.message || '' },
    );
    showAlertBar({
      kind: 'llm',
      tone: 'error',
      message: `LLM：${payload?.message || '请求失败'}`,
      retryLabel: '重试作答',
      onRetry: retryLlmAnswer,
    });
    const hasRecall = mergedSources.length > 0 || Boolean(String(mergedHint).trim());
    if (!answerBuffer.trim() && hasRecall) {
      const notice = `**【大模型请求异常，已自动展示本地召回原文作答】**（${payload?.message || '网络波动'}），可点击上方「重试润色」恢复。`;
      const fallbackText = formatRecallFallbackMarkdown(mergedSources, mergedQaMatch, {
        qaHintAnswer: mergedHint,
        prefixNotice: notice,
      });
      answerBuffer = fallbackText;
      els.answerHint.textContent = 'LLM 异常 · 已用召回原文兜底';
      syncAnswerControls();
      setStatus('err', 'LLM 异常 · 已用召回兜底');
      toast('LLM 请求异常，已自动展示本地召回原文');
      renderAnswer(fallbackText);
      scrollAnswerTo(0);
      return;
    }
    if (answerBuffer.trim() && hasRecall) {
      els.answerHint.textContent = '回答未完成 · 已保留召回原文';
      syncAnswerControls();
      setStatus('err', '请求失败 · 召回原文可用');
      toast(`LLM 失败：${payload?.message || '请求失败'}（已展开召回原文）`);
      renderAnswer(answerBuffer, { pending: false });
      return;
    }
    els.answerHint.textContent = answerBuffer ? '回答未完成' : '';
    syncAnswerControls();
    setStatus('err', '请求失败');
    toast(`LLM 失败：${payload?.message || '请求失败'}`);
    const recovery = payload?.hint ? `\n\n处理建议：${payload.hint}` : '';
    renderAnswer(answerBuffer || `请求失败：${payload?.message || '未知错误'}${recovery}`);
  });
  window.api.onAnswerAborted((payload) => {
    if (!activeAnswerId || Number(payload?.id) !== activeAnswerId) return;
    streaming = false;
    els.answerHint.textContent = '';
    syncAnswerControls();
    if (answerBuffer) renderAnswer(answerBuffer, { pending: false });
    const [kind, text] = idleStatus();
    setStatus(kind, text);
  });
  window.api.onCaptureStarted(({ analyze }) => {
    if (analyze) {
      visionContext = null;
      $('btnVisionSource').hidden = true;
      closeVisionModal();
    }
    setStatus('busy', analyze ? '识题中' : '截屏中');
    toast(analyze ? '正在截屏并识别题目…' : '正在截屏…');
  });
  window.api.onCaptureCancelled(() => {
    const [kind, text] = idleStatus();
    setStatus(kind, text);
    toast('已取消截图');
  });
  window.api.onCaptureDone((result) => {
    const [kind, text] = idleStatus();
    setStatus(kind, text);
    if (result.analyze) toast('截图已获取，正在识别题目…');
    else if (result.url) toast('已上传：' + result.url);
    else if (result.uploadError) toast('已保存本地，上传失败：' + result.uploadError);
    else toast(`${result.scope === 'region' ? '局部' : '屏幕'}截图已保存`);
  });
  window.api.onCaptureError(({ message }) => {
    setStatus('err', '截屏失败');
    toast('截屏失败：' + message);
  });
  window.api.onVisionContext((payload) => {
    visionContext = payload;
    $('btnVisionSource').hidden = false;
    els.answerHint.textContent =
      payload.mode === 'vision' ? '视觉识题' : 'OCR 完成';
    const count = payload.ocrText ? `${payload.ocrText.length} 字` : '图像直读';
    const gate = payload.gate?.status === 'not-question' ? ' · 未发现题目' : '';
    toast(`识别依据已就绪：${count}${gate}`);
  });
  window.api.onVisionSkipped((payload) => {
    markCurrentTranscriptItem(null);
    streaming = false;
    answerBuffer = '';
    els.answerHint.textContent = '';
    syncAnswerControls();
    setStatus('', '未识别题目');
    toast(payload.message || '未识别到明显题目，已跳过 LLM');
    renderAnswer(
      '未识别到明显题目，已跳过 LLM。\n\n' +
        '请重新框选题干区域；如果这是代码、图表或特殊排版题目，' +
        '可以直接点击下方按钮忽略闸门并作答，或在设置中关闭“截图题目闸门”。',
    );
    if (payload?.canRetry !== false) {
      const actions = document.createElement('div');
      actions.className = 'skipped-actions';
      actions.innerHTML =
        '<button class="pill retry-btn" id="btnBypassGate" type="button">忽略闸门并作答</button>';
      els.answer.appendChild(actions);
    }
  });
  window.api.onVisionError(({ message }) => {
    streaming = false;
    els.answerHint.textContent = '';
    syncAnswerControls();
    setStatus('err', '识题失败');
    toast(`截图识题失败：${message}`);
    renderAnswer(`截图识题失败：${message || '未知错误'}`);
  });
}

// ============ 工作台桥接 ============
// 工作台页面（src/renderer/views/*.js）只依赖 shell 传进来的 ctx；需要复用浮窗里已有的
// DOM / 逻辑时，通过这里的桥接函数拿到。后续把某个页面的逻辑从 app.js 抽出去时，
// 只需要改这里的实现，页面文件不用动。
function reparentInto(container, nodes) {
  const restores = nodes.map((node) => {
    const parent = node.parentNode;
    const next = node.nextSibling;
    container.appendChild(node);
    return () => {
      if (!parent) return;
      if (next && next.parentNode === parent) parent.insertBefore(node, next);
      else parent.appendChild(node);
    };
  });
  return () => {
    for (const restore of restores) restore();
  };
}

function createWorkspaceBridge() {
  return {
    toast,
    shortcutLabels: SHORTCUT_LABELS,
    formatAccelerator: acceleratorToKeys,
    serviceHealthText,
    serviceHealthClass,

    setEscapeHandler(handler) {
      workspaceEscapeHandler = typeof handler === 'function' ? handler : null;
    },

    // 常驻错误条与 toast 在工作台里是全局的（任何页面都要看得到）
    adoptGlobals({ alertSlot, toastSlot } = {}) {
      if (alertSlot && els.alertBar) alertSlot.appendChild(els.alertBar);
      if (toastSlot && els.toast) toastSlot.appendChild(els.toast);
    },

    // 设置：复用设置弹窗（5 个分类页签保留在工作台页面里）
    mountSettings(container) {
      const restore = reparentInto(container, [els.settings]);
      // 题库相关的设置都在题库页（行内「设置」面板）；这里只挂设置弹窗本身
      void openSettings();
      return async () => {
        await closeSettings();
        restore();
      };
    },

    // 题库：把「题库与RAG」分组从设置里搬出来，逻辑仍在 app.js
    mountKnowledge(container) {
      // 搬「高频题库管理」与「离线简历 / 面经文档（RAG）」；RAG 策略留在设置 → RAG 策略
      const fieldsets = Array.from(
        document.querySelectorAll('#settings fieldset[data-bank-section]'),
      );
      const hiddenStates = fieldsets.map((fieldset) => fieldset.getAttribute('data-tab-hidden'));
      const restore = reparentInto(container, fieldsets);
      for (const fieldset of fieldsets) fieldset.removeAttribute('data-tab-hidden');
      if (state?.config) populateSettingsForm(state.config);
      void loadKnowledgePanel();
      return () => {
        fieldsets.forEach((fieldset, index) => {
          if (hiddenStates[index] === null) fieldset.removeAttribute('data-tab-hidden');
          else fieldset.setAttribute('data-tab-hidden', hiddenStates[index]);
        });
        restore();
      };
    },

    // 题库页：行内开关与设置面板的单项即时保存
    saveKnowledge: (patch) => saveKnowledgeKeys(patch),

    // 模型配置：把四类模型的「连接」分组与服务状态搬出来，保存逻辑沿用 app.js
    mountModels(container) {
      const order = ['llm', 'asr', 'vector', 'vision'];
      const conn = order
        .map((section) =>
          document.querySelector(`#settings fieldset[data-models-section="${section}"]`),
        )
        .filter(Boolean);
      const serviceFieldset = document.querySelector('#settings fieldset[data-models-page="1"]');
      const nodes = [...conn, serviceFieldset].filter(Boolean);
      const hiddenStates = nodes.map((node) => node.getAttribute('data-tab-hidden'));
      const restore = reparentInto(container, nodes);
      for (const node of nodes) node.removeAttribute('data-tab-hidden');
      if (state?.config) populateSettingsForm(state.config);
      void checkServices(false);
      return () => {
        nodes.forEach((node, index) => {
          if (hiddenStates[index] === null) node.removeAttribute('data-tab-hidden');
          else node.setAttribute('data-tab-hidden', hiddenStates[index]);
        });
        restore();
      };
    },

    markSettingsDirty,
    isSettingsDirty: () => settingsDirty,
    confirm: (options) => confirmDialog(options),
    renderMarkdown: (text) => answerHtml(text),
    refreshModelSettings() {
      if (state?.config) populateSettingsForm(state.config);
    },
    async saveModelSettings() {
      const ok = await saveSettingsFromUi({ closeAfter: false });
      if (ok) toast('模型连接已保存');
      return {
        ok,
        error: ok ? '' : els.settingsError?.textContent?.trim() || '保存失败',
      };
    },
  };
}

// 悬浮窗「面试设置」面板：三个模式复用已有隐藏控件的 change 处理器（不重复保存逻辑），只多一个录音开关
function syncOverlaySettings(force = false) {
  if (WORKSPACE_MODE) return;
  const panel = $('overlaySettings');
  if (!panel) return;
  const cfg = state?.config || {};
  const capture = $('ovCaptureMode');
  const captureMode = state?.audio?.captureMode || cfg.audio?.captureMode;
  if (capture && document.activeElement !== capture) {
    capture.value = captureMode === 'single-manual' ? 'single-manual' : 'channel';
  }
  const answer = $('ovAnswerMode');
  if (answer) {
    const mode = normalizeAnswerMode(cfg.llm?.answerMode);
    if (force || (answerModeSaving === 0 && document.activeElement !== answer)) answer.value = mode;
    $('ovAnswerModeHelp').textContent = ANSWER_MODES[normalizeAnswerMode(answer.value || mode)].description;
  }
  const candidate = $('ovCandidate');
  const source = els.candidateSelect;
  if (candidate && source) {
    if (candidate.dataset.sig !== source.innerHTML) {
      candidate.innerHTML = source.innerHTML;
      candidate.dataset.sig = source.innerHTML;
    }
    if (document.activeElement !== candidate) candidate.value = source.value;
  }
  const keep = $('ovKeepRecording');
  if (keep && document.activeElement !== keep) keep.checked = cfg.recording?.keepEnabled !== false;
  const title = $('ovSessionTitle');
  if (title) {
    const session = state?.session || {};
    title.textContent = session.ephemeral
      ? `临时 · ${session.title || ''}`
      : session.title || '（尚未开始）';
    title.title = title.textContent;
  }
}

function setOverlaySettingsOpen(open) {
  const panel = $('overlaySettings');
  const button = $('btnOverlaySettings');
  if (!panel || !button) return;
  panel.hidden = !open;
  button.setAttribute('aria-expanded', String(open));
  button.classList.toggle('on', open);
  if (open) syncOverlaySettings();
}

function bindOverlaySettings() {
  if (WORKSPACE_MODE) return;
  const button = $('btnOverlaySettings');
  const panel = $('overlaySettings');
  if (!button || !panel) return;
  button.addEventListener('click', () => setOverlaySettingsOpen(panel.hidden));
  $('btnCloseOverlaySettings')?.addEventListener('click', () => setOverlaySettingsOpen(false));
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.key !== 'Escape' || panel.hidden) return;
      event.stopPropagation();
      setOverlaySettingsOpen(false);
    },
    true,
  );
  document.addEventListener('click', (event) => {
    if (panel.hidden) return;
    if (panel.contains(event.target) || button.contains(event.target)) return;
    setOverlaySettingsOpen(false);
  });
  const forward = (fromId, target) => {
    $(fromId)?.addEventListener('change', () => {
      if (!target) return;
      target.value = $(fromId).value;
      target.dispatchEvent(new Event('change', { bubbles: true }));
    });
  };
  forward('ovCaptureMode', $('audioCaptureMode'));
  forward('ovAnswerMode', els.answerModeSelect);
  forward('ovCandidate', els.candidateSelect);
  $('ovKeepRecording')?.addEventListener('change', async () => {
    const keepEnabled = $('ovKeepRecording').checked;
    if (state?.config?.recording) state.config.recording.keepEnabled = keepEnabled;
    try {
      const res = await window.api.saveConfig({ recording: { keepEnabled } });
      if (res?.config && state) state.config = res.config;
      toast(keepEnabled ? '已开启保存面试录音（收音中要重新开始收音才生效）' : '已关闭保存面试录音：立即生效');
    } catch (error) {
      if (state?.config?.recording) state.config.recording.keepEnabled = !keepEnabled;
      $('ovKeepRecording').checked = !keepEnabled;
      toast(`切换录音失败：${error.message}`);
    }
  });
  $('ovOpenWorkspace')?.addEventListener('click', () => {
    setOverlaySettingsOpen(false);
    void window.api.openWorkspace?.('');
  });
  window.api.onState?.(() => syncOverlaySettings());
}

async function boot() {
  bind();
  subscribe();
  bindOverlaySettings();
  syncAnswerControls();
  applyState(await window.api.getState());
  syncOverlaySettings();
  if (WORKSPACE_MODE) {
    await mountWorkspace({
      bridge: createWorkspaceBridge(),
      initialView: new URLSearchParams(window.location.search).get('view') || '',
    });
    return;
  }
  els.question.focus();
}

// 悬浮窗已去掉「设置」按钮：自动化测试与控制台调试通过这个钩子打开设置 / 历史
if (!WORKSPACE_MODE) {
  window.__ID_OVERLAY__ = {
    openSettings: () => openSettings(),
    openHistory: () => openHistory(),
    closeSettings: () => closeSettings(),
  };
}

boot().catch((error) => {
  document.body.innerHTML = `<pre style="color:#c64545;padding:20px">启动失败：${error.message}</pre>`;
});
