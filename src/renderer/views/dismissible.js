// 常驻说明框的关闭按钮：点 × 后隐藏，并把「已关闭」记在 localStorage 里，下次不再显示。
// 用法：给需要可关闭的说明元素加 data-note-id="唯一 id"，挂载后调用 applyDismissible(container, { signal })。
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

export function applyDismissible(root, { signal } = {}) {
  if (!root) return 0;
  const dismissed = readDismissed();
  const boxes = Array.from(root.querySelectorAll('[data-note-id]'));
  for (const box of boxes) {
    const id = box.dataset.noteId;
    if (!id) continue;
    if (dismissed[id]) {
      box.hidden = true;
      continue;
    }
    if (box.querySelector('.note-close')) continue;
    box.classList.add('note-box');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'note-close';
    button.setAttribute('aria-label', '关闭这条说明');
    button.title = '关闭这条说明';
    button.textContent = '×';
    button.addEventListener(
      'click',
      () => {
        const next = readDismissed();
        next[id] = true;
        writeDismissed(next);
        box.hidden = true;
      },
      signal ? { signal } : undefined,
    );
    box.appendChild(button);
  }
  return boxes.length;
}
