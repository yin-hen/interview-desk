// 说明默认展开，关闭状态保存在 localStorage，可以通过页头或定位链接重新打开。
// 用法：给需要可关闭的说明元素加 data-note-id="唯一 id"，挂载后调用 applyDismissible(container)。
const STORAGE_KEY = 'interview-assistant.notes.dismissed';

function readDismissed() {
  try {
    return JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}') || {};
  } catch {
    return {};
  }
}

function writeDismissed(map) {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(map));
  } catch {
    /* 无痕模式下忽略 */
  }
}

function showNotes(boxes) {
  const dismissed = readDismissed();
  for (const box of boxes) {
    box.hidden = false;
    delete dismissed[box.dataset.noteId];
    box.dispatchEvent(new Event('notes:change', { bubbles: true }));
  }
  writeDismissed(dismissed);
}

export function dismissedNotes(root) {
  return Array.from(root.querySelectorAll('[data-note-id][hidden]'));
}

export function reopenNotes(root) {
  const boxes = dismissedNotes(root);
  if (!boxes.length) return;
  showNotes(boxes);
  return boxes.find((box) => box.getClientRects().length > 0) || boxes[0];
}

export function applyDismissible(root) {
  if (!root) return 0;
  const dismissed = readDismissed();
  const boxes = Array.from(root.querySelectorAll('[data-note-id]'));
  for (const box of boxes) {
    const id = box.dataset.noteId;
    if (!id) continue;
    box.hidden = Boolean(dismissed[id]);
    if (box.querySelector('.note-close')) continue;
    box.classList.add('note-box');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'note-close';
    button.setAttribute('aria-label', '关闭这条说明');
    button.title = '关闭这条说明';
    button.textContent = '×';
    button.addEventListener('click', () => {
      const next = readDismissed();
      next[id] = true;
      writeDismissed(next);
      box.hidden = true;
      box.dispatchEvent(new Event('notes:change', { bubbles: true }));
    });
    box.appendChild(button);
  }
  root.dispatchEvent(new Event('notes:change', { bubbles: true }));
  return boxes.length;
}

// 从「面试前检查」跳转过来时：把目标说明框滚到视野中间并高亮一下
export function flashNote(root, noteId) {
  if (!root || !noteId) return false;
  const box = root.querySelector(`[data-note-id="${CSS.escape(noteId)}"]`);
  if (!box) return false;
  if (box.hidden) showNotes([box]);
  if (!box.getClientRects().length) {
    const tab = box.closest('[data-settings-tab]')?.dataset.settingsTab;
    const panel = box.closest('.bank-row-body');
    if (tab) root.querySelector(`[data-tab-target="${CSS.escape(tab)}"]`)?.click();
    if (panel?.hidden) root.querySelector(`[aria-controls="${CSS.escape(panel.id)}"]`)?.click();
  }
  box.scrollIntoView({ block: 'center', behavior: 'smooth' });
  box.classList.remove('note-flash');
  void box.offsetWidth; // 重新触发一次动画
  box.classList.add('note-flash');
  setTimeout(() => box.classList.remove('note-flash'), 2600);
  return true;
}
