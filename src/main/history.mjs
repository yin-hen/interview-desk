import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { getConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import {
  appendHistoryEntry,
  createHistoryEntry,
  createSessionRecord,
  filterHistoryEntries,
  LEGACY_SESSION_ID,
  normalizeHistoryEntries,
  normalizeHistorySessions,
  serializeHistoryMarkdown,
  serializeSessionQaMarkdown,
  summarizeHistoryEntry,
  summarizeHistorySessions,
} from '../shared/history-core.mjs';

const log = createLogger('history');

export function historyPath() {
  return path.join(app.getPath('userData'), 'history.json');
}

function readState() {
  const file = historyPath();
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, sessions: [], entries: [] };
    throw new Error(`无法读取历史文件，请检查文件权限（${file}）`, { cause: error });
  }

  try {
    const raw = JSON.parse(text);
    if (!Array.isArray(raw?.entries) || (raw.version != null && raw.version !== 1)) {
      throw new Error('Unsupported history format');
    }
    if (raw.sessions != null && !Array.isArray(raw.sessions)) {
      throw new Error('Unsupported history sessions format');
    }
    const entries = normalizeHistoryEntries(raw.entries);
    if (entries.length !== raw.entries.length) throw new Error('Invalid history entries');
    const sessions = normalizeHistorySessions(raw.sessions || []);
    return { version: 1, sessions, entries };
  } catch (error) {
    throw new Error(`历史文件损坏或格式不受支持，原文件已保留（${file}）`, { cause: error });
  }
}

function pruneUnusedSessions(entries, sessions = []) {
  const usedIds = new Set(entries.map((entry) => entry?.sessionId || LEGACY_SESSION_ID));
  return normalizeHistorySessions(sessions).filter((session) => usedIds.has(session.id));
}

function upsertSessionInState(state, meta) {
  const record = createSessionRecord(meta);
  if (!record.id) return;
  const list = normalizeHistorySessions(state.sessions || []);
  const index = list.findIndex((item) => item.id === record.id);
  if (index >= 0) {
    list[index] = {
      ...list[index],
      title: record.title || list[index].title,
      startedAt: record.startedAt || list[index].startedAt,
      endedAt: record.endedAt || list[index].endedAt,
      observer: record.observer || list[index].observer,
    };
  } else {
    list.push(record);
  }
  state.sessions = pruneUnusedSessions(state.entries, list);
}

function writeState(state) {
  const file = historyPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const next = {
    version: 1,
    sessions: pruneUnusedSessions(state.entries || [], state.sessions || []),
    entries: state.entries || [],
  };
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function listHistory({
  limit = 50,
  query = '',
  source = 'all',
  status = 'all',
  starredOnly = false,
  sessionId = 'all',
  // 场次记录页要按场次展开看完整问答：full=true 时带上原文（默认只给预览）
  full = false,
} = {}) {
  const state = readState();
  const max = Math.max(1, Math.min(500, Number(limit) || 50));
  const filtered = filterHistoryEntries(state.entries, {
    query,
    source,
    status,
    starredOnly: Boolean(starredOnly),
    sessionId,
  });
  return {
    total: state.entries.length,
    matched: filtered.length,
    path: historyPath(),
    sessions: summarizeHistorySessions(state.entries, state.sessions),
    entries: filtered.slice(0, max).map((entry) => {
      const summary = summarizeHistoryEntry(entry);
      if (!full) return summary;
      return {
        ...summary,
        question: entry.question || '',
        answer: entry.answer || '',
        message: entry.message || '',
        ocrText: entry.ocrText || '',
      };
    }),
  };
}

export function getHistory(id) {
  return readState().entries.find((entry) => entry.id === String(id)) || null;
}

export function toggleHistoryStar(id) {
  const state = readState();
  const target = state.entries.find((entry) => entry.id === String(id));
  if (!target) return null;
  target.starred = !target.starred;
  writeState(state);
  log.info('history star toggled', { id: target.id, starred: target.starred });
  return summarizeHistoryEntry(target);
}

export function deleteHistoryEntry(id) {
  const state = readState();
  const targetId = String(id || '');
  const nextEntries = state.entries.filter((entry) => entry.id !== targetId);
  if (nextEntries.length === state.entries.length) return false;
  writeState({ version: 1, sessions: state.sessions, entries: nextEntries });
  log.info('history entry deleted', { id: targetId });
  return true;
}

export function deleteHistorySession(sessionId) {
  const targetId = String(sessionId || '');
  if (!targetId || targetId === 'all') return 0;
  const state = readState();
  const before = state.entries.length;
  const nextEntries = state.entries.filter(
    (entry) => (entry.sessionId || LEGACY_SESSION_ID) !== targetId,
  );
  const removed = before - nextEntries.length;
  if (!removed) return 0;
  const nextSessions = (state.sessions || []).filter((item) => item.id !== targetId);
  writeState({ version: 1, sessions: nextSessions, entries: nextEntries });
  log.info('history session deleted', { sessionId: targetId, removed });
  return removed;
}

export function updateHistorySessionMeta(meta = {}) {
  const id = String(meta?.id || '').trim();
  if (!id) return null;
  const state = readState();
  const hasEntries = state.entries.some((entry) => (entry.sessionId || LEGACY_SESSION_ID) === id);
  if (!hasEntries) return null;
  if (meta.title) {
    for (const entry of state.entries) {
      if ((entry.sessionId || LEGACY_SESSION_ID) === id) {
        entry.sessionTitle = String(meta.title).slice(0, 120);
      }
    }
  }
  upsertSessionInState(state, meta);
  writeState(state);
  return summarizeHistorySessions(state.entries, state.sessions).find((item) => item.id === id) || null;
}

export function exportHistoryMarkdown({
  query = '',
  source = 'all',
  status = 'all',
  starredOnly = false,
  sessionId = 'all',
  qaOnly = false,
} = {}) {
  const state = readState();
  const filtered = filterHistoryEntries(state.entries, {
    query,
    source,
    status,
    starredOnly: Boolean(starredOnly),
    sessionId,
  });
  const wantedSession = String(sessionId || 'all').trim();
  const sessionSummary =
    wantedSession && wantedSession !== 'all'
      ? summarizeHistorySessions(state.entries, state.sessions).find((item) => item.id === wantedSession) || null
      : null;
  return {
    count: filtered.length,
    session: sessionSummary,
    markdown: qaOnly
      ? serializeSessionQaMarkdown(filtered, { session: sessionSummary })
      : serializeHistoryMarkdown(filtered, { session: sessionSummary }),
  };
}

export function appendHistory(input) {
  const config = getConfig();
  if (config.history?.enabled === false) return null;
  const entry = createHistoryEntry(input);
  const state = readState();
  state.entries = appendHistoryEntry(state.entries, entry, {
    maxEntries: config.history?.maxEntries,
  });
  if (entry.sessionId) {
    upsertSessionInState(state, {
      id: entry.sessionId,
      title: entry.sessionTitle,
      startedAt: input.sessionStartedAt || entry.at,
      endedAt: input.sessionEndedAt || entry.at,
      observer: input.sessionObserver || null,
    });
  }
  writeState(state);
  const summary = summarizeHistoryEntry(entry);
  log.info('history appended', {
    id: entry.id,
    sessionId: entry.sessionId || undefined,
    source: entry.source,
    status: entry.status,
    chars: entry.answer.length,
  });
  return summary;
}

export function clearHistory() {
  readState();
  writeState({ version: 1, sessions: [], entries: [] });
  log.info('history cleared');
  return true;
}

export function pruneMissingScreenshotReferences() {
  const state = readState();
  let changed = false;
  for (const entry of state.entries) {
    if (!entry.filePath || fs.existsSync(entry.filePath)) continue;
    entry.filePath = '';
    entry.screenshotMissing = true;
    changed = true;
  }
  if (changed) {
    writeState(state);
    log.info('missing screenshot references pruned');
  }
  return changed;
}
