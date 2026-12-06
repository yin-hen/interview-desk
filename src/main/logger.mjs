import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';

// stdout / stderr 的管道可能已经关闭（例如测试用管道只读第一行就退出，或启动它的控制台被关掉）。
// 此时写入会抛 EPIPE，不能让它冒到主进程变成「A JavaScript error occurred in the main process」弹窗。
for (const target of [process.stdout, process.stderr]) {
  if (target && typeof target.on === 'function') target.on('error', () => {});
}
let stream = null;

function file() {
  if (!stream) {
    const dir = path.join(app.getPath('userData'), 'logs');
    fs.mkdirSync(dir, { recursive: true });
    const name = `app-${new Date().toISOString().slice(0, 10)}.log`;
    const opened = fs.createWriteStream(path.join(dir, name), { flags: 'a' });
    opened.on('error', () => {
      if (stream === opened) stream = null;
    });
    stream = opened;
  }
  return stream;
}

function write(level, scope, message, extra) {
  const line = `${new Date().toISOString()} ${level} [${scope}] ${message}${
    extra === undefined ? '' : ` ${safe(extra)}`
  }`;
  try {
    if (level === 'ERROR') console.error(line);
    else console.log(line);
  } catch {
    /* 控制台不可用时只写文件日志 */
  }
  try {
    file().write(`${line}\n`);
  } catch {
    /* logging must never break the app */
  }
}

function safe(value) {
  try {
    return typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function createLogger(scope) {
  return {
    info: (message, extra) => write('INFO', scope, message, extra),
    warn: (message, extra) => write('WARN', scope, message, extra),
    error: (message, extra) => write('ERROR', scope, message, extra),
  };
}

export function closeLogger() {
  const closing = stream;
  if (!closing) return Promise.resolve();
  stream = null;
  if (closing.closed || closing.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      closing.removeListener('close', done);
      closing.removeListener('error', done);
      resolve();
    };
    closing.once('close', done);
    closing.once('error', done);
    closing.end();
  });
}
