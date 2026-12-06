const bridge = window.regionBridge;

const screenImage = document.getElementById('screen');
const stage = document.getElementById('stage');
const selection = document.getElementById('selection');
const toolbar = document.getElementById('toolbar');
const hint = document.getElementById('hint');

let dragStart = null;
let rect = null;
let allowAnswer = true;
let readySent = false;

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function normalizedRect(start, end) {
  const x = clamp(Math.min(start.x, end.x), 0, innerWidth);
  const y = clamp(Math.min(start.y, end.y), 0, innerHeight);
  const width = clamp(Math.abs(end.x - start.x), 0, innerWidth - x);
  const height = clamp(Math.abs(end.y - start.y), 0, innerHeight - y);
  return { x, y, width, height };
}

function normalizeClientRect(value) {
  if (!value) return null;
  const x = clamp(Number(value.x) || 0, 0, innerWidth);
  const y = clamp(Number(value.y) || 0, 0, innerHeight);
  const width = clamp(Number(value.width) || 0, 0, innerWidth - x);
  const height = clamp(Number(value.height) || 0, 0, innerHeight - y);
  return width >= 4 && height >= 4 ? { x, y, width, height } : null;
}

function drawRect(next) {
  rect = next;
  if (!rect || rect.width < 4 || rect.height < 4) {
    selection.hidden = true;
    toolbar.hidden = true;
    return;
  }
  selection.hidden = false;
  selection.style.left = `${rect.x}px`;
  selection.style.top = `${rect.y}px`;
  selection.style.width = `${rect.width}px`;
  selection.style.height = `${rect.height}px`;
}

function placeToolbar() {
  if (!rect || rect.width < 4 || rect.height < 4) return;
  toolbar.hidden = false;
  const toolbarWidth = toolbar.offsetWidth || 286;
  const left = clamp(rect.x + rect.width - toolbarWidth, 12, innerWidth - toolbarWidth - 12);
  const top =
    rect.y + rect.height + 12 + 38 < innerHeight
      ? rect.y + rect.height + 12
      : Math.max(12, rect.y - 50);
  toolbar.style.left = `${left}px`;
  toolbar.style.top = `${top}px`;
}

function complete(action) {
  if (!rect || rect.width < 4 || rect.height < 4) return;
  if (action === 'answer' && !allowAnswer) return;
  bridge.complete(rect, action);
}

function startDrag(event) {
  if (event.button !== 0) return;
  if (event.target.closest('#toolbar')) return;
  dragStart = { x: event.clientX, y: event.clientY };
  stage.setPointerCapture?.(event.pointerId);
  toolbar.hidden = true;
  hint.hidden = true;
  drawRect(null);
}

function moveDrag(event) {
  if (!dragStart) return;
  drawRect(normalizedRect(dragStart, { x: event.clientX, y: event.clientY }));
}

function endDrag(event) {
  if (!dragStart) return;
  if (event?.pointerId !== undefined) {
    try {
      stage.releasePointerCapture?.(event.pointerId);
    } catch {
      /* ignore if capture was already released */
    }
  }
  dragStart = null;
  placeToolbar();
}

stage.addEventListener('pointerdown', startDrag);
stage.addEventListener('pointermove', moveDrag);
stage.addEventListener('pointerup', endDrag);
stage.addEventListener('pointercancel', endDrag);
window.addEventListener('blur', () => endDrag());
stage.addEventListener('dblclick', (event) => {
  if (event.target.closest('#toolbar')) return;
  complete(allowAnswer ? 'answer' : 'save');
});
toolbar.addEventListener('pointerdown', (event) => event.stopPropagation());
document.getElementById('btnAnswer').onclick = () => complete('answer');
document.getElementById('btnSave').onclick = () => complete('save');
document.getElementById('btnCancel').onclick = () => bridge.cancel();

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') bridge.cancel();
  if (event.key === 'Enter') complete(allowAnswer ? 'answer' : 'save');
});

window.addEventListener('resize', () => {
  if (!rect) return;
  drawRect(normalizeClientRect(rect));
  placeToolbar();
});

bridge.onInit((payload) => {
  allowAnswer = payload.allowAnswer !== false;
  document.getElementById('btnAnswer').hidden = !allowAnswer;
  document.getElementById('btnSave').textContent = allowAnswer ? '仅保存' : '保存截图';
  screenImage.src = payload.imageDataUrl;
  document.title = payload.screenLabel || '选择截图区域';
  hint.querySelector('span').textContent =
    allowAnswer
      ? `${payload.width}×${payload.height} · Enter 识别并答题 · Esc 取消`
      : `${payload.width}×${payload.height} · Enter 保存截图 · Esc 取消`;

  const restored = normalizeClientRect(payload.initialRect);
  if (restored) {
    drawRect(restored);
    requestAnimationFrame(() => {
      placeToolbar();
      hint.hidden = false;
      hint.querySelector('strong').textContent = '已恢复上次选区';
      hint.querySelector('span').textContent = allowAnswer
        ? '可直接确认，或重新拖拽选择 · Enter 识别并答题 · Esc 取消'
        : '可直接确认，或重新拖拽选择 · Enter 保存截图 · Esc 取消';
    });
  }

  const markReady = () => {
    if (readySent) return;
    readySent = true;
    bridge.ready();
  };
  if (typeof screenImage.decode === 'function') {
    screenImage.decode().then(markReady, markReady);
  } else if (screenImage.complete) {
    markReady();
  } else {
    screenImage.addEventListener('load', markReady, { once: true });
    screenImage.addEventListener('error', markReady, { once: true });
  }
});
