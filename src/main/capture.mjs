import fs from 'node:fs/promises';
import path from 'node:path';
import { app, desktopCapturer, screen } from 'electron';
import { createLogger } from './logger.mjs';
import { getConfig } from './config.mjs';
import { matchScreenSource } from '../shared/display-match.mjs';
import {
  canonicalManagedDirectory,
  canonicalManagedFile,
} from '../shared/fs-safety.mjs';
import { validateEndpoint } from '../shared/network-policy.mjs';
import { readTextLimited, requestSignal } from '../shared/request-utils.mjs';

const log = createLogger('capture');

function screenshotDir() {
  return path.join(app.getPath('userData'), 'screenshots');
}

function analysisTempDir() {
  return path.join(app.getPath('userData'), 'analysis-tmp');
}

const ANALYSIS_FILE_PATTERN = /^shot-[A-Za-z0-9._-]+\.jpg$/;

export async function cleanupAnalysisTempFiles() {
  const dir = analysisTempDir();
  const realDirectory = await canonicalManagedDirectory(dir);
  if (!realDirectory) return { deleted: 0 };
  let entries;
  try {
    entries = await fs.readdir(realDirectory, { withFileTypes: true });
  } catch {
    return { deleted: 0 };
  }

  let deleted = 0;
  for (const entry of entries) {
    if (!entry.isFile() || !ANALYSIS_FILE_PATTERN.test(entry.name)) continue;
    try {
      const fullPath = path.join(realDirectory, entry.name);
      if (!(await canonicalManagedFile(fullPath, realDirectory))) continue;
      await fs.unlink(fullPath);
      deleted += 1;
    } catch {
      /* A concurrent cleanup or an already-removed file is harmless. */
    }
  }
  await fs.rmdir(realDirectory).catch(() => {});
  return { deleted };
}

export async function removeAnalysisFile(filePath) {
  const value = String(filePath || '').trim();
  if (!value) return false;
  const directory = analysisTempDir();
  if (!ANALYSIS_FILE_PATTERN.test(path.basename(value))) return false;
  const managed = await canonicalManagedFile(value, directory);
  if (!managed) return false;
  try {
    await fs.unlink(managed.path);
    return true;
  } catch {
    return false;
  }
}

function displayCaptureSize(display) {
  const width = Math.round(display.size.width * display.scaleFactor);
  const height = Math.round(display.size.height * display.scaleFactor);
  return { width: Math.max(1, width), height: Math.max(1, height) };
}

export async function captureDisplay(display, { displayIndex = -1, displayCount = 0 } = {}) {
  const { width, height } = displayCaptureSize(display);

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width, height },
    fetchWindowIcons: false,
  });
  if (!sources.length) throw new Error('no screen source available');

  const match = matchScreenSource(sources, display, { displayIndex, displayCount });
  const image = match.source.thumbnail;
  if (!image || image.isEmpty()) throw new Error('empty screen thumbnail');
  if (match.matchedBy !== 'display-id') {
    log.warn('screen source matched by fallback', {
      displayId: String(display.id),
      sourceName: match.source.name,
      matchedBy: match.matchedBy,
    });
  }
  return { display, image, sourceName: match.source.name, matchedBy: match.matchedBy };
}

export async function captureAllDisplays() {
  const displays = screen.getAllDisplays();
  const captures = [];
  for (let index = 0; index < displays.length; index += 1) {
    captures.push(
      await captureDisplay(displays[index], {
        displayIndex: index,
        displayCount: displays.length,
      }),
    );
  }
  return captures;
}

async function upload(buffer, name) {
  const config = getConfig();
  const { upload } = config;
  if (upload.mode !== 'http' || !upload.url) return null;
  const endpoint = validateEndpoint(upload.url, {
    localOnly: config.network?.localOnly === true,
    label: '上传服务',
  });

  const headers = { ...(upload.headers || {}) };
  let body;
  const method = String(upload.method || 'PUT').toUpperCase() === 'POST' ? 'POST' : 'PUT';

  if (method === 'POST') {
    const form = new FormData();
    form.append(upload.field || 'file', new Blob([buffer], { type: 'image/jpeg' }), name);
    body = form;
  } else {
    headers['content-type'] = 'image/jpeg';
    body = buffer;
  }

  const response = await fetch(endpoint, {
    method,
    headers,
    body,
    signal: requestSignal(null, config.network?.requestTimeoutMs),
    redirect: 'error',
  });
  const text = await readTextLimited(response, 256 * 1024);
  if (!response.ok) throw new Error(`upload ${response.status}`);

  try {
    const json = JSON.parse(text);
    return json.url ?? json.data?.url ?? json.location ?? null;
  } catch {
    return text.trim().startsWith('http') ? text.trim() : null;
  }
}

export async function saveScreenshotImage(
  image,
  { display = null, persist = true, upload: shouldUpload = null } = {},
) {
  const started = Date.now();
  const buffer = image.toJPEG(90);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const displaySuffix = display?.id !== undefined ? `-d${display.id}` : '';
  const name = `shot-${stamp}${displaySuffix}.jpg`;
  const persisted = persist !== false;

  const dir = persisted ? screenshotDir() : analysisTempDir();
  await fs.mkdir(dir, { recursive: true });
  if (!(await canonicalManagedDirectory(dir))) {
    throw new Error('截图目录不是应用数据目录中的普通文件夹');
  }
  const filePath = path.join(dir, name);
  await fs.writeFile(filePath, buffer);

  let url = null;
  let uploadError = null;
  const uploadEnabled = shouldUpload === null ? persisted : shouldUpload === true;
  if (uploadEnabled) {
    try {
      url = await upload(buffer, name);
    } catch (error) {
      uploadError = error.message;
      log.error('upload failed', { error: uploadError });
    }
  }

  const result = {
    ok: !uploadError,
    filePath,
    persisted,
    url,
    bytes: buffer.length,
    width: image.getSize().width,
    height: image.getSize().height,
    elapsedMs: Date.now() - started,
    uploadError,
  };
  log.info('screenshot captured', { width: result.width, height: result.height, bytes: result.bytes });
  return result;
}

export async function takeScreenshot({ display = screen.getPrimaryDisplay() } = {}) {
  const displays = screen.getAllDisplays();
  const displayIndex = displays.findIndex((item) => item.id === display.id);
  const captured = await captureDisplay(display, {
    displayIndex,
    displayCount: displays.length,
  });
  return saveScreenshotImage(captured.image, { display: captured.display });
}

export function displayAtCursor() {
  return screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
}
