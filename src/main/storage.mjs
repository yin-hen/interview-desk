import fs from 'node:fs/promises';
import path from 'node:path';
import { app } from 'electron';
import { getConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { pruneMissingScreenshotReferences } from './history.mjs';
import {
  canonicalManagedDirectory,
  canonicalManagedFile,
} from '../shared/fs-safety.mjs';

const log = createLogger('storage');
const SHOT_PATTERN = /^shot-[A-Za-z0-9._-]+\.jpg$/;
const LOG_PATTERN = /^app-\d{4}-\d{2}-\d{2}\.log$/;

function screenshotsDir() {
  return path.join(app.getPath('userData'), 'screenshots');
}

function logsDir() {
  return path.join(app.getPath('userData'), 'logs');
}

function retentionDays(value, fallback) {
  const days = Number(value);
  if (!Number.isFinite(days)) return fallback;
  return Math.max(0, Math.min(3650, Math.floor(days)));
}

function maxFiles(value, fallback) {
  const count = Number(value);
  if (!Number.isFinite(count)) return fallback;
  return Math.max(1, Math.min(10000, Math.floor(count)));
}

async function managedFiles(directory, pattern) {
  const realDirectory = await canonicalManagedDirectory(directory);
  if (!realDirectory) {
    try {
      await fs.lstat(directory);
      log.warn('managed directory rejected', { directory });
    } catch {
      /* A missing managed directory is the normal first-run state. */
    }
    return [];
  }
  let entries;
  try {
    entries = await fs.readdir(realDirectory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile() || !pattern.test(entry.name)) continue;
    const fullPath = path.join(realDirectory, entry.name);
    const managed = await canonicalManagedFile(fullPath, realDirectory);
    if (!managed) continue;
    files.push({
      path: managed.path,
      name: entry.name,
      bytes: managed.stats.size,
      modifiedMs: managed.stats.mtimeMs,
    });
  }
  return files;
}

async function removeManagedFiles(files, directory) {
  let deleted = 0;
  let bytes = 0;
  for (const file of files) {
    try {
      const managed = await canonicalManagedFile(file.path, directory);
      if (!managed) {
        log.warn('managed file rejected before delete', { name: file.name });
        continue;
      }
      await fs.unlink(managed.path);
      deleted += 1;
      bytes += file.bytes;
    } catch (error) {
      log.warn('managed file cleanup failed', {
        name: file.name,
        error: error.message,
      });
    }
  }
  return { deleted, bytes };
}

async function cleanupScreenshots() {
  const config = getConfig();
  const files = await managedFiles(screenshotsDir(), SHOT_PATTERN);
  const days = retentionDays(config.storage?.screenshotRetentionDays, 14);
  const keep = maxFiles(config.storage?.maxScreenshots, 200);
  const cutoff = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
  const sorted = [...files].sort((a, b) => b.modifiedMs - a.modifiedMs);
  const remove = sorted.filter(
    (file, index) => index >= keep || (cutoff && file.modifiedMs < cutoff),
  );
  const result = await removeManagedFiles(remove, screenshotsDir());
  return { ...result, total: files.length };
}

async function cleanupLogs() {
  const config = getConfig();
  const files = await managedFiles(logsDir(), LOG_PATTERN);
  const days = retentionDays(config.storage?.logRetentionDays, 14);
  const cutoff = days > 0 ? Date.now() - days * 24 * 60 * 60 * 1000 : 0;
  const remove = cutoff ? files.filter((file) => file.modifiedMs < cutoff) : [];
  const result = await removeManagedFiles(remove, logsDir());
  return { ...result, total: files.length };
}

export async function storageStats() {
  const [screenshots, logs] = await Promise.all([
    managedFiles(screenshotsDir(), SHOT_PATTERN),
    managedFiles(logsDir(), LOG_PATTERN),
  ]);
  const summarize = (files) => ({
    count: files.length,
    bytes: files.reduce((sum, file) => sum + file.bytes, 0),
  });
  return {
    screenshots: summarize(screenshots),
    logs: summarize(logs),
  };
}

export async function cleanupManagedStorage({ target = 'startup' } = {}) {
  const mode = ['startup', 'screenshots', 'logs', 'all'].includes(target)
    ? target
    : 'all';
  const result = {
    ok: true,
    screenshots: { deleted: 0, bytes: 0 },
    logs: { deleted: 0, bytes: 0 },
    historyPruned: false,
  };
  try {
    if (mode === 'startup' || mode === 'screenshots' || mode === 'all') {
      result.screenshots = await cleanupScreenshots();
      if (result.screenshots.deleted) {
        result.historyPruned = pruneMissingScreenshotReferences();
      }
    }
    if (mode === 'startup' || mode === 'logs' || mode === 'all') {
      result.logs = await cleanupLogs();
    }
    if (result.screenshots.deleted || result.logs.deleted) {
      log.info('managed storage cleanup finished', result);
    }
  } catch (error) {
    result.ok = false;
    result.error = error.message;
    log.warn('managed storage cleanup failed', { error: error.message });
  }
  return result;
}
