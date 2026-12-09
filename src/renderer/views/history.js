// 场次记录：一条就是一个面试场次，点开看问答 / 观测统计 / 录音，可一键回放到「面试会议」。
// 逻辑全部在本页（只依赖 ctx.api / ctx.bridge / ctx.navigate），不再搬用悬浮窗的历史弹窗。

import { openPractice } from './practice.js';
import { formatRecordingDuration, recordingSourceLabel } from '../../shared/recording-core.mjs';

const SOURCE_LABELS = { voice: '语音', manual: '手动', screenshot: '截图', tray: '托盘' };
const STATUS_LABELS = { ok: '已回答', skipped: '未识别题目' };
const LEGACY_SESSION_ID = 'default';
const MAX_ENTRIES = 200;

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]);
const pad = (n) => String(n).padStart(2, '0');

function fmtTime(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function fmtRange(start, end) {
  const from = fmtTime(start);
  const to = fmtTime(end);
  if (!from) return '';
  return to && to !== from ? `${from} – ${to}` : from;
}

function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export default {
  id: 'history',
  title: '场次记录',
  styles: ['views/history.css', 'views/practice.css'],

  mount(container, ctx) {
    container.innerHTML = `
      <div class="sr-host">
        <div class="sr-toolbar">
          <input id="srSearch" type="search" placeholder="搜索场次标题或问答内容" />
          <span class="sr-count" id="srCount"></span>
          <span class="sr-spacer"></span>
          <button class="ws-btn primary" id="srPracticeMaterials" type="button">根据资料出题</button>
          <button class="pill small-pill" id="srExportAll" type="button">导出全部 Markdown</button>
          <button class="link danger" id="srClearAll" type="button">清空历史</button>
        </div>
        <div class="sr-progress" id="srProgress" role="status" aria-live="polite" hidden>
          <span id="srProgressText"></span>
          <button class="link danger" id="srCancelTranscribe" type="button" hidden>取消转写</button>
        </div>
        <div class="sr-list" id="srList"></div>
        <p class="sr-empty" id="srEmpty" hidden>暂无面试场次。开始一次面试后，这里会按场次记录问答、录音与观测统计。</p>
      </div>`;

    const $ = (id) => container.querySelector('#' + id);
    const list = $('srList');
    const progress = $('srProgress');
    const progressText = $('srProgressText');
    const cancelTranscribeBtn = $('srCancelTranscribe');
    const state = {
      sessions: [],
      recordings: new Map(), // sessionKey -> 录音组
      engines: [],
      query: '',
      matched: null, // Set<sessionId>；null 表示不过滤
      open: new Set(),
      sections: new Set(), // `${sessionId}:${key}`：展开体里的「录音与转写」「问答记录」，默认收起
      entries: new Map(), // sessionId -> 问答（按时间正序）
      missOnly: new Set(), // 只看「未命中题库」的场次
      loading: new Set(),
      editing: '',
      failed: '',
    };
    const offs = [];
    let closePractice = null;
    let lastCurrentId = ctx.getState()?.session?.id || '';

    const audioBusy = () => {
      const audio = ctx.getState()?.audio;
      return Boolean(audio?.active || audio?.restartPending);
    };
    const currentSessionId = () => ctx.getState()?.session?.id || '';

    const setProgress = (text, { active = false } = {}) => {
      progress.hidden = !text;
      progressText.textContent = text || '';
      cancelTranscribeBtn.hidden = !active;
      cancelTranscribeBtn.disabled = false;
    };

    async function loadSessions() {
      const res = await ctx.api.listHistory({ limit: 1 });
      state.sessions = Array.isArray(res?.sessions) ? res.sessions : [];
      state.failed = '';
    }

    async function loadRecordings() {
      const res = await ctx.api.listRecordings?.();
      state.engines = Array.isArray(res?.engines) ? res.engines : [];
      const grouped = new Map();
      for (const item of Array.isArray(res?.sessions) ? res.sessions : []) {
        const key = String(item.sessionKey || '');
        if (!grouped.has(key)) grouped.set(key, []);
        grouped.get(key).push(item);
      }
      state.recordings = grouped;
    }

    async function applyQuery() {
      const keyword = state.query.trim();
      if (!keyword) {
        state.matched = null;
        return;
      }
      const res = await ctx.api.listHistory({ query: keyword, limit: MAX_ENTRIES });
      state.matched = new Set((res?.entries || []).map((entry) => entry.sessionId || LEGACY_SESSION_ID));
    }

    async function loadEntries(sessionId, { force = false } = {}) {
      if (!force && state.entries.has(sessionId)) return;
      state.loading.add(sessionId);
      render();
      try {
        const res = await ctx.api.listHistory({ sessionId, limit: MAX_ENTRIES, full: true });
        const entries = Array.isArray(res?.entries) ? [...res.entries].reverse() : [];
        state.entries.set(sessionId, entries);
      } catch (error) {
        state.entries.set(sessionId, []);
        ctx.toast(`读取场次问答失败：${error.message}`);
      } finally {
        state.loading.delete(sessionId);
        render();
      }
    }

    const visibleSessions = () => {
      const keyword = state.query.trim().toLowerCase();
      if (!keyword) return state.sessions;
      return state.sessions.filter(
        (session) =>
          (state.matched && state.matched.has(session.id)) ||
          String(session.title || '').toLowerCase().includes(keyword),
      );
    };

    const sectionToken = (id, key) => `${id}:${key}`;
    const sectionOpen = (id, key) => state.sections.has(sectionToken(id, key));
    function toggleSection(id, key) {
      const token = sectionToken(id, key);
      if (state.sections.has(token)) state.sections.delete(token);
      else state.sections.add(token);
      render();
    }
    // 展开体里的小节：标题行可点（鼠标 / Enter / 空格），默认收起
    function renderSection(session, key, section) {
      if (!section) return '';
      const open = sectionOpen(session.id, key);
      return `<div class="sr-block sr-section${open ? ' open' : ''}" data-section="${key}">
        <div class="sr-block-title sr-section-head" role="button" tabindex="0" aria-expanded="${open}" data-act="section" data-section="${key}">
          <span class="sr-caret" aria-hidden="true">${open ? '▾' : '▸'}</span>
          <span class="sr-section-title">${esc(section.title)}</span>
        </div>
        ${open ? `<div class="sr-section-body">${section.body}</div>` : ''}
      </div>`;
    }

    function renderStats(session) {
      const lines = [];
      const observer = session.observer;
      if (observer) {
        lines.push(
          `转写 ${observer.transcribed} · 拼接 ${observer.merged} · 作答 ${observer.answered} · 丢弃 ${observer.discardsTotal} / 过滤 ${observer.filteredTotal}`,
        );
      }
      if (session.timingSummary) lines.push(`平均耗时：${session.timingSummary}`);
      if (!lines.length) return null;
      return {
        title: '观测统计（诊断）',
        body: lines.map((line) => `<div class="sr-stat">${esc(line)}</div>`).join(''),
      };
    }

    function renderRecordings(session) {
      const groups = state.recordings.get(session.id) || [];
      if (!groups.length) return null;
      const engineOptions = state.engines
        .map((engine) => `<option value="${esc(engine.id)}">${esc(engine.label)}</option>`)
        .join('');
      const rows = groups
        .map((group) => {
          const files = group.files || [];
          const transcripts = group.transcripts || [];
          const transcriptText = transcripts.length
            ? transcripts
                .map((item) => `${recordingSourceLabel(item.source)} ${item.lines} 条${item.model ? ` · ${item.model}` : ''}`)
                .join('；')
            : '未转写';
          const fileText = files.length
            ? files
                .map((file) => `${recordingSourceLabel(file.source)} ${fmtBytes(file.bytes)} / ${formatRecordingDuration(file.durationMs)}`)
                .join('；')
            : '暂无音频';
          const buttons = files
            .map(
              (file) =>
                `<button class="link" data-act="transcribe" data-base="${esc(group.base)}" data-source="${esc(file.source)}" type="button">转写${esc(recordingSourceLabel(file.source))}</button>`,
            )
            .join('');
          return `<div class="sr-rec">
            <div class="sr-rec-meta">
              <div>${esc(fmtTime(group.startedAt))} · ${esc(fileText)}</div>
              <div>转写：${esc(transcriptText)}</div>
            </div>
            <div class="sr-rec-actions">
              ${buttons}
              <button class="link row-delete" data-act="delete-recording" data-base="${esc(group.base)}" type="button">删除</button>
            </div>
          </div>`;
        })
        .join('');
      return {
        title: `录音与转写（${groups.length} 组）`,
        body: `<label class="sr-engine-row">转写模型
          <select class="sr-engine" aria-label="转写模型">${engineOptions}</select>
        </label>${rows}`,
      };
    }

    function renderEntries(session) {
      if (state.loading.has(session.id)) {
        return { title: '问答记录', body: '<p class="sr-hint">正在加载问答…</p>' };
      }
      const entries = state.entries.get(session.id);
      if (!entries) return { title: '问答记录', body: '<p class="sr-hint">展开后加载这个场次的问答</p>' };
      if (!entries.length) {
        return { title: '问答记录（0 条）', body: '<p class="sr-hint">这个场次没有问答记录</p>' };
      }
      const answered = entries.filter((entry) => entry.answer);
      const hits = answered.filter((entry) => entry.qaMatch).length;
      const misses = answered.length - hits;
      const missOnly = state.missOnly.has(session.id);
      const shown = missOnly ? answered.filter((entry) => !entry.qaMatch) : entries;
      const hitLine = answered.length
        ? `<div class="sr-stat">题库命中 ${hits} / ${answered.length}（${Math.round((hits / answered.length) * 100)}%）· 未命中 ${misses} 题</div>`
        : '';
      const items = shown
        .map((entry) => {
          const meta = [
            fmtTime(entry.at),
            SOURCE_LABELS[entry.source] || entry.source,
            STATUS_LABELS[entry.status] || entry.status,
            entry.templateLabel,
            entry.timingSummary,
          ].filter(Boolean);
          const answer = entry.answer || '';
          const answerHtmlStr = answer
            ? typeof ctx.bridge.renderMarkdown === 'function'
              ? ctx.bridge.renderMarkdown(answer)
              : esc(answer)
            : '';
          return `<article class="sr-qa" data-entry-id="${esc(entry.id)}">
            <div class="sr-qa-meta">
              ${meta.map((item) => `<span>${esc(item)}</span>`).join('')}
              <span class="sr-qa-actions">
                ${!entry.qaMatch && answer ? '<button class="link" data-act="add-to-bank" type="button" title="把这道题和答案加入高频题库（不绑定岗位）">加入题库</button>' : ''}
                <button class="link" data-act="star" type="button">${entry.starred ? '★ 已收藏' : '☆ 收藏'}</button>
                <button class="link row-delete" data-act="delete-entry" type="button">删除</button>
              </span>
            </div>
            <div class="sr-q">${esc(entry.question || entry.questionPreview || '')}</div>
            ${answer ? `<div class="sr-a">${answerHtmlStr}</div>` : `<div class="sr-a muted">${esc(entry.message || '（没有答案）')}</div>`}
          </article>`;
        })
        .join('');
      const presets = ctx.getState()?.config?.candidate?.presets || [];
      const positionOptions =
        '<option value="">全部岗位通用</option>' +
        presets
          .map((preset) => `<option value="${esc(preset.id)}">${esc(preset.role ? `${preset.name} · ${preset.role}` : preset.name)}</option>`)
          .join('');
      const tools = `<div class="sr-section-tools">
          <button class="pill small-pill" data-act="export-entries" type="button" title="把这个场次的问答题导出成 Markdown（只有问题和回答）">导出本场问答题</button>
          ${answered.length ? `<button class="pill small-pill" data-act="toggle-miss-only" type="button" aria-pressed="${missOnly}">${missOnly ? '显示全部问答' : `只看未命中（${misses}）`}</button>` : ''}
          ${misses ? `<button class="pill small-pill" data-act="add-missed-to-bank" type="button" title="把这个场次所有未命中题库的问答加入高频题库（相同题目会自动覆盖更新）">未命中题全部入库（${misses}）</button>` : ''}
          ${answered.length ? `<label class="sr-bank-position">入库岗位 <select class="sr-bank-select" data-role="bank-position">${positionOptions}</select></label>` : ''}
        </div>${hitLine}`;
      if (!shown.length) {
        return {
          title: missOnly ? '问答记录（未命中 0 条）' : `问答记录（${entries.length} 条）`,
          body: tools + '<p class="sr-hint">这个场次没有未命中题库的问答</p>',
        };
      }
      return {
        title: missOnly ? `问答记录（未命中 ${misses} 条）` : `问答记录（${entries.length} 条）`,
        body: tools + items,
      };
    }

    function renderRow(session) {
      const id = session.id;
      const open = state.open.has(id);
      const editing = state.editing === id;
      const groups = state.recordings.get(id) || [];
      const badges = [
        `${session.qaCount} 轮问答`,
        session.skippedCount ? `未识别 ${session.skippedCount}` : '',
        session.starredCount ? `收藏 ${session.starredCount}` : '',
        groups.length ? `录音 ${groups.length} 组` : '',
      ].filter(Boolean);
      const title = editing
        ? `<input class="sr-rename" id="srRenameInput" value="${esc(session.title)}" maxlength="120" aria-label="场次名称" />`
        : `<span class="sr-title">${esc(session.title)}</span>`;
      const actions = editing
        ? `<button class="pill small-pill" data-act="rename-save" type="button">保存</button>
           <button class="link" data-act="rename-cancel" type="button">取消</button>`
        : `<button class="pill small-pill" data-act="replay" type="button" title="切换到这个场次并打开面试悬浮窗继续作答">继续这场面试</button>
           ${session.okCount ? '<button class="link" data-act="practice" type="button" title="用本场面试问过的问题进行模拟练习">模拟练习</button>' : ''}
           <details class="sr-more">
             <summary class="link sr-more-trigger" title="更多操作" aria-label="更多场次操作">⋯</summary>
             <div class="sr-more-menu" role="menu">
               <button class="link" data-act="rename" type="button" role="menuitem">改名</button>
               <button class="link" data-act="export" type="button" role="menuitem">导出 Markdown</button>
               <button class="link row-delete" data-act="delete" type="button" role="menuitem">删除场次</button>
             </div>
           </details>`;
      return `<section class="sr-item${open ? ' open' : ''}" data-session-id="${esc(id)}">
        <div class="sr-head" role="button" tabindex="0" aria-expanded="${open}">
          <span class="sr-caret" aria-hidden="true">${open ? '▾' : '▸'}</span>
          ${title}
          ${currentSessionId() === id ? '<span class="sr-tag">当前</span>' : ''}
          <span class="sr-time">${esc(fmtRange(session.startedAt, session.endedAt || session.lastAt))}</span>
          <span class="sr-badges">${badges.map((badge) => `<span class="sr-badge">${esc(badge)}</span>`).join('')}</span>
          <span class="sr-actions">${actions}</span>
        </div>
        ${open ? `<div class="sr-body">${renderSection(session, 'recordings', renderRecordings(session))}${renderSection(session, 'entries', renderEntries(session))}${renderSection(session, 'stats', renderStats(session))}</div>` : ''}
      </section>`;
    }

    function render() {
      const rows = visibleSessions();
      $('srEmpty').hidden = rows.length > 0 || Boolean(state.failed);
      $('srEmpty').textContent = state.failed || '暂无面试场次。开始一次面试后，这里会按场次记录问答、录音与观测统计。';
      $('srCount').textContent = state.query.trim()
        ? `匹配 ${rows.length} 个场次`
        : `共 ${rows.length} 个场次`;
      list.innerHTML = rows.map(renderRow).join('');
      if (state.editing) {
        const input = $('srRenameInput');
        input?.focus();
        input?.select();
      }
    }

    async function refresh({ keepEntries = true } = {}) {
      try {
        await Promise.all([loadSessions(), loadRecordings()]);
        if (!keepEntries) state.entries = new Map();
        else {
          // 场次被删掉后，别留着它的问答缓存
          const alive = new Set(state.sessions.map((session) => session.id));
          for (const id of [...state.entries.keys()]) if (!alive.has(id)) state.entries.delete(id);
        }
        if (state.query.trim()) await applyQuery();
      } catch (error) {
        state.failed = `读取场次记录失败：${error.message}`;
      }
      render();
    }

    async function toggle(id) {
      if (state.open.has(id)) {
        state.open.delete(id);
        render();
        return;
      }
      state.open.add(id);
      render();
      await loadEntries(id);
    }

    async function replay(id) {
      if (audioBusy()) {
        ctx.toast('正在收音，请先停止收音再切换场次');
        return;
      }
      const current = ctx.getState()?.session;
      if (current && current.id !== id && Number(current.qaCount) > 0) {
        const confirmed = ctx.bridge.confirm
          ? await ctx.bridge.confirm({
              title: '继续这场面试',
              message: `当前场次「${current.title || ''}」会被归档，之后的新问答会记到所选场次里。`,
              confirmText: '继续面试',
            })
          : true;
        if (!confirmed) return;
      }
      try {
        const res = await ctx.api.switchInterviewSession(id);
        if (!res?.ok) {
          ctx.toast(res?.error || '切换场次失败');
          return;
        }
        const shown = Number(res.displayCount ?? res.restoredCount ?? 0) || 0;
        ctx.toast(shown ? `已切回场次并恢复 ${shown} 轮问答，正在打开悬浮窗` : '已切回该场次，正在打开悬浮窗');
        await ctx.openOverlay();
        await ctx.api.minimizeWorkspace?.();
        await ctx.openOverlay();
      } catch (error) {
        ctx.toast(`切换场次失败：${error.message}`);
      }
    }

    async function renameSave(id) {
      const input = $('srRenameInput');
      const title = String(input?.value || '').trim();
      if (!title) {
        ctx.toast('场次名称不能为空');
        return;
      }
      try {
        const res = await ctx.api.renameInterviewSession({ id, title });
        if (!res?.ok) {
          ctx.toast(res?.error || '改名失败');
          return;
        }
        state.editing = '';
        await refresh();
        ctx.toast('已改名');
      } catch (error) {
        ctx.toast(`改名失败：${error.message}`);
      }
    }

    async function exportMarkdown(options, label) {
      try {
        const res = await ctx.api.exportHistoryMarkdown({ ...options, saveToFile: true });
        if (res?.cancelled) return;
        if (!res?.ok) {
          ctx.toast(res?.error || '没有可导出的记录');
          return;
        }
        ctx.toast(`已导出 ${res.count} 条记录（${label}）`);
      } catch (error) {
        ctx.toast(`导出失败：${error.message}`);
      }
    }

    async function deleteSession(id) {
      const groups = state.recordings.get(id) || [];
      let confirmed = true;
      let alsoDeleteRecordings = false;
      if (ctx.bridge.confirm) {
        if (groups.length) {
          const result = await ctx.bridge.confirm({
            title: '删除这个场次',
            message: '会删掉这个场次的全部问答记录。',
            confirmText: '删除',
            danger: true,
            checkboxLabel: `同时删除该场次的 ${groups.length} 组录音与转写文件`,
            checkboxChecked: false,
            returnDetails: true,
          });
          confirmed = Boolean(result?.confirmed);
          alsoDeleteRecordings = Boolean(result?.checked);
        } else {
          confirmed = await ctx.bridge.confirm({
            title: '删除这个场次',
            message: '会删掉这个场次的全部问答记录。',
            confirmText: '删除',
            danger: true,
          });
        }
      }
      if (!confirmed) return;
      try {
        await ctx.api.deleteHistorySession(id);
        let recDeleted = 0;
        if (alsoDeleteRecordings && groups.length) {
          for (const group of groups) {
            try {
              const res = await ctx.api.deleteRecording?.(group.base);
              if (res?.ok) recDeleted += 1;
            } catch {
              /* 单组删除失败不阻断其它组 */
            }
          }
        }
        state.open.delete(id);
        state.entries.delete(id);
        await refresh();
        ctx.toast(recDeleted ? `已删除该场次记录及 ${recDeleted} 组录音` : '已删除该场次记录');
      } catch (error) {
        ctx.toast(`删除失败：${error.message}`);
      }
    }

    async function transcribe(base, source, engineId) {
      setProgress('正在准备转写…', { active: true });
      try {
        const res = await ctx.api.transcribeRecording({ base, source, engineId: engineId || 'current' });
        if (res?.cancelled) {
          setProgress('已取消转写。', { active: false });
          return;
        }
        if (!res?.ok) {
          setProgress('', { active: false });
          ctx.toast(res?.error || '转写失败');
          return;
        }
        setProgress(`转写完成：${res.transcribed} 段 / ${res.chars} 字，跳过静音 ${res.skippedSilent} 段（${res.engineLabel}）`, { active: false });
        await loadRecordings();
        render();
      } catch (error) {
        setProgress('', { active: false });
        ctx.toast(`转写失败：${error.message}`);
      }
    }

    async function deleteRecording(base) {
      const confirmed = ctx.bridge.confirm
        ? await ctx.bridge.confirm({
            title: '删除这组录音',
            message: '会删掉这组录音的音频与已有转写文件。',
            confirmText: '删除',
            danger: true,
          })
        : true;
      if (!confirmed) return;
      try {
        const result = await ctx.api.deleteRecording(base);
        if (!result?.ok) throw new Error(result?.error || '删除失败');
        await loadRecordings();
        render();
        ctx.toast('已删除录音');
      } catch (error) {
        ctx.toast(`删除失败：${error.message}`);
      }
    }

    async function handleAction(act, id, button, item) {
      const entryId = button.closest('.sr-qa')?.dataset.entryId || '';
      if (act === 'section') return toggleSection(id, button.dataset.section);
      if (act === 'replay') return replay(id);
      if (act === 'practice') {
        if (audioBusy()) {
          ctx.toast('正在收音，请先停止收音再开始练习');
          return;
        }
        closePractice?.();
        closePractice = openPractice(container, ctx, state.sessions.find((session) => session.id === id), button);
        return;
      }
      if (act === 'rename') {
        state.editing = id;
        render();
        return undefined;
      }
      if (act === 'rename-save') return renameSave(id);
      if (act === 'rename-cancel') {
        state.editing = '';
        render();
        return undefined;
      }
      if (act === 'export') return exportMarkdown({ sessionId: id }, '该场次');
      if (act === 'export-entries') return exportMarkdown({ sessionId: id, qaOnly: true }, '本场问答题');
      if (act === 'delete') return deleteSession(id);
      if (act === 'transcribe') return transcribe(button.dataset.base, button.dataset.source, item.querySelector('.sr-engine')?.value);
      if (act === 'delete-recording') return deleteRecording(button.dataset.base);
      if (act === 'star') {
        try {
          await ctx.api.toggleHistoryStar(entryId);
          await loadEntries(id, { force: true });
        } catch (error) {
          ctx.toast(`收藏失败：${error.message}`);
        }
        return undefined;
      }
      if (act === 'add-to-bank') {
        const entries = state.entries.get(id) || [];
        const entry = entries.find((item) => String(item.id) === String(entryId));
        const question = String(entry?.question || entry?.questionPreview || '').trim();
        const answer = String(entry?.answer || '').trim();
        if (!question || !answer) {
          ctx.toast('这条记录没有可加入题库的问答');
          return undefined;
        }
        const positionId = item.querySelector('[data-role="bank-position"]')?.value || '';
        try {
          await ctx.api.addQaItem({ question, answer, positionId });
          ctx.toast(positionId ? '已加入高频题库（仅所选预设生效）' : '已加入高频题库（不绑定岗位）');
        } catch (error) {
          ctx.toast(`加入题库失败：${error.message}`);
        }
        return undefined;
      }
      if (act === 'add-missed-to-bank') {
        const entries = state.entries.get(id) || [];
        const missed = entries.filter(
          (entry) =>
            !entry.qaMatch &&
            String(entry.answer || '').trim() &&
            String(entry.question || entry.questionPreview || '').trim(),
        );
        if (!missed.length) {
          ctx.toast('这个场次没有未命中题库的问答');
          return undefined;
        }
        const positionId = item.querySelector('[data-role="bank-position"]')?.value || '';
        const confirmed = ctx.bridge.confirm
          ? await ctx.bridge.confirm({
              title: '未命中题全部入库',
              message: `会把 ${missed.length} 道未命中题库的问答加入高频题库${positionId ? '（仅所选预设生效）' : '（不绑定岗位）'}。相同题目会自动覆盖更新。`,
              confirmText: '全部入库',
            })
          : true;
        if (!confirmed) return undefined;
        const payload = missed.map((entry) => ({
          question: String(entry.question || entry.questionPreview || '').trim(),
          answer: String(entry.answer || '').trim(),
          positionId,
        }));
        try {
          const res = await ctx.api.addQaItems(payload);
          ctx.toast(`已入库 ${res?.total ?? payload.length} 题（新增 ${res?.added ?? 0}，更新 ${res?.updated ?? 0}）`);
        } catch (error) {
          ctx.toast(`批量入库失败：${error.message}`);
        }
        return undefined;
      }
      if (act === 'toggle-miss-only') {
        if (state.missOnly.has(id)) state.missOnly.delete(id);
        else state.missOnly.add(id);
        render();
        return undefined;
      }
      if (act === 'delete-entry') {
        try {
          await ctx.api.deleteHistory(entryId);
          await loadEntries(id, { force: true });
          await refresh();
          ctx.toast('已删除该条问答');
        } catch (error) {
          ctx.toast(`删除失败：${error.message}`);
        }
        return undefined;
      }
      return undefined;
    }

    list.addEventListener('click', (event) => {
      const item = event.target.closest('.sr-item');
      if (!item) return;
      const id = item.dataset.sessionId;
      const summary = event.target.closest('.sr-more-trigger');
      if (summary) {
        event.stopPropagation();
        const currentMore = summary.closest('.sr-more');
        for (const other of list.querySelectorAll('.sr-more[open]')) {
          if (other !== currentMore) other.open = false;
        }
        return;
      }
      const button = event.target.closest('[data-act]');
      if (button) {
        event.stopPropagation();
        const openMore = button.closest('.sr-more');
        if (openMore) openMore.open = false;
        void handleAction(button.dataset.act, id, button, item);
        return;
      }
      if (event.target.closest('.sr-more')) {
        event.stopPropagation();
        return;
      }
      if (event.target.closest('.sr-head')) void toggle(id);
    });
    const closeMenusOnOutsideClick = (event) => {
      if (event.target.closest?.('.sr-more')) return;
      for (const openMore of list.querySelectorAll('.sr-more[open]')) openMore.open = false;
    };
    document.addEventListener('click', closeMenusOnOutsideClick);
    offs.push(() => document.removeEventListener('click', closeMenusOnOutsideClick));
    list.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      if (event.target.closest('button, input, select')) return;
      const sectionHead = event.target.closest('.sr-section-head');
      if (sectionHead) {
        event.preventDefault();
        const item = sectionHead.closest('.sr-item');
        toggleSection(item.dataset.sessionId, sectionHead.dataset.section);
        return;
      }
      const head = event.target.closest('.sr-head');
      if (!head) return;
      event.preventDefault();
      void toggle(head.closest('.sr-item').dataset.sessionId);
    });

    let searchTimer = 0;
    $('srSearch').addEventListener('input', (event) => {
      state.query = String(event.target.value || '');
      window.clearTimeout(searchTimer);
      searchTimer = window.setTimeout(() => {
        void applyQuery().then(render);
      }, 260);
    });
    $('srExportAll').addEventListener('click', () => void exportMarkdown({}, '全部场次'));
    $('srClearAll').addEventListener('click', async () => {
      const confirmed = ctx.bridge.confirm
        ? await ctx.bridge.confirm({
            title: '清空历史',
            message: '会删掉全部场次的问答记录（录音文件不受影响）。',
            confirmText: '清空',
            danger: true,
          })
        : true;
      if (!confirmed) return;
      try {
        await ctx.api.clearHistory();
        state.open.clear();
        await refresh({ keepEntries: false });
        ctx.toast('已清空历史记录');
      } catch (error) {
        ctx.toast(`清空失败：${error.message}`);
      }
    });

    let audioWasActive = ctx.getState()?.audio?.active;
    offs.push(ctx.onState(() => {
      const audioActive = ctx.getState()?.audio?.active;
      if (audioWasActive && !audioActive) void refresh();
      audioWasActive = audioActive;
      const id = currentSessionId();
      if (id !== lastCurrentId) {
        lastCurrentId = id;
        render();
      }
    }));
    offs.push(ctx.api.onHistoryAdded?.(() => void refresh()) || (() => {}));
    cancelTranscribeBtn.addEventListener('click', async () => {
      cancelTranscribeBtn.disabled = true;
      try {
        await ctx.api.cancelRecordingTranscribe?.();
        setProgress('正在取消转写…', { active: false });
        ctx.toast('已请求取消转写');
      } catch (error) {
        cancelTranscribeBtn.disabled = false;
        ctx.toast(`取消失败：${error.message}`);
      }
    });
    offs.push(
      ctx.api.onRecordingProgress?.((payload = {}) => {
        setProgress(`正在转写（${payload.engineLabel || ''}）：${payload.done || 0}/${payload.total || 0} 段`, { active: true });
      }) || (() => {}),
    );
    offs.push(
      ctx.api.onRecordingDone?.(() => {
        void loadRecordings().then(render);
      }) || (() => {}),
    );
    offs.push(
      ctx.api.onRecordingError?.((payload = {}) => {
        setProgress(`转写失败：${payload.error || payload.message || '未知错误'}`, { active: false });
      }) || (() => {}),
    );

    const materialsButton = $('srPracticeMaterials');
    materialsButton.addEventListener('click', () => {
      if (audioBusy()) {
        ctx.toast('正在收音，请先停止收音再开始练习');
        return;
      }
      closePractice?.();
      closePractice = openPractice(container, ctx, null, materialsButton);
    });
    void refresh();

    return () => {
      closePractice?.();
      window.clearTimeout(searchTimer);
      for (const off of offs) {
        if (typeof off === 'function') off();
      }
    };
  },
};
