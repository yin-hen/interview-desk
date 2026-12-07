// 工作台外壳：左侧导航 + 右侧内容。
//
// ── 页面契约（src/renderer/views/<id>.js）────────────────────────────────────
//   export default {
//     id: 'home',                    // 可选，默认用导航配置里的 id
//     title: '主页',                 // 可选，默认用导航配置里的标题
//     styles: ['views/home.css'],    // 可选，相对 renderer 根目录；挂载时按需注入 <link>
//     async mount(container, ctx) {  // 必填；返回清理函数 / { destroy } / 异步函数均可
//       ...
//       return () => { /* 离开页面时还原 */ };
//     },
//   };
//
// ── ctx（页面只能依赖这个，不要直接 import app.js）───────────────────────────
//   ctx.api                  window.api：与悬浮窗同一套 IPC
//   ctx.bridge               app.js 提供的桥接（复用浮窗已有的 DOM / 逻辑）
//   ctx.getState()           最近一次 app:state
//   ctx.onState(handler)     订阅状态并立即回放一次；返回取消函数
//   ctx.navigate(id)         切换页面
//   ctx.toast(message)       全局提示
//   ctx.openOverlay()        显示并聚焦悬浮窗
//   ctx.closeWorkspace()     关闭工作台
//   ctx.escapeHtml(value)    HTML 转义
//   ctx.navItems             导航配置（只读）
import { NAV_ITEMS } from './nav.js';
import { dismissedNotes, flashNote, reopenNotes } from '../views/dismissible.js';

const LAST_VIEW_KEY = 'interview-assistant.workspace.view';
const SHELL_STYLE = 'workspace/shell.css';

const HTML_ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => HTML_ESCAPES[ch]);
}

const loadedStyles = new Set();

function ensureStyle(path) {
  const href = new URL(path, document.baseURI).href;
  if (loadedStyles.has(href)) return;
  loadedStyles.add(href);
  const link = document.createElement('link');
  link.rel = 'stylesheet';
  link.href = href;
  link.dataset.wsStyle = '1';
  document.head.appendChild(link);
}

function errorPanel(title, error) {
  const box = document.createElement('div');
  box.className = 'ws-error';
  box.innerHTML =
    `<h2>${escapeHtml(title)}</h2>` +
    `<p>${escapeHtml(error?.message || String(error))}</p>` +
    '<p class="ws-error-hint">详情见开发者工具控制台（Ctrl+Shift+I）。</p>';
  return box;
}

export async function mountWorkspace({ bridge = {}, initialView = '' } = {}) {
  document.body.classList.add('ws-mode');
  ensureStyle(SHELL_STYLE);

  const root = document.createElement('div');
  root.className = 'ws-root';
  root.innerHTML = `
    <aside class="ws-side">
      <div class="ws-brand">
        <span class="ws-brand-dot" aria-hidden="true"></span>
        <span class="ws-brand-name">面试助手</span>
        <span class="ws-brand-tag">工作台</span>
      </div>
      <nav class="ws-nav" role="tablist" aria-label="工作台导航">
        ${NAV_ITEMS.map(
          (item, index) => `
          <button class="ws-nav-item" type="button" role="tab" aria-selected="false"
                  data-ws-view="${escapeHtml(item.id)}" title="${escapeHtml(item.desc || '')}">
            <svg class="ws-nav-icon" viewBox="0 0 24 24" aria-hidden="true">${item.icon || ''}</svg>
            <span class="ws-nav-label">${escapeHtml(item.title)}</span>
            <kbd class="ws-nav-key">Alt+${index + 1}</kbd>
          </button>`,
        ).join('')}
      </nav>
      <div class="ws-side-foot">
        <button class="ws-btn" type="button" data-ws-action="overlay">显示悬浮窗</button>
        <button class="ws-btn" type="button" data-ws-action="close">关闭工作台</button>
      </div>
    </aside>
    <main class="ws-main">
      <header class="ws-head">
        <div class="ws-title-row">
          <h1 class="ws-title" id="wsTitle" tabindex="-1"></h1>
          <button class="link ws-notes-button" id="wsReopenNotes" type="button" aria-controls="wsHost" hidden>ⓘ 说明</button>
        </div>
        <p class="ws-desc" id="wsDesc"></p>
      </header>
      <div class="ws-alert-slot" id="wsAlertSlot"></div>
      <div class="ws-host" id="wsHost" role="tabpanel"></div>
      <div class="ws-toast-slot" id="wsToastSlot"></div>
    </main>`;
  document.body.appendChild(root);

  const navEl = root.querySelector('.ws-nav');
  const host = root.querySelector('#wsHost');
  const titleEl = root.querySelector('#wsTitle');
  const descEl = root.querySelector('#wsDesc');
  const notesButton = root.querySelector('#wsReopenNotes');
  const syncNotesButton = () => { notesButton.hidden = dismissedNotes(host).length === 0; };
  host.addEventListener('notes:change', (event) => {
    syncNotesButton();
    if (event.target.matches('[data-note-id][hidden]')) notesButton.focus({ preventScroll: true });
  });
  notesButton.addEventListener('click', () => {
    const note = reopenNotes(host);
    if (!note) return;
    flashNote(host, note.dataset.noteId);
    note.querySelector('.note-close')?.focus({ preventScroll: true });
  });

  bridge.adoptGlobals?.({
    alertSlot: root.querySelector('#wsAlertSlot'),
    toastSlot: root.querySelector('#wsToastSlot'),
  });

  let latestState = null;
  const stateListeners = new Set();
  try {
    latestState = await window.api.getState();
  } catch (error) {
    console.error('[workspace] getState failed', error);
  }
  window.api.onState?.((next) => {
    latestState = next;
    for (const listener of [...stateListeners]) {
      try {
        listener(next);
      } catch (error) {
        console.error('[workspace] state listener failed', error);
      }
    }
  });

  const ctx = {
    api: window.api,
    bridge,
    navItems: NAV_ITEMS,
    getState: () => latestState,
    onState(handler) {
      stateListeners.add(handler);
      if (latestState) handler(latestState);
      return () => stateListeners.delete(handler);
    },
    navigate: (id, options) => navigate(id, options),
    toast: (message) => bridge.toast?.(message),
    openOverlay: () => window.api.focusOverlay?.(),
    closeWorkspace: () => window.api.closeWorkspace?.(),
    escapeHtml,
  };

  let current = null;
  let queue = Promise.resolve();

  function updateNav(activeId) {
    for (const button of navEl.querySelectorAll('.ws-nav-item')) {
      const active = button.dataset.wsView === activeId;
      button.classList.toggle('active', active);
      button.setAttribute('aria-selected', active ? 'true' : 'false');
    }
    const item = NAV_ITEMS.find((entry) => entry.id === activeId);
    titleEl.textContent = item?.title || '';
    descEl.textContent = item?.desc || '';
    document.title = item ? `${item.title} · 面试助手工作台` : '面试助手工作台';
  }

  async function teardown() {
    if (!current) return;
    const { cleanup, id } = current;
    current = null;
    if (typeof cleanup === 'function') {
      try {
        await cleanup();
      } catch (error) {
        console.error(`[workspace] cleanup failed: ${id}`, error);
      }
    }
  }

  async function switchView(id, options = {}) {
    const item = NAV_ITEMS.find((entry) => entry.id === id) || NAV_ITEMS[0];
    if (current?.id === item.id) {
      applyFocus(host, options);
      return;
    }
    await teardown();
    host.replaceChildren();
    syncNotesButton();
    updateNav(item.id);

    let view;
    try {
      const module = await item.load();
      view = module.default || module;
    } catch (error) {
      host.appendChild(errorPanel(`页面「${item.title}」加载失败`, error));
      console.error('[workspace] view load failed', item.id, error);
      return;
    }

    for (const style of view.styles || []) ensureStyle(style);
    const container = document.createElement('div');
    container.className = `ws-view ws-view-${item.id}`;
    host.appendChild(container);
    current = { id: item.id, cleanup: null };
    try {
      const cleanup = await view.mount(container, ctx);
      current.cleanup = typeof cleanup === 'function' ? cleanup : cleanup?.destroy || null;
    } catch (error) {
      current.cleanup = null;
      container.replaceChildren(errorPanel(`页面「${item.title}」渲染失败`, error));
      console.error('[workspace] view mount failed', item.id, error);
    }
    syncNotesButton();
    applyFocus(container, options);
    try {
      localStorage.setItem(LAST_VIEW_KEY, item.id);
    } catch {
      /* 隐私模式下可能不可写，忽略 */
    }
  }

  // 从主页「面试前检查」跳转时：点开设置页对应页签，并定位到那一页的「本页要点」
  function applyFocus(container, options = {}) {
    const tab = String(options?.tab || '');
    const note = String(options?.note || '');
    const focus = String(options?.focus || '');
    if (focus) {
      const target = container.querySelector(`#${CSS.escape(focus)}`);
      target?.dispatchEvent(new Event('workspace:reveal'));
      target?.focus();
    }
    if (!tab && !note) return;
    const run = () => {
      if (!container.isConnected) return;
      if (tab) {
        const button = container.querySelector(`.settings-tab[data-tab-target="${tab}"]`);
        if (button && !button.classList.contains('active')) button.click();
      }
      if (note) flashNote(container, note);
    };
    run();
    // 设置页挂载后会异步补渲染（openSettings 里的 populate / load*），再确认一次
    setTimeout(run, 240);
  }

  function navigate(id, options = {}) {
    queue = queue
      .then(() => switchView(id, options))
      .catch((error) => console.error('[workspace] navigate failed', error));
    return queue;
  }

  navEl.addEventListener('click', (event) => {
    const button = event.target.closest('.ws-nav-item');
    if (button?.dataset.wsView) void navigate(button.dataset.wsView);
  });
  root.querySelector('.ws-side-foot').addEventListener('click', (event) => {
    const action = event.target.closest('[data-ws-action]')?.dataset.wsAction;
    if (action === 'overlay') ctx.openOverlay();
    if (action === 'close') ctx.closeWorkspace();
  });
  document.addEventListener('keydown', (event) => {
    if (!event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const index = Number(event.key) - 1;
    if (!Number.isInteger(index) || index < 0 || index >= NAV_ITEMS.length) return;
    event.preventDefault();
    void navigate(NAV_ITEMS[index].id);
  });
  window.api.onWorkspaceNavigate?.((payload) => {
    if (payload?.view) void navigate(payload.view);
  });
  // 设置 / 历史在工作台里是页面：Esc 交给外壳，离开页面回到主页
  bridge.setEscapeHandler?.(() => {
    void navigate(NAV_ITEMS[0].id);
  });

  let startView = initialView;
  if (!startView) {
    try {
      startView = localStorage.getItem(LAST_VIEW_KEY) || '';
    } catch {
      startView = '';
    }
  }
  if (!NAV_ITEMS.some((item) => item.id === startView)) startView = NAV_ITEMS[0].id;
  await navigate(startView);

  // 方便在控制台里单独调试某个页面：__ID_WORKSPACE__.navigate('bank')
  window.__ID_WORKSPACE__ = { navigate, ctx };
  return { navigate, ctx };
}
