import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { BrowserWindow, ipcMain, screen } from 'electron';
import { createLogger } from './logger.mjs';

const log = createLogger('region');
const here = path.dirname(fileURLToPath(import.meta.url));
const rendererDir = path.join(here, '..', 'renderer');
const preloadDir = path.join(here, '..', 'preload');
const regionWindowUrl = pathToFileURL(path.join(rendererDir, 'region.html')).href;

let active = null;

function closeWindow(win) {
  if (win && !win.isDestroyed()) win.close();
}

function settle(value) {
  const session = active;
  if (!session) return;
  active = null;
  clearTimeout(session.timer);
  for (const entry of session.windows.values()) closeWindow(entry.win);
  session.resolve(value);
}

function normalizeRect(rect, bounds) {
  const x = Math.max(0, Math.min(Math.max(0, bounds.width - 1), Number(rect?.x) || 0));
  const y = Math.max(0, Math.min(Math.max(0, bounds.height - 1), Number(rect?.y) || 0));
  const width = Math.max(1, Math.min(bounds.width - x, Number(rect?.width) || 0));
  const height = Math.max(1, Math.min(bounds.height - y, Number(rect?.height) || 0));
  return {
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
  };
}

async function automateSelection(entry, rect) {
  const safe = normalizeRect(rect, entry.capture.display.bounds);
  const payload = JSON.stringify(safe);
  await entry.win.webContents.executeJavaScript(`
    (() => {
      const rect = ${payload};
      const stage = document.getElementById('stage');
      const down = new PointerEvent('pointerdown', {
        bubbles: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: rect.x,
        clientY: rect.y,
      });
      const move = new PointerEvent('pointermove', {
        bubbles: true,
        button: 0,
        buttons: 1,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: rect.x + rect.width,
        clientY: rect.y + rect.height,
      });
      const up = new PointerEvent('pointerup', {
        bubbles: true,
        button: 0,
        buttons: 0,
        pointerId: 1,
        pointerType: 'mouse',
        clientX: rect.x + rect.width,
        clientY: rect.y + rect.height,
      });
      stage.dispatchEvent(down);
      stage.dispatchEvent(move);
      stage.dispatchEvent(up);
      document.getElementById('btnSave').click();
      return true;
    })()
  `);
}

function registerIpc() {
  ipcMain.on('region:complete', (event, payload) => {
    const session = active;
    if (!session) return;
    const entry = session.windows.get(event.sender.id);
    if (!entry) return;
    if (
      event.sender !== entry.win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== entry.win.webContents.mainFrame ||
      String(event.senderFrame.url || '') !== regionWindowUrl
    ) {
      return;
    }
    const requestedAction = payload?.action === 'save' ? 'save' : 'answer';
    const action = requestedAction === 'answer' && session.allowAnswer ? 'answer' : 'save';
    settle({
      action,
      capture: entry.capture,
      rect: normalizeRect(payload?.rect, entry.capture.display.bounds),
    });
  });

  ipcMain.on('region:ready', (event) => {
    const session = active;
    if (!session) return;
    const entry = session.windows.get(event.sender.id);
    if (!entry || entry.win.isDestroyed()) return;
    if (
      event.sender !== entry.win.webContents ||
      !event.senderFrame ||
      event.senderFrame !== entry.win.webContents.mainFrame ||
      String(event.senderFrame.url || '') !== regionWindowUrl
    ) {
      return;
    }
    entry.win.showInactive();
    if (entry.capture.display.id === session.cursorDisplayId) entry.win.focus();
    if (
      session.testRect &&
      !session.testStarted &&
      entry.capture.display.id === session.cursorDisplayId
    ) {
      session.testStarted = true;
      setTimeout(() => {
        if (active !== session) return;
        automateSelection(entry, session.testRect).catch((error) => {
          log.error('automated region selection failed', { error: error.message });
          settle(null);
        });
      }, 120);
    }
  });

  ipcMain.on('region:cancel', (event) => {
    if (!active) return;
    const entry = active.windows.get(event.sender.id);
    if (!entry || event.sender !== entry.win.webContents) return;
    if (
      !event.senderFrame ||
      event.senderFrame !== entry.win.webContents.mainFrame ||
      String(event.senderFrame.url || '') !== regionWindowUrl
    ) {
      return;
    }
    settle(null);
  });
}

registerIpc();

export async function pickRegion(
  captures,
  { allowAnswer = true, testRect = null, initialRects = {} } = {},
) {
  if (active) throw new Error('区域截图选择器已经在运行');
  if (!captures.length) throw new Error('没有可用的屏幕');

  const cursorDisplay = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());

  return new Promise((resolve) => {
    const session = {
      windows: new Map(),
      resolve,
      timer: null,
      allowAnswer: Boolean(allowAnswer),
      cursorDisplayId: cursorDisplay.id,
      testRect,
      initialRects: initialRects && typeof initialRects === 'object' ? initialRects : {},
      testStarted: false,
    };
    active = session;
    session.timer = setTimeout(() => {
      log.warn('region selection timed out');
      settle(null);
    }, 120000);

    for (const capture of captures) {
      const { display } = capture;
      const screenNumber =
        captures.findIndex((item) => item.display.id === display.id) + 1;
      const win = new BrowserWindow({
        ...display.bounds,
        frame: false,
        transparent: true,
        backgroundColor: '#00000000',
        resizable: false,
        movable: false,
        minimizable: false,
        maximizable: false,
        fullscreenable: false,
        skipTaskbar: true,
        hasShadow: false,
        show: false,
        webPreferences: {
          preload: path.join(preloadDir, 'region.cjs'),
          contextIsolation: true,
          sandbox: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      win.setAlwaysOnTop(true, 'screen-saver');
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', (event, url) => {
        if (String(url) !== regionWindowUrl) event.preventDefault();
      });
      win.setMenuBarVisibility(false);
      const webContentsId = win.webContents.id;
      session.windows.set(webContentsId, { win, capture });
      win.webContents.once('did-finish-load', () => {
        if (!active || active !== session) return;
        win.webContents.send('region:init', {
          imageDataUrl: `data:image/jpeg;base64,${capture.image.toJPEG(92).toString('base64')}`,
          width: display.bounds.width,
          height: display.bounds.height,
          scaleFactor: display.scaleFactor,
          screenLabel: `屏幕 ${screenNumber}`,
          allowAnswer: session.allowAnswer,
          initialRect: session.initialRects[String(display.id)] || null,
        });
      });
      win.webContents.on('did-fail-load', () => {
        if (active === session) settle(null);
      });
      win.webContents.on('render-process-gone', () => {
        if (active === session) settle(null);
      });
      win.on('closed', () => {
        session.windows.delete(webContentsId);
        if (active === session) settle(null);
      });
      win.loadFile(path.join(rendererDir, 'region.html'));
    }
  });
}

export function closeRegionSelector() {
  if (active) settle(null);
}
