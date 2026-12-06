import { execFileSync, spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfig } from './config.mjs';
import { createLogger } from './logger.mjs';
import { checkAsrHealth, probePort } from './services.mjs';
import { isRealtimeAsrConfig } from '../shared/asr-protocol.mjs';
import { describeServiceError } from '../shared/service-errors.mjs';

const log = createLogger('local-asr');
const here = path.dirname(fileURLToPath(import.meta.url));
const startScript = path.resolve(here, '..', '..', 'scripts', 'start-local-asr.ps1');
const stopScript = path.resolve(here, '..', '..', 'scripts', 'stop-local-asr.ps1');

function runPowershellScript(script, extraArgs = [], { timeoutMs = 60000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('powershell.exe', powershellArgs(script, extraArgs), {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    let drainTimer = null;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      clearTimeout(drainTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    };

    const timeoutTimer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        /* child may already have exited */
      }
      finish(new Error(`本地 ASR 脚本执行超时（${timeoutMs}ms）`));
    }, timeoutMs);

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 2 * 1024 * 1024) stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 2 * 1024 * 1024) stderr += chunk;
    });
    child.once('error', (error) => finish(error));
    child.once('exit', (code) => {
      // Release pipe streams shortly after powershell.exe exits so detached child
      // processes (e.g. whisper-server.exe) cannot keep exec handles open for 60s.
      drainTimer = setTimeout(() => {
        if (code === 0) finish(null);
        else finish(new Error(stderr.trim() || `PowerShell exited with code ${code}`));
      }, 60);
    });
  });
}

let startedByApp = false;
let ownedAsrPort = 0;
let ownedAsrRunDir = '';
let startPromise = null;

function isLocalUrl(rawUrl) {
  try {
    const host = new URL(rawUrl).hostname.replace(/^\[|\]$/g, '').toLowerCase();
    return host === '127.0.0.1' || host === 'localhost' || host === '::1';
  } catch {
    return false;
  }
}

function resolveAsrTarget(rawUrl) {
  const parsed = new URL(rawUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '') || '127.0.0.1';
  const port = Number(
    parsed.port || (parsed.protocol === 'https:' || parsed.protocol === 'wss:' ? 443 : 80),
  );
  return {
    url: parsed.href,
    origin: parsed.origin,
    host,
    port,
  };
}

function powershellArgs(script, extra = []) {
  return [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    script,
    ...extra,
  ];
}

function stopArgs(port, runDir = '') {
  const args = ['-Port', String(port)];
  if (runDir) args.push('-RunDir', runDir);
  return args;
}

async function startLocalAsr(snapshot) {
  let target;
  try {
    target = resolveAsrTarget(snapshot.url);
  } catch {
    const health = await checkAsrHealth();
    const friendly = describeServiceError('asr', new Error('ASR 地址格式无效'), {
      url: snapshot.url,
    });
    return {
      ok: false,
      started: false,
      health,
      error: friendly.message,
      hint: friendly.hint,
      output: '',
    };
  }

  const args = ['-Port', String(target.port)];
  if (snapshot.runDir) args.push('-RunDir', snapshot.runDir);
  if (snapshot.exe) args.push('-Exe', snapshot.exe);
  if (snapshot.model) args.push('-Model', snapshot.model);
  if (/^[A-Za-z0-9-]+$/.test(String(snapshot.language || '').trim())) {
    args.push('-Language', String(snapshot.language).trim());
  }

  try {
    const { stdout = '', stderr = '' } = await runPowershellScript(startScript, args, {
      timeoutMs: 60000,
    });
    const started = /LOCAL_ASR_READY/.test(stdout);
    // Record ownership using the launch snapshot before probing, so mid-flight
    // config edits cannot orphan a whisper-server started by this process.
    if (started) {
      startedByApp = true;
      ownedAsrPort = target.port;
      ownedAsrRunDir = snapshot.runDir || '';
    }
    const probe = await probePort(target.host, target.port);
    const health = probe.ok
      ? {
          service: 'asr',
          ok: true,
          state: 'up',
          reachability: 'tcp',
          verified: false,
          endpoint: target.origin,
          latencyMs: probe.latencyMs,
          checkedAt: new Date().toISOString(),
        }
      : await checkAsrHealth();

    if (probe.ok) {
      log.info('local ASR ready', {
        started,
        endpoint: target.origin,
        latencyMs: probe.latencyMs,
      });
      return {
        ok: true,
        started,
        health,
        output: `${stdout}\n${stderr}`.trim().slice(-1200),
      };
    }
    const friendly = describeServiceError('asr', new Error('启动脚本结束但端口不可达'), {
      url: target.url,
    });
    return {
      ok: false,
      started,
      health,
      error: friendly.message,
      hint: friendly.hint,
      output: `${stdout}\n${stderr}`.trim().slice(-1200),
    };
  } catch (error) {
    const health = await checkAsrHealth();
    const friendly = describeServiceError('asr', error, { url: target.url });
    log.error('local ASR start failed', {
      message: friendly.message,
      output: String(error.stdout || '').slice(-1000),
    });
    return {
      ok: false,
      started: false,
      health,
      error: friendly.message,
      hint: friendly.hint,
      output: `${error.stdout || ''}\n${error.stderr || ''}`.trim().slice(-1200),
    };
  }
}

export function isLocalAsrConfigured() {
  const { asr } = getConfig();
  return !isRealtimeAsrConfig(asr) && isLocalUrl(asr.url);
}

export function hasPendingAsrLifecycle() {
  return Boolean(startPromise || startedByApp);
}

export async function ensureLocalAsr({ force = false, runDir = '', exe = '', model = '' } = {}) {
  const { asr } = getConfig();
  if (isRealtimeAsrConfig(asr)) {
    return {
      ok: false,
      skipped: true,
      reason: isLocalUrl(asr.url) ? 'realtime-protocol' : 'remote-asr',
      error: isLocalUrl(asr.url) ? '当前转写协议为百炼实时，不会启动本地 Whisper' : undefined,
      hint: isLocalUrl(asr.url)
        ? '如需使用本地 Whisper，请将“转写协议”切回“Whisper HTTP”或“自动识别”并保存。'
        : undefined,
      health: await checkAsrHealth(),
    };
  }
  if (!isLocalUrl(asr.url)) {
    return {
      ok: false,
      skipped: true,
      reason: 'remote-asr',
      health: await checkAsrHealth(),
    };
  }

  const before = await checkAsrHealth();
  if (before.ok) {
    return { ok: true, started: false, health: before };
  }

  if (asr.autoStartLocal === false && !force) {
    return {
      ok: false,
      disabled: true,
      health: before,
      error: '本地 ASR 未启动',
      hint: '设置中已关闭自动启动；可点击“启动本地 ASR”，或运行 npm run asr:start。',
    };
  }

  if (!startPromise) {
    const snapshot = {
      url: asr.url,
      language: asr.language || 'zh',
      runDir,
      exe,
      model,
    };
    startPromise = (async () => {
      if (startedByApp) {
        const stopped = await stopLocalAsrIfOwnedAsync({ force: true });
        if (!stopped.stopped) {
          return {
            ok: false,
            started: false,
            health: before,
            error: stopped.error || '旧的本机 ASR 未能停止',
            hint: '请先运行 npm run asr:stop，确认旧进程退出后再启动新端口。',
          };
        }
      }
      return startLocalAsr(snapshot);
    })().finally(() => {
      startPromise = null;
    });
  }
  return startPromise;
}

export async function stopLocalAsrIfOwnedAsync({ force = false } = {}) {
  if (!startedByApp) return { stopped: false, reason: 'not-owned' };
  if (!force && getConfig().asr.autoStopLocal === false) {
    return { stopped: false, reason: 'disabled' };
  }
  if (!ownedAsrPort) {
    return { stopped: false, reason: 'missing-port', error: '缺少本机 ASR 启动端口记录' };
  }
  try {
    await runPowershellScript(stopScript, stopArgs(ownedAsrPort, ownedAsrRunDir), {
      timeoutMs: 8000,
    });
    startedByApp = false;
    ownedAsrPort = 0;
    ownedAsrRunDir = '';
    log.info('local ASR stopped with app');
    return { stopped: true };
  } catch (error) {
    log.warn('local ASR stop failed', { error: error.message });
    return { stopped: false, reason: 'error', error: error.message };
  }
}

export function stopLocalAsrIfOwned({ force = false } = {}) {
  if (!startedByApp) return { stopped: false, reason: 'not-owned' };
  if (!force && getConfig().asr.autoStopLocal === false) {
    return { stopped: false, reason: 'disabled' };
  }
  if (!ownedAsrPort) {
    return { stopped: false, reason: 'missing-port', error: '缺少本机 ASR 启动端口记录' };
  }
  try {
    execFileSync(
      'powershell.exe',
      powershellArgs(stopScript, stopArgs(ownedAsrPort, ownedAsrRunDir)),
      {
        timeout: 8000,
        windowsHide: true,
        encoding: 'utf8',
      },
    );
    startedByApp = false;
    ownedAsrPort = 0;
    ownedAsrRunDir = '';
    log.info('local ASR stopped with app');
    return { stopped: true };
  } catch (error) {
    log.warn('local ASR stop failed', { error: error.message });
    return { stopped: false, reason: 'error', error: error.message };
  }
}

export async function shutdownLocalAsr() {
  if (startPromise) {
    await startPromise.catch(() => null);
  }
  return stopLocalAsrIfOwnedAsync();
}

export function resetLocalAsrOwnership() {
  startedByApp = false;
  ownedAsrPort = 0;
  ownedAsrRunDir = '';
}
