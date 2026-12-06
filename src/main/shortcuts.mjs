import { globalShortcut } from 'electron';
import { createLogger } from './logger.mjs';
import { holdKeySupported, parseHoldAccelerator } from './hold-key.mjs';
import { normalizeAccelerator, validateShortcutMap } from '../shared/accelerators.mjs';

const log = createLogger('shortcuts');

export const SHORTCUT_ACTIONS = {
  toggleWindow: 'toggleWindow',
  screenshot: 'screenshot',
  toggleClickThrough: 'toggleClickThrough',
  toggleAlwaysOnTop: 'toggleAlwaysOnTop',
  toggleProtection: 'toggleProtection',
  toggleAudio: 'toggleAudio',
  toggleInterviewer: 'toggleInterviewer',
  opacityUp: 'opacityUp',
  opacityDown: 'opacityDown',
  clearContext: 'clearContext',
  reaskLast: 'reaskLast',
};

export function registerShortcuts(config, handlers) {
  globalShortcut.unregisterAll();
  const failed = [];
  const registered = {};
  const normalized = Object.fromEntries(
    Object.entries(config.shortcuts || {}).map(([key, value]) => [
      key,
      normalizeAccelerator(value),
    ]),
  );
  const errors = validateShortcutMap(normalized, Object.keys(SHORTCUT_ACTIONS));
  const holdMode = config?.audio?.triggerMode === 'hold';

  for (const [key, action] of Object.entries(SHORTCUT_ACTIONS)) {
    const accelerator = normalized[key];
    if (!accelerator) continue;
    if (errors[key]) {
      failed.push({ key, accelerator, reason: 'invalid', message: errors[key] });
      continue;
    }
    if (key === 'toggleInterviewer' && holdMode) {
      if (!holdKeySupported() || !parseHoldAccelerator(accelerator)) {
        failed.push({ key, accelerator, reason: 'invalid', message: '此系统或按键不支持全局按住说话' });
      }
      continue;
    }
    const handler = handlers[action];
    if (!handler) continue;
    try {
      const ok = globalShortcut.register(accelerator, handler);
      if (ok) registered[key] = accelerator;
      else failed.push({ key, accelerator, reason: 'occupied' });
    } catch (error) {
      failed.push({ key, accelerator, reason: 'invalid', message: error.message });
    }
  }

  if (failed.length) log.warn('some shortcuts were not registered', failed);
  return { registered, failed };
}

export function unregisterShortcuts() {
  globalShortcut.unregisterAll();
}
