// 工作台 UI 自检：逐页挂载、截图，并验证 IPC 信任、状态广播、页面清理与 Esc 行为。
// 由 `npm run workspace:ui-test`（electron . --workspace-ui-test）触发。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { ipcMain } from 'electron';
import { appendHistory, deleteHistorySession } from '../src/main/history.mjs';
import { getConfig } from '../src/main/config.mjs';
import { deleteRagDoc, upsertRagDoc } from '../src/main/knowledge.mjs';
import { deleteModelPreset, modelPresetsPath } from '../src/main/model-presets.mjs';

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check, timeoutMs = 8000, stepMs = 100) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) return true;
    } catch (error) {
      lastError = error;
    }
    await delay(stepMs);
  }
  throw lastError || new Error('waitFor 超时');
}

export async function runWorkspaceUiTest({ app, openWorkspace, getWorkspaceWindow, mainWindow }) {
  const consoleErrors = [];
  const pageErrors = [];
  const failures = [];

  // 每个步骤单独记错，最后一次性汇总，方便定位是哪一页 / 哪一步坏了
  async function step(name, run) {
    try {
      return await run();
    } catch (error) {
      failures.push(`${name}: ${error?.message || error}`);
      return null;
    }
  }

  openWorkspace('home');
  const win = getWorkspaceWindow();
  if (!win) throw new Error('工作台窗口未创建');

  win.webContents.on('console-message', (...args) => {
    const event = args[0];
    const level = typeof args[1] === 'number' ? args[1] : event?.level;
    const message = typeof args[1] === 'string' ? args[1] : (args[2] ?? event?.message);
    if (Number(level) >= 3) consoleErrors.push(String(message));
  });
  win.webContents.on('page-error', (error) => {
    pageErrors.push(error?.message || String(error));
  });

  await step('等待外壳就绪', () =>
    waitFor(() => win.webContents.executeJavaScript('Boolean(window.__ID_WORKSPACE__)')),
  );

  // 记录每个 IPC 调用失败的名字（contextBridge 对象若不可写会自动跳过）
  await win.webContents.executeJavaScript(`(() => {
    window.__wsIpcFailures = [];
    try {
      for (const [name, fn] of Object.entries(window.api)) {
        if (typeof fn !== 'function') continue;
        const wrapped = (...args) => {
          try {
            const result = fn(...args);
            if (result && typeof result.catch === 'function') {
              result.catch((error) => window.__wsIpcFailures.push(name + ': ' + error.message));
            }
            return result;
          } catch (error) {
            window.__wsIpcFailures.push(name + ' (同步): ' + error.message);
            throw error;
          }
        };
        window.api[name] = wrapped;
      }
    } catch (error) {
      window.__wsIpcFailures.push('patch-skipped: ' + error.message);
    }
  })()`);

  const viewIds = (await win.webContents.executeJavaScript(
    'window.__ID_WORKSPACE__.ctx.navItems.map((item) => item.id)',
  )) || [];
  const go = (id) =>
    win.webContents.executeJavaScript(`window.__ID_WORKSPACE__.navigate(${JSON.stringify(id)})`);

  const views = {};
  for (const id of viewIds) {
    await step(`挂载 ${id}`, async () => {
      await go(id);
      await delay(500);
      views[id] = await win.webContents.executeJavaScript(`(() => {
        const host = document.getElementById('wsHost');
        const view = host.querySelector('.ws-view');
        const doc = document.documentElement;
        return {
          mounted: Boolean(view),
          error: host.querySelector('.ws-error')?.textContent || '',
          title: document.getElementById('wsTitle')?.textContent || '',
          activeNav: document.querySelector('.ws-nav-item.active')?.dataset.wsView || '',
          overflowX: doc.scrollWidth - doc.clientWidth,
          text: (view?.innerText || '').replace(/\\s+/g, ' ').slice(0, 160),
        };
      })()`);
      const shotPath = path.join(app.getPath('userData'), `workspace-${id}.png`);
      const image = await win.webContents.capturePage();
      fs.writeFileSync(shotPath, image.toPNG());
      views[id].screenshot = shotPath;
    });
  }

  await step('主页启动底栏与模型保存栏', async () => {
    const [originalWidth, originalHeight] = win.getSize();
    const originalTheme = await win.webContents.executeJavaScript('window.api.getState().then((state) => state.config.window.theme)');
    const setTheme = async (theme) => {
      await win.webContents.executeJavaScript(`window.api.saveConfig({ window: { theme: ${JSON.stringify(theme)} } })`);
      if (theme !== 'auto') {
        await waitFor(() => win.webContents.executeJavaScript(`document.documentElement.dataset.theme === ${JSON.stringify(theme)}`));
      }
    };
    try {
      await go('home');
      for (const [width, height, theme] of [[1280, 800, 'light'], [1600, 1000, 'dark']]) {
        win.setSize(width, height);
        await setTheme(theme);
        await delay(150);
        const layout = await win.webContents.executeJavaScript(`(() => {
          const host = document.getElementById('wsHost');
          host.scrollTop = 0;
          const button = document.getElementById('homeBtnStart');
          const rect = button.getBoundingClientRect();
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
          return {
            scroll: host.scrollTop,
            intro: document.getElementById('homeCheckIntro').getClientRects().length > 0,
            visible: rect.width > 0 && rect.bottom <= host.getBoundingClientRect().bottom && button.contains(hit),
            summary: document.getElementById('homeLaunchSummary').textContent,
          };
        })()`);
        if (!layout.intro || layout.scroll !== 0 || !layout.visible || !layout.summary.includes('录音')) {
          failures.push(`主页 ${width}×${height} 启动按钮应在首屏可点击（${JSON.stringify(layout)}）`);
        }
        const shot = await win.webContents.capturePage();
        fs.writeFileSync(path.join(app.getPath('userData'), `home-${width}x${height}-${theme}.png`), shot.toPNG());
      }
      await go('models');
      const states = await win.webContents.executeJavaScript(`(async () => {
        const host = document.getElementById('wsHost');
        const footer = document.querySelector('.mp-footer');
        const lastField = document.querySelector('#mpModelsHost fieldset:last-of-type');
        const states = [];
        for (const fraction of [0, 0.5, 1]) {
          host.scrollTop = Math.round((host.scrollHeight - host.clientHeight) * fraction);
          await new Promise(requestAnimationFrame);
          const rect = footer.getBoundingClientRect();
          const bottom = host.getBoundingClientRect().bottom;
          states.push({
            gap: Math.round(bottom - rect.bottom),
            lastVisible: lastField.getBoundingClientRect().bottom <= rect.top,
          });
        }
        return states;
      })()`);
      if (states.some(({ gap }) => gap > 1) || !states.at(-1).lastVisible) {
        failures.push(`保存栏下方应无内容露出，最后一组应能滚到保存栏上方（${JSON.stringify(states)}）`);
      }
    } finally {
      win.setSize(originalWidth, originalHeight);
      await setTheme(originalTheme);
    }
  });

  // 工作台窗口必须能调用主窗口名下的 IPC
  const ipcFromWorkspace = await step('工作台 IPC', () =>
    win.webContents.executeJavaScript(
      'window.api.getState().then((state) => Boolean(state && state.config && state.window))',
    ),
  );

  // 悬浮窗不受影响
  const overlayIntact = await step('悬浮窗 DOM', () =>
    mainWindow.webContents.executeJavaScript(
      "Boolean(document.querySelector('.shell main.panels')) && !document.body.classList.contains('ws-mode')",
    ),
  );

  // 面试会议：面板搬进页面，离开后还原
  const meetingHasPanels = await step('面试会议挂载面板', async () => {
    await go('meeting');
    await delay(400);
    return win.webContents.executeJavaScript(
      "Boolean(document.querySelector('#meetingHost main.panels') && document.querySelector('#meetingHost footer.composer'))",
    );
  });

  // 面试会议页与悬浮窗一致：三项设置只在主页改，这里只留只读摘要
  const meetingLite = await step('面试会议页隐藏三项设置', () =>
    win.webContents.executeJavaScript(`(() => {
      const host = document.getElementById('meetingHost');
      const hidden = (selector) => {
        const el = host.querySelector(selector);
        return Boolean(el) && getComputedStyle(el).display === 'none';
      };
      const summary = host.querySelector('#liteSummary');
      return {
        captureModeHidden: hidden('.capture-mode'),
        answerModeHidden: hidden('#answerModeSelect'),
        candidateHidden: hidden('#candidateSelect'),
        barHidden: hidden('#captureBar'),
        interviewerInComposer: Boolean(host.querySelector('footer.composer #btnInterviewer')),
        switchInComposer: Boolean(host.querySelector('footer.composer #btnSwitchInterviewer')),
        resizer: Boolean(host.querySelector('#panelResizer')),
        channelsAfterComposer: (() => {
          const channels = host.querySelector('#audioChannels');
          const composer = host.querySelector('footer.composer');
          return Boolean(channels && composer) &&
            (composer.compareDocumentPosition(channels) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        })(),
        manual: document.body.classList.contains('capture-manual'),
        summaryVisible: Boolean(summary) && getComputedStyle(summary).display !== 'none',
        summaryText: summary?.textContent || '',
      };
    })()`),
  );
  const panelsRestored = await step('离开面试会议后面板还原', async () => {
    await go('home');
    await delay(400);
    return win.webContents.executeJavaScript(
      "Boolean(document.querySelector('.shell main.panels') && document.querySelector('.shell footer.composer'))",
    );
  });

  // 题库：搬「高频题库管理」与「离线文档」两行；策略项搬进各行的「设置」面板，设置页只留指引
  const bankFieldsetCount = await step('题库页搬两组', async () => {
    await go('bank');
    await delay(500);
    return win.webContents.executeJavaScript(
      "document.querySelectorAll('#bankHost fieldset[data-bank-section]').length",
    );
  });
  const knowledgeBackInSettings = await step('题库页还原到设置', async () => {
    await go('settings');
    await delay(600);
    return win.webContents.executeJavaScript(
      "document.querySelectorAll('#settings fieldset[data-settings-tab=\"knowledge\"]').length",
    );
  });

  // 题库页：没有分组；导入 / 添加面板默认收起，点按钮才展开
  const qaBank = await step('题库页题目与折叠面板', async () => {
    await go('bank');
    await delay(400);
    await win.webContents.executeJavaScript(`(async () => {
      await window.api.clearQaItems();
      for (const item of [
        { question: 'Redis 持久化怎么做？', answer: 'RDB + AOF 混合。' },
        { question: 'MySQL 索引最左前缀是什么？', answer: '按列顺序匹配。' },
        { question: 'Kafka 怎么保证不丢消息？', answer: 'acks=all + 副本。' },
      ]) {
        await window.api.addQaItem(item);
      }
      return true;
    })()`);
    await go('settings');
    await delay(300);
    await go('bank');
    await delay(700);

    const state = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const hidden = (id) => getComputedStyle(document.getElementById(id)).display === 'none';
      const panels = () => ({ import: hidden('qaPanelImport'), add: hidden('qaPanelAdd') });
      for (const id of ['qa', 'rag']) {
        const rowHead = document.querySelector('[data-bank-row-toggle="' + id + '"]');
        if (rowHead && rowHead.getAttribute('aria-expanded') === 'false') rowHead.click();
      }
      await wait(150);
      const rowCount = () => document.querySelectorAll('#qaItemList .knowledge-row').length;

      const batchVisible = () => ['qaBatchCount', 'btnDeleteSelectedQa', 'btnClearQaSelection'].every((id) => !hidden(id));
      const batchHidden = () => ['qaBatchCount', 'btnDeleteSelectedQa', 'btnClearQaSelection'].every(hidden);
      const initial = {
        rows: rowCount(),
        batchHidden: batchHidden(),
        panels: panels(),
        groupBar: Boolean(document.getElementById('qaGroupBar')),
        groupTools: Boolean(document.getElementById('qaGroupTools')),
        chips: document.querySelectorAll('#qaItemList .qa-chip').length,
        joins: document.querySelectorAll('#qaItemList select[data-qa-join]').length,
        exportLabel: document.getElementById('btnExportQaFile').textContent.trim(),
        clearVisible: !hidden('btnClearQaItems'),
        bankFieldsets: document.querySelectorAll('#bankHost fieldset').length,
        docsOnBank: Boolean(document.querySelector('#bankHost #ragDocList')),
        settingsOnBank: Boolean(document.querySelector('#bankHost #knowledgeQaSimilarity')),
        masterSwitchOnBank: Boolean(document.querySelector('#bankHost #knowledgeEnabled')),
      };

      document.getElementById('btnQaToggleImport').click();
      await wait(200);
      const importOpen = {
        panels: panels(),
        expanded: document.getElementById('btnQaToggleImport').getAttribute('aria-expanded'),
        hasPosition: Boolean(document.getElementById('qaImportPositionSelect')),
      };
      document.querySelector('#qaPanelImport [data-qa-panel-close="import"]').click();
      await wait(150);
      const importClosed = hidden('qaPanelImport');

      document.getElementById('btnQaToggleAdd').click();
      await wait(200);
      const addOpen = {
        panels: panels(),
        expanded: document.getElementById('btnQaToggleAdd').getAttribute('aria-expanded'),
        hasQuestion: Boolean(document.getElementById('qaQuestionInput')),
      };
      document.getElementById('qaQuestionInput').value = 'Go 的 GMP 模型是什么？';
      document.getElementById('qaAnswerInput').value = 'G-M-P：goroutine、machine、processor。';
      document.getElementById('btnAddQaItem').click();
      await wait(700);
      const afterAdd = {
        rows: rowCount(),
        inputCleared: document.getElementById('qaQuestionInput').value === '',
      };
      document.querySelector('#qaPanelAdd [data-qa-panel-close="add"]').click();
      await wait(150);
      const addClosed = hidden('qaPanelAdd');

      const select = document.querySelector('#qaItemList input[data-qa-select]');
      select.click();
      const selected = batchVisible() && document.getElementById('qaBatchCount').textContent === '已选 1 题';
      select.click();
      const deselected = batchHidden();

      const openDelete = () => document.querySelector('#qaItemList button[data-del-qa-id]')?.click();
      openDelete();
      const asksToDelete = !hidden('confirmModal') && document.getElementById('confirmMessage').textContent.includes('Go 的 GMP 模型是什么？');
      document.getElementById('btnConfirmCancel').click();
      await wait(120);
      const cancelled = hidden('confirmModal') && rowCount() === afterAdd.rows;
      openDelete();
      document.getElementById('btnConfirmOk').click();
      await wait(600);
      const afterDelete = { rows: rowCount(), selected, deselected, asksToDelete, cancelled };

      return { initial, importOpen, importClosed, addOpen, afterAdd, addClosed, afterDelete };
    })()`);

    const bankShot = path.join(app.getPath('userData'), 'qa-bank-view.png');
    fs.writeFileSync(bankShot, (await win.webContents.capturePage()).toPNG());

    await win.webContents.executeJavaScript('window.api.clearQaItems().then(() => true)');
    return { ...state, bankShot };
  });

  // 题库页：离线文档（RAG）——「导入文档」按钮展开面板；文档行支持 预览 / 打开原文件 / 更改预设 / 更新 / 删除
  const bankDocs = await step('题库页离线文档', async () => {
    await go('bank');
    await delay(600);
    const before = await win.webContents.executeJavaScript(`(() => {
      const host = document.getElementById('bankHost');
      const hidden = (id) => getComputedStyle(document.getElementById(id)).display === 'none';
      const ragHead = document.querySelector('[data-bank-row-toggle="rag"]');
      if (ragHead && ragHead.getAttribute('aria-expanded') === 'false') ragHead.click();
      return {
        list: Boolean(host.querySelector('#ragDocList')),
        toggle: Boolean(host.querySelector('#btnRagToggleImport')),
        panelHidden: hidden('ragPanelImport'),
        expanded: host.querySelector('#btnRagToggleImport')?.getAttribute('aria-expanded') || '',
        legends: Array.from(host.querySelectorAll('fieldset > legend')).map((el) => el.textContent.trim()),
        rows: host.querySelectorAll('#ragDocList .knowledge-row').length,
      };
    })()`);

    const added = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const hidden = (id) => getComputedStyle(document.getElementById(id)).display === 'none';
      document.getElementById('btnRagToggleImport').click();
      await wait(250);
      const panelOpen = {
        visible: !hidden('ragPanelImport'),
        expanded: document.getElementById('btnRagToggleImport').getAttribute('aria-expanded'),
        hasTitle: Boolean(document.getElementById('ragDocTitleInput')),
        hasTest: Boolean(document.getElementById('btnTestRag')),
      };
      document.getElementById('ragDocTitleInput').value = '题库页文档测试';
      document.getElementById('ragDocContentInput').value = 'Redis 持久化：RDB 快照 + AOF 日志，混合模式兼顾恢复速度与数据安全。';
      document.getElementById('btnAddRagDoc').click();
      await wait(1200);
      const rows = Array.from(document.querySelectorAll('#bankHost #ragDocList .knowledge-row'));
      return {
        panelOpen,
        panelClosedAfterAdd: hidden('ragPanelImport'),
        rows: rows.length,
        titles: rows.map((row) => row.querySelector('.knowledge-row-title')?.textContent.trim() || ''),
        inputCleared: document.getElementById('ragDocTitleInput').value === '',
        actions: Array.from(rows[0]?.querySelectorAll('.knowledge-row-actions button') || []).map((el) =>
          el.textContent.trim(),
        ),
        openDisabled: Boolean(rows[0]?.querySelector('button[data-rag-act="open"]')?.disabled),
      };
    })()`);

    const docOps = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const row = () => document.querySelector('#bankHost #ragDocList .knowledge-row');
      const act = (name) => row()?.querySelector('button[data-rag-act="' + name + '"]');

      act('preview').click();
      await wait(800);
      const previewText = document.querySelector('#bankHost #ragDocList .rag-preview')?.textContent || '';
      const previewLabel = act('preview').textContent.trim();
      act('preview').click();
      await wait(200);
      const previewClosed = !document.querySelector('#bankHost #ragDocList .rag-preview');

      act('meta').click();
      await wait(250);
      const editor = document.querySelector('#bankHost #ragDocList .rag-meta-editor');
      const metaOpen = Boolean(editor);
      const categorySelect = editor?.querySelector('select[data-rag-meta-category]');
      const positionSelect = editor?.querySelector('select[data-rag-meta-position]');
      if (categorySelect) categorySelect.value = 'resume';
      act('meta-save').click();
      await wait(900);
      const metaSaved = {
        editorClosed: !document.querySelector('#bankHost #ragDocList .rag-meta-editor'),
        meta: row()?.querySelector('.knowledge-row-meta')?.textContent || '',
      };

      const id = act('preview')?.dataset.ragId || '';
      const replaced = await window.api.replaceRagDoc({
        id,
        content: '# 新版\\n改成 MySQL 索引与事务。',
        filename: 'updated.md',
      });
      await wait(200);
      return {
        previewText: previewText.slice(0, 60),
        previewLabel,
        previewClosed,
        metaOpen,
        hasPositionSelect: Boolean(positionSelect),
        metaSaved,
        replacedOk: Boolean(replaced?.ok),
        replacedTitle: replaced?.doc?.title || '',
      };
    })()`);

    const deleted = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      document.querySelector('#bankHost #ragDocList button[data-del-rag-id]')?.click();
      await wait(900);
      return { rows: document.querySelectorAll('#bankHost #ragDocList .knowledge-row').length };
    })()`);

    await go('settings');
    await delay(600);
    const inSettings = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const visible = (selector) =>
        Array.from(document.querySelectorAll(selector))
          .filter((el) => getComputedStyle(el).display !== 'none')
          .map((el) => el.querySelector('legend')?.textContent.trim() || '');
      document.querySelector('.settings-tab[data-tab-target="data"]')?.click();
      await wait(500);
      const list = document.querySelector('#settings #ragDocList');
      const docsFieldset = list?.closest('fieldset') || null;
      const dataVisible = visible('#settings fieldset[data-settings-tab="data"]');
      document.querySelector('.settings-tab[data-tab-target="system"]')?.click();
      await wait(400);
      return {
        list: Boolean(list),
        docsVisible: Boolean(docsFieldset) && getComputedStyle(docsFieldset).display !== 'none',
        tab: document.querySelector('.settings-tab[data-tab-target="data"]')?.textContent.trim() || '',
        systemTab: document.querySelector('.settings-tab[data-tab-target="system"]')?.textContent.trim() || '',
        knowledgeTab: Boolean(document.querySelector('.settings-tab[data-tab-target="knowledge"]')),
        dataVisible,
        systemVisible: visible('#settings fieldset[data-settings-tab="system"]'),
        knowledgeFieldsets: document.querySelectorAll('#settings fieldset[data-settings-tab="knowledge"]').length,
      };
    })()`);
    return { before, added, docOps, deleted, inSettings };
  });

  // 题库页：两行可折叠；行右侧开关与「设置」面板都是单项即时保存
  const bankRows = await step('题库页折叠行与行内设置', async () => {
    await go('bank');
    await delay(700);
    return win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const head = (id) => document.querySelector('[data-bank-row-toggle="' + id + '"]');
      const body = (id) => document.getElementById(id === 'qa' ? 'bankBodyQa' : 'bankBodyRag');
      const panel = (id) => document.getElementById(id === 'qa' ? 'bankSettingsQa' : 'bankSettingsRag');
      const shown = (el) => Boolean(el) && getComputedStyle(el).display !== 'none';
      const readConfig = async () => (await window.api.getState())?.config?.knowledge || {};
      const setOpen = async (id, open) => {
        const el = head(id);
        if (!el) return;
        if ((el.getAttribute('aria-expanded') === 'true') !== open) {
          el.click();
          await wait(150);
        }
      };

      await setOpen('qa', true);
      await setOpen('rag', false);
      const simBefore = (await readConfig()).qaMinSimilarity;
      const initial = {
        qaOpen: shown(body('qa')),
        ragOpen: shown(body('rag')),
        qaSummary: document.getElementById('bankSummaryQa')?.textContent.trim() || '',
        ragSummary: document.getElementById('bankSummaryRag')?.textContent.trim() || '',
        qaSwitch: document.getElementById('bankQaEnabled')?.checked,
        ragSwitch: document.getElementById('bankRagEnabled')?.checked,
        settingsOnBank: Boolean(document.getElementById('knowledgeQaSimilarity')),
        masterSwitch: Boolean(document.getElementById('knowledgeEnabled')),
      };

      await setOpen('rag', true);
      const afterOpen = { ragOpen: shown(body('rag')), qaStillOpen: shown(body('qa')) };

      document.querySelector('[data-bank-settings="rag"]').click();
      await wait(150);
      const panelOpen = {
        panel: shown(panel('rag')),
        rowOpen: shown(body('rag')),
        expanded: document.querySelector('[data-bank-settings="rag"]').getAttribute('aria-expanded'),
      };
      document.querySelector('[data-bank-settings-close="rag"]').click();
      await wait(120);
      const panelClosed = !shown(panel('rag'));

      const qaSwitch = document.getElementById('bankQaEnabled');
      qaSwitch.click();
      await wait(700);
      const afterOff = {
        saved: (await readConfig()).qaEnabled,
        offNote: shown(document.getElementById('bankOffNoteQa')),
        fieldsetOff: Boolean(qaSwitch.closest('fieldset')?.classList.contains('is-off')),
      };
      qaSwitch.click();
      await wait(700);
      const afterOn = {
        saved: (await readConfig()).qaEnabled,
        offNote: shown(document.getElementById('bankOffNoteQa')),
      };

      const sim = document.getElementById('knowledgeQaSimilarity');
      sim.value = '0.8';
      sim.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(700);
      const simSaved = (await readConfig()).qaMinSimilarity;
      sim.value = String(simBefore);
      sim.dispatchEvent(new Event('change', { bubbles: true }));
      await wait(700);
      const simRestored = (await readConfig()).qaMinSimilarity;

      await setOpen('rag', false);
      return { initial, afterOpen, panelOpen, panelClosed, afterOff, afterOn, simBefore, simSaved, simRestored };
    })()`);
  });

  // 主页：召回范围由画像预设决定，主页不再有召回题库分组下拉
  const homeRecall = await step('主页没有召回分组下拉', async () => {
    await go('home');
    await delay(900);
    return win.webContents.executeJavaScript(`(() => ({
      select: Boolean(document.getElementById('homeRecallGroup')),
      hint: Boolean(document.getElementById('homeRecallHint')),
      fields: Array.from(document.querySelectorAll('.home-field-label')).map((el) => el.textContent),
    }))()`);
  });

  // 关于页：版本、项目地址、Star 请求；检查更新只在点击时联网
  const aboutPage = await step('关于页与检查更新', async () => {
    await go('about');
    await delay(700);
    const initial = await win.webContents.executeJavaScript(`(() => {
      const status = document.getElementById('aboutUpdateStatus');
      return {
        navLabels: Array.from(document.querySelectorAll('.ws-nav-item .ws-nav-label')).map((el) => el.textContent.trim()),
        version: document.getElementById('aboutVersion')?.textContent.trim() || '',
        repo: document.getElementById('aboutOpenRepo')?.textContent.trim() || '',
        checkButton: Boolean(document.getElementById('aboutCheckUpdate')),
        statusIdle: status?.textContent.trim() || '',
        star: document.querySelector('.about-star')?.textContent.replace(/\\s+/g, ' ').trim() || '',
      };
    })()`);
    // 主进程在 --workspace-ui-test 下不联网：按调用顺序返回「已是最新 / 有新版 / 本机回环」
    const after = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const status = document.getElementById('aboutUpdateStatus');
      const button = document.getElementById('aboutCheckUpdate');
      const notes = document.getElementById('aboutUpdateNotes');
      const releases = document.getElementById('aboutOpenReleases');
      const settle = async () => {
        for (let i = 0; i < 30 && button.disabled; i += 1) await wait(100);
      };

      button.click();
      const pending = status.textContent.trim();
      await settle();
      const latest = { text: status.textContent.trim(), enabled: !button.disabled };

      button.click();
      await settle();
      const newer = {
        text: status.textContent.trim(),
        notesHidden: notes.hidden,
        notes: notes.textContent.trim(),
        releases: releases.textContent.trim(),
      };

      button.click();
      await settle();
      const localOnly = status.textContent.trim();

      return { pending, latest, newer, localOnly };
    })()`);
    return { initial, after };
  });

  // 主页四张信息卡已删除（运行状态 / 向量服务 / 快捷键 / 最近记录），只留面试窗口启动卡
  const homeCardsRemoved = await step('主页只留面试窗口启动卡', async () => {
    await go('home');
    await delay(400);
    return win.webContents.executeJavaScript(`(() => {
      const gone = (id) => !document.getElementById(id);
      return {
        cards: document.querySelectorAll('#wsHost .home-card').length,
        status: gone('homeStatus'),
        shortcuts: gone('homeShortcuts'),
        recent: gone('homeRecent'),
        embedding: gone('homeBtnEmbedding'),
        check: gone('homeBtnCheck'),
        checkCard: Boolean(document.getElementById('homeCheck')),
        checkRows: document.querySelectorAll('#wsHost .home-check-row').length,
        checkGoto: Array.from(document.querySelectorAll('#wsHost [data-check-goto]')).map(
          (el) => el.dataset.checkGoto,
        ),
        verifyBtn: Boolean(document.getElementById('homeBtnVerify')),
        actions: Array.from(document.querySelectorAll('#wsHost [data-home-action]')).map(
          (el) => el.dataset.homeAction,
        ),
      };
    })()`);
  });


  // 面试前检查跳转：点行内链接会打开对应页面、切到对应页签，并高亮那一页的「本页要点」
  const checkGuide = await step('面试前检查跳转与页面要点', async () => {
    const read = () =>
      win.webContents.executeJavaScript(`(() => ({
        view: document.querySelector('.ws-nav-item.active')?.dataset.wsView || '',
        tab: document.querySelector('#settingsTabs .settings-tab.active')?.dataset.tabTarget || '',
        flashed: document.querySelector('#wsHost .note-flash')?.dataset.noteId || '',
      }))()`);
    const jump = async (rowId) => {
      await go('home');
      await delay(400);
      await win.webContents.executeJavaScript(
        `document.querySelector('#wsHost .home-check-row[data-check-id="${rowId}"] [data-check-goto]').click()`,
      );
      await delay(900);
      return read();
    };
    const recording = await (async () => {
      await go('home');
      await delay(400);
      const has = await win.webContents.executeJavaScript(
        "Boolean(document.querySelector('#wsHost .home-check-row[data-check-id=\"recording\"] [data-check-scroll]'))",
      );
      if (!has) return { button: false, flashed: '' };
      // 先把「面试窗口」收起：点「去打开」应自动临时展开并高亮录音开关，且不改动保存的收起偏好
      await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeLaunchHead').click()");
      await delay(300);
      const collapsedFirst = await win.webContents.executeJavaScript(
        "Boolean(document.querySelector('#wsHost #homeLaunchBody').hidden)",
      );
      await win.webContents.executeJavaScript(
        "document.querySelector('#wsHost .home-check-row[data-check-id=\"recording\"] [data-check-scroll]').click()",
      );
      await delay(700);
      const after = await win.webContents.executeJavaScript(`(() => ({
        flashed: document.querySelector('#wsHost .home-keep.note-flash') ? 'home-keep' : '',
        expanded: document.querySelector('#wsHost #homeLaunchHead').getAttribute('aria-expanded'),
        bodyHidden: Boolean(document.querySelector('#wsHost #homeLaunchBody').hidden),
        stored: localStorage.getItem('interview-assistant.home.launch.open'),
      }))()`);
      return { button: true, collapsedFirst, ...after };
    })();
    const verifyGuide = await (async () => {
      await go('home');
      await delay(400);
      // window.api 是 contextBridge 冻结对象改不了，所以在主进程把 service:verify 换成桩
      ipcMain.removeHandler('service:verify');
      ipcMain.handle('service:verify', async () => ({
        asr: { ok: true, model: 'stub' },
        llm: { ok: true, model: 'stub' },
        checkedAt: new Date().toISOString(),
      }));
      try {
        await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeBtnVerify').click()");
        await delay(900);
        const base = await win.webContents.executeJavaScript(`(() => ({
          startVisible: Boolean(
            document.querySelector('#wsHost #homeCheckStart') && !document.querySelector('#wsHost #homeCheckStart').hidden,
          ),
          hint: document.querySelector('#wsHost #homeCheckHint')?.textContent || '',
          asrLabel: document.querySelector('#wsHost .home-check-row[data-check-id="asr"] [data-check-goto]')?.textContent || '',
        }))()`);
        // 收起「面试窗口」后再点「去启动面试窗口」：直接高亮底栏的启动按钮
        await win.webContents.executeJavaScript(`(() => {
          const body = document.querySelector('#wsHost #homeLaunchBody');
          if (!body.hidden) document.querySelector('#wsHost #homeLaunchHead').click();
        })()`);
        await delay(300);
        const collapsedFirst = await win.webContents.executeJavaScript(
          "Boolean(document.querySelector('#wsHost #homeLaunchBody').hidden)",
        );
        await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeCheckStart').click()");
        await delay(700);
        const after = await win.webContents.executeJavaScript(`(() => ({
          flashed: document.querySelector('#wsHost #homeBtnStart.note-flash') ? 'homeBtnStart' : '',
          expanded: document.querySelector('#wsHost #homeLaunchHead').getAttribute('aria-expanded'),
          bodyHidden: Boolean(document.querySelector('#wsHost #homeLaunchBody').hidden),
          stored: localStorage.getItem('interview-assistant.home.launch.open'),
        }))()`);
        // 自检失败时按钮回到「去配置」（语音识别默认带接口地址，行状态本身是「已配置」）
        ipcMain.removeHandler('service:verify');
        ipcMain.handle('service:verify', async () => ({
          asr: { ok: false, model: 'stub' },
          llm: { ok: false, model: 'stub' },
          checkedAt: new Date().toISOString(),
        }));
        await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeBtnVerify').click()");
        await delay(900);
        await go('home');
        await delay(500);
        const asrLabelFail = await win.webContents.executeJavaScript(
          "document.querySelector('#wsHost .home-check-row[data-check-id=\"asr\"] [data-check-goto]')?.textContent || ''",
        );
        return { ...base, collapsedFirst, ...after, asrLabelFail };
      } finally {
        // 之后不再走真实网络：换成「未通过」的桩，避免后续步骤被网络超时拖慢
        ipcMain.removeHandler('service:verify');
        ipcMain.handle('service:verify', async () => ({
          asr: { ok: false, model: 'stub' },
          llm: { ok: false, model: 'stub' },
          checkedAt: new Date().toISOString(),
        }));
      }
    })();
    const candidate = await jump('candidate');
    const profileNotes = () => win.webContents.executeJavaScript(`(() => {
      const note = document.querySelector('[data-note-id="settings-profile-tips"]');
      const button = document.getElementById('wsReopenNotes');
      return {
        noteVisible: Boolean(note?.getClientRects().length),
        buttonVisible: Boolean(button?.getClientRects().length),
        flashed: note?.classList.contains('note-flash'),
        noteHidden: Boolean(note?.hidden),
        dismissed: localStorage.getItem('interview-assistant.notes.dismissed'),
      };
    })()`);
    const closeProfileNote = () => win.webContents.executeJavaScript(
      `document.querySelector('[data-note-id="settings-profile-tips"] .note-close').click()`,
    );
    await closeProfileNote();
    const closedNote = await profileNotes();
    await win.webContents.executeJavaScript("document.getElementById('wsReopenNotes').click()");
    const reopenedNote = await profileNotes();
    await closeProfileNote();
    await jump('candidate');
    const jumpReopenedNote = await profileNotes();
    const result = {
      candidate,
      closedNote,
      reopenedNote,
      jumpReopenedNote,
      llm: await jump('llm'),
      knowledge: await jump('knowledge'),
      recording,
      verifyGuide,
    };
    // 收尾：把「面试窗口」的保存偏好恢复成展开，避免影响后面的「面试窗口折叠」步骤
    await win.webContents.executeJavaScript("localStorage.setItem('interview-assistant.home.launch.open', '1')");
    await go('home');
    await delay(400);
    return result;
  });

  // 面试窗口卡片：标题栏可展开 / 收起，状态记在 localStorage
  const launchCollapse = await step('面试窗口折叠', async () => {
    await go('home');
    await delay(400);
    const read = () =>
      win.webContents.executeJavaScript(`(() => ({
        expanded: document.querySelector('#wsHost #homeLaunchHead')?.getAttribute('aria-expanded') || '',
        bodyHidden: Boolean(document.querySelector('#wsHost #homeLaunchBody')?.hidden),
        caret: document.querySelector('#wsHost #homeLaunchCaret')?.textContent || '',
        summary: document.querySelector('#wsHost #homeLaunchSummary')?.textContent || '',
        stored: localStorage.getItem('interview-assistant.home.launch.open'),
      }))()`);
    const before = await read();
    await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeLaunchHead').click()");
    await delay(300);
    const collapsed = await read();
    await win.webContents.executeJavaScript("document.querySelector('#wsHost #homeLaunchHead').click()");
    await delay(300);
    const expanded = await read();
    return { before, collapsed, expanded };
  });

  // 主页「关闭悬浮窗」：无悬浮窗置灰；有悬浮窗可点并真的关掉；收音中先弹「取消 / 停止收音并关闭」
  const homeCloseOverlay = await step('主页关闭悬浮窗按钮', async () => {
    await go('home');
    await delay(400);
    const readBtn = () =>
      win.webContents.executeJavaScript(
        "(() => { const btn = document.getElementById('homeBtnCloseOverlay'); return { label: btn?.textContent || '', disabled: Boolean(btn?.disabled), visible: Boolean(window.__ID_WORKSPACE__.ctx.getState()?.window?.visible) }; })()",
      );
    const overlayShown = () => Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    const clickClose = () =>
      win.webContents.executeJavaScript(
        "(() => { document.getElementById('homeBtnCloseOverlay')?.click(); return true; })()",
      );
    const openOverlay = () =>
      win.webContents.executeJavaScript("(() => { window.__ID_WORKSPACE__.ctx.openOverlay(); return true; })()", true);

    const initiallyVisible = overlayShown();
    // 1) 先确保没有悬浮窗：当前有就先点掉（此时没在收音）
    if (initiallyVisible) {
      await clickClose();
      await delay(900);
    }
    const noOverlay = await readBtn();
    const hiddenAfterClose = !overlayShown();

    // 2) 显示悬浮窗 → 按钮可点
    await openOverlay();
    await delay(800);
    const withOverlay = await readBtn();
    const shownOk = overlayShown();

    // 3) 收音中点关闭：把状态桩成「正在收音」（不在自动化里真的开收音），应弹确认框
    await win.webContents.executeJavaScript(
      "(() => { const ctx = window.__ID_WORKSPACE__.ctx; const real = ctx.getState; window.__realGetState = real; ctx.getState = () => Object.assign({}, real(), { audio: Object.assign({}, real()?.audio || {}, { active: true, state: 'running' }) }); return true; })()",
      true,
    );
    await clickClose();
    await delay(600);
    const dialog = await win.webContents.executeJavaScript(
      "(() => { const d = document.querySelector('dialog.home-confirm'); return { open: Boolean(d), title: d?.querySelector('h3')?.textContent || '', choices: Array.from(d?.querySelectorAll('[data-choice]') || []).map((el) => el.textContent.trim()) }; })()",
      true,
    );

    // 4) 选「取消」：悬浮窗保持打开
    await win.webContents.executeJavaScript("(() => { document.querySelector('dialog.home-confirm [data-choice=\"cancel\"]')?.click(); return true; })()", true);
    await delay(500);
    const afterCancel = {
      dialogGone: !(await win.webContents.executeJavaScript("Boolean(document.querySelector('dialog.home-confirm'))", true)),
      overlay: overlayShown(),
    };

    // 5) 再点一次，选「停止收音并关闭」：悬浮窗隐藏
    await clickClose();
    await delay(500);
    const dialogAgain = await win.webContents.executeJavaScript("Boolean(document.querySelector('dialog.home-confirm'))", true);
    await win.webContents.executeJavaScript("(() => { document.querySelector('dialog.home-confirm [data-choice=\"stop\"]')?.click(); return true; })()", true);
    await delay(900);
    await win.webContents.executeJavaScript("(() => { const ctx = window.__ID_WORKSPACE__.ctx; if (window.__realGetState) ctx.getState = window.__realGetState; return true; })()", true);
    await delay(300);
    const afterStop = { ...(await readBtn()), overlay: overlayShown() };

    // 还原：测试开始时悬浮窗是显示的，就再显示出来（后面的步骤依赖它）
    if (initiallyVisible) {
      await openOverlay();
      await delay(700);
    }
    return { initiallyVisible, noOverlay, hiddenAfterClose, withOverlay, shownOk, dialog, afterCancel, dialogAgain, afterStop };
  });

  // 主页：面试窗口启动卡（三项设置 + 启动按钮）
  const homeLaunch = await step('主页面试窗口启动卡', async () => {
    await go('home');
    await delay(500);
    return win.webContents.executeJavaScript(`(() => {
      const state = window.__ID_WORKSPACE__.ctx.getState();
      const cfg = state?.config || {};
      const capture = document.getElementById('homeCaptureMode');
      const candidate = document.getElementById('homeCandidate');
      const answer = document.getElementById('homeAnswerMode');
      const start = document.getElementById('homeBtnStart');
      return {
        hasControls: Boolean(capture && candidate && answer && start),
        captureValue: capture?.value || '',
        expectedCapture: cfg.audio?.captureMode === 'single-manual' ? 'single-manual' : 'channel',
        candidateValue: candidate?.value || '',
        expectedCandidate: String(cfg.candidate?.activePresetId || ''),
        answerValue: answer?.value || '',
        expectedAnswer: cfg.llm?.answerMode || 'rag-llm',
        candidateOptions: candidate ? candidate.options.length : 0,
        startLabel: start?.textContent || '',
      };
    })()`);
  });

  // 在主页改回答模式：配置要写入，悬浮窗要跟着变（之后还原）
  const homeModeSwitch = await step('主页切换回答模式并同步悬浮窗', async () => {
    const before = await win.webContents.executeJavaScript(`(() => {
      const sel = document.getElementById('homeAnswerMode');
      const original = sel.value;
      const next = original === 'profile-llm' ? 'local-recall' : 'profile-llm';
      sel.value = next;
      sel.dispatchEvent(new Event('change'));
      return { original, next };
    })()`);
    await delay(700);
    const applied = await win.webContents.executeJavaScript(`(() => {
      const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
      return { config: cfg.llm?.answerMode || '', home: document.getElementById('homeAnswerMode')?.value || '' };
    })()`);
    const overlay = await mainWindow.webContents.executeJavaScript(`(() => {
      document.getElementById('btnOverlaySettings').click();
      return {
        select: document.getElementById('ovAnswerMode').value,
        help: document.getElementById('ovAnswerModeHelp').textContent,
        visible: Boolean(document.getElementById('ovAnswerMode').getClientRects().length),
      };
    })()`);
    await win.webContents.executeJavaScript("document.getElementById('homeLaunchHead').click()");
    await go('settings');
    const readSettingsMode = () => win.webContents.executeJavaScript(`(() => ({
      value: document.getElementById('settingsAnswerModeValue').value,
      editable: Boolean(document.getElementById('llmAnswerMode').getClientRects().length),
      modelLink: Boolean(document.getElementById('btnOpenModelsPage').getClientRects().length),
    }))()`);
    const readOnly = await readSettingsMode();
    await mainWindow.webContents.executeJavaScript(`(() => {
      const sel = document.getElementById('ovAnswerMode');
      sel.value = ${JSON.stringify(before.original)};
      sel.dispatchEvent(new Event('change'));
    })()`);
    await delay(500);
    const afterOverlay = await readSettingsMode();
    await win.webContents.executeJavaScript("document.getElementById('btnEditAnswerModeOnHome').click()");
    await delay(500);
    const home = await win.webContents.executeJavaScript(`(() => ({
      focus: document.activeElement.id,
      value: document.getElementById('homeAnswerMode').value,
      text: document.getElementById('homeAnswerMode').selectedOptions[0].textContent,
      help: document.getElementById('homeModeHint').textContent,
      collapsed: document.getElementById('homeLaunchBody').hidden,
      preference: localStorage.getItem('interview-assistant.home.launch.open'),
    }))()`);
    await win.webContents.executeJavaScript("localStorage.setItem('interview-assistant.home.launch.open', '1')");
    const modal = await mainWindow.webContents.executeJavaScript(`(() => {
      document.getElementById('btnCloseOverlaySettings').click();
      document.getElementById('serviceHealthPill').click();
      const mode = document.getElementById('llmAnswerMode');
      const link = document.getElementById('btnOpenModelsPage');
      const result = { value: mode.value, editable: Boolean(mode.getClientRects().length), modelLink: Boolean(link.getClientRects().length) };
      document.getElementById('btnCloseSettings').click();
      return result;
    })()`);
    return { ...before, applied, overlay, readOnly, afterOverlay, home, modal };
  });

  // 悬浮窗轻量化：三项设置隐藏，只读摘要在
  const overlayLite = await step('悬浮窗轻量化', () =>
    mainWindow.webContents.executeJavaScript(`(() => {
      const hidden = (id) => {
        const el = document.getElementById(id);
        return Boolean(el) && getComputedStyle(el).display === 'none';
      };
      const summary = document.getElementById('liteSummary');
      const manual = document.body.classList.contains('capture-manual');
      return {
        liteClass: document.body.classList.contains('overlay-lite'),
        captureModeHidden: getComputedStyle(document.querySelector('.capture-mode')).display === 'none',
        answerModeHidden: hidden('answerModeSelect'),
        candidateHidden: hidden('candidateSelect'),
        captureBarHidden: getComputedStyle(document.getElementById('captureBar')).display === 'none',
        interviewerInComposer: Boolean(document.querySelector('footer.composer #btnInterviewer')),
        switchInComposer: Boolean(document.querySelector('footer.composer #btnSwitchInterviewer')),
        resizerInTranscript: Boolean(document.querySelector('.panel.transcript #panelResizer')),
        channelsAfterComposer: (() => {
          const channels = document.getElementById('audioChannels');
          const composer = document.querySelector('footer.composer');
          return Boolean(channels && composer) &&
            (composer.compareDocumentPosition(channels) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
        })(),
        manual,
        summaryVisible: Boolean(summary) && getComputedStyle(summary).display !== 'none',
        summaryText: summary?.textContent || '',
      };
    })()`),
  );
  // 两个面板之间的拖拽条：拖拽只改比例，不改窗口大小
  const panelResize = await step('面板拖拽调整高度', () =>
    mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const panels = document.querySelector('main.panels');
      const transcript = panels.querySelector('.panel.transcript');
      const answer = panels.querySelector('.panel.answer');
      const handle = document.getElementById('panelResizer');
      const measure = () => ({
        transcript: transcript.getBoundingClientRect().height,
        answer: answer.getBoundingClientRect().height,
        panels: panels.getBoundingClientRect().height,
        windowW: window.innerWidth,
        windowH: window.innerHeight,
      });
      // 先把答案区塞满长文本：答案内容一长时拖拽也必须生效
      document.getElementById('answerBody').innerHTML =
        Array.from({ length: 60 }, (_, i) => '<p>第 ' + (i + 1) + ' 段：这是一段用来占位的答案内容。</p>').join('');
      await wait(60);
      const before = measure();
      const fire = (type, clientY) =>
        handle.dispatchEvent(
          new PointerEvent(type, { bubbles: true, cancelable: true, button: 0, pointerId: 1, clientX: 0, clientY }),
        );
      const y0 = handle.getBoundingClientRect().top + 6;
      fire('pointerdown', y0);
      fire('pointermove', y0 + 40);
      fire('pointermove', y0 + 80);
      const dragging = document.body.classList.contains('panel-resizing');
      fire('pointerup', y0 + 80);
      await wait(60);
      const after = measure();
      const stored = window.localStorage.getItem('interview-assistant.ui.transcriptRatio');
      handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }));
      await wait(30);
      const afterKey = transcript.getBoundingClientRect().height;
      handle.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      await wait(60);
      const afterReset = transcript.getBoundingClientRect().height;
      return { before, after, stored, dragging, afterKey, afterReset, stillResizing: document.body.classList.contains('panel-resizing') };
    })()`),
  );
  // 极简窗口：窄窗口自动进入、标题栏手动切换（与窗口大小无关）、输入图标展开输入框
  const minimalMode = await step('极简窗口', () =>
    mainWindow.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const shown = (el) => Boolean(el) && getComputedStyle(el).display !== 'none';
      const snap = () => ({
        minimal: document.body.classList.contains('overlay-minimal'),
        inputOpen: document.body.classList.contains('minimal-input-open'),
        transcript: shown(document.querySelector('.panel.transcript')),
        answer: shown(document.querySelector('.panel.answer')),
        audio: shown(document.getElementById('btnAudio')),
        shot: shown(document.getElementById('btnShot')),
        shotLabel: shown(document.querySelector('#btnShot .pill-label')),
        inputToggle: shown(document.getElementById('btnInputToggle')),
        inputRow: shown(document.querySelector('.composer-input')),
        interviewer: shown(document.getElementById('btnInterviewer')),
        switcher: shown(document.getElementById('btnSwitchInterviewer')),
        channels: shown(document.getElementById('audioChannels')),
        meter: shown(document.querySelector('section.meter')),
        summary: shown(document.getElementById('liteSummary')),
        toolLabel: shown(document.querySelector('#btnAnswerMore .tool-label')),
        toolIcon: shown(document.querySelector('#btnAnswerMore .answer-more-icon')),
        pressed: document.getElementById('btnMinimal')?.getAttribute('aria-pressed'),
        expanded: document.getElementById('btnInputToggle')?.getAttribute('aria-expanded'),
      });
      const keys = ['interview-assistant.ui.minimalMode', 'interview-assistant.ui.minimalAuto'];
      const clear = () => keys.forEach((key) => window.localStorage.removeItem(key));
      clear();
      const desc = Object.getOwnPropertyDescriptor(window, 'innerWidth');
      const setWidth = (value) => {
        Object.defineProperty(window, 'innerWidth', { configurable: true, get: () => value });
        window.dispatchEvent(new Event('resize'));
      };
      const restoreWidth = () => {
        if (desc) Object.defineProperty(window, 'innerWidth', desc);
        else delete window.innerWidth;
        window.dispatchEvent(new Event('resize'));
      };

      await wait(80);
      const full = snap();
      setWidth(300);
      await wait(140);
      const narrow = snap();
      document.getElementById('btnInputToggle').click();
      await wait(80);
      const opened = snap();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(80);
      const escaped = snap();
      restoreWidth();
      await wait(140);
      const back = snap();
      document.getElementById('btnMinimal').click();
      await wait(100);
      const manualOn = snap();
      const storedOn = window.localStorage.getItem('interview-assistant.ui.minimalMode');
      document.getElementById('btnMinimal').click();
      await wait(100);
      const manualOff = snap();
      const storedOff = window.localStorage.getItem('interview-assistant.ui.minimalMode');
      clear();
      return { full, narrow, opened, escaped, back, manualOn, manualOff, storedOn, storedOff };
    })()`),
  );
  // 启动面试窗口后工作台要自动收进任务栏：直接走 IPC 验证，不在自动化里真的开始收音
  const workspaceMinimize = await step('工作台最小化并恢复', async () => {
    await win.webContents.executeJavaScript('window.api.minimizeWorkspace().then(() => true)');
    await delay(500);
    const minimized = win.isMinimized();
    const overlayVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    win.restore();
    win.show();
    win.focus();
    await delay(500);
    return { minimized, overlayVisible, restored: !win.isMinimized() && win.isVisible() };
  });

  // 主页：录音保留总开关 + 三项（系统音 / 麦克风音 / 系统音与麦克风合并）
  const homeKeep = await step('主页录音保留开关与三项', async () => {
    await go('home');
    await delay(500);
    // 先确保开关是打开的（三项可见），再检查
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('homeKeepEnabled');
      if (el && !el.checked) {
        el.checked = true;
        el.dispatchEvent(new Event('change'));
      }
      return true;
    })()`);
    await delay(700);
    const before = await win.webContents.executeJavaScript(`(() => {
      const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
      const keep = cfg.recording?.keep || {};
      const box = (id) => {
        const el = document.getElementById(id);
        return Boolean(el) && el.offsetParent !== null;
      };
      return {
        expected: {
          loopback: keep.loopback !== false,
          microphone: keep.microphone !== false,
          merged: keep.merged !== false,
        },
        actual: {
          loopback: document.getElementById('homeKeepLoopback')?.checked === true,
          microphone: document.getElementById('homeKeepMicrophone')?.checked === true,
          merged: document.getElementById('homeKeepMerged')?.checked === true,
        },
        switchOn: document.getElementById('homeKeepEnabled')?.checked === true,
        optionsHidden: document.getElementById('homeKeepOptions')?.hidden === true,
        checksVisible: box('homeKeepLoopback') && box('homeKeepMicrophone') && box('homeKeepMerged'),
        hint: document.getElementById('homeRecordingHint')?.textContent || '',
        labels: Array.from(document.querySelectorAll('.home-keep .home-check span')).map((el) => el.textContent),
      };
    })()`);
    const original = before.actual;
    const next = !original.merged;
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('homeKeepMerged');
      el.checked = ${next};
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    await delay(800);
    const applied = await win.webContents.executeJavaScript(`(() => {
      const keep = window.__ID_WORKSPACE__.ctx.getState()?.config?.recording?.keep || {};
      return { loopback: keep.loopback, microphone: keep.microphone, merged: keep.merged };
    })()`);
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('homeKeepMerged');
      el.checked = ${original.merged};
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    await delay(700);
    const restored = await win.webContents.executeJavaScript(`(() => {
      const keep = window.__ID_WORKSPACE__.ctx.getState()?.config?.recording?.keep || {};
      return { loopback: keep.loopback, microphone: keep.microphone, merged: keep.merged };
    })()`);

    // 关掉总开关：只显示开关，三项与提示都收起；配置写入 keepEnabled=false
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('homeKeepEnabled');
      el.checked = false;
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    await delay(800);
    const off = await win.webContents.executeJavaScript(`(() => {
      const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
      const box = (id) => {
        const el = document.getElementById(id);
        return Boolean(el) && el.offsetParent !== null;
      };
      return {
        configEnabled: cfg.recording?.keepEnabled,
        optionsHidden: document.getElementById('homeKeepOptions')?.hidden === true,
        checksVisible: box('homeKeepLoopback') || box('homeKeepMicrophone') || box('homeKeepMerged'),
        hintVisible: box('homeRecordingHint'),
        switchLabel: document.querySelector('.home-switch-text')?.textContent || '',
        remembered: cfg.recording?.keep || {},
      };
    })()`);

    // 关掉状态的截图，方便人工确认「只显示开关」
    const offShot = path.join(app.getPath('userData'), 'workspace-home-keep-off.png');
    try {
      const image = await win.webContents.capturePage();
      fs.writeFileSync(offShot, image.toPNG());
    } catch {
      /* 截图失败不影响断言 */
    }

    // 再打开：三项回来，勾选还是关之前的样子
    await win.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('homeKeepEnabled');
      el.checked = true;
      el.dispatchEvent(new Event('change'));
      return true;
    })()`);
    await delay(800);
    const on = await win.webContents.executeJavaScript(`(() => {
      const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
      const box = (id) => {
        const el = document.getElementById(id);
        return Boolean(el) && el.offsetParent !== null;
      };
      return {
        configEnabled: cfg.recording?.keepEnabled !== false,
        optionsHidden: document.getElementById('homeKeepOptions')?.hidden === true,
        checksVisible: box('homeKeepLoopback') && box('homeKeepMicrophone') && box('homeKeepMerged'),
        actual: {
          loopback: document.getElementById('homeKeepLoopback')?.checked === true,
          microphone: document.getElementById('homeKeepMicrophone')?.checked === true,
          merged: document.getElementById('homeKeepMerged')?.checked === true,
        },
      };
    })()`);
    return { before, next, applied, restored, off, offShot, on };
  });

  // 启动面试窗口：只显示悬浮窗并最小化工作台，不能自动开始收音
  const startNoAudio = await step('启动面试窗口不自动收音', async () => {
    await go('home');
    await delay(500);
    await mainWindow.webContents.executeJavaScript('window.api.setAudioActive(false).then(() => true)');
    await delay(800);
    const before = await mainWindow.webContents.executeJavaScript(
      'window.api.getState().then((state) => Boolean(state?.audio?.active))',
    );
    await win.webContents.executeJavaScript(`(() => {
      document.getElementById('homeBtnStart')?.click();
      return true;
    })()`);
    await delay(1500);
    const after = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.getState().then((state) => ({
        audioActive: Boolean(state?.audio?.active),
        restartPending: Boolean(state?.audio?.restartPending),
      })))()`);
    const label = await win.webContents.executeJavaScript(
      "document.getElementById('homeBtnStart')?.textContent || ''",
    );
    const minimized = win.isMinimized();
    const overlayVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    win.restore();
    win.show();
    win.focus();
    await delay(500);
    return { before, after, label, minimized, overlayVisible, restored: !win.isMinimized() && win.isVisible() };
  });

  // 主页：面试场次下拉（继续当前 / 新建可命名 / 继续历史）+ 启动临时窗口（无痕）
  const homeSession = await step('主页面试场次与临时窗口', async () => {
    await go('home');
    await delay(600);
    // 确认框在自动化环境里会卡住，直接放行
    await win.webContents.executeJavaScript('window.confirm = () => true; true');
    const before = await win.webContents.executeJavaScript(`(() => {
      const sel = document.getElementById('homeSessionMode');
      const field = document.getElementById('homeSessionTitleField');
      return {
        hasSelect: Boolean(sel),
        values: sel ? Array.from(sel.options).map((option) => option.value) : [],
        labels: sel ? Array.from(sel.options).map((option) => option.textContent) : [],
        value: sel?.value || '',
        titleHidden: field ? field.hidden === true : null,
        tempLabel: document.getElementById('homeBtnTemp')?.textContent || '',
        newSessionButton: Boolean(document.querySelector('[data-home-action="new-session"]')),
        hint: document.getElementById('homeSessionHint')?.textContent || '',
      };
    })()`);
    const newSelected = await win.webContents.executeJavaScript(`(() => {
      const sel = document.getElementById('homeSessionMode');
      sel.value = 'new';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return {
        titleHidden: document.getElementById('homeSessionTitleField')?.hidden === true,
        hint: document.getElementById('homeSessionHint')?.textContent || '',
      };
    })()`);
    const backSelected = await win.webContents.executeJavaScript(`(() => {
      const sel = document.getElementById('homeSessionMode');
      sel.value = 'current';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return { titleHidden: document.getElementById('homeSessionTitleField')?.hidden === true };
    })()`);
    // 启动临时窗口：场次变成 temp-，不自动收音，工作台最小化
    await mainWindow.webContents.executeJavaScript('window.api.setAudioActive(false).then(() => true)');
    await delay(600);
    await win.webContents.executeJavaScript(`(() => { document.getElementById('homeBtnTemp')?.click(); return true; })()`);
    await delay(1800);
    const temp = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.getState().then((state) => ({
        ephemeral: Boolean(state?.session?.ephemeral),
        id: String(state?.session?.id || ''),
        title: String(state?.session?.title || ''),
        audioActive: Boolean(state?.audio?.active),
      })))()`);
    const tempRecording = await mainWindow.webContents.executeJavaScript(
      'window.api.recordingStatus().then((status) => Boolean(status?.ephemeral))',
    );
    const tempTag = await mainWindow.webContents.executeJavaScript(`(() => {
      const tag = document.getElementById('ephemeralTag');
      return { exists: Boolean(tag), hidden: tag ? tag.hidden === true : null, text: tag?.textContent || '' };
    })()`);
    const tempNotice = await mainWindow.webContents.executeJavaScript(`(() => {
      const notice = document.getElementById('ephemeralNotice');
      return {
        exists: Boolean(notice),
        hidden: notice ? notice.hidden === true : null,
        text: (notice?.textContent || '').trim(),
        transcriptEmpty: document.querySelector('#transcriptList .empty')?.textContent || '',
      };
    })()`);
    const noticeClosed = await mainWindow.webContents.executeJavaScript(`(() => {
      const notice = document.getElementById('ephemeralNotice');
      const btn = document.getElementById('btnCloseEphemeralNotice');
      const hiddenBefore = notice ? notice.hidden === true : null;
      btn?.click();
      return {
        hasButton: Boolean(btn),
        hiddenBefore,
        hiddenAfter: notice ? notice.hidden === true : null,
      };
    })()`);
    const tempShot = path.join(app.getPath('userData'), 'ephemeral-overlay.png');
    try {
      fs.writeFileSync(tempShot, (await mainWindow.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    const minimized = win.isMinimized();
    const overlayVisible = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
    // 结束临时窗口（等价于点悬浮窗 ✕）
    const ended = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.endEphemeralSession().then((res) => ({
        ok: Boolean(res?.ok),
        ephemeral: Boolean(res?.session?.ephemeral),
        id: String(res?.session?.id || ''),
      })))()`);
    await delay(600);
    const afterEnd = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.getState().then((state) => ({
        ephemeral: Boolean(state?.session?.ephemeral),
        id: String(state?.session?.id || ''),
      })))()`);
    const recordingAfterEnd = await mainWindow.webContents.executeJavaScript(
      'window.api.recordingStatus().then((status) => Boolean(status?.ephemeral))',
    );
    const afterEndTag = await mainWindow.webContents.executeJavaScript(`(() => {
      const tag = document.getElementById('ephemeralTag');
      return { hidden: tag ? tag.hidden === true : null };
    })()`);
    const afterEndNotice = await mainWindow.webContents.executeJavaScript(`(() => {
      const notice = document.getElementById('ephemeralNotice');
      return { hidden: notice ? notice.hidden === true : null };
    })()`);
    win.restore();
    win.show();
    win.focus();
    await delay(500);
    return {
      before,
      newSelected,
      backSelected,
      temp,
      tempRecording,
      tempTag,
      tempNotice,
      noticeClosed,
      tempShot,
      minimized,
      overlayVisible,
      ended,
      afterEnd,
      recordingAfterEnd,
      afterEndTag,
      afterEndNotice,
      restored: !win.isMinimized() && win.isVisible(),
    };
  });
  // 继续当前场次：把本场历史问答恢复进上下文并回放到悬浮窗
  const sessionReplay = await step('继续当前场次回放历史', async () => {
    await go('home');
    await delay(600);
    await win.webContents.executeJavaScript('window.confirm = () => true; true');
    const session = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.getState().then((state) => ({
        id: String(state?.session?.id || ''),
        title: String(state?.session?.title || ''),
        ephemeral: Boolean(state?.session?.ephemeral),
      })))()`);
    if (!session.id || session.ephemeral) throw new Error('当前场次不可用于回放测试');
    const seeded = [1, 2].map((index) =>
      appendHistory({
        sessionId: session.id,
        sessionTitle: session.title,
        question: `回放测试问题 ${index}`,
        answer: `回放测试答案 ${index}`,
        source: 'manual',
        status: 'ok',
      }),
    );
    await win.webContents.executeJavaScript(
      `(() => { document.getElementById('homeBtnStart')?.click(); return true; })()`,
    );
    await delay(2200);
    const replay = await mainWindow.webContents.executeJavaScript(`(() => ({
      questions: Array.from(document.querySelectorAll('#transcriptList .qitem')).map(
        (el) => el.dataset.text || '',
      ),
      currentQuestions: Array.from(document.querySelectorAll('#transcriptList .qitem.current[aria-current="true"]')).map((el) => el.dataset.text),
      historyTags: document.querySelectorAll('#transcriptList .qitem .meta.history').length,
      answerText: (document.getElementById('answerBody')?.textContent || '').trim(),
      answerHint: document.getElementById('answerHint')?.textContent || '',
      noticeHidden: document.getElementById('ephemeralNotice')?.hidden === true,
      emptyText: document.querySelector('#transcriptList .empty')?.textContent || '',
    }))()`);
    const again = await mainWindow.webContents.executeJavaScript(`(() =>
      window.api.restoreSessionContext().then((res) => ({
        ok: Boolean(res?.ok),
        skipped: Boolean(res?.skipped),
        restoredCount: Number(res?.restoredCount) || 0,
      })))()`);
    const replayShot = path.join(app.getPath('userData'), 'replay-overlay.png');
    try {
      fs.writeFileSync(replayShot, (await mainWindow.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    const overlay = mainWindow.webContents;
    mainWindow.show();
    mainWindow.focus();
    await delay(150);
    const key = async (keyCode) => {
      overlay.sendInputEvent({ type: 'keyDown', keyCode });
      overlay.sendInputEvent({ type: 'keyUp', keyCode });
      await delay(70);
    };
    const menuState = () => overlay.executeJavaScript(`({
      open: document.getElementById('answerMoreMenu').matches(':popover-open'),
      focused: document.activeElement.id,
      evidenceVisible: document.getElementById('btnVisionSource').getClientRects().length > 0,
    })`);
    const readSelected = () => overlay.executeJavaScript(`(() => ({
      question: document.querySelector('#transcriptList .qitem.current')?.dataset.text,
      answer: document.getElementById('answerBody').textContent.trim(),
      copyVisible: !document.getElementById('btnCopyAnswer').hidden,
      focused: document.activeElement?.textContent.trim().slice(0, 50),
    }))()`);
    await overlay.executeJavaScript("document.querySelector('.qitem-history-question').focus()");
    await key('Space');
    const selectedFirst = await readSelected();
    const secondPoint = await overlay.executeJavaScript(`(() => {
      const button = document.querySelectorAll('.qitem-history-question')[1];
      button.scrollIntoView({ block: 'nearest' });
      const rect = button.getBoundingClientRect();
      return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
    })()`);
    overlay.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...secondPoint });
    overlay.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...secondPoint });
    await delay(70);
    const selectedSecond = await readSelected();
    if (selectedFirst.question !== '回放测试问题 1' || selectedFirst.answer !== '回放测试答案 1' ||
        !selectedFirst.copyVisible || selectedSecond.question !== '回放测试问题 2' || selectedSecond.answer !== '回放测试答案 2') {
      failures.push(`回放时应能通过键盘和鼠标切题（${JSON.stringify({ selectedFirst, selectedSecond })}）`);
    }
    await overlay.executeJavaScript("document.getElementById('btnAnswerMore').focus()");
    await key('Enter');
    const opened = await menuState();
    overlay.send('vision:context', { mode: 'ocr', ocrText: '截图问题' });
    await delay(70);
    await key('Down');
    const down = await menuState();
    await key('Up');
    const up = await menuState();
    await key('Escape');
    const closed = await menuState();
    await key('Space');
    const reopened = await menuState();
    const outside = await overlay.executeJavaScript(`(() => {
      const rect = document.getElementById('answerBody').getBoundingClientRect();
      return { x: Math.round(rect.left + 12), y: Math.round(rect.bottom - 10) };
    })()`);
    overlay.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...outside });
    overlay.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...outside });
    await delay(100);
    const dismissed = await menuState();
    if (!opened.open || opened.focused !== 'btnHistory' || opened.evidenceVisible ||
        down.focused !== 'btnVisionSource' || up.focused !== 'btnHistory' || closed.open || closed.focused !== 'btnAnswerMore' ||
        !reopened.open || dismissed.open) {
      failures.push(`答案「更多」菜单的键盘或外部点击行为异常（${JSON.stringify({ opened, down, up, closed, reopened, dismissed })}）`);
    }
    await overlay.executeJavaScript("document.getElementById('answerMoreMenu').hidePopover()");
    overlay.send('capture:started', { analyze: true });
    overlay.send('asr:final', { text: '下一道实时问题', utteranceId: 900, source: 'loopback' });
    overlay.send('llm:start', { id: 900, question: '下一道实时问题', source: 'voice', audioChannel: 'loopback' });
    await overlay.executeJavaScript("document.querySelector('.qitem-history-question').click()");
    const liveCurrent = await readSelected();
    overlay.send('llm:done', { id: 900, question: '下一道实时问题', answer: '下一道实时答案' });
    const liveDone = await readSelected();
    if (liveCurrent.question !== '下一道实时问题' || liveDone.answer !== '下一道实时答案') {
      failures.push('回放后实时作答应把高亮切换到新问题，流式回答中点击历史题目不应覆盖答案');
    }
    deleteHistorySession(session.id);
    win.restore();
    win.show();
    win.focus();
    await delay(400);
    return { session, seeded: seeded.filter(Boolean).length, replay, again, replayShot };
  });
  // 场次记录：一条一个场次，可展开看问答；一键回放把整场问答加载进「面试会议」
  const sessionRecords = await step('场次记录页与一键回放', async () => {
    const sessionA = 'sess-rec0001';
    const sessionB = 'sess-rec0002';
    const seeded = [
      appendHistory({ sessionId: sessionA, sessionTitle: '场次记录测试 A', question: '场次记录问题 A1', answer: '场次记录答案 A1', source: 'manual', status: 'ok' }),
      appendHistory({ sessionId: sessionA, sessionTitle: '场次记录测试 A', question: '场次记录问题 A2', answer: '场次记录答案 A2', source: 'voice', status: 'ok' }),
      appendHistory({ sessionId: sessionB, sessionTitle: '场次记录测试 B', question: '场次记录问题 B1', answer: '场次记录答案 B1', source: 'manual', status: 'ok' }),
    ];
    await go('history');
    await delay(800);
    const before = await win.webContents.executeJavaScript(`(() => {
      const items = Array.from(document.querySelectorAll('#wsHost .sr-item'));
      return {
        rows: items.length,
        titles: items.map((el) => el.querySelector('.sr-title')?.textContent || ''),
        bodies: items.filter((el) => el.querySelector('.sr-body')).length,
        replayButtons: items.filter((el) => el.querySelector('[data-act="replay"]')).length,
        count: document.getElementById('srCount')?.textContent || '',
        hostModal: Boolean(document.querySelector('#wsHost .modal')),
      };
    })()`);
    const shotList = path.join(app.getPath('userData'), 'session-records-list.png');
    const shotOpen = path.join(app.getPath('userData'), 'session-records-open.png');
    const capture = async (file) => {
      try {
        win.show();
        win.focus();
        await delay(350);
        fs.writeFileSync(file, (await win.capturePage()).toPNG());
      } catch {
        // 截图失败不影响断言
      }
    };
    await capture(shotList);
    const expandedHead = await win.webContents.executeJavaScript(`(async () => {
      const find = () => Array.from(document.querySelectorAll('#wsHost .sr-item')).find((el) => el.dataset.sessionId === '${sessionA}');
      const item = find();
      if (!item) return { found: false };
      item.querySelector('.sr-head').click();
      await new Promise((resolve) => setTimeout(resolve, 800));
      const opened = find();
      // 展开体里的「录音与转写」「问答记录」默认收起
      return {
        found: true,
        open: Boolean(opened?.querySelector('.sr-body')),
        collapsed: {
          sections: opened?.querySelectorAll('.sr-section').length || 0,
          bodies: opened?.querySelectorAll('.sr-section-body').length || 0,
          titles: Array.from(opened?.querySelectorAll('.sr-section-title') || []).map((el) => el.textContent || ''),
          expanded: Array.from(opened?.querySelectorAll('.sr-section-head') || []).map((el) => el.getAttribute('aria-expanded')),
        },
      };
    })()`);
    const shotCollapsed = path.join(app.getPath('userData'), 'session-records-collapsed.png');
    await capture(shotCollapsed);
    const expandedBody = await win.webContents.executeJavaScript(`(async () => {
      const find = () => Array.from(document.querySelectorAll('#wsHost .sr-item')).find((el) => el.dataset.sessionId === '${sessionA}');
      find()?.querySelector('.sr-section-head[data-section="entries"]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 400));
      const again = find();
      return {
        bodiesAfter: again?.querySelectorAll('.sr-section-body').length || 0,
        questions: Array.from(again?.querySelectorAll('.sr-q') || []).map((el) => el.textContent || ''),
        answers: Array.from(again?.querySelectorAll('.sr-a') || []).map((el) => el.textContent || ''),
        stats: again?.querySelector('.sr-stat')?.textContent || '',
        exportButton: Boolean(again?.querySelector('[data-act="export-entries"]')),
        exportLabel: again?.querySelector('[data-act="export-entries"]')?.textContent || '',
      };
    })()`);
    const expanded = { ...expandedHead, ...expandedBody };
    const [widthBefore, heightBefore] = win.getSize();
    try {
      for (const width of [1000, 1600]) {
        win.setSize(width, heightBefore);
        await delay(150);
        const toolbar = await win.webContents.executeJavaScript(`(() => {
          const tools = document.querySelector('.sr-section-tools');
          const label = tools.querySelector('.sr-bank-position');
          const heights = Array.from(tools.querySelectorAll('.small-pill, .sr-bank-select'), (el) => el.offsetHeight);
          return { wrap: getComputedStyle(tools).flexWrap, whiteSpace: getComputedStyle(label).whiteSpace, heights };
        })()`);
        if (toolbar.wrap !== 'wrap' || toolbar.whiteSpace !== 'nowrap' ||
            !toolbar.heights[0] || new Set(toolbar.heights).size !== 1) {
          failures.push(`场次工具栏在宽 ${width} 时应整齐换行，按钮和下拉框等高（${JSON.stringify(toolbar)}）`);
        }
      }
    } finally {
      win.setSize(widthBefore, heightBefore);
    }
    await capture(shotOpen);
    await step('模拟面试录音、复盘和重练', async () => {
      const config = getConfig();
      let audioRequests = 0;
      let feedbackRequests = 0;
      let feedbackInput;
      const generationInputs = [];
      const resume = '负责订单服务，将接口 P95 延迟从 420ms 降到 160ms。';
      const testDocs = [
        { id: 'practice-test-resume', title: '练习测试简历', category: 'resume', content: resume },
        { id: 'practice-test-unselected', title: '不发送的资料', category: 'other', content: '这份资料未勾选。' },
      ];
      const server = http.createServer(async (req, res) => {
        if (req.url === '/transcribe') {
          audioRequests += 1;
          req.resume();
          if (audioRequests === 2) {
            res.writeHead(500).end();
          } else {
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ text: audioRequests === 1 ? '我优化了接口性能' : '这是一段新回答' }));
          }
        } else if (req.url === '/v1/chat/completions') {
          const chunks = [];
          for await (const chunk of req) chunks.push(chunk);
          const { messages } = JSON.parse(Buffer.concat(chunks).toString());
          const input = JSON.parse(messages[1].content);
          const feedback = [
            { quote: '优化了接口性能', suggestion: '补充优化前后的延迟数据。' },
            { quote: '并未出现在回答里', suggestion: '这一条应被过滤。' },
          ];
          let rows;
          if (input.materials) {
            generationInputs.push(input);
            const invalid = { question: '这个问题没有出处', material: 1, quote: '编造的引文' };
            rows = [invalid];
            if (generationInputs.length > 1) {
              rows.push(...['如何定位订单服务瓶颈？', '你负责哪些改动？', '为何选择该优化方案？', '怎么测量 P95？', '如何避免回归？']
                .map((question) => ({ question, material: 1, quote: resume })));
            }
          } else {
            feedbackRequests += 1;
            feedbackInput = input;
            rows = feedback;
          }
          const delta = JSON.stringify(rows);
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          res.end(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\ndata: [DONE]\n\n`);
        } else res.writeHead(404).end();
      });
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      const execute = (code) => win.webContents.executeJavaScript(code);
      const click = (act) => execute(`document.querySelector('.practice-dialog [data-practice="${act}"]').click()`);
      const waitDom = (selector) => waitFor(() => execute(`Boolean(document.querySelector(${JSON.stringify(selector)}))`));
      try {
        await execute(`window.api.saveConfig(${JSON.stringify({
          asr: { protocol: 'whisper-http', url: base + '/transcribe', model: 'practice-asr', apiKey: '' },
          llm: { baseUrl: base + '/v1', model: 'practice-llm', apiKey: '' },
          audio: { inputDeviceId: '' },
        })})`);
        const entry = await execute(`window.api.addQaItem({ question: '场次记录问题 A1', answer: '模拟面试题库参考' })`);
        assert.ok(entry);
        const beforeState = await execute('window.api.getState().then(({ session }) => session.id)');
        assert.equal(await mainWindow.webContents.executeJavaScript(`window.api.practiceQuestions('${sessionA}').then(() => false, () => true)`), true);
        await execute(`document.querySelector('[data-session-id="${sessionA}"] [data-act="practice"]').click()`);
        await waitDom('.practice-answer textarea');
        assert.equal(await execute("document.querySelector('.practice-body h3').textContent"), '场次记录问题 A1');
        const microphoneOnly = await execute(`navigator.mediaDevices.getUserMedia({ video: true }).then((stream) => {
          stream.getTracks().forEach((track) => track.stop()); return false;
        }, () => true)`);
        assert.equal(microphoneOnly, true);
        await click('record');
        await waitFor(async () => {
          const state = await execute("document.querySelector('.practice-status').textContent");
          if (state.startsWith('无法')) throw new Error(state);
          return state === '正在录音';
        }, 2500);
        await delay(900);
        await click('record');
        await waitFor(() => execute("document.querySelector('.practice-answer textarea').value === '我优化了接口性能'"));
        assert.equal(audioRequests, 1);
        const editAnswer = (text) => execute(`(() => {
          const field = document.querySelector('.practice-answer textarea');
          field.value = ${JSON.stringify(text)};
          field.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        const recordAgain = async () => {
          await click('record');
          await waitFor(() => execute("document.querySelector('.practice-status').textContent === '正在录音'"));
          await delay(900);
          await click('record');
        };
        await editAnswer('我优化了接口性能（已编辑）');
        await recordAgain();
        await waitFor(() => execute("document.querySelector('.practice-status').textContent.startsWith('转写失败')"));
        assert.equal(await execute("document.querySelector('.practice-answer textarea').value"), '我优化了接口性能（已编辑）');
        await recordAgain();
        await waitFor(() => execute("document.querySelector('.practice-status').textContent !== '正在转写…'"));
        assert.equal(await execute("document.querySelector('.practice-answer textarea').value"), '我优化了接口性能（已编辑）');
        assert.equal(await execute("document.querySelector('.practice-draft .practice-text').textContent"), '这是一段新回答');
        await click('discard-recording');
        await editAnswer('我优化了接口性能');
        await click('submit');
        assert.equal(await execute("document.querySelector('.practice-body h3').textContent"), '场次记录问题 A2');
        await click('skip');
        await waitDom('[data-practice="play"]');
        await click('play');
        assert.equal(await execute("document.querySelector('[data-practice=play]').textContent"), '停止播放');
        await waitFor(() => execute("document.querySelector('.practice-reference').textContent === '模拟面试题库参考'"));
        assert.equal(feedbackRequests, 0);
        await click('feedback');
        await waitDom('.practice-feedback blockquote');
        assert.deepEqual(feedbackInput, { question: '场次记录问题 A1', answer: '我优化了接口性能', reference: '模拟面试题库参考' });
        assert.equal(await execute("document.querySelector('.practice-feedback').textContent.trim()"), '优化了接口性能补充优化前后的延迟数据。');
        await capture(path.join(app.getPath('userData'), 'practice-review.png'));
        await click('retry');
        await execute(`(() => {
          const field = document.querySelector('.practice-answer textarea');
          field.value = '我把接口 P95 延迟从 420ms 降到 160ms';
          field.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await click('submit');
        assert.equal(await execute("document.querySelector('.practice-text').textContent"), '我把接口 P95 延迟从 420ms 降到 160ms');
        assert.equal(await execute("document.querySelector('details.practice-card p').textContent"), '我优化了接口性能');
        // 重练后保留上一次录音：复盘里应出现「播放上次录音」
        assert.equal(await execute(`Boolean(document.querySelector('[data-play-key="previous"]'))`), true);
        // 重练会清掉这一题的反馈：「生成全部反馈（1）」可用
        assert.equal(await execute(`document.querySelector('[data-practice="feedback-all"]').textContent`), '生成全部反馈（1）');
        // 导出练习记录：保存对话框所在的 IPC 换成桩，只验证渲染层把结果写进状态
        ipcMain.removeHandler('practice:export');
        ipcMain.handle('practice:export', async () => ({ ok: true, filePath: 'C:\\temp\\practice-export.md' }));
        await click('export');
        await waitFor(() => execute("document.querySelector('.practice-status').textContent.includes('已导出到')"));
        await click('retry');
        await editAnswer('手工草稿');
        await recordAgain();
        await waitDom('.practice-draft:not([hidden])');
        await click('accept-recording');
        assert.equal(await execute("document.querySelector('.practice-answer textarea').value"), '这是一段新回答');
        await click('submit');
        await waitDom('[data-practice="play"]');
        await click('close');
        assert.equal(await execute("Boolean(document.querySelector('.practice-dialog'))"), false);
        assert.equal(await execute('window.api.getState().then(({ session }) => session.id)'), beforeState);
        assert.equal(await execute(`window.api.listHistory({ sessionId: '${sessionA}' }).then(({ entries }) => entries.length)`), 2);

        for (const doc of testDocs) await upsertRagDoc(doc, { syncVectors: false });
        assert.equal(await mainWindow.webContents.executeJavaScript(
          'window.api.listPracticeMaterials().then(() => false, () => true)',
        ), true);
        await execute("document.getElementById('srPracticeMaterials').click()");
        await waitDom('input[value="practice-test-resume"]');
        assert.equal(await execute("document.querySelector('[data-practice=generate]').disabled"), true);
        await execute(`(() => {
          document.querySelector('input[value="practice-test-resume"]').click();
          const field = document.querySelector('.practice-paste textarea');
          field.value = '岗位希望候选人熟悉服务端性能分析。';
          field.dispatchEvent(new Event('input', { bubbles: true }));
        })()`);
        await capture(path.join(app.getPath('userData'), 'practice-materials-setup.png'));
        await click('generate');
        await waitFor(() => execute("document.querySelector('.practice-status').textContent.includes('5 道')"));
        assert.equal(await execute("document.querySelector('input[value=practice-test-resume]').checked"), true);
        await click('generate');
        await waitDom('[data-practice="record"]');
        assert.equal(await execute("document.querySelector('.practice-body h3').textContent"), '如何定位订单服务瓶颈？');
        assert.deepEqual(generationInputs.at(-1).materials.map(({ title, content }) => ({ title, content })), [
          { title: '练习测试简历', content: resume },
          { title: '粘贴的资料', content: '岗位希望候选人熟悉服务端性能分析。' },
        ]);
        await editAnswer('我优化了接口性能');
        await click('submit');
        for (let i = 0; i < 4; i += 1) await click('skip');
        await waitDom('.practice-source');
        assert.equal(await execute("document.querySelectorAll('.practice-questions button').length"), 5);
        assert.equal(await execute("document.querySelector('.practice-source blockquote').textContent"), resume);
        await click('feedback');
        await waitDom('.practice-feedback blockquote');
        assert.deepEqual(feedbackInput.source, { title: '练习测试简历', quote: resume });
        await capture(path.join(app.getPath('userData'), 'practice-materials-review.png'));
        await click('retry');
        await editAnswer('我优化了接口性能，并对比了相同负载下的延迟。');
        await click('submit');
        assert.equal(await execute("document.querySelector('details.practice-card p').textContent"), '我优化了接口性能');
        // 重练后这一题没有反馈：「生成全部反馈（1）」可用，生成完变禁用
        assert.equal(await execute(`document.querySelector('[data-practice="feedback-all"]').textContent`), '生成全部反馈（1）');
        const feedbackBeforeAll = feedbackRequests;
        await click('feedback-all');
        await waitDom('.practice-feedback blockquote');
        assert.equal(feedbackRequests, feedbackBeforeAll + 1);
        assert.equal(await execute(`document.querySelector('[data-practice="feedback-all"]').disabled`), true);
        // 资料出题可以「重新选择资料」：回到资料勾选界面
        await click('reselect');
        await waitDom('input[value="practice-test-resume"]');
        await click('close');
        assert.equal(await execute('window.api.getState().then(({ session }) => session.id)'), beforeState);
        assert.equal(await execute(`window.api.listHistory({ sessionId: '${sessionA}' }).then(({ entries }) => entries.length)`), 2);
      } finally {
        for (const doc of testDocs) deleteRagDoc(doc.id);
        await execute(`document.querySelector('.practice-dialog [data-practice="close"]')?.click()`);
        await execute(`window.api.saveConfig(${JSON.stringify({ asr: config.asr, llm: config.llm, audio: config.audio })})`);
        await new Promise((resolve) => server.close(resolve));
      }
    });
    // 回放前的二次确认走页面内的确认框：直接桩成「确认」
    await win.webContents.executeJavaScript('window.__ID_WORKSPACE__.ctx.bridge.confirm = () => Promise.resolve(true); true');
    const replayed = await win.webContents.executeJavaScript(`(async () => {
      const item = Array.from(document.querySelectorAll('#wsHost .sr-item')).find((el) => el.dataset.sessionId === '${sessionA}');
      item?.querySelector('[data-act="replay"]')?.click();
      await new Promise((resolve) => setTimeout(resolve, 1800));
      return {
        activeNav: document.querySelector('.ws-nav-item.active')?.dataset.wsView || '',
        meetingHost: Boolean(document.querySelector('#meetingHost main.panels')),
        questions: Array.from(document.querySelectorAll('#transcriptList .qitem')).map((el) => el.dataset.text || ''),
        currentQuestions: Array.from(document.querySelectorAll('#transcriptList .qitem.current[aria-current="true"]')).map((el) => el.dataset.text),
      historyTags: document.querySelectorAll('#transcriptList .qitem .meta.history').length,
        answerHint: document.getElementById('answerHint')?.textContent || '',
      };
    })()`);
    // 「导出本场问答题」走的是 qaOnly：只含问题与回答，按面试先后排序（不弹保存框，直接取内容）
    const qaExport = await win.webContents.executeJavaScript(`(async () => {
      const res = await window.__ID_WORKSPACE__.ctx.api.exportHistoryMarkdown({
        sessionId: '${sessionA}',
        qaOnly: true,
        saveToFile: false,
      });
      return { ok: Boolean(res?.ok), count: res?.count || 0, markdown: String(res?.markdown || '') };
    })()`);
    deleteHistorySession(sessionA);
    deleteHistorySession(sessionB);
    return { before, expanded, replayed, qaExport, seeded: seeded.filter(Boolean).length, shotList, shotOpen, shotCollapsed };
  });

  // 设置：Esc 回主页，弹窗还原成隐藏
  await go('settings');
  await delay(500);
  const settingsTabs = await step('设置页签为数据与隐私 / 窗口与快捷键', () =>
    win.webContents.executeJavaScript(
      "(() => Array.from(document.querySelectorAll('#settings .settings-tab')).map((tab) => tab.textContent.trim()))()",
    ),
  );
  // 模型配置页：四类连接分组；应用测试用的自定义预设再切回原预设
  const modelsPage = await step('模型配置页与预设切换', async () => runModelsStep());
  const envConsent = await step('自定义预设环境变量授权', async () => runEnvConsentStep());
  const modelList = await step('Base URL 候选与获取可用模型', async () => runModelListStep());
  const connLayout = await step('连接表单两列布局与弹层字号', async () => runConnLayoutStep());

  // Base URL 候选（自绘下拉）+「获取可用模型」：跨来源先确认，确认后按用途过滤
  async function runModelListStep() {
    await go('models');
    win.focus();
    win.webContents.focus();
    await delay(700);
    const openPart = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const urlInput = document.getElementById('llmBaseUrl');
      const popupId = urlInput.getAttribute('aria-controls') || '';
      const findPopup = () => (popupId ? document.getElementById(popupId) : document.querySelector('.cb-popup'));
      urlInput.focus();
      let popup = null;
      for (let i = 0; i < 18 && !popup; i += 1) {
        await wait(50);
        popup = findPopup();
      }
      if (!popup) {
        urlInput.click();
        await wait(220);
        popup = findPopup();
      }
      if (!popup) return null;
      return {
        values: Array.from(popup.querySelectorAll('.cb-item')).map((el) => el.dataset.value),
        titles: Array.from(popup.querySelectorAll('.cb-title')).map((el) => el.textContent),
        hints: Array.from(popup.querySelectorAll('.cb-hint')).map((el) => el.textContent),
        badges: Array.from(popup.querySelectorAll('.cb-badge')).map((el) => el.textContent),
        groups: Array.from(popup.querySelectorAll('.cb-group')).map((el) => el.textContent),
        scrollable: popup.scrollHeight > popup.clientHeight,
        active: popup.querySelector('.cb-item.active')?.dataset.value || '',
      };
    })()`);
    const shotOpen = path.join(app.getPath('userData'), 'models-candidates-open.png');
    try {
      fs.writeFileSync(shotOpen, (await win.webContents.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    const candidates = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const read = (id) => {
        const popup = id ? document.getElementById(id) : document.querySelector('.cb-popup');
        if (!popup) return null;
        return {
          values: Array.from(popup.querySelectorAll('.cb-item')).map((el) => el.dataset.value),
          titles: Array.from(popup.querySelectorAll('.cb-title')).map((el) => el.textContent),
          hints: Array.from(popup.querySelectorAll('.cb-hint')).map((el) => el.textContent),
          badges: Array.from(popup.querySelectorAll('.cb-badge')).map((el) => el.textContent),
          groups: Array.from(popup.querySelectorAll('.cb-group')).map((el) => el.textContent),
          scrollable: popup.scrollHeight > popup.clientHeight,
          active: popup.querySelector('.cb-item.active')?.dataset.value || '',
        };
      };
      const llm = document.getElementById('llmBaseUrl');
      const llmId = llm.getAttribute('aria-controls') || '';
      const chat = ${JSON.stringify(openPart)};
      if (!document.getElementById(llmId)) {
        llm.focus();
        for (let i = 0; i < 18 && !document.getElementById(llmId); i += 1) await wait(50);
      }
      llm.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
      await wait(80);
      const afterDown = read(llmId)?.active || '';
      llm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(120);
      const closedAfterEsc = !document.getElementById(llmId);
      const activeNavAfterEsc = document.querySelector('.ws-nav-item.active')?.dataset.wsView || '';
      const asr = document.getElementById('asrUrl');
      const asrId = asr.getAttribute('aria-controls') || '';
      asr.focus();
      asr.click();
      let asrPopup = null;
      for (let i = 0; i < 20 && !asrPopup; i += 1) {
        await wait(50);
        asrPopup = read(asrId);
      }
      const asrExpanded = asr.getAttribute('aria-expanded') || '';
      const asrActive = document.activeElement ? document.activeElement.id || '' : '';
      asr.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(120);
      asr.blur();
      await wait(200);
      return {
        chat,
        afterDown,
        closedAfterEsc,
        activeNavAfterEsc,
        asr: asrPopup,
        asrExpanded,
        asrActive,
        role: llm.getAttribute('role') || '',
      };
    })()`);

    const calls = [];
    const delayedLists = [];
    const raceUrl = 'https://models-race.invalid/v1';
    ipcMain.removeHandler('service:list-models');
    ipcMain.handle('service:list-models', (_event, options) => {
      if (options?.baseUrl === raceUrl) {
        return new Promise((resolve) => delayedLists.push((model) => resolve({
          ok: true, models: [model, 'shared-model'], total: 2,
        })));
      }
      calls.push({ ...(options || {}) });
      if (!options?.confirmed) {
        return {
          ok: false,
          needsConfirm: true,
          endpoint: 'https://stub.example',
          keyOrigin: 'https://saved.example',
          error: '这会把已保存的 API Key 发送到 https://stub.example（它当前绑定在 https://saved.example）',
        };
      }
      return {
        ok: true,
        service: options?.service || 'llm',
        purpose: 'llm',
        endpoint: 'https://stub.example',
        models: ['qwen-max', 'qwen-vl-max'],
        total: 5,
        matched: 2,
        filtered: true,
        truncated: false,
        keySource: 'saved',
      };
    });
    try {
      const result = await win.webContents.executeJavaScript(`(async () => {
        const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
        const url = document.getElementById('llmBaseUrl');
        const urlBefore = url.value;
        document.getElementById('btnFetchLlmModels').click();
        await wait(400);
        const confirmVisible = document.getElementById('confirmModal')?.hidden === false;
        const confirmText = document.getElementById('confirmMessage')?.textContent || '';
        document.getElementById('btnConfirmOk').click();
        await wait(500);
        const hint = document.getElementById('llmModelsHint')?.textContent || '';
        const model = document.getElementById('llmModel');
        const modelId = model.getAttribute('aria-controls') || '';
        model.focus();
        model.click();
        let popup = null;
        for (let i = 0; i < 20 && !popup; i += 1) {
          await wait(50);
          popup = modelId ? document.getElementById(modelId) : document.querySelector('.cb-popup');
        }
        const options = popup ? Array.from(popup.querySelectorAll('.cb-item')).map((el) => el.dataset.value) : [];
        const modelExpanded = model.getAttribute('aria-expanded') || '';
        const modelActive = document.activeElement ? document.activeElement.id || '' : '';
        model.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        await wait(120);
        model.blur();
        await wait(200);
        return { confirmVisible, confirmText, hint, options, urlBefore, urlValue: url.value, modelExpanded, modelActive };
      })()`);
      const cancelled = await win.webContents.executeJavaScript(`(async () => {
        document.getElementById('btnFetchLlmModels').click();
        await new Promise((resolve) => setTimeout(resolve, 300));
        const visible = document.getElementById('confirmModal')?.hidden === false;
        document.getElementById('btnConfirmCancel').click();
        await new Promise((resolve) => setTimeout(resolve, 300));
        return {
          visible,
          hidden: document.getElementById('confirmModal')?.hidden ?? null,
          hint: document.getElementById('llmModelsHint')?.textContent || '',
        };
      })()`);
      const browseModels = () => win.webContents.executeJavaScript(`(() => {
        const model = document.getElementById('llmModel');
        model.focus();
        model.click();
        const popup = document.getElementById(model.getAttribute('aria-controls'));
        const values = Array.from(popup?.querySelectorAll('.cb-item') || []).map((el) => el.dataset.value);
        model.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
        model.blur();
        return values;
      })()`);
      await win.webContents.executeJavaScript(`document.getElementById('llmBaseUrl').value = ${JSON.stringify(raceUrl)}`);
      assert.deepEqual(await browseModels(), [], '切换地址后应清空旧候选');
      for (let i = 0; i < 2; i += 1) {
        await win.webContents.executeJavaScript("document.getElementById('btnFetchLlmModels').click()");
        await waitFor(() => delayedLists.length === i + 1);
      }
      delayedLists[1]('current-model');
      await waitFor(async () => (await browseModels()).includes('current-model'));
      delayedLists[0]('stale-model');
      await delay(100);
      assert.deepEqual(await browseModels(), ['current-model', 'shared-model'], '迟到的查询应被忽略');
      await win.webContents.executeJavaScript(`document.getElementById('llmBaseUrl').value = ${JSON.stringify(result.urlBefore)}`);
      // 清理桩留下的提示，避免影响后面的步骤
      await win.webContents.executeJavaScript(`(() => {
        const hint = document.getElementById('llmModelsHint');
        if (hint) hint.textContent = '';
        return null;
      })()`);
      // 后续步骤假定停在设置页
      await go('settings');
      await delay(600);
      return {
        candidates,
        shotOpen,
        result,
        cancelled,
        calls: calls.length,
        confirmedCalls: calls.filter((item) => item.confirmed === true).length,
      };
    } finally {
      for (const release of delayedLists) release('unused-model');
      ipcMain.removeHandler('service:list-models');
      ipcMain.handle('service:list-models', () => ({ ok: false, error: '自检桩：未注册模型列表服务' }));
    }
  }

  function writePresetFixture(preset) {
    const file = modelPresetsPath();
    const store = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
    store.items = [...(store.items || []).filter((item) => item.id !== preset.id), preset];
    fs.writeFileSync(file, JSON.stringify(store), 'utf8');
  }

  async function runModelsStep() {
    const presetId = 'model-test';
    writePresetFixture({
      id: presetId,
      name: '测试连接',
      values: {
        llm: { model: 'test-chat-model' },
        asr: { model: 'test-asr-model' },
        vision: { model: 'test-vision-model' },
        knowledge: { embeddingEnabled: false, ragMode: 'lexical' },
      },
    });
    await go('models');
    await delay(800);
    const before = await win.webContents.executeJavaScript(`(() => {
      const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
      const sel = document.getElementById('mpPresetSelect');
      return {
        options: sel ? Array.from(sel.options).map((option) => option.value) : [],
        active: sel?.value || '',
        conn: document.querySelectorAll('#mpModelsHost fieldset[data-models-section]').length,
        service: document.querySelectorAll('#mpModelsHost fieldset[data-models-page="1"]').length,
        sections: Array.from(document.querySelectorAll('#mpModelsHost fieldset[data-models-section]')).map(
          (el) => el.dataset.modelsSection,
        ),
        formLlmUrl: document.getElementById('llmBaseUrl')?.value || '',
        help: document.getElementById('mpPresetHelp')?.textContent || '',
        updateDisabled: document.getElementById('mpUpdatePreset')?.disabled ?? null,
        deleteDisabled: document.getElementById('mpDeletePreset')?.disabled ?? null,
        envSection: Boolean(document.getElementById('mpEnv')),
        envHidden: document.getElementById('mpEnv')?.hidden ?? null,
        connInModal: document.querySelectorAll('#settings fieldset[data-settings-tab="models-conn"]').length,
        config: {
          llmBaseUrl: cfg.llm?.baseUrl || '',
          llmModel: cfg.llm?.model || '',
          asrUrl: cfg.asr?.url || '',
          asrModel: cfg.asr?.model || '',
          visionModel: cfg.vision?.model || '',
          embeddingEnabled: cfg.knowledge?.embeddingEnabled === true,
        },
      };
    })()`);
    let applied = null;
    let restored = null;
    if (before.options.includes(presetId)) {
      applied = await win.webContents.executeJavaScript(`(async () => {
        const sel = document.getElementById('mpPresetSelect');
        sel.value = ${JSON.stringify(presetId)};
        document.getElementById('mpApplyPreset').click();
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
        return {
          active: sel.value,
          llmModel: cfg.llm?.model || '',
          asrModel: cfg.asr?.model || '',
          asrProtocol: cfg.asr?.protocol || '',
          visionModel: cfg.vision?.model || '',
          embeddingEnabled: cfg.knowledge?.embeddingEnabled === true,
          ragMode: cfg.knowledge?.ragMode || '',
          formLlmModel: document.getElementById('llmModel')?.value || '',
          formEmbedding: document.getElementById('knowledgeEmbeddingEnabled')?.checked ?? null,
          updateDisabled: document.getElementById('mpUpdatePreset')?.disabled ?? null,
        };
      })()`);
      restored = await win.webContents.executeJavaScript(`(async () => {
        const sel = document.getElementById('mpPresetSelect');
        sel.value = ${JSON.stringify(before.active)};
        document.getElementById('mpApplyPreset').click();
        await new Promise((resolve) => setTimeout(resolve, 1800));
        const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
        return {
          active: sel.value,
          llmBaseUrl: cfg.llm?.baseUrl || '',
          llmModel: cfg.llm?.model || '',
          asrUrl: cfg.asr?.url || '',
          asrModel: cfg.asr?.model || '',
          visionModel: cfg.vision?.model || '',
          embeddingEnabled: cfg.knowledge?.embeddingEnabled === true,
        };
      })()`);
    }
    deleteModelPreset(presetId);
    const shotPath = path.join(app.getPath('userData'), 'workspace-models-presets.png');
    try {
      fs.writeFileSync(shotPath, (await win.webContents.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    // 设置弹窗里应保留「打开模型配置页」入口，连接分组在弹窗里隐藏
    await go('settings');
    await delay(600);
    const pointer = await win.webContents.executeJavaScript(`(() => {
      const btn = document.getElementById('btnOpenModelsPage');
      const conn = Array.from(document.querySelectorAll('#settings fieldset[data-settings-tab="models-conn"]'));
      return {
        button: Boolean(btn),
        hidden: conn.length > 0 && conn.every((el) => el.getAttribute('data-tab-hidden') === 'true'),
        connCount: conn.length,
      };
    })()`);
    return { before, applied, restored, pointer, shotPath };
  }

  // 自定义预设可引用 DASHSCOPE_API_KEY，切换时继续验证授权、撤销与稍后确认。
  async function runEnvConsentStep() {
    const preset = {
      id: 'env-test',
      name: '测试环境变量引用',
      values: {
        llm: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
        asr: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
        vision: { apiKeyEnv: 'DASHSCOPE_API_KEY' },
      },
    };
    writePresetFixture(preset);
    const saved = {
      DASHSCOPE_API_KEY: process.env.DASHSCOPE_API_KEY,
      ALI_API_KEY: process.env.ALI_API_KEY,
      ALIBABA_CLOUD_API_KEY: process.env.ALIBABA_CLOUD_API_KEY,
    };
    process.env.DASHSCOPE_API_KEY = 'test-dashscope-key';
    process.env.ALI_API_KEY = 'test-ali-key';
    delete process.env.ALIBABA_CLOUD_API_KEY;
    const restoreEnv = () => {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    };
    const apply = (id) =>
      win.webContents.executeJavaScript(`(async () => {
        const sel = document.getElementById('mpPresetSelect');
        sel.value = ${JSON.stringify(id)};
        document.getElementById('mpApplyPreset').click();
        await new Promise((resolve) => setTimeout(resolve, 1800));
        return null;
      })()`);
    const snapshot = () =>
      win.webContents.executeJavaScript(`(() => {
        const cfg = window.__ID_WORKSPACE__.ctx.getState()?.config || {};
        const box = document.getElementById('mpEnv');
        return {
          active: document.getElementById('mpPresetSelect')?.value || '',
          hidden: box?.hidden ?? null,
          text: document.getElementById('mpEnvText')?.textContent || '',
          grants: Array.from(document.querySelectorAll('#mpEnvActions [data-env-action="grant"]')).map((el) => el.dataset.envName),
          hasDecline: Boolean(document.querySelector('#mpEnvActions [data-env-action="decline"]')),
          hasRevoke: Boolean(document.querySelector('#mpEnvActions [data-env-action="revoke"]')),
          hasReopen: Boolean(document.querySelector('#mpEnvActions [data-env-action="reopen"]')),
          llmEnv: cfg.llm?.apiKeyEnv || '',
          asrEnv: cfg.asr?.apiKeyEnv || '',
          visionEnv: cfg.vision?.apiKeyEnv || '',
          llmKeyState: cfg.llm?.apiKeyEnvState || '',
          llmBaseUrl: cfg.llm?.baseUrl || '',
          llmModel: cfg.llm?.model || '',
        };
      })()`);
    const clickAction = (action, name = '') =>
      win.webContents.executeJavaScript(`(async () => {
        const el = document.querySelector(
          '#mpEnvActions [data-env-action="${action}"]${name ? `[data-env-name="${name}"]` : ''}',
        );
        if (el) el.click();
        await new Promise((resolve) => setTimeout(resolve, 1200));
        return Boolean(el);
      })()`);

    try {
      await go('models');
      await delay(600);
      const original = await snapshot();

      // ① 未授权：切换后只提示，不写引用
      await apply(preset.id);
      const prompted = await snapshot();
      const shots = [];
      const shoot = async (name) => {
        const file = path.join(app.getPath('userData'), name);
        try {
          fs.writeFileSync(file, (await win.webContents.capturePage()).toPNG());
          shots.push(file);
        } catch {
          // 截图失败不影响断言
        }
      };
      await shoot('env-consent-prompt.png');

      // ② 授权 DASHSCOPE_API_KEY：只写变量名
      const clickedGrant = await clickAction('grant', 'DASHSCOPE_API_KEY');
      const granted = await snapshot();
      await shoot('env-consent-granted.png');

      // ③ 取消授权：引用清空
      const clickedRevoke = await clickAction('revoke');
      const revoked = await snapshot();

      // ④ 暂不：用原始引用重新布置测试预设（切走时会保存当前连接）。
      await apply('custom');
      writePresetFixture(preset);
      await apply(preset.id);
      const promptedAgain = await snapshot();
      const clickedDecline = await clickAction('decline');
      const declined = await snapshot();
      await shoot('env-consent-declined.png');
      await apply('custom');
      writePresetFixture(preset);
      await apply(preset.id);
      const reprompted = await snapshot();

      // ⑤ 授权名单里的另一个候选（预设本身引用 DASHSCOPE_API_KEY）：配置里应写成被授权的那个，
      //    重新应用预设后仍然保留，且不再询问
      const clickedAlt = await clickAction('grant', 'ALI_API_KEY');
      const grantedAlt = await snapshot();
      await shoot('env-consent-alt.png');
      await apply('custom');
      await apply(preset.id);
      const keptAlt = await snapshot();

      // 清理：清掉决定与引用，切回原预设
      await win.webContents.executeJavaScript(`(async () => {
        await window.__ID_WORKSPACE__.ctx.api.revokeModelPresetEnv(${JSON.stringify(preset.id)});
        return null;
      })()`);
      await apply(original.active);
      deleteModelPreset(preset.id);
      const restored = await snapshot();
      // 后续步骤假定停在设置页：把视图还原成进入本步骤前的状态
      await go('settings');
      await delay(600);
      return {
        shots,
        original,
        prompted,
        clickedGrant,
        granted,
        clickedRevoke,
        revoked,
        promptedAgain,
        clickedDecline,
        declined,
        reprompted,
        clickedAlt,
        grantedAlt,
        keptAlt,
        restored,
      };
    } finally {
      restoreEnv();
    }
  }

  // 连接表单：标签左 / 控件右、控件不再占满整行；弹层字号与输入框一致
  async function runConnLayoutStep() {
    await go('models');
    await delay(700);
    const layout = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const box = (el) => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left) };
      };
      const field = document.querySelector('fieldset[data-models-section="llm"] .mp-field');
      const label = field ? field.querySelector('.mp-label') : null;
      const model = document.getElementById('llmModel');
      const fetchBtn = document.getElementById('btnFetchLlmModels');
      const clearBtn = document.getElementById('btnClearLlmKey');
      const pair = document.querySelector('fieldset[data-models-section="asr"] .mp-pair');
      const lang = document.getElementById('asrLanguage');
      const note = document.getElementById('llmModelsHint');
      const presetSel = document.getElementById('mpPresetSelect');
      const applyBtn = document.getElementById('mpApplyPreset');
      const host = document.getElementById('mpModelsHost');
      const url = document.getElementById('llmBaseUrl');
      const popupId = url.getAttribute('aria-controls') || '';
      const findPopup = () => (popupId ? document.getElementById(popupId) : document.querySelector('.cb-popup'));
      url.focus();
      let popup = null;
      for (let i = 0; i < 12 && !popup; i += 1) {
        await wait(60);
        popup = findPopup();
      }
      if (!popup) {
        url.click();
        await wait(220);
        popup = findPopup();
      }
      const expanded = url.getAttribute('aria-expanded') || '';
      const activeId = document.activeElement ? document.activeElement.id || '' : '';
      const item = popup ? popup.querySelector('.cb-item') : null;
      const title = popup ? popup.querySelector('.cb-title') : null;
      const hint = popup ? popup.querySelector('.cb-hint') : null;
      return {
        hostW: box(host).w,
        labelW: box(label).w,
        modelW: box(model).w,
        modelH: box(model).h,
        modelTop: box(model).top,
        fetchBtnH: box(fetchBtn).h,
        fetchBtnTop: box(fetchBtn).top,
        clearBtnH: box(clearBtn).h,
        pairW: box(pair).w,
        langW: box(lang).w,
        expanded,
        activeId,
        noteText: note ? note.textContent.trim() : '',
        noteDisplay: note ? getComputedStyle(note).display : '',
        bannerTextLeft: (() => {
          const banner = document.getElementById('asrProtocolHint');
          if (!banner) return 0;
          const r = banner.getBoundingClientRect();
          return Math.round(r.left + parseFloat(getComputedStyle(banner).paddingLeft));
        })(),
        asrUrlTextLeft: (() => {
          const input = document.getElementById('asrUrl');
          const r = input.getBoundingClientRect();
          const style = getComputedStyle(input);
          return Math.round(r.left + parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth));
        })(),
        presetSelH: box(presetSel).h,
        applyBtnH: box(applyBtn).h,
        popup: popup
          ? {
              fontSize: getComputedStyle(popup).fontSize,
              itemHeight: item ? getComputedStyle(item).height : '',
              titleWeight: title ? getComputedStyle(title).fontWeight : '',
              hintSize: hint ? getComputedStyle(hint).fontSize : '',
              width: box(popup).w,
            }
          : null,
      };
    })()`);
    const shotPopup = path.join(app.getPath('userData'), 'models-conn-popup.png');
    try {
      fs.writeFileSync(shotPopup, (await win.webContents.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    const popupClosed = await win.webContents.executeJavaScript(`(async () => {
      const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
      const url = document.getElementById('llmBaseUrl');
      url.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
      await wait(140);
      const gone = !document.querySelector('.cb-popup');
      url.blur();
      return gone;
    })()`);
    const shot = path.join(app.getPath('userData'), 'models-conn-layout.png');
    try {
      fs.writeFileSync(shot, (await win.webContents.capturePage()).toPNG());
    } catch (error) {
      // 截图失败不影响断言
    }
    // 向量 / 视觉两组另存截图，方便人工核对勾选行与操作行
    const shots = { vector: '', vision: '' };
    for (const section of ['vector', 'vision']) {
      await win.webContents.executeJavaScript(`(async () => {
        const el = document.querySelector('fieldset[data-models-section="${section}"]');
        if (el) el.scrollIntoView({ block: 'start' });
        await new Promise((resolve) => setTimeout(resolve, 260));
        return null;
      })()`);
      const target = path.join(app.getPath('userData'), `models-conn-${section}.png`);
      try {
        fs.writeFileSync(target, (await win.webContents.capturePage()).toPNG());
        shots[section] = target;
      } catch (error) {
        // 截图失败不影响断言
      }
    }
    // 后续步骤假定停在设置页
    await go('settings');
    await delay(600);
    return { ...layout, popupClosed, shot, shotPopup, shots };
  }

  const settingsMounted = await step('设置页挂载', () =>
    win.webContents.executeJavaScript(
      "Boolean(document.querySelector('#settingsHost #settings')) && !document.getElementById('settings').hidden",
    ),
  );
  const escWentHome = await step('Esc 回到主页', async () => {
    await win.webContents.executeJavaScript(
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
    );
    await delay(600);
    return win.webContents.executeJavaScript(
      "document.querySelector('.ws-nav-item.active')?.dataset.wsView === 'home'",
    );
  });
  const settingsRestored = await step('离开设置后弹窗还原', () =>
    win.webContents.executeJavaScript(
      "document.getElementById('settings').hidden && document.getElementById('settings').parentElement === document.body",
    ),
  );

  // 状态广播：悬浮窗改透明度，工作台要收到
  const broadcastOpacity = await step('状态广播到工作台', async () => {
    // 注意：executeJavaScript 的返回值要能结构化克隆，onState 返回的是取消订阅函数，必须包一层
    await win.webContents.executeJavaScript(`(() => {
      window.__wsProbe = null;
      window.api.onState((state) => { window.__wsProbe = state?.window?.opacity; });
      return null;
    })()`);
    await mainWindow.webContents.executeJavaScript(
      'window.api.setFlags({ opacity: 0.85 }).then(() => null)',
    );
    await delay(500);
    return win.webContents.executeJavaScript('window.__wsProbe');
  });

  // 放在最后：选中 ASR 候选会连带切换协议与模型（会弄脏表单，不影响前面的步骤）
  const asrCandidate = await step('ASR 候选联动切换协议', async () => {
    await go('models');
    await delay(700);
    return win.webContents.executeJavaScript(`(() => {
      const url = document.getElementById('asrUrl');
      const protocol = document.getElementById('asrProtocol');
      const model = document.getElementById('asrModel');
      const autoStart = document.getElementById('asrAutoStartLocal');
      const original = {
        url: url.value,
        protocol: protocol.value,
        model: model.value,
        autoStart: autoStart.checked,
      };
      url.value = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
      url.dispatchEvent(new Event('change', { bubbles: true }));
      const bailian = {
        url: url.value,
        protocol: protocol.value,
        model: model.value,
        autoStart: autoStart.checked,
      };
      const labels = Array.from(protocol.options).map((option) => option.textContent || '');
      url.value = 'wss://rtasr.xfyun.cn/v1/ws';
      url.dispatchEvent(new Event('change', { bubbles: true }));
      const xfyun = {
        protocol: protocol.value,
        banner: document.getElementById('asrProtocolHint')?.textContent || '',
        bannerClass: document.getElementById('asrProtocolHint')?.className || '',
      };
      url.value = 'http://127.0.0.1:8080/inference';
      url.dispatchEvent(new Event('change', { bubbles: true }));
      const local = {
        url: url.value,
        protocol: protocol.value,
        model: model.value,
        autoStart: autoStart.checked,
      };
      url.value = original.url;
      protocol.value = original.protocol;
      model.value = original.model;
      autoStart.checked = original.autoStart;
      url.dispatchEvent(new Event('input', { bubbles: true }));
      return { original, bailian, local, xfyun, labels };
    })()`);
  });

  const ipcFailures = (await win.webContents.executeJavaScript('window.__wsIpcFailures || []')) || [];

  for (const [id, info] of Object.entries(views)) {
    if (!info.mounted) failures.push(`${id}: 未挂载`);
    if (info.error) failures.push(`${id}: ${info.error}`);
    if (info.activeNav !== id) failures.push(`${id}: 导航高亮为 ${info.activeNav}`);
    if (info.overflowX > 0) failures.push(`${id}: 横向溢出 ${info.overflowX}px`);
  }
  if (ipcFromWorkspace === false) failures.push('工作台 IPC 被拒绝');
  if (overlayIntact === false) failures.push('悬浮窗 DOM 被影响');
  if (meetingHasPanels === false) failures.push('面试会议未挂载面板');
  if (meetingLite) {
    if (!meetingLite.captureModeHidden || !meetingLite.answerModeHidden || !meetingLite.candidateHidden) failures.push('面试会议页仍显示三项设置');
    if (!meetingLite.barHidden) failures.push('面试会议页仍显示收音模式栏');
    if (!meetingLite.interviewerInComposer || !meetingLite.switchInComposer) failures.push('面试会议页底部操作栏缺少「面试官发言」与声道切换');
    if (!meetingLite.resizer) failures.push('面试会议页缺少面板拖拽条');
if (!meetingLite.channelsAfterComposer) failures.push('面试会议页的电平行不在最下方');
    if (!meetingLite.summaryVisible || !meetingLite.summaryText) failures.push('面试会议页缺少只读摘要');
  }
  if (panelsRestored === false) failures.push('离开面试会议后面板未还原');
  if (bankFieldsetCount !== null && bankFieldsetCount !== 2) {
    failures.push(`题库页应搬「高频题库管理」与「离线文档」两组（${bankFieldsetCount}）`);
  }
  if (knowledgeBackInSettings !== null && knowledgeBackInSettings !== 2) {
    failures.push(`设置里应保留高频题库 / 离线文档两组 DOM（隐藏）（${knowledgeBackInSettings}）`);
  }
  if (bankDocs) {
    const { before, added, docOps, deleted, inSettings } = bankDocs;
    if (!before.list || !before.toggle) failures.push('题库页缺少离线文档列表或「导入文档」按钮');
    if (!before.panelHidden || before.expanded !== 'false') failures.push('导入面板应默认收起');
    if (!before.legends.some((name) => name.includes('离线'))) {
      failures.push('题库页缺少「离线简历 / 面经文档」分组');
    }
    if (!added.panelOpen.visible || added.panelOpen.expanded !== 'true') {
      failures.push('点「导入文档」后面板应展开');
    }
    if (!added.panelOpen.hasTitle || !added.panelOpen.hasTest) {
      failures.push('导入面板缺少标题输入或测试检索');
    }
    if (!added.panelClosedAfterAdd) failures.push('添加文档后导入面板应收起');
    if (added.rows !== 1 || !added.titles.some((title) => title.includes('题库页文档测试'))) {
      failures.push(`题库页添加文档后列表未更新（${added.rows} 行）`);
    }
    if (!added.inputCleared) failures.push('添加后标题输入框应清空');
    const acts = added.actions.join('|');
    for (const label of ['预览', '打开原文件', '更改预设', '更新', '删除']) {
      if (!acts.includes(label)) failures.push(`文档行缺少「${label}」操作（${acts}）`);
    }
    if (!added.openDisabled) failures.push('粘贴导入的文档应禁用「打开原文件」');
    if (!docOps.previewText.includes('RDB')) failures.push('预览没有显示文档正文');
    if (docOps.previewLabel !== '收起预览' || !docOps.previewClosed) failures.push('预览应可展开并收起');
    if (!docOps.metaOpen || !docOps.hasPositionSelect) failures.push('点「更改预设」应出现分类与岗位下拉');
    if (!docOps.metaSaved.editorClosed || !docOps.metaSaved.meta.includes('简历')) {
      failures.push(`更改预设没有生效（${docOps.metaSaved.meta}）`);
    }
    if (!docOps.replacedOk || !docOps.replacedTitle.includes('题库页文档测试')) {
      failures.push('更新文档失败');
    }
    if (deleted.rows !== 0) failures.push(`题库页删除文档后仍有 ${deleted.rows} 行`);
    if (inSettings.docsVisible) failures.push('设置页不应显示离线文档列表（应隐藏）');
    if (inSettings.knowledgeTab) failures.push('设置页不应再有「RAG 策略」页签');
    if (inSettings.tab !== '数据与隐私') failures.push(`数据页签文案不对（${inSettings.tab}）`);
    if (inSettings.systemTab !== '窗口与快捷键') failures.push(`系统页签文案不对（${inSettings.systemTab}）`);
    if (inSettings.dataVisible.length !== 4) {
      failures.push(`「数据与隐私」应显示 4 组（${inSettings.dataVisible.join('|')}）`);
    }
    if (inSettings.systemVisible.length !== 2) {
      failures.push(`「窗口与快捷键」应显示 2 组（${inSettings.systemVisible.join('|')}）`);
    }
  }
  if (bankRows) {
    const { initial, afterOpen, panelOpen, panelClosed, afterOff, afterOn, simBefore, simSaved, simRestored } = bankRows;
    if (!initial.qaOpen || initial.ragOpen) failures.push('题库页应默认展开题库行、收起文档行');
    if (!initial.qaSummary || !initial.ragSummary) failures.push('折叠行应显示状态摘要');
    if (!initial.settingsOnBank || initial.masterSwitch) failures.push('策略项应在题库页，且不应再有总开关');
    if (!afterOpen.ragOpen || !afterOpen.qaStillOpen) failures.push('点行头应只切换该行');
    if (!panelOpen.panel || !panelOpen.rowOpen || panelOpen.expanded !== 'true') {
      failures.push('点「设置」应展开面板且不折叠行');
    }
    if (!panelClosed) failures.push('点「完成」应收起设置面板');
    if (afterOff.saved !== false || !afterOff.offNote || !afterOff.fieldsetOff) {
      failures.push('关闭题库开关应即时保存并提示已停用');
    }
    if (afterOn.saved !== true || afterOn.offNote) failures.push('重新打开题库开关应即时保存');
    if (Math.abs(simSaved - 0.8) > 0.001 || Math.abs(simRestored - Number(simBefore)) > 0.001) {
      failures.push(`阈值应即时保存并可还原（${simSaved} / ${simRestored}）`);
    }
  }
  if (aboutPage) {
    const { initial, after } = aboutPage;
    if (initial.navLabels.length !== 7 || initial.navLabels[6] !== '关于') {
      failures.push(`左侧导航应有 7 项且最后一项是「关于」（${initial.navLabels.join('|')}）`);
    }
    if (!initial.version) failures.push('关于页应显示当前版本');
    if (!initial.repo.includes('github.com/example/interview-desk')) failures.push('关于页应显示项目地址');
    if (!initial.checkButton) failures.push('关于页缺少「检查更新」按钮');
    if (!initial.statusIdle.includes('只在点击')) failures.push('关于页初始状态应说明只在点击时联网');
    if (!initial.star.includes('Star')) failures.push('关于页缺少 Star 请求');
    if (after.pending !== '正在检查…') failures.push(`点「检查更新」后应显示检查中（${after.pending}）`);
    if (!after.latest.text.includes('已是最新') || !after.latest.enabled) {
      failures.push(`已是最新时应提示并恢复按钮（${after.latest.text}）`);
    }
    if (!after.newer.text.includes('发现新版本') || after.newer.notesHidden || !after.newer.notes.includes('修复')) {
      failures.push(`有新版时应显示版本号与更新说明（${after.newer.text}）`);
    }
    if (!after.newer.releases.includes('v99.0.0')) failures.push(`有新版时「打开下载页」应带上版本号（${after.newer.releases}）`);
    if (!after.localOnly.includes('仅允许本机回环')) failures.push(`本机回环模式应拒绝联网并说明原因（${after.localOnly}）`);
  }
  if (settingsMounted === false) failures.push('设置页未挂载');
  if (
    settingsTabs &&
    (settingsTabs.includes('RAG 策略') ||
      !settingsTabs.includes('数据与隐私') ||
      !settingsTabs.includes('窗口与快捷键'))
  ) {
    failures.push(`设置页签不对（${settingsTabs.join('|')}）`);
  }
  if (sessionRecords) {
    const { before, expanded, replayed } = sessionRecords;
    if (before.rows < 2) failures.push(`场次记录没有按场次列出（${before.rows} 行）`);
    if (before.bodies !== 0) failures.push('场次记录默认不应展开');
    if (before.replayButtons !== before.rows) failures.push('每个场次都应有「回放到面试会议」按钮');
    if (before.hostModal) failures.push('场次记录页不应再搬用历史弹窗');
    if (!expanded.found || !expanded.open) failures.push('点击场次没有展开问答');
    if (expanded.collapsed.sections < 1 || expanded.collapsed.bodies !== 0) {
      failures.push(`「录音与转写」「问答记录」应默认收起（小节 ${expanded.collapsed.sections} / 展开 ${expanded.collapsed.bodies}）`);
    }
    if (expanded.collapsed.expanded.some((value) => value !== 'false')) failures.push('小节标题的 aria-expanded 应为 false');
    if (expanded.bodiesAfter !== 1) failures.push('点「问答记录」后应只展开这一节');
    if (!expanded.questions.includes('场次记录问题 A1') || !expanded.questions.includes('场次记录问题 A2')) {
      failures.push(`展开后没有该场次的问答（${expanded.questions.join('|')}）`);
    }
    if (replayed.activeNav !== 'meeting' || !replayed.meetingHost) failures.push('一键回放没有跳到面试会议');
    if (!replayed.questions.includes('场次记录问题 A1') || !replayed.questions.includes('场次记录问题 A2')) {
      failures.push(`回放没有把整场问答加载进面试会议（${replayed.questions.join('|')}）`);
    }
    if (replayed.currentQuestions.join('|') !== '场次记录问题 A2') failures.push('面试会议回放应高亮最后一题');
    if (!replayed.historyTags) failures.push('回放的问答缺少「历史」标记');
    if (!expanded.exportButton || expanded.exportLabel !== '导出本场问答题') {
      failures.push(`「问答记录」里缺少「导出本场问答题」按钮（${expanded.exportLabel}）`);
    }
    const qaExport = sessionRecords.qaExport;
    if (!qaExport?.ok || qaExport.count !== 2) failures.push(`本场问答题导出失败（${JSON.stringify(qaExport?.count)}）`);
    if (qaExport?.markdown) {
      const md = qaExport.markdown;
      const first = md.indexOf('场次记录问题 A1');
      const second = md.indexOf('场次记录问题 A2');
      if (first < 0 || second < 0) failures.push('导出的问答题缺少本场题目');
      else if (first > second) failures.push('导出的问答题没有按面试先后排序');
      if (!md.includes('场次记录答案 A1') || !md.includes('场次记录答案 A2')) failures.push('导出的问答题缺少答案');
      if (!md.includes('**问：**') || !md.includes('**答：**')) failures.push('导出的问答题缺少「问 / 答」标记');
      if (md.includes('阶段耗时')) failures.push('导出的问答题不应带阶段耗时');
    }
  }
  if (homeCardsRemoved) {
    if (homeCardsRemoved.cards !== 2) {
      failures.push(`主页应为「面试前检查」+「面试窗口」两张卡（实际 ${homeCardsRemoved.cards} 张）`);
    }
    if (!homeCardsRemoved.checkCard || !homeCardsRemoved.verifyBtn) {
      failures.push('主页缺少「面试前检查」卡片或「一键自检」按钮');
    }
    if (homeCardsRemoved.checkRows !== 6) {
      failures.push(`「面试前检查」应有 6 行（实际 ${homeCardsRemoved.checkRows}）`);
    }
    for (const target of ['models', 'settings', 'bank']) {
      if (!homeCardsRemoved.checkGoto.includes(target)) {
        failures.push(`「面试前检查」缺少跳转 ${target} 的入口`);
      }
    }
    if (homeCardsRemoved.checkGoto.filter((t) => t === 'settings').length !== 1) {
      failures.push(
        `「面试前检查」应只有「画像预设」跳设置页（实际 ${homeCardsRemoved.checkGoto.join(',')}）`,
      );
    }
    if (
      !homeCardsRemoved.status ||
      !homeCardsRemoved.shortcuts ||
      !homeCardsRemoved.recent ||
      !homeCardsRemoved.embedding ||
      !homeCardsRemoved.check
    ) {
      failures.push(`主页仍保留已删除的信息卡（${JSON.stringify(homeCardsRemoved)}）`);
    }
    if (
      homeCardsRemoved.actions.join(',') !==
      'verify,start-interview,stop-audio,close-overlay,start-temp'
    ) {
      failures.push(`主页按钮集合不对（${homeCardsRemoved.actions.join(',')}）`);
    }
  }
  if (checkGuide) {
    const r = checkGuide;
    if (r.closedNote.noteVisible || !r.closedNote.buttonVisible || !r.reopenedNote.noteVisible ||
        r.reopenedNote.buttonVisible || !r.jumpReopenedNote.noteVisible || !r.jumpReopenedNote.flashed) {
      failures.push(
        `关闭说明后应能从页头恢复，检查清单跳转也应恢复并高亮说明（${JSON.stringify({
          closed: r.closedNote,
          reopened: r.reopenedNote,
          jump: r.jumpReopenedNote,
        })}）`,
      );
    }
    if (r.candidate.tab !== 'models') failures.push(`画像行应打开「模型与简历」页签（实际 ${r.candidate.tab}）`);
    if (r.candidate.flashed !== 'settings-profile-tips') failures.push(`画像行应高亮 settings-profile-tips（实际 ${r.candidate.flashed}）`);
    if (r.llm.view !== 'models') failures.push(`大模型行应跳到模型配置页（实际 ${r.llm.view}）`);
    if (r.llm.flashed !== 'mp-page-tips') failures.push(`大模型行应高亮 mp-page-tips（实际 ${r.llm.flashed}）`);
    if (r.knowledge.view !== 'bank') failures.push(`题库行应跳到题库页（实际 ${r.knowledge.view}）`);
    if (r.knowledge.flashed !== 'bank-intro') failures.push(`题库行应高亮 bank-intro（实际 ${r.knowledge.flashed}）`);
    if (!r.recording.button) failures.push('录音未开启时应有「去打开」按钮');
    if (r.recording.flashed !== 'home-keep') {
      failures.push(`点「去打开」应高亮本页录音开关（实际 ${r.recording.flashed}）`);
    }
    if (!r.recording.collapsedFirst) failures.push('测试前置：点「去打开」前「面试窗口」应为收起状态');
    if (r.recording.expanded !== 'true' || r.recording.bodyHidden) {
      failures.push('收起时点「去打开」应自动展开「面试窗口」');
    }
    if (r.recording.stored !== '0') {
      failures.push(`自动展开不应改动保存的收起偏好（实际 ${r.recording.stored}）`);
    }
    if (!r.verifyGuide.startVisible) failures.push('自检通过后应出现「去启动面试窗口」入口');
    if (!r.verifyGuide.hint.includes('自检通过')) {
      failures.push(`自检通过后的提示不对（${r.verifyGuide.hint}）`);
    }
    if (!r.verifyGuide.collapsedFirst) failures.push('测试前置：点「去启动面试窗口」前「面试窗口」应为收起状态');
    if (r.verifyGuide.flashed !== 'homeBtnStart') {
      failures.push(`收起时点「去启动面试窗口」应高亮启动按钮（实际 ${r.verifyGuide.flashed}）`);
    }
    if (r.verifyGuide.expanded !== 'false' || !r.verifyGuide.bodyHidden) {
      failures.push('点「去启动面试窗口」时设置卡片应保持收起');
    }
    if (r.verifyGuide.stored !== '0') {
      failures.push(`自动展开不应改动保存的收起偏好（实际 ${r.verifyGuide.stored}）`);
    }
    if (r.verifyGuide.asrLabel !== '更改') {
      failures.push(`自检通过时语音识别行应显示「更改」（实际 ${r.verifyGuide.asrLabel}）`);
    }
    if (r.verifyGuide.asrLabelFail !== '去配置') {
      failures.push(`自检失败时语音识别行应显示「去配置」（实际 ${r.verifyGuide.asrLabelFail}）`);
    }
  }
  if (launchCollapse) {
    const r = launchCollapse;
    if (r.before.expanded !== 'true' || r.before.bodyHidden) failures.push('面试窗口默认应展开');
    if (!r.before.summary) failures.push('面试窗口标题栏应显示摘要');
    if (r.collapsed.expanded !== 'false' || !r.collapsed.bodyHidden) failures.push('点标题应收起面试窗口');
    if (r.collapsed.caret !== '▸') failures.push(`收起后箭头应为 ▸（实际 ${r.collapsed.caret}）`);
    if (r.collapsed.stored !== '0') failures.push(`收起状态应写入 localStorage（实际 ${r.collapsed.stored}）`);
    if (r.expanded.expanded !== 'true' || r.expanded.bodyHidden) failures.push('再点一次应展开面试窗口');
    if (r.expanded.stored !== '1') failures.push(`展开状态应写入 localStorage（实际 ${r.expanded.stored}）`);
  }
  if (homeCloseOverlay) {
    const r = homeCloseOverlay;
    if (r.noOverlay.label !== '关闭悬浮窗') failures.push(`主页缺少「关闭悬浮窗」按钮（${r.noOverlay.label}）`);
    if (!r.noOverlay.disabled || r.noOverlay.visible || !r.hiddenAfterClose) {
      failures.push(`没有悬浮窗时「关闭悬浮窗」应置灰且悬浮窗已隐藏（${JSON.stringify(r.noOverlay)}）`);
    }
    if (!r.shownOk || r.withOverlay.disabled || !r.withOverlay.visible) {
      failures.push(`悬浮窗显示后「关闭悬浮窗」应可点（${JSON.stringify(r.withOverlay)}）`);
    }
    if (!r.dialog.open || r.dialog.choices.join('|') !== '取消|停止收音并关闭') {
      failures.push(`收音中关闭应弹「取消 / 停止收音并关闭」（${r.dialog.choices.join('|')}）`);
    }
    if (!r.afterCancel.dialogGone || !r.afterCancel.overlay) failures.push('选「取消」后悬浮窗应保持打开');
    if (!r.dialogAgain) failures.push('再次点击「关闭悬浮窗」应重新弹确认框');
    if (r.afterStop.overlay || r.afterStop.visible || !r.afterStop.disabled) {
      failures.push(`选「停止收音并关闭」后悬浮窗应隐藏且按钮置灰（${JSON.stringify(r.afterStop)}）`);
    }
  }
  if (homeLaunch) {
    if (!homeLaunch.hasControls) failures.push('主页缺少面试窗口启动控件');
    if (homeLaunch.captureValue !== homeLaunch.expectedCapture) failures.push(`主页收音模式与配置不一致（${homeLaunch.captureValue}）`);
    if (homeLaunch.candidateValue !== homeLaunch.expectedCandidate) failures.push(`主页画像预设与配置不一致（${homeLaunch.candidateValue}）`);
    if (homeLaunch.answerValue !== homeLaunch.expectedAnswer) failures.push(`主页回答模式与配置不一致（${homeLaunch.answerValue}）`);
  }
  if (homeModeSwitch) {
    if (homeModeSwitch.applied.config !== homeModeSwitch.next) failures.push(`主页切换回答模式未写入配置（${homeModeSwitch.applied.config}）`);
    const { next, original, overlay, readOnly, afterOverlay, home, modal } = homeModeSwitch;
    const nextLabel = next === 'profile-llm' ? '仅简历LLM' : '纯本地召回';
    if (!overlay.visible || overlay.select !== next || !overlay.help) failures.push(`悬浮窗面试设置未同步（${JSON.stringify(overlay)}）`);
    if (readOnly.value !== nextLabel || readOnly.editable || readOnly.modelLink) {
      failures.push(`工作台设置应只读显示回答模式并隐藏重复入口（${JSON.stringify(readOnly)}）`);
    }
    if (!modal.editable || !modal.modelLink || modal.value !== original) {
      failures.push(`悬浮窗设置弹窗应保留回答模式和模型配置入口（${JSON.stringify(modal)}）`);
    }
    if (afterOverlay.value !== home.text || afterOverlay.value === readOnly.value || home.value !== original ||
        !home.help || home.focus !== 'homeAnswerMode' || home.collapsed || home.preference !== '0') {
      failures.push(`悬浮窗改模式后应同步工作台，从设置跳转要聚焦主页选择器（${JSON.stringify({ afterOverlay, home })}）`);
    }
  }
  if (overlayLite) {
    if (!overlayLite.liteClass) failures.push('悬浮窗缺少 overlay-lite 标记');
    if (!overlayLite.captureModeHidden || !overlayLite.answerModeHidden || !overlayLite.candidateHidden) failures.push('悬浮窗仍显示三项设置');
    if (!overlayLite.captureBarHidden) failures.push('悬浮窗仍显示收音模式栏');
    if (!overlayLite.interviewerInComposer || !overlayLite.switchInComposer) failures.push('「面试官发言」与声道切换不在底部操作栏');
    if (!overlayLite.resizerInTranscript) failures.push('两个面板之间缺少拖拽条');
if (!overlayLite.channelsAfterComposer) failures.push('悬浮窗的电平行不在最下方');
    if (!overlayLite.summaryVisible || !overlayLite.summaryText) failures.push('悬浮窗缺少只读摘要');
  }
  if (panelResize) {
    const { before, after } = panelResize;
    if (!(after.transcript > before.transcript + 40)) failures.push(`拖拽后「面试官提问」没有变高（${before.transcript} → ${after.transcript}）`);
    if (!(after.answer < before.answer - 40)) failures.push(`拖拽后「答案」没有变矮（${before.answer} → ${after.answer}）`);
    if (Math.abs(after.panels - before.panels) > 1) failures.push(`拖拽改变了面板区总高度（${before.panels} → ${after.panels}）`);
    if (after.windowW !== before.windowW || after.windowH !== before.windowH) failures.push('拖拽改变了窗口大小');
    if (!panelResize.dragging || panelResize.stillResizing) failures.push('拖拽态标记不对');
    if (!panelResize.stored) failures.push('拖拽比例没有记住');
    if (!(panelResize.afterKey < after.transcript - 8)) failures.push('键盘微调无效');
    if (Math.abs(panelResize.afterReset - before.transcript) > 2) failures.push(`双击没有恢复默认比例（${before.transcript} → ${panelResize.afterReset}）`);
  }
  if (minimalMode) {
    const { full, narrow, opened, escaped, back, manualOn, manualOff } = minimalMode;
    if (full.minimal || !full.inputRow || !full.summary || !full.toolLabel || !full.shotLabel || full.inputToggle) {
      failures.push('正常宽度下不应是极简窗口');
    }
    if (!narrow.minimal) failures.push('窄窗口没有自动进入极简');
    if (!(narrow.transcript && narrow.answer && narrow.audio && narrow.shot && narrow.inputToggle)) {
      failures.push('极简窗口缺少提问 / 答案 / 收音 / 截屏 / 输入图标');
    }
    if (narrow.inputRow || narrow.interviewer || narrow.switcher || narrow.channels || narrow.meter || narrow.summary || narrow.toolLabel || narrow.shotLabel) {
      failures.push('极简窗口仍显示本该隐藏的部件');
    }
    if (!narrow.toolIcon || narrow.pressed !== 'true') failures.push('极简窗口的工具图标或按钮状态不对');
    if (!opened.inputOpen || !opened.inputRow || opened.expanded !== 'true') failures.push('点输入图标没有展开输入框');
    if (escaped.inputOpen || escaped.inputRow) failures.push('Esc 没有收起输入框');
    if (back.minimal) failures.push('窗口变宽后没有自动退回完整界面');
    if (!manualOn.minimal || minimalMode.storedOn !== 'on') failures.push('正常宽度下手动进不了极简');
    if (manualOff.minimal || minimalMode.storedOff !== 'off') failures.push('手动退出极简失败');
  }
  if (qaBank) {
    const { initial, importOpen, importClosed, addOpen, afterAdd, addClosed, afterDelete } = qaBank;
    if (initial.rows !== 3) failures.push(`题库页应列出 3 道题（${initial.rows}）`);
    if (initial.groupBar || initial.groupTools || initial.chips || initial.joins) {
      failures.push('题库页不应再有任何分组控件');
    }
    if (!initial.panels.import || !initial.panels.add) failures.push('导入 / 添加面板应默认收起');
    if (initial.exportLabel !== '导出全部' || !initial.clearVisible) failures.push('题库页按钮文案不对');
    if (initial.bankFieldsets !== 2 || !initial.docsOnBank || !initial.settingsOnBank || initial.masterSwitchOnBank) {
      failures.push('题库页应包含两组与行内策略设置，且不再有总开关');
    }
    if (importOpen.panels.import || importOpen.expanded !== 'true' || !importOpen.hasPosition) {
      failures.push('点「导入题库」后面板应展开');
    }
    if (!importClosed) failures.push('点收起后导入面板应收起');
    if (addOpen.panels.add || addOpen.expanded !== 'true' || !addOpen.hasQuestion) {
      failures.push('点「添加题目」后面板应展开');
    }
    if (afterAdd.rows !== 4 || !afterAdd.inputCleared) {
      failures.push(`添加题目后应有 4 行且输入框清空（${afterAdd.rows}）`);
    }
    if (!addClosed) failures.push('点收起后添加面板应收起');
    if (!initial.batchHidden || !afterDelete.selected || !afterDelete.deselected) {
      failures.push('题库批量操作应只在勾选题目时显示');
    }
    if (!afterDelete.asksToDelete || !afterDelete.cancelled) failures.push('单条删除应确认题目，取消后应保留该题');
    if (afterDelete.rows !== 3) failures.push(`删除一条后应剩 3 行（${afterDelete.rows}）`);
  }
  if (homeRecall) {
    if (homeRecall.select || homeRecall.hint) {
      failures.push('主页仍残留召回题库分组控件');
    }
    if (!homeRecall.fields.includes('画像预设')) {
      failures.push('主页缺少画像预设下拉');
    }
  }
  if (homeKeep) {
    const labels = homeKeep.before.labels.join('|');
    if (labels !== '系统声（面试官）|麦克风（我）|混音轨（系统声 + 麦克风）') failures.push(`主页录音保留三项文案不对（${labels}）`);
    for (const key of ['loopback', 'microphone', 'merged']) {
      if (homeKeep.before.actual[key] !== homeKeep.before.expected[key]) failures.push(`主页录音保留 ${key} 与配置不一致`);
    }
    if (!homeKeep.before.switchOn || homeKeep.before.optionsHidden || !homeKeep.before.checksVisible) {
      failures.push('录音保留开关打开时三项没有显示');
    }
    if (!homeKeep.before.hint) failures.push('主页缺少录音总开关提示');
    if (homeKeep.applied.merged !== homeKeep.next) failures.push(`录音保留 merged 未写入配置（${homeKeep.applied.merged}）`);
    if (homeKeep.restored.merged !== homeKeep.before.actual.merged) failures.push(`录音保留 merged 未还原（${homeKeep.restored.merged}）`);
    if (homeKeep.off.configEnabled !== false) {
      failures.push(`关闭录音保留开关后配置没有写入 keepEnabled=false（${homeKeep.off.configEnabled}）`);
    }
    if (!homeKeep.off.optionsHidden || homeKeep.off.checksVisible || homeKeep.off.hintVisible) {
      failures.push('关闭录音保留开关后仍然显示三项或提示');
    }
    if (homeKeep.off.switchLabel !== '保存面试录音') failures.push(`录音保留开关文案不对（${homeKeep.off.switchLabel}）`);
    if (!homeKeep.on.configEnabled || homeKeep.on.optionsHidden || !homeKeep.on.checksVisible) {
      failures.push('重新打开录音保留开关后三项没有恢复显示');
    }
    for (const key of ['loopback', 'microphone', 'merged']) {
      if (homeKeep.on.actual[key] !== homeKeep.before.actual[key]) failures.push(`重新打开开关后 ${key} 的勾选被改动`);
    }
  }
  if (startNoAudio) {
    if (startNoAudio.before) failures.push('启动前收音就是开启状态，无法验证');
    if (startNoAudio.after.audioActive || startNoAudio.after.restartPending) {
      failures.push(`启动面试窗口后自动开始了收音（active=${startNoAudio.after.audioActive}）`);
    }
    if (!startNoAudio.minimized) failures.push('启动面试窗口后工作台未最小化');
    if (!startNoAudio.overlayVisible) failures.push('启动面试窗口后悬浮窗不可见');
    if (!startNoAudio.restored) failures.push('启动面试窗口后工作台未能恢复');
  }
  if (homeSession) {
    if (!homeSession.before.hasSelect) failures.push('主页缺少面试场次下拉');
    if (!homeSession.before.values.includes('current') || !homeSession.before.values.includes('new')) {
      failures.push(`面试场次下拉缺少「继续当前」或「新建」选项（${homeSession.before.values.join(',')}）`);
    }
    if (homeSession.before.newSessionButton) failures.push('主页仍保留「新建面试场次」按钮');
    if (homeSession.before.tempLabel !== '启动临时窗口') {
      failures.push(`临时窗口按钮文案不对（${homeSession.before.tempLabel}）`);
    }
    if (homeSession.before.titleHidden !== true) failures.push('默认不该显示场次名称输入框');
    if (homeSession.newSelected.titleHidden !== false) failures.push('选「新建场次」后没有出现名称输入框');
    if (homeSession.backSelected.titleHidden !== true) failures.push('选回「继续当前场次」后名称输入框没有收起');
    if (!homeSession.temp.ephemeral || !homeSession.temp.id.startsWith('temp-')) {
      failures.push(`启动临时窗口后场次不是临时场次（id=${homeSession.temp.id}）`);
    }
    if (homeSession.temp.audioActive) failures.push('启动临时窗口后自动开始了收音');
    if (homeSession.tempRecording !== true) failures.push('临时场次下录音存储没有进入无痕模式');
    if (!homeSession.tempTag?.exists || homeSession.tempTag.hidden !== false) {
      failures.push(`临时场次下悬浮窗没有显示「临时」角标（${JSON.stringify(homeSession.tempTag)}）`);
    }
    if (homeSession.afterEndTag?.hidden !== true) failures.push('结束临时场次后「临时」角标没有隐藏');
    if (!homeSession.minimized) failures.push('启动临时窗口后工作台未最小化');
    if (!homeSession.overlayVisible) failures.push('启动临时窗口后悬浮窗不可见');
    if (!homeSession.ended.ok || homeSession.ended.ephemeral || !homeSession.ended.id.startsWith('sess-')) {
      failures.push(`结束临时场次失败（${JSON.stringify(homeSession.ended)}）`);
    }
    if (homeSession.afterEnd.ephemeral || !homeSession.afterEnd.id.startsWith('sess-')) {
      failures.push(`结束后状态仍不是普通场次（${JSON.stringify(homeSession.afterEnd)}）`);
    }
    if (homeSession.recordingAfterEnd !== false) failures.push('结束临时场次后录音存储仍处于无痕模式');
    if (!homeSession.restored) failures.push('临时窗口流程后工作台未能恢复');
  }
  if (workspaceMinimize) {
    if (!workspaceMinimize.minimized) failures.push('工作台未被最小化');
    if (!workspaceMinimize.overlayVisible) failures.push('最小化工作台后悬浮窗不可见');
    if (!workspaceMinimize.restored) failures.push('工作台最小化后未能恢复');
  }
  if (homeSession) {
    if (!homeSession.tempNotice?.exists || homeSession.tempNotice.hidden !== false) {
      failures.push('临时窗口没有显示顶部提示条');
    }
    if (!String(homeSession.tempNotice?.text || '').includes('不载入场次历史')) {
      failures.push(`临时窗口提示条文案不对（${homeSession.tempNotice?.text || ''}）`);
    }
    if (!String(homeSession.tempNotice?.transcriptEmpty || '').includes('临时窗口')) {
      failures.push('临时窗口转写区没有「全新开始」提示');
    }
    if (homeSession.afterEndNotice?.hidden !== true) failures.push('结束临时场次后提示条没有隐藏');
if (!homeSession.noticeClosed?.hasButton) failures.push('临时窗口提示没有关闭按钮');
if (homeSession.noticeClosed?.hiddenBefore !== false || homeSession.noticeClosed?.hiddenAfter !== true) {
  failures.push('临时窗口提示的关闭按钮没有把提示关掉');
}
  }
  if (sessionReplay) {
    const questions = sessionReplay.replay?.questions || [];
    if (!questions.includes('回放测试问题 1') || !questions.includes('回放测试问题 2')) {
      failures.push(`继续当前场次没有回放历史问题（${JSON.stringify(questions)}）`);
    }
    if (sessionReplay.replay?.currentQuestions?.join('|') !== '回放测试问题 2') failures.push('悬浮窗回放应高亮最后一题');
    if (sessionReplay.replay?.historyTags !== 2) failures.push('回放的历史问题没有「历史」标记');
    if (!String(sessionReplay.replay?.answerText || '').includes('回放测试答案 2')) {
      failures.push('答案区没有显示最近一条历史答案');
    }
    if (!String(sessionReplay.replay?.answerHint || '').includes('历史载入')) {
      failures.push('答案区没有「历史载入」提示');
    }
    if (sessionReplay.replay?.noticeHidden !== true) failures.push('普通场次下临时窗口提示条不该显示');
    if (!sessionReplay.again?.ok || !sessionReplay.again?.skipped || sessionReplay.again?.restoredCount !== 2) {
      failures.push(`重复恢复应当跳过（${JSON.stringify(sessionReplay.again)}）`);
    }
  }
  if (modelsPage) {
    const { before, applied, restored, pointer } = modelsPage;
    if (!before.options.includes('custom') || before.options.includes('aliyun')) {
      failures.push(`模型预设下拉应显示「自定义」并移除内置「阿里云」（${before.options.join(',')}）`);
    }
    if (!applied || !restored) failures.push('没有完成自定义模型预设切换和还原');
    if (before.conn !== 4 || before.sections.join(',') !== 'llm,asr,vector,vision') {
      failures.push(`模型配置页连接分组不对（${before.sections.join(',')}）`);
    }
    if (before.service !== 1) failures.push(`模型配置页缺少服务状态分组（${before.service}）`);
    if (!before.help.includes('model-presets.json')) failures.push('模型配置页没有说明预设文件位置');
    if (before.connInModal !== 0) failures.push(`模型配置页挂载时连接分组不该同时留在设置弹窗里（${before.connInModal}）`);
    if (!before.envSection) failures.push('模型配置页缺少环境变量授权提示框');
    if (before.envHidden !== true) failures.push('没有待决定的授权时提示框应默认隐藏');
    if (pointer.connCount !== 4) failures.push(`离开模型配置页后连接分组没有回到设置弹窗（${pointer.connCount}）`);
    if (before.formLlmUrl !== before.config.llmBaseUrl) failures.push('模型配置页表单没有回填 LLM Base URL');
    if (!pointer.button || !pointer.hidden) failures.push(`设置弹窗缺少模型配置入口或连接分组未隐藏（${JSON.stringify(pointer)}）`);
    if (applied) {
      if (applied.active !== 'model-test') failures.push(`应用自定义预设失败（${applied.active}）`);
      if (applied.llmModel !== 'test-chat-model') failures.push(`自定义预设 LLM 型号不对（${applied.llmModel}）`);
      if (applied.asrModel !== 'test-asr-model') failures.push(`自定义预设 ASR 型号不对（${applied.asrModel}）`);
      if (applied.visionModel !== 'test-vision-model') failures.push(`自定义预设视觉型号不对（${applied.visionModel}）`);
      if (applied.embeddingEnabled !== false || applied.ragMode !== 'lexical') {
        failures.push(`自定义预设应关闭向量、只用 BM25（enabled=${applied.embeddingEnabled}, ragMode=${applied.ragMode}）`);
      }
      if (applied.formLlmModel !== applied.llmModel) failures.push('应用预设后表单没有刷新');
      if (applied.updateDisabled !== false) failures.push('应允许更新自定义预设');
    }
    if (restored) {
      if (restored.active !== before.active) failures.push(`切回原预设失败（${restored.active}）`);
      for (const key of ['llmBaseUrl', 'llmModel', 'asrUrl', 'asrModel', 'visionModel', 'embeddingEnabled']) {
        if (restored[key] !== before.config[key]) {
          failures.push(`切回原预设后 ${key} 未还原（${restored[key]} ≠ ${before.config[key]}）`);
        }
      }
    }
  }
  if (envConsent) {
    const {
      original,
      prompted,
      clickedGrant,
      granted,
      clickedRevoke,
      revoked,
      promptedAgain,
      clickedDecline,
      declined,
      reprompted,
      clickedAlt,
      grantedAlt,
      keptAlt,
      restored,
    } = envConsent;
    if (prompted.hidden !== false) failures.push('切换到自定义测试预设后应弹出环境变量授权提示');
    if (prompted.grants.join(',') !== 'DASHSCOPE_API_KEY,ALI_API_KEY') {
      failures.push(`授权提示应按优先级列出本机存在的候选（${prompted.grants.join(',')}）`);
    }
    if (!prompted.hasDecline) failures.push('授权提示缺少「暂不」');
    if (prompted.llmEnv || prompted.asrEnv || prompted.visionEnv) {
      failures.push(`未授权时不应写入环境变量引用（${prompted.llmEnv}/${prompted.asrEnv}/${prompted.visionEnv}）`);
    }
    if (!clickedGrant) failures.push('没有点到「授权使用 DASHSCOPE_API_KEY」');
    if (
      granted.llmEnv !== 'DASHSCOPE_API_KEY' ||
      granted.asrEnv !== 'DASHSCOPE_API_KEY' ||
      granted.visionEnv !== 'DASHSCOPE_API_KEY'
    ) {
      failures.push(`授权后应写入变量名（${granted.llmEnv}/${granted.asrEnv}/${granted.visionEnv}）`);
    }
    if (granted.llmKeyState !== 'active') failures.push(`授权后应从环境变量取 Key（${granted.llmKeyState}）`);
    if (!granted.hasRevoke || granted.grants.length) failures.push('授权后应显示「取消授权」且不再询问');
    if (!clickedRevoke) failures.push('没有点到「取消授权」');
    if (revoked.llmEnv || revoked.asrEnv || revoked.visionEnv) {
      failures.push('取消授权后应清空环境变量引用');
    }
    if (revoked.hidden !== true) failures.push('取消授权后提示框应隐藏');
    if (promptedAgain.grants.join(',') !== 'DASHSCOPE_API_KEY,ALI_API_KEY') {
      failures.push('取消授权后再次切换应重新询问');
    }
    if (!clickedDecline) failures.push('没有点到「暂不」');
    if (declined.llmEnv || declined.asrEnv || declined.visionEnv) {
      failures.push('选择「暂不」后不应写入环境变量引用');
    }
    if (declined.hidden !== true || declined.text || declined.hasReopen) {
      failures.push(`选择「暂不」后提示框应完全消失（hidden=${declined.hidden}，text=${declined.text}）`);
    }
    if (reprompted.hidden !== false || reprompted.grants.join(',') !== 'DASHSCOPE_API_KEY,ALI_API_KEY') {
      failures.push('「暂不」后下次切换到该预设应再次询问');
    }
    if (!clickedAlt) failures.push('没有点到「授权使用 ALI_API_KEY」');
    if (
      grantedAlt.llmEnv !== 'ALI_API_KEY' ||
      grantedAlt.asrEnv !== 'ALI_API_KEY' ||
      grantedAlt.visionEnv !== 'ALI_API_KEY'
    ) {
      failures.push(`授权另一个候选后应写成该变量（${grantedAlt.llmEnv}/${grantedAlt.asrEnv}/${grantedAlt.visionEnv}）`);
    }
    if (grantedAlt.llmKeyState !== 'active') {
      failures.push(`授权另一个候选后应从环境变量取 Key（${grantedAlt.llmKeyState}）`);
    }
    if (!grantedAlt.text.includes('ALI_API_KEY') || !grantedAlt.hasRevoke) {
      failures.push('授权另一个候选后状态行应显示该变量与「取消授权」');
    }
    if (keptAlt.llmEnv !== 'ALI_API_KEY' || keptAlt.asrEnv !== 'ALI_API_KEY') {
      failures.push(`重新应用预设后应保留已授权的变量名（${keptAlt.llmEnv}/${keptAlt.asrEnv}）`);
    }
    if (keptAlt.grants.length || keptAlt.hasDecline) {
      failures.push('已授权后重新应用预设不应再询问');
    }
    if (restored.llmBaseUrl !== original.llmBaseUrl || restored.llmModel !== original.llmModel) {
      failures.push(
        `清理后未还原原预设（${restored.llmBaseUrl} / ${restored.llmModel} ≠ ${original.llmBaseUrl} / ${original.llmModel}）`,
      );
    }
  }
  if (modelList) {
    const { candidates, result, cancelled, calls, confirmedCalls } = modelList;
    const chat = candidates.chat || {};
    if (!chat.values?.includes('https://dashscope.aliyuncs.com/compatible-mode/v1')) {
      failures.push('Base URL 候选缺少阿里云百炼');
    }
    if (!chat.titles?.includes('阿里云百炼')) failures.push('候选缺少服务商名称');
    if (!chat.hints?.some((hint) => hint.includes('dashscope.aliyuncs.com'))) {
      failures.push('候选缺少灰色地址小字');
    }
    if ((chat.groups || []).join(',') !== '云端,本机') {
      failures.push(`候选应按云端 / 本机分组（${(chat.groups || []).join(',')}）`);
    }
    if ((candidates.asr?.groups || []).join(',') !== '云端,本机') {
      failures.push(`ASR 候选应按云端 / 本机分组（${(candidates.asr?.groups || []).join(',')}）`);
    }
    if (!candidates.asr?.badges?.includes('推荐')) {
      failures.push('ASR 候选应给百炼标「推荐」');
    }
    if ((candidates.asr?.badges || []).filter((badge) => badge === '实验性').length !== 2) {
      failures.push(`ASR 候选应给火山豆包与讯飞标「实验性」（${(candidates.asr?.badges || []).join(',')}）`);
    }
    if (!chat.scrollable) failures.push('候选列表超出时应该可滚动');
    if (candidates.afterDown !== 'https://api.openai.com/v1') {
      failures.push(`方向键应移动选中项（${candidates.afterDown}）`);
    }
    if (!candidates.closedAfterEsc) failures.push('Esc 应收起候选列表');
    if (candidates.activeNavAfterEsc !== 'models') {
      failures.push(`Esc 只应收起列表，不应离开页面（${candidates.activeNavAfterEsc}）`);
    }
    if (!candidates.asr?.values?.includes('http://127.0.0.1:8080/inference')) {
      failures.push('ASR 候选缺少本机 Whisper');
    }
    if (candidates.role !== 'combobox') failures.push('输入框应标记为 combobox');
    if (!result.confirmVisible || !result.confirmText.includes('stub.example')) {
      failures.push('跨来源时应先弹出确认');
    }
    if (result.options.join(',') !== 'qwen-max,qwen-vl-max') {
      failures.push(`模型候选应按用途过滤（${result.options.join(',')}）`);
    }
    if (!result.hint.includes('已获取 5 个模型') || !result.hint.includes('其中 2 个符合')) {
      failures.push(`获取模型后的提示文案不对（${result.hint}）`);
    }
    if (result.urlValue !== result.urlBefore) failures.push('获取模型不应改动地址');
    if (!cancelled.visible || cancelled.hidden !== true || !cancelled.hint.includes('已取消')) {
      failures.push(`取消后不应发起请求（${cancelled.visible}/${cancelled.hidden}/${cancelled.hint}）`);
    }
    if (calls !== 3 || confirmedCalls !== 1) {
      failures.push(`模型列表调用次数不对（${calls}/${confirmedCalls}）`);
    }
  }
  if (asrCandidate) {
    const { bailian, local, xfyun, labels } = asrCandidate;
    if (!labels.some((text) => text.includes('阿里云百炼实时') && text.includes('推荐'))) {
      failures.push('转写协议下拉应给百炼标「推荐」');
    }
    if (!labels.some((text) => text.includes('火山豆包实时') && text.includes('实验性'))) {
      failures.push('转写协议下拉应给火山豆包标「实验性」');
    }
    if (!labels.some((text) => text.includes('讯飞实时') && text.includes('实验性'))) {
      failures.push('转写协议下拉应给讯飞标「实验性」');
    }
    if (xfyun?.protocol !== 'xfyun-realtime') {
      failures.push(`选中讯飞地址应切到讯飞实时协议（${xfyun?.protocol}）`);
    }
    if (!String(xfyun?.banner || '').includes('实验性')) {
      failures.push(`讯飞协议应在提示条里说明实验性（${xfyun?.banner}）`);
    }
    if (bailian.protocol !== 'dashscope-realtime') {
      failures.push(`选中百炼候选应切到实时协议（${bailian.protocol}）`);
    }
    if (bailian.model !== 'qwen3-asr-flash-realtime') {
      failures.push(`选中百炼候选应填实时模型（${bailian.model}）`);
    }
    if (bailian.autoStart !== false) failures.push('选中百炼候选应关闭本地 ASR 自动启动');
    if (local.protocol !== 'whisper-http') {
      failures.push(`选中本机候选应切回 Whisper HTTP（${local.protocol}）`);
    }
    if (local.model !== 'large-v3-turbo') {
      failures.push(`选中本机候选应填本机模型（${local.model}）`);
    }
    if (local.autoStart !== true) failures.push('选中本机候选应打开本地 ASR 自动启动');
  }
  if (connLayout) {
    if (connLayout.labelW <= 0 || connLayout.labelW > 110) {
      failures.push(`连接表单标签列宽度异常（${connLayout.labelW}）`);
    }
    if (connLayout.modelW <= 0 || connLayout.modelW > 560) {
      failures.push(`模型输入框不应占满整行（${connLayout.modelW}）`);
    }
    if (connLayout.modelH !== 28 || connLayout.fetchBtnH !== 28) {
      failures.push(`输入框与按钮应同高 28px（${connLayout.modelH}/${connLayout.fetchBtnH}）`);
    }
    if (Math.abs(connLayout.modelTop - connLayout.fetchBtnTop) > 1) {
      failures.push('「获取可用模型」应与模型输入框在同一行');
    }
    if (connLayout.langW <= 0 || connLayout.langW > 220) {
      failures.push(`语言输入框应保持短宽度（${connLayout.langW}）`);
    }
    if (connLayout.presetSelH !== 28 || connLayout.applyBtnH !== 28) {
      failures.push(`预设区控件应统一 28px（${connLayout.presetSelH}/${connLayout.applyBtnH}）`);
    }
    if (Math.abs(connLayout.bannerTextLeft - connLayout.asrUrlTextLeft) > 2) {
      failures.push(`协议提示应与输入框文字左对齐（${connLayout.bannerTextLeft} / ${connLayout.asrUrlTextLeft}）`);
    }
    if (connLayout.noteText === '' && connLayout.noteDisplay !== 'none') {
      failures.push('空的提示文字不应占位');
    }
    if (!connLayout.popup) {
      failures.push('Base URL 候选弹层未出现');
    } else {
      if (connLayout.popup.fontSize !== '12px') {
        failures.push(`弹层字号应为 12px（${connLayout.popup.fontSize}）`);
      }
      if (connLayout.popup.itemHeight !== '30px') {
        failures.push(`弹层行高应为 30px（${connLayout.popup.itemHeight}）`);
      }
      if (connLayout.popup.titleWeight !== '500') {
        failures.push(`弹层标题字重应为 500（${connLayout.popup.titleWeight}）`);
      }
      if (connLayout.popup.hintSize !== '11px') {
        failures.push(`弹层地址灰字应为 11px（${connLayout.popup.hintSize}）`);
      }
    }
    if (connLayout.popupClosed !== true) failures.push('Esc 后候选弹层未收起');
  }
  if (escWentHome === false) failures.push('Esc 未回到主页');
  if (settingsRestored === false) failures.push('离开设置后弹窗未还原');
  if (broadcastOpacity !== null && broadcastOpacity !== 0.85) {
    failures.push(`状态广播未到达工作台（opacity=${broadcastOpacity}）`);
  }
  if (ipcFailures.length) failures.push(`IPC 调用失败: ${ipcFailures.join(' | ')}`);
  if (consoleErrors.length) failures.push(`console: ${consoleErrors.join(' | ')}`);
  if (pageErrors.length) failures.push(`pageerror: ${pageErrors.join(' | ')}`);

  if (failures.length) throw new Error(failures.join('；'));

  return {
    views,
    ipcFromWorkspace,
    overlayIntact,
    meetingHasPanels,
    meetingLite,
    panelsRestored,
    bankFieldsetCount,
    bankDocs,
    bankRows,
    aboutPage,
    knowledgeBackInSettings,
    qaBank,
    homeRecall,
    settingsMounted,
    settingsTabs,
    sessionRecords,
    homeCardsRemoved,
    homeCloseOverlay,
    homeLaunch,
    modelsPage,
    homeModeSwitch,
    overlayLite,
    panelResize,
    minimalMode,
    workspaceMinimize,
    homeKeep,
    startNoAudio,
    homeSession,
    sessionReplay,
    modelList,
    connLayout,
    asrCandidate,
    escWentHome,
    settingsRestored,
    broadcastOpacity,
  };
}
