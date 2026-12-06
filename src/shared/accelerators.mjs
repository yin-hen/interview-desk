const MODIFIER_RE = /^(CommandOrControl|Command|Control|Ctrl|Alt|Shift|Super|Meta)$/i;
const PRIMARY_MODIFIER_RE = /^(CommandOrControl|Command|Control|Ctrl|Alt|Super|Meta)$/i;
const FUNCTION_KEY_RE = /^F(?:[1-9]|1\d|2[0-4])$/i;

export function normalizeAccelerator(value) {
  return String(value ?? '')
    .trim()
    .replace(/\s*\+\s*/g, '+')
    .replace(/\s+/g, '');
}

const CODE_KEY_MAP = {
  Space: 'Space',
  Enter: 'Return',
  NumpadEnter: 'Return',
  Tab: 'Tab',
  Insert: 'Insert',
  Delete: 'Delete',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  PrintScreen: 'PrintScreen',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Backquote: '`',
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
};

const MODIFIER_ONLY_KEYS = new Set([
  'Control',
  'Shift',
  'Alt',
  'Meta',
  'OS',
  'Process',
  'Dead',
  'AltGraph',
  'CapsLock',
  'NumLock',
  'ScrollLock',
]);

function resolveEventKeyToken(event = {}) {
  const code = String(event.code || '');
  if (/^Key([A-Z])$/.test(code)) return code.slice(3);
  if (/^Digit(\d)$/.test(code)) return code.slice(5);
  if (/^Numpad(\d)$/.test(code)) return `num${code.slice(6)}`;
  if (/^F(?:[1-9]|1\d|2[0-4])$/.test(code)) return code;
  if (CODE_KEY_MAP[code]) return CODE_KEY_MAP[code];

  const key = String(event.key || '').trim();
  if (!key || MODIFIER_ONLY_KEYS.has(key)) return '';
  if (key === ' ') return 'Space';
  if (/^Arrow(Up|Down|Left|Right)$/.test(key)) return key.slice(5);
  if (/^F(?:[1-9]|1\d|2[0-4])$/i.test(key)) return key.toUpperCase();
  if (key.length === 1) return key.toUpperCase();
  return key;
}

export function keyboardEventToAccelerator(event = {}) {
  const keyText = String(event.key || '');
  if (MODIFIER_ONLY_KEYS.has(keyText)) return { status: 'modifier-only', accelerator: '' };

  const hasModifier = Boolean(event.ctrlKey || event.metaKey || event.altKey || event.shiftKey);
  if (!hasModifier && (keyText === 'Escape' || event.code === 'Escape')) {
    return { status: 'cancel', accelerator: '' };
  }
  if (
    !hasModifier &&
    (keyText === 'Backspace' || keyText === 'Delete' || event.code === 'Backspace' || event.code === 'Delete')
  ) {
    return { status: 'clear', accelerator: '' };
  }

  const keyToken = resolveEventKeyToken(event);
  if (!keyToken) return { status: 'ignore', accelerator: '' };

  const modifiers = [];
  if (event.ctrlKey || event.metaKey) modifiers.push('CommandOrControl');
  if (event.altKey) modifiers.push('Alt');
  if (event.shiftKey) modifiers.push('Shift');
  if (!modifiers.length) {
    return { status: 'need-modifier', accelerator: '' };
  }
  const accelerator = `${modifiers.join('+')}+${keyToken}`;
  const error = validateAccelerator(accelerator);
  if (error) return { status: 'invalid', accelerator, error };
  return { status: 'ok', accelerator };
}

export function validateAccelerator(value) {
  const accelerator = normalizeAccelerator(value);
  if (!accelerator) return null;

  const parts = accelerator.split('+');
  if (parts.length < 2 || parts.some((part) => !part)) {
    return '格式应为“修饰键+按键”，例如 CommandOrControl+Shift+S';
  }

  const key = parts.at(-1);
  const modifiers = parts.slice(0, -1);
  if (modifiers.some((modifier) => !MODIFIER_RE.test(modifier))) {
    return `未知修饰键：${modifiers.find((modifier) => !MODIFIER_RE.test(modifier))}`;
  }

  if (!modifiers.some((modifier) => PRIMARY_MODIFIER_RE.test(modifier)) && !FUNCTION_KEY_RE.test(key)) {
    return '必须包含 CommandOrControl、Ctrl、Alt 或 Command，单独 Shift 不能作为全局快捷键';
  }

  return null;
}

export function validateShortcutMap(shortcuts, keys = Object.keys(shortcuts || {})) {
  const errors = {};
  const seen = new Map();

  for (const key of keys) {
    const accelerator = normalizeAccelerator(shortcuts?.[key]);
    const error = validateAccelerator(accelerator);
    if (error) {
      errors[key] = error;
      continue;
    }
    if (!accelerator) continue;

    const id = accelerator.toLowerCase();
    if (seen.has(id)) {
      const previous = seen.get(id);
      errors[previous] = '与另一个功能的快捷键重复';
      errors[key] = '与另一个功能的快捷键重复';
    } else {
      seen.set(id, key);
    }
  }

  return errors;
}
