// 自绘下拉：Base URL 候选与「获取可用模型」的结果共用。
// 原生 <datalist> 的弹层由浏览器控制（显示几行、能不能滚、样式都改不了），所以这里自己画：
// 名称在左、地址灰色小字在右，云端 / 本机分组，最多 maxRows 行、超出可滚动。

const ROW_HEIGHT = 30;
let popupSeq = 0;

function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

/** 地址的灰色小字：去掉协议，过长时只保留域名和最后一段路径 */
export function shortUrl(raw) {
  const value = String(raw || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .replace(/\/+$/, '');
  if (value.length <= 30) return value;
  const parts = value.split('/');
  const host = parts.shift() || value;
  const tail = parts.length ? parts[parts.length - 1] : '';
  return tail ? `${host}/…/${tail}` : host;
}

function highlight(text, query) {
  const raw = String(text || '');
  if (!query) return escapeHtml(raw);
  const at = raw.toLowerCase().indexOf(query);
  if (at < 0) return escapeHtml(raw);
  return (
    escapeHtml(raw.slice(0, at)) +
    `<mark>${escapeHtml(raw.slice(at, at + query.length))}</mark>` +
    escapeHtml(raw.slice(at + query.length))
  );
}

/**
 * @param {HTMLInputElement} input
 * @param {{
 *   getOptions: () => Array<{ value: string, title?: string, hint?: string, group?: string, keywords?: string, badge?: string }>,
 *   emptyText?: string,
 *   maxRows?: number,
 * }} options
 */
export function createCombobox(input, { getOptions, emptyText = '没有匹配项，可以直接输入', maxRows = 8 } = {}) {
  if (!input) return null;
  const popupId = `cb-popup-${++popupSeq}`;
  input.setAttribute('role', 'combobox');
  input.setAttribute('aria-expanded', 'false');
  input.setAttribute('aria-autocomplete', 'list');
  input.setAttribute('aria-controls', popupId);
  input.setAttribute('autocomplete', 'off');

  let popup = null;
  let rows = [];
  let activeIndex = -1;
  let open = false;
  let filtering = false;
  let suppress = false;

  const allOptions = () => {
    const list = typeof getOptions === 'function' ? getOptions() : [];
    return Array.isArray(list) ? list.filter((item) => item && item.value) : [];
  };

  const optionIndexes = () =>
    rows.map((row, index) => (row.type === 'option' ? index : -1)).filter((index) => index >= 0);

  // 聚焦 / 点击时展示全部（方便重新选择），只有输入时才按关键字过滤
  function buildRows() {
    const query = filtering ? input.value.trim().toLowerCase() : '';
    const all = allOptions();
    const exact = all.some((item) => String(item.value).toLowerCase() === query);
    const list =
      !query || exact
        ? all
        : all.filter((item) =>
            `${item.title || ''} ${item.keywords || ''} ${item.value}`.toLowerCase().includes(query),
          );
    const next = [];
    let lastGroup = null;
    for (const item of list) {
      const group = item.group || '';
      if (group && group !== lastGroup) {
        next.push({ type: 'group', label: group });
        lastGroup = group;
      }
      next.push({ type: 'option', item });
    }
    return { rows: next, query };
  }

  function render() {
    if (!popup) return;
    const built = buildRows();
    rows = built.rows;
    const indexes = optionIndexes();
    if (!indexes.includes(activeIndex)) activeIndex = indexes.length ? indexes[0] : -1;
    if (!rows.length) {
      popup.innerHTML = `<div class="cb-empty">${escapeHtml(emptyText)}</div>`;
      return;
    }
    popup.innerHTML = rows
      .map((row, index) => {
        if (row.type === 'group') {
          return `<div class="cb-group">${escapeHtml(row.label)}</div>`;
        }
        const item = row.item;
        const active = index === activeIndex;
        const hint = item.hint ? `<span class="cb-hint">${escapeHtml(item.hint)}</span>` : '';
        const badge = item.badge
          ? `<span class="cb-badge ${item.badge === '实验性' ? 'warn' : 'good'}">${escapeHtml(item.badge)}</span>`
          : '';
        return (
          `<div class="cb-item${active ? ' active' : ''}" role="option" aria-selected="${active}"` +
          ` data-index="${index}" data-value="${escapeHtml(item.value)}">` +
          `<span class="cb-main"><span class="cb-title">${highlight(item.title || item.value, built.query)}</span>${badge}</span>${hint}</div>`
        );
      })
      .join('');
  }

  function position() {
    if (!popup) return;
    if (!input.isConnected) {
      closePopup();
      return;
    }
    const rect = input.getBoundingClientRect();
    const width = Math.max(Math.round(rect.width), 280);
    const limit = maxRows * ROW_HEIGHT + 12;
    const below = Math.max(0, window.innerHeight - rect.bottom - 12);
    const above = Math.max(0, rect.top - 12);
    const flip = below < Math.min(limit, 220) && above > below;
    popup.style.width = `${width}px`;
    popup.style.maxHeight = `${Math.max(96, Math.min(limit, flip ? above : below))}px`;
    const height = popup.offsetHeight;
    popup.style.left = `${Math.min(
      Math.max(8, Math.round(rect.left)),
      Math.max(8, window.innerWidth - width - 8),
    )}px`;
    popup.style.top = flip
      ? `${Math.max(8, Math.round(rect.top - 4 - height))}px`
      : `${Math.round(rect.bottom + 4)}px`;
  }

  function openPopup() {
    if (open || suppress) return;
    if (!allOptions().length) return;
    open = true;
    filtering = false;
    activeIndex = -1;
    popup = document.createElement('div');
    popup.className = 'cb-popup';
    popup.id = popupId;
    popup.setAttribute('role', 'listbox');
    // 不让弹层抢走输入框的焦点，否则 blur 会先把列表关掉
    popup.addEventListener('mousedown', (event) => event.preventDefault());
    popup.addEventListener('click', onPopupClick);
    popup.addEventListener('mousemove', onPopupMove);
    document.body.appendChild(popup);
    input.setAttribute('aria-expanded', 'true');
    render();
    position();
    document.addEventListener('mousedown', onDocumentMouseDown, true);
    window.addEventListener('scroll', position, true);
    window.addEventListener('resize', position);
  }

  function closePopup() {
    if (!open) return;
    open = false;
    document.removeEventListener('mousedown', onDocumentMouseDown, true);
    window.removeEventListener('scroll', position, true);
    window.removeEventListener('resize', position);
    popup?.remove();
    popup = null;
    rows = [];
    activeIndex = -1;
    input.setAttribute('aria-expanded', 'false');
  }

  function select(value) {
    suppress = true;
    try {
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      closePopup();
    } finally {
      suppress = false;
    }
  }

  function scrollActiveIntoView() {
    const el = popup?.querySelector(`.cb-item[data-index="${activeIndex}"]`);
    el?.scrollIntoView({ block: 'nearest' });
  }

  function onKeyDown(event) {
    if (!open) {
      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && allOptions().length) {
        event.preventDefault();
        openPopup();
      }
      return;
    }
    const indexes = optionIndexes();
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      if (!indexes.length) return;
      const pos = indexes.indexOf(activeIndex);
      const next =
        event.key === 'ArrowDown'
          ? Math.min(indexes.length - 1, pos + 1)
          : Math.max(0, pos - 1);
      activeIndex = indexes[next < 0 ? 0 : next];
      render();
      scrollActiveIntoView();
      return;
    }
    if (event.key === 'Enter') {
      const row = rows[activeIndex];
      if (row?.type === 'option') {
        event.preventDefault();
        select(row.item.value);
      } else {
        closePopup();
      }
      return;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closePopup();
      return;
    }
    if (event.key === 'Tab') closePopup();
  }

  function onPopupClick(event) {
    const row = event.target.closest?.('.cb-item');
    if (!row) return;
    const entry = rows[Number(row.dataset.index)];
    if (entry?.type === 'option') select(entry.item.value);
  }

  function onPopupMove(event) {
    const row = event.target.closest?.('.cb-item');
    if (!row) return;
    const index = Number(row.dataset.index);
    if (index === activeIndex) return;
    activeIndex = index;
    for (const el of popup.querySelectorAll('.cb-item')) {
      const active = Number(el.dataset.index) === index;
      el.classList.toggle('active', active);
      el.setAttribute('aria-selected', String(active));
    }
  }

  function onDocumentMouseDown(event) {
    if (event.target === input || popup?.contains(event.target)) return;
    closePopup();
  }

  input.addEventListener('focus', () => {
    if (!open) openPopup();
  });
  input.addEventListener('click', () => {
    if (!open) {
      openPopup();
      return;
    }
    filtering = false;
    render();
    position();
  });
  input.addEventListener('input', () => {
    if (suppress) return;
    filtering = true;
    activeIndex = -1;
    if (!open) openPopup();
    else {
      render();
      position();
    }
  });
  input.addEventListener('blur', () => {
    const token = popup;
    setTimeout(() => {
      if (popup === token) closePopup();
    }, 150);
  });
  input.addEventListener('keydown', onKeyDown);

  return closePopup;
}
