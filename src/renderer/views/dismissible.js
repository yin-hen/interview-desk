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

// 先把「已关闭」记录写回 localStorage，再逐个派发 notes:change：
// 页头的「ⓘ 说明」按钮是按 localStorage 判断有没有被关掉的说明，
// 如果先派发事件再写，监听方读到的还是旧状态，按钮会一直亮着。
function showNotes(boxes) {
  const dismissed = readDismissed();
  for (const box of boxes) {
    box.hidden = false;
    delete dismissed[box.dataset.noteId];
  }
  writeDismissed(dismissed);
  for (const box of boxes) {
    box.dispatchEvent(new Event('notes:change', { bubbles: true }));
  }
}

// 「已关闭」只看 localStorage 里的记录：说明框也可能因为别的状态被隐藏（例如内容为空），
// 那不算用户关掉的，不该出现在页头的「ⓘ 说明」里，也不该被 reopenNotes 重新打开。
export function dismissedNotes(root) {
  const dismissed = readDismissed();
  return Array.from(root.querySelectorAll('[data-note-id]')).filter((box) => Boolean(dismissed[box.dataset.noteId]));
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
    if (dismissed[id]) box.hidden = true;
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
