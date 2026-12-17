// Long-lived Python helper worker.
//
// One-shot mode (spawn python, import pyautogui/PIL/pytesseract, run one action,
// exit) costs hundreds of milliseconds per call before any work happens. This
// keeps a single child alive in `--serve` mode: one JSON request per stdin line,
// one JSON reply per stdout line, requests serialised through a queue so replies
// cannot interleave.
//
// It is deliberately conservative: a start-up failure surfaces as
// `code: 'EWORKER_START'` so the caller can fall back to one-shot, while a
// mid-request failure/timeout rejects loudly (never silently re-runs an action
// that may already have happened).

import { spawn } from 'node:child_process';

export function createPythonWorker({
  python,
  script,
  args = [],
  idleMs = 120000,
  env = process.env,
  log = () => {},
} = {}) {
  if (!python || !script) throw new Error('createPythonWorker needs `python` and `script`');

  let child = null;
  let buffer = '';
  let pending = null;
  let queue = Promise.resolve();
  let idleTimer = null;
  let closed = false;

  function clearIdle() {
    if (idleTimer) {
      clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function armIdle() {
    clearIdle();
    if (!idleMs || idleMs <= 0) return;
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (!pending) shutdown();
    }, idleMs);
    if (typeof idleTimer.unref === 'function') idleTimer.unref();
  }

  function fail(reason) {
    const waiter = pending;
    pending = null;
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.reject(reason);
    }
  }

  function start() {
    buffer = '';
    const proc = spawn(python, [script, ...args, '--serve'], { stdio: ['pipe', 'pipe', 'pipe'], env });
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      buffer += chunk;
      let index;
      while ((index = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const waiter = pending;
        pending = null;
        if (!waiter) continue;
        clearTimeout(waiter.timer);
        waiter.resolve(line);
      }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => log(`[python-worker] ${String(chunk).trim()}`));
    proc.on('error', (err) => {
      const error = new Error(`python worker failed to start: ${err.message}`);
      error.code = 'EWORKER_START';
      error.cause = err;
      // Only the active worker may fail the active request: a stale child that
      // exits after being replaced must not reject a newer call.
      if (child !== proc) return;
      child = null;
      fail(error);
    });
    proc.on('exit', (code, signal) => {
      if (child !== proc) return;
      child = null;
      const error = new Error(`python worker exited (code ${code}${signal ? `, signal ${signal}` : ''})`);
      error.code = 'EWORKER_EXIT';
      fail(error);
    });
    proc.stdin.on('error', (err) => {
      log(`[python-worker] stdin error: ${err.message}`);
    });
    child = proc;
    return proc;
  }

  function shutdown() {
    clearIdle();
    const proc = child;
    child = null;
    buffer = '';
    if (proc) {
      try {
        proc.stdin.end();
      } catch { /* already gone */ }
      try {
        proc.kill();
      } catch { /* already gone */ }
    }
  }

  function runOnce(action, payloadArgs = {}, { timeout = 30000 } = {}) {
    return new Promise((resolve, reject) => {
      if (closed) {
        const error = new Error('python worker is closed');
        error.code = 'EWORKER_CLOSED';
        reject(error);
        return;
      }
      let proc;
      try {
        proc = child ?? start();
      } catch (err) {
        const error = new Error(`python worker failed to start: ${err.message}`);
        error.code = 'EWORKER_START';
        reject(error);
        return;
      }
      const timer = setTimeout(() => {
        // An action that timed out may already have happened — kill the worker
        // and let the caller decide, never retry automatically.
        fail(new Error(`python worker timed out after ${timeout}ms on "${action}"`));
        shutdown();
      }, timeout);
      if (typeof timer.unref === 'function') timer.unref();
      pending = { resolve, reject, timer };
      clearIdle();
      try {
        proc.stdin.write(`${JSON.stringify({ action, args: payloadArgs })}\n`);
      } catch (err) {
        clearTimeout(timer);
        pending = null;
        reject(err);
      }
    });
  }

  return {
    /** Queue one action; resolves with the raw JSON reply line. */
    run(action, payloadArgs = {}, options = {}) {
      const job = () => runOnce(action, payloadArgs, options).finally(() => {
        if (!pending) armIdle();
      });
      const next = queue.then(job, job);
      queue = next.then(() => undefined, () => undefined);
      return next;
    },
    /** Ping the worker (spawns it if needed). */
    async ping() {
      const line = await this.run('__ping__', {}, { timeout: 15000 });
      return JSON.parse(line);
    },
    get running() {
      return Boolean(child);
    },
    get pid() {
      return child?.pid ?? null;
    },
    close() {
      closed = true;
      shutdown();
    },
  };
}
