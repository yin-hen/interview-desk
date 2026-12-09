// 启动自检：主程序默认打开工作台、悬浮窗保持隐藏；
// 悬浮窗右上角不再有「打开工作台」「设置」，改为「关闭悬浮窗」；点它回到工作台。
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function watchErrors(win, errors, label) {
  win.webContents.on('console-message', (_event, level, message, line, sourceId) => {
    if (level >= 3) {
      const file = String(sourceId || '').split('/').pop();
      errors.push('[' + label + ':console] ' + message + ' (' + file + ':' + line + ')');
    }
  });
  win.webContents.on('page-error', (error) => {
    errors.push('[' + label + ':page-error] ' + error.message);
  });
}

export async function runStartupUiTest({ mainWindow, getWorkspaceWindow, pushState }) {
  const errors = [];
  const result = {};
  const step = async (name, fn) => {
    try {
      result[name] = await fn();
    } catch (error) {
      errors.push(name + ': ' + error.message);
    }
  };

  // 1) 等工作台窗口出现（默认启动逻辑在悬浮窗 ready-to-show 里触发）
  let workspace = null;
  for (let i = 0; i < 60; i += 1) {
    const candidate = getWorkspaceWindow();
    if (candidate && !candidate.isDestroyed()) {
      workspace = candidate;
      break;
    }
    await sleep(200);
  }
  if (!workspace) throw new Error('默认启动没有打开工作台窗口');
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('悬浮窗没有创建');

  watchErrors(mainWindow, errors, 'overlay');
  watchErrors(workspace, errors, 'workspace');

  for (const win of [mainWindow, workspace]) {
    if (win.webContents.isLoading()) {
      await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
    }
  }
  await sleep(900);

  await step('workspaceVisible', () => workspace.isVisible() && !workspace.isMinimized());
  await step('overlayHidden', () => mainWindow.isVisible() === false);
  await step('overlayButtons', () =>
    mainWindow.webContents.executeJavaScript(
      '(() => {' +
        ' const q = (id) => document.getElementById(id);' +
        ' const close = q("btnCloseOverlay");' +
        ' return {' +
        '  hasWorkspaceBtn: Boolean(q("btnWorkspace")),' +
        '  hasSettingsBtn: Boolean(q("btnSettings")),' +
        '  hasCloseBtn: Boolean(close),' +
        '  closeLabel: close ? close.getAttribute("aria-label") : "",' +
        '  hook: Boolean(window.__ID_OVERLAY__ && typeof window.__ID_OVERLAY__.openSettings === "function"),' +
        ' };' +
      '})()',
      true,
    ),
  );

  // 2) 把悬浮窗显示出来，再点「关闭悬浮窗」→ 悬浮窗隐藏、工作台可见
  await step('overlayShownForClick', async () => {
    mainWindow.showInactive();
    await sleep(500);
    return mainWindow.isVisible();
  });
  await step('closeOverlayClick', async () => {
    await mainWindow.webContents.executeJavaScript(
      "document.getElementById('btnCloseOverlay').click(); true",
      true,
    );
    await sleep(1200);
    return { overlayVisible: mainWindow.isVisible(), workspaceVisible: workspace.isVisible() };
  });

  // 3) 调试钩子仍能打开设置（自动化测试依赖它）
  await step('hookOpensSettings', async () => {
    await mainWindow.webContents.executeJavaScript('window.__ID_OVERLAY__.openSettings(); true', true);
    await sleep(800);
    return mainWindow.webContents.executeJavaScript(
      "!document.getElementById('settings').hidden",
      true,
    );
  });

  // 3.5) 悬浮窗「面试设置」面板：默认收起，点齿轮展开，改动写进配置，Esc 收起
  await step('overlaySettings', async () => {
    const before = await mainWindow.webContents.executeJavaScript(
      "document.getElementById('overlaySettings').hidden",
    );
    await mainWindow.webContents.executeJavaScript("document.getElementById('btnOverlaySettings').click()");
    await sleep(400);
    const opened = await mainWindow.webContents.executeJavaScript(`(() => ({
      hidden: document.getElementById('overlaySettings').hidden,
      answer: document.getElementById('ovAnswerMode').value,
      capture: document.getElementById('ovCaptureMode').value,
      keep: document.getElementById('ovKeepRecording').checked,
      candidateOptions: document.getElementById('ovCandidate').options.length,
      session: document.getElementById('ovSessionTitle').textContent,
    }))()`);
    await mainWindow.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('ovAnswerMode');
      el.value = 'profile-llm';
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(700);
    const afterAnswer = await mainWindow.webContents.executeJavaScript(
      "window.api.getState().then((s) => s.config.llm.answerMode)",
    );
    await mainWindow.webContents.executeJavaScript(`(() => {
      const el = document.getElementById('ovKeepRecording');
      el.checked = true;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    })()`);
    await sleep(700);
    const afterKeep = await mainWindow.webContents.executeJavaScript(
      "window.api.getState().then((s) => s.config.recording.keepEnabled)",
    );
    await mainWindow.webContents.executeJavaScript(
      "document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))",
    );
    await sleep(300);
    const closed = await mainWindow.webContents.executeJavaScript(
      "document.getElementById('overlaySettings').hidden",
    );
    return { before, opened, afterAnswer, afterKeep, closed };
  });

  // 4) 未配置项目地址时：关于页隐藏「检查更新」，checkUpdate 返回 unconfigured。
  //    package.json 里已经配了 repository，所以用主进程环境变量临时置空 + 重新推送状态来模拟。
  await step('updatesWithoutRepository', async () => {
    const configured = await workspace.webContents.executeJavaScript(
      "window.api.getState().then((s) => s?.projectUrl || '')",
    );
    process.env.INTERVIEW_ASSISTANT_TEST_UPDATE_REPO = '';
    try {
      pushState?.();
      const unconfigured = await workspace.webContents.executeJavaScript(`(async () => {
        const ctx = window.__ID_WORKSPACE__.ctx;
        const fresh = await window.api.getState();
        if (fresh?.projectUrl) return { projectUrl: fresh.projectUrl, ok: false };
        await ctx.navigate('about');
        const checkButton = document.getElementById('aboutCheckUpdate');
        const result = await window.api.checkUpdate();
        return { projectUrl: '', ok: !checkButton && result?.reason === 'unconfigured' };
      })()`);
      return { configured, ...unconfigured };
    } finally {
      delete process.env.INTERVIEW_ASSISTANT_TEST_UPDATE_REPO;
      pushState?.();
    }
  });

  const buttons = result.overlayButtons || {};
  const closeClick = result.closeOverlayClick || {};
  const checks = [
    ['默认打开工作台', result.workspaceVisible === true],
    ['悬浮窗启动时保持隐藏', result.overlayHidden === true],
    ['悬浮窗已去掉「打开工作台」按钮', buttons.hasWorkspaceBtn === false],
    ['悬浮窗已去掉「设置」按钮', buttons.hasSettingsBtn === false],
    ['悬浮窗有「关闭悬浮窗」按钮', buttons.hasCloseBtn === true && buttons.closeLabel === '关闭悬浮窗'],
    ['悬浮窗保留调试钩子 __ID_OVERLAY__', buttons.hook === true],
    ['点「关闭悬浮窗」后悬浮窗隐藏', closeClick.overlayVisible === false],
    ['点「关闭悬浮窗」后工作台可见', closeClick.workspaceVisible === true],
    ['调试钩子能打开设置', result.hookOpensSettings === true],
    [
      '已配置项目地址时能读到项目地址',
      typeof result.updatesWithoutRepository?.configured === 'string' &&
        result.updatesWithoutRepository.configured.startsWith('https://github.com/'),
    ],
    ['未配置项目地址时无法检查更新', result.updatesWithoutRepository?.ok === true],
    ['悬浮窗设置面板默认收起', result.overlaySettings?.before === true],
    ['点齿轮展开悬浮窗设置面板', result.overlaySettings?.opened?.hidden === false],
    ['面板里改回答模式会写进配置', result.overlaySettings?.afterAnswer === 'profile-llm'],
    ['面板里改录音开关会写进配置', result.overlaySettings?.afterKeep === true],
    ['按 Esc 收起悬浮窗设置面板', result.overlaySettings?.closed === true],
  ];
  const failed = checks.filter(([, pass]) => !pass).map(([name]) => name);
  const rendererErrors = errors.filter(
    (entry) => entry.includes(':console]') || entry.includes(':page-error]'),
  );
  if (rendererErrors.length) failed.push('渲染进程报错 ' + rendererErrors.length + ' 条');
  if (failed.length) {
    throw new Error(failed.join('；') + (errors.length ? ' :: ' + JSON.stringify(errors) : ''));
  }
  return { ...result, checks: checks.length, errors };
}