import { spawn } from 'node:child_process';
import { normalizeAccelerator, validateAccelerator } from '../shared/accelerators.mjs';

const LETTER_VK = (() => {
  const map = {};
  for (let i = 0; i < 26; i += 1) map[String.fromCharCode(65 + i)] = 0x41 + i;
  return map;
})();

const NAMED_VK = new Map(Object.entries({
  space: 0x20,
  return: 0x0d,
  enter: 0x0d,
  tab: 0x09,
  escape: 0x1b,
  esc: 0x1b,
  backspace: 0x08,
  delete: 0x2e,
  insert: 0x2d,
  home: 0x24,
  end: 0x23,
  pageup: 0x21,
  pagedown: 0x22,
  up: 0x26,
  down: 0x28,
  left: 0x25,
  right: 0x27,
  printscreen: 0x2c,
  backquote: 0xc0,
  '`': 0xc0,
  minus: 0xbd,
  '-': 0xbd,
  '=': 0xbb,
  plus: 0xbb,
  '[': 0xdb,
  ']': 0xdd,
  '\\': 0xdc,
  ';': 0xba,
  "'": 0xde,
  ',': 0xbc,
  '.': 0xbe,
  '/': 0xbf,
  numadd: 0x6b,
  numsub: 0x6d,
  nummult: 0x6a,
  numdiv: 0x6f,
  numdec: 0x6e,
}));

function tokenToVk(token) {
  const upper = token.toUpperCase();
  if (/^[A-Z]$/.test(upper)) return LETTER_VK[upper];
  if (/^[0-9]$/.test(token)) return 0x30 + Number(token);
  const numpad = /^num([0-9])$/i.exec(token);
  if (numpad) return 0x60 + Number(numpad[1]);
  const fn = /^F([1-9]|1[0-9]|2[0-4])$/.exec(upper);
  if (fn) return 0x70 + Number(fn[1]) - 1;
  return NAMED_VK.get(token.toLowerCase()) || 0;
}

export function parseHoldAccelerator(accelerator) {
  const normalized = normalizeAccelerator(accelerator);
  if (!normalized || validateAccelerator(normalized)) return null;
  const parts = normalized.split('+');
  const key = parts.pop();
  const vk = tokenToVk(key);
  if (!vk) return null;
  const mods = new Set();
  for (const part of parts) {
    if (/^(CommandOrControl|Control|Ctrl)$/i.test(part)) mods.add(0x11);
    else if (/^Alt$/i.test(part)) mods.add(0x12);
    else if (/^Shift$/i.test(part)) mods.add(0x10);
    else if (/^(Command|Super|Meta)$/i.test(part)) mods.add(0x5b);
  }
  if (/^Plus$/i.test(key)) mods.add(0x10);
  return { vk, mods: [...mods] };
}

export function holdKeySupported() {
  return process.platform === 'win32';
}

export function createHoldKeyWatcher({ accelerator = 'CommandOrControl+Shift+M', onDown, onUp, onError } = {}) {
  if (!holdKeySupported()) {
    throw new Error('hold key watcher only supports Windows');
  }
  const parsed = parseHoldAccelerator(accelerator);
  if (!parsed) throw new Error(`unsupported accelerator: ${accelerator}`);

  const script = [
    "$ErrorActionPreference='Stop'",
    'Add-Type -TypeDefinition @"',
    'using System;',
    'using System.Runtime.InteropServices;',
    'public static class InterviewAssistantKey {',
    '  [DllImport("user32.dll")] public static extern short GetAsyncKeyState(int vKey);',
    '}',
    '"@',
    `$vk = ${parsed.vk}`,
    `$mods = @(${parsed.mods.join(',')})`,
    '$was = $false',
    'while ($true) {',
    '  $down = (([InterviewAssistantKey]::GetAsyncKeyState($vk)) -band 0x8000) -ne 0',
    '  $modOk = $true',
    '  foreach ($m in $mods) { if (((([InterviewAssistantKey]::GetAsyncKeyState($m)) -band 0x8000)) -eq 0) { $modOk = $false } }',
    '  $cur = $down -and $modOk',
    '  if ($cur -ne $was) {',
    "    if ($cur) { [Console]::Out.WriteLine('D') } else { [Console]::Out.WriteLine('U') }",
    '    [Console]::Out.Flush()',
    '    $was = $cur',
    '  }',
    '  Start-Sleep -Milliseconds 25',
    '}',
  ].join('\n');

  let stopped = false;
  let buffer = '';
  const child = spawn(
    'powershell.exe',
    ['-NoProfile', '-NonInteractive', '-NoLogo', '-WindowStyle', 'Hidden', '-ExecutionPolicy', 'Bypass', '-Command', script],
    { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
  );

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (stopped) return;
    buffer += chunk;
    let idx = buffer.indexOf('\n');
    while (idx >= 0) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (line === 'D') onDown?.();
      else if (line === 'U') onUp?.();
      idx = buffer.indexOf('\n');
    }
  });
  child.on('error', (error) => {
    if (!stopped) onError?.(error);
  });
  child.on('exit', (code) => {
    if (!stopped) onError?.(new Error(`hold key watcher exited: ${code}`));
  });

  return {
    stop() {
      stopped = true;
      try {
        child.kill();
      } catch {
        // ignore
      }
    },
  };
}
