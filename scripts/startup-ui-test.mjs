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

export async function runStartupUiTest({ mainWindow, getWorkspaceWindow }) {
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

  await step('updatesWithoutRepository', () =>
    workspace.webContents.executeJavaScript(`(async () => {
      const ctx = window.__ID_WORKSPACE__.ctx;
      if (ctx.getState()?.projectUrl) return true;
      await ctx.navigate('about');
      const checkButton = document.getElementById('aboutCheckUpdate');
      const result = await window.api.checkUpdate();
      return !checkButton && result?.reason === 'unconfigured';
    })()`),
  );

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
    ['未配置项目地址时无法检查更新', result.updatesWithoutRepository === true],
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