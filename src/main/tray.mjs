import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Menu, Tray, nativeImage } from 'electron';

const here = path.dirname(fileURLToPath(import.meta.url));

function trayImage() {
  const file = path.join(here, '..', '..', 'assets', 'icon.png');
  const image = nativeImage.createFromPath(file);
  if (!image.isEmpty()) return image.resize({ width: 16, height: 16 });
  return nativeImage.createEmpty();
}

export function createTray({
  onToggle,
  onOpenWorkspace,
  onToggleAudio,
  onToggleInterviewer,
  onScreenshot,
  onToggleClickThrough,
  onClearConversation,
  onQuit,
}) {
  const tray = new Tray(trayImage());
  tray.setToolTip('面试助手');

  const update = (currentState = null) => {
    const visible = Boolean(currentState?.window?.visible);
    const clickThrough = Boolean(currentState?.window?.clickThrough);
    const audioActive = Boolean(currentState?.audio?.active);
    const restartPending = Boolean(currentState?.audio?.restartPending);
    const manualMode = currentState?.audio?.captureMode === 'single-manual';
    const interviewerActive = Boolean(currentState?.audio?.interviewerWindow?.active);
    const audioLabel = restartPending
      ? '取消重启收音'
      : audioActive
        ? '停止收音'
        : '开始收音';

    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: visible ? '隐藏悬浮窗' : '显示悬浮窗', click: onToggle },
        { label: '打开工作台', click: onOpenWorkspace },
        { label: audioLabel, click: onToggleAudio },
        ...(manualMode
          ? [{
              label: interviewerActive ? '结束面试官发言' : '开始面试官发言',
              type: 'checkbox',
              checked: interviewerActive,
              click: onToggleInterviewer,
            }]
          : []),
        { label: '截屏答题', click: onScreenshot },
        {
          label: '鼠标穿透',
          type: 'checkbox',
          checked: clickThrough,
          click: onToggleClickThrough,
        },
        { label: '清空对话上下文', click: onClearConversation },
        { type: 'separator' },
        { label: '退出', click: onQuit },
      ]),
    );
  };

  update();
  tray.on('double-click', onToggle);
  return { tray, update };
}
