import { execFile } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const here = path.dirname(fileURLToPath(import.meta.url));
const scriptPath = path.resolve(here, '..', '..', 'scripts', 'win-ocr.ps1');

function normalizeLine(value) {
  return String(value || '')
    .replace(/([\p{Script=Han}])[ \t]+(?=[\p{Script=Han}])/gu, '$1')
    .replace(/([\p{Script=Han}])[ \t]+([，。！？、：；（）【】“”])/gu, '$1$2')
    .replace(/([（【“])[ \t]+(?=[\p{Script=Han}])/gu, '$1')
    .replace(/[ \t]+([，。！？、：；）】”])/gu, '$1')
    .replace(/([，。！？、：；])[ \t]+/gu, '$1')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function layoutText(lines) {
  const sorted = [...lines].sort((a, b) => {
    const y = Number(a.y) - Number(b.y);
    return Math.abs(y) > 2 ? y : Number(a.x) - Number(b.x);
  });
  const rows = [];
  for (const line of sorted) {
    const text = normalizeLine(line.text);
    if (!text) continue;
    const y = Number(line.y) || 0;
    const tolerance = Math.max(6, Math.min(20, (Number(line.height) || 12) * 0.45));
    const row = rows.find((item) => Math.abs(item.y - y) <= tolerance);
    if (row) {
      row.parts.push({ x: Number(line.x) || 0, text });
    } else {
      rows.push({ y, parts: [{ x: Number(line.x) || 0, text }] });
    }
  }
  return rows
    .sort((a, b) => a.y - b.y)
    .map((row) =>
      row.parts
        .sort((a, b) => a.x - b.x)
        .map((item) => item.text)
        .join('  '),
    )
    .join('\n');
}

function parseResult(stdout) {
  const text = String(stdout || '').trim();
  if (!text) throw new Error('Windows OCR returned no output');
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end < start) throw new Error(`Windows OCR returned invalid output: ${text.slice(0, 200)}`);
  const result = JSON.parse(text.slice(start, end + 1));
  if (!result.ok) throw new Error(result.error || 'Windows OCR failed');
  const lines = Array.isArray(result.lines) ? result.lines : [];
  const orderedText = layoutText(lines);
  return {
    text: orderedText || normalizeLine(result.text),
    rawText: String(result.text || '').replace(/\r\n/g, '\n').trim(),
    lines,
    language: result.language || '',
    width: Number(result.width) || 0,
    height: Number(result.height) || 0,
    elapsedMs: Number(result.elapsedMs) || 0,
  };
}

export async function recognizeImage(imagePath, { language = 'zh-Hans-CN' } = {}) {
  if (process.platform !== 'win32') {
    throw new Error('本地 OCR 目前仅支持 Windows');
  }

  const resolvedPath = path.resolve(String(imagePath || ''));
  const { stdout } = await execFileAsync(
    'powershell.exe',
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      scriptPath,
      '-Path',
      resolvedPath,
      '-Language',
      language,
    ],
    {
      windowsHide: true,
      timeout: 30000,
      maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8',
    },
  );
  return parseResult(stdout);
}
