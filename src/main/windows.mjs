import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BrowserWindow, screen } from 'electron';
import { createLogger } from './logger.mjs';

const log = createLogger('windows');
// 悬浮窗最小尺寸：再小答案面板就只剩一两行，标题栏按钮也会挤成竖排
const MIN_WIDTH = 320;
const MIN_HEIGHT = 300;
const here = path.dirname(fileURLToPath(import.meta.url));
const rendererDir = path.join(here, '..', 'renderer');
const preloadDir = path.join(here, '..', 'preload');
const appIconPath = path.join(
  here,
  '..',
  '..',
  'assets',
  process.platform === 'win32' ? 'icon.ico' : 'icon.png',
);

export function applyWindowFlags(win, state) {
  if (!win || win.isDestroyed()) return;
  win.setAlwaysOnTop(Boolean(state.alwaysOnTop), 'screen-saver');
  win.setContentProtection(Boolean(state.contentProtection));
  win.setIgnoreMouseEvents(Boolean(state.clickThrough), { forward: true });
  const opacity = Math.min(1, Math.max(0.3, Number(state.opacity) || 1));
  win.setOpacity(opacity);
}

function visibleBounds(saved) {
  const hasSavedOrigin = Number.isFinite(saved?.x) && Number.isFinite(saved?.y);
  const rawWidth = Math.max(MIN_WIDTH, Number(saved?.width) || 520);
  const rawHeight = Math.max(MIN_HEIGHT, Number(saved?.height) || 640);
  const area = hasSavedOrigin
    ? screen.getDisplayMatching({ x: saved.x, y: saved.y, width: rawWidth, height: rawHeight }).workArea
    : screen.getPrimaryDisplay().workArea;
  const width = Math.min(rawWidth, Math.max(MIN_WIDTH, area.width));
  const height = Math.min(rawHeight, Math.max(MIN_HEIGHT, area.height));
  const maxX = Math.max(area.x, area.x + area.width - width);
  const maxY = Math.max(area.y, area.y + area.height - height);
  const x = Number.isFinite(saved?.x)
    ? Math.min(Math.max(saved.x, area.x), maxX)
    : Math.max(area.x, area.x + area.width - width - 24);
  const y = Number.isFinite(saved?.y)
    ? Math.min(Math.max(saved.y, area.y), maxY)
    : Math.min(maxY, area.y + 80);
  return { x, y, width, height };
}

export function createMainWindow(config) {
  const bounds = visibleBounds(config.window.bounds);
  const win = new BrowserWindow({
    ...bounds,
    icon: appIconPath,
    minWidth: Math.min(MIN_WIDTH, bounds.width),
    minHeight: Math.min(MIN_HEIGHT, bounds.height),
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: true,
    show: false,
    skipTaskbar: true,
    resizable: true,
    movable: true,
    fullscreenable: false,
    webPreferences: {
      preload: path.join(preloadDir, 'main.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(rendererDir, 'index.html'));
  return win;
}

// 工作台窗口：准备 / 复盘时用的大窗（左侧导航 + 右侧内容）。
// 面试浮窗保持不变；两者共用同一个 preload / API，只是加载同一份 index.html 时带 ?mode=workspace。
export const WORKSPACE_MIN_WIDTH = 900;
export const WORKSPACE_MIN_HEIGHT = 600;

export function createWorkspaceWindow({ view = '', backgroundColor = '#faf9f5' } = {}) {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1180, Math.max(WORKSPACE_MIN_WIDTH, area.width - 120));
  const height = Math.min(780, Math.max(WORKSPACE_MIN_HEIGHT, area.height - 120));
  const win = new BrowserWindow({
    width,
    height,
    icon: appIconPath,
    minWidth: Math.min(WORKSPACE_MIN_WIDTH, width),
    minHeight: Math.min(WORKSPACE_MIN_HEIGHT, height),
    x: area.x + Math.max(0, Math.round((area.width - width) / 2)),
    y: area.y + Math.max(0, Math.round((area.height - height) / 2)),
    show: false,
    title: '面试助手 · 工作台',
    autoHideMenuBar: true,
    backgroundColor,
    webPreferences: {
      preload: path.join(preloadDir, 'main.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      backgroundThrottling: false,
      spellcheck: false,
    },
  });

  win.setMenuBarVisibility(false);
  const query = { mode: 'workspace' };
  if (view) query.view = view;
  win.loadFile(path.join(rendererDir, 'index.html'), { query });
  return win;
}

export function createAudioWindow() {
  const win = new BrowserWindow({
    show: false,
    width: 320,
    height: 240,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(preloadDir, 'audio.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  win.loadFile(path.join(rendererDir, 'audio.html'));
  win.on('closed', () => log.warn('audio window closed'));
  return win;
}

export function startAudioCapture(audioWindow, settings, sessionId) {
  if (!audioWindow || audioWindow.isDestroyed()) {
    log.error('audio window missing');
    return;
  }
  audioWindow.webContents.send('audio:start', { sessionId, settings });
}

export function stopAudioCapture(audioWindow, sessionId = null) {
  if (!audioWindow || audioWindow.isDestroyed()) return;
  audioWindow.webContents.send('audio:stop', { sessionId });
}
