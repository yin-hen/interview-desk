// 题库：把「高频题库管理」与「离线简历 / 面经文档」做成两行可折叠区块。
// 行右侧是启用开关（单项即时保存）与「设置」（行内展开策略面板）；导入 / 添加等逻辑仍在 app.js（ctx.bridge.mountKnowledge）。
import { resolveKnowledgeToggles } from '../../shared/knowledge-toggles.mjs';
import { applyDismissible } from './dismissible.js';

const OPEN_KEY = 'bank.open.v1';

const ROWS = {
  qa: {
    body: 'bankBodyQa',
    panel: 'bankSettingsQa',
    summary: 'bankSummaryQa',
    offNote: 'bankOffNoteQa',
    toggle: 'bankQaEnabled',
    key: 'qaEnabled',
    label: '题库',
  },
  rag: {
    body: 'bankBodyRag',
    panel: 'bankSettingsRag',
    summary: 'bankSummaryRag',
    offNote: 'bankOffNoteRag',
    toggle: 'bankRagEnabled',
    key: 'ragEnabled',
    label: '离线文档',
  },
};

function readOpenState() {
  try {
    const raw = JSON.parse(localStorage.getItem(OPEN_KEY) || '{}');
    return { qa: raw.qa !== false, rag: raw.rag === true };
  } catch {
    return { qa: true, rag: false };
  }
}

function writeOpenState(state) {
  try {
    localStorage.setItem(OPEN_KEY, JSON.stringify(state));
  } catch {
    /* 无痕模式下忽略 */
  }
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.min(max, Math.max(min, Math.round(number)));
}

export default {
  id: 'bank',
  title: '题库',
  styles: ['views/bank.css'],

  mount(container, ctx) {
    container.innerHTML = `
      <p class="bank-intro" data-note-id="bank-intro">高频题库与离线文档（简历 / 面经 / JD）都在这一页导入与管理：点行展开内容，行右侧的开关控制面试时是否启用，「设置」调整该行的策略。面试时按主页「画像预设」对应的岗位召回；向量服务连接在「模型配置 → 向量连接」。</p>
      <div class="bank-host" id="bankHost"></div>`;
    const host = container.querySelector('#bankHost');
    const restore = ctx.bridge.mountKnowledge?.(host);
    const abort = new AbortController();
    const { signal } = abort;
    const open = readOpenState();
    let snapshot = null;

    const el = (id) => document.getElementById(id);
    const configOf = (detail) => detail?.knowledge ? detail : ctx.getState()?.config || {};

    function applyRow(rowId) {
      const body = el(ROWS[rowId].body);
      const head = container.querySelector(`[data-bank-row-toggle="${rowId}"]`);
      if (!body || !head) return;
      const expanded = Boolean(open[rowId]);
      body.hidden = !expanded;
      head.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    }

    function applyPanel(rowId, show) {
      const panel = el(ROWS[rowId].panel);
      const button = container.querySelector(`[data-bank-settings="${rowId}"]`);
      if (!panel || !button) return;
      panel.hidden = !show;
      button.setAttribute('aria-expanded', show ? 'true' : 'false');
    }

    function applyEnabled(rowId, enabled) {
      const input = el(ROWS[rowId].toggle);
      if (!input) return;
      if (input.checked !== enabled) input.checked = enabled;
      input.closest('fieldset')?.classList.toggle('is-off', !enabled);
      const note = el(ROWS[rowId].offNote);
      if (note) note.hidden = enabled;
    }

    function renderSummary(rowId, cfg) {
      const target = el(ROWS[rowId].summary);
      if (!target) return;
      const kb = cfg?.knowledge || {};
      const stats = snapshot?.stats || {};
      if (rowId === 'qa') {
        const direct = kb.qaDirectHit !== false;
        const similarity = Number(kb.qaMinSimilarity ?? 0.72);
        target.textContent = `${stats.qaCount ?? 0} 题 · 直出${direct ? '开' : '关'} · 阈值 ${similarity.toFixed(2)}`;
        const hint = el('bankQaSettingsHint');
        if (hint) {
          hint.textContent = `当前题库 ${stats.qaCount ?? 0} 题；未绑定岗位的题目在所有预设下都能命中。`;
        }
        return;
      }
      const mode = kb.ragMode === 'lexical' ? '仅词法' : '混合检索';
      target.textContent = `${stats.docCount ?? 0} 篇 / ${stats.chunkCount ?? 0} 块 · ${mode} · Top-K ${kb.ragTopK ?? 3}`;
    }

    function refreshFromConfig(detail) {
      const cfg = configOf(detail);
      const toggles = resolveKnowledgeToggles(cfg?.knowledge || {});
      applyEnabled('qa', toggles.qaEnabled);
      applyEnabled('rag', toggles.ragEnabled);
      renderSummary('qa', cfg);
      renderSummary('rag', cfg);
    }

    function toggleRow(rowId) {
      open[rowId] = !open[rowId];
      writeOpenState(open);
      applyRow(rowId);
    }

    for (const rowId of Object.keys(ROWS)) {
      applyRow(rowId);
      applyPanel(rowId, false);

      const head = container.querySelector(`[data-bank-row-toggle="${rowId}"]`);
      head?.addEventListener(
        'click',
        (event) => {
          if (event.target.closest('.bank-row-tools')) return;
          toggleRow(rowId);
        },
        { signal },
      );
      head?.addEventListener(
        'keydown',
        (event) => {
          if (event.target.closest('.bank-row-tools')) return;
          if (event.key !== 'Enter' && event.key !== ' ') return;
          event.preventDefault();
          toggleRow(rowId);
        },
        { signal },
      );

      container.querySelector(`[data-bank-settings="${rowId}"]`)?.addEventListener(
        'click',
        (event) => {
          event.stopPropagation();
          const panel = el(ROWS[rowId].panel);
          const show = Boolean(panel?.hidden);
          if (show && !open[rowId]) {
            open[rowId] = true;
            writeOpenState(open);
            applyRow(rowId);
          }
          applyPanel(rowId, show);
        },
        { signal },
      );
      container
        .querySelector(`[data-bank-settings-close="${rowId}"]`)
        ?.addEventListener('click', () => applyPanel(rowId, false), { signal });

      const toggle = el(ROWS[rowId].toggle);
      toggle?.addEventListener(
        'change',
        async () => {
          const enabled = toggle.checked;
          applyEnabled(rowId, enabled);
          const res = await ctx.bridge.saveKnowledge?.({ [ROWS[rowId].key]: enabled });
          if (res?.ok === false) {
            applyEnabled(rowId, !enabled);
            ctx.toast(`保存失败：${res.error || '未知错误'}`);
            return;
          }
          ctx.toast(enabled ? `已启用${ROWS[rowId].label}` : `已停用${ROWS[rowId].label}（数据保留）`);
        },
        { signal },
      );
    }

    // 设置面板里的每一项都即时保存（只写这一个键），不经过设置页的整页保存
    const panelFields = [
      ['knowledgeQaDirect', () => ({ qaDirectHit: el('knowledgeQaDirect').checked })],
      [
        'knowledgeQaSimilarity',
        () => {
          const value = Number(el('knowledgeQaSimilarity').value);
          const similarity = Number.isFinite(value) ? Math.min(1, Math.max(0.4, value)) : 0.72;
          return { qaMinSimilarity: similarity };
        },
      ],
      [
        'knowledgeRagMode',
        () => ({ ragMode: el('knowledgeRagMode').value === 'lexical' ? 'lexical' : 'hybrid' }),
      ],
      [
        'knowledgeRagTopK',
        () => ({ ragTopK: clampNumber(el('knowledgeRagTopK').value, 1, 8, 3) }),
      ],
      [
        'knowledgeRagMaxChars',
        () => ({ ragMaxChars: clampNumber(el('knowledgeRagMaxChars').value, 300, 4000, 1400) }),
      ],
      [
        'knowledgeEmbeddingTimeoutMs',
        () => ({
          embeddingTimeoutMs: clampNumber(el('knowledgeEmbeddingTimeoutMs').value, 150, 10000, 800),
        }),
      ],
    ];
    for (const [id, buildPatch] of panelFields) {
      const input = el(id);
      input?.addEventListener(
        'change',
        async () => {
          const res = await ctx.bridge.saveKnowledge?.(buildPatch());
          if (res?.ok === false) {
            ctx.toast(`保存失败：${res.error || '未知错误'}`);
            return;
          }
          ctx.toast('已保存');
        },
        { signal },
      );
    }

    document.addEventListener(
      'bank:knowledge',
      (event) => {
        snapshot = event.detail || snapshot;
        refreshFromConfig();
      },
      { signal },
    );
    document.addEventListener('bank:config', (event) => refreshFromConfig(event.detail), {
      signal,
    });

    refreshFromConfig();
    applyDismissible(container, { signal });

    return () => {
      abort.abort();
      if (typeof restore === 'function') restore();
    };
  },
};
