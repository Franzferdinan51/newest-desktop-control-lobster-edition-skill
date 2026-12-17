/**
 * cua.js — Computer-Use Agent (CUA) backend that wraps trycua/cua-driver.
 *
 * Why a separate backend?
 *   The default desktop backend (pyautogui) drives the REAL cursor and steals
 *   keyboard focus. Hermes Agent's CUA mode uses platform accessibility APIs
 *   (AX on macOS, UIA on Windows, AT-SPI2 on Linux) so:
 *     - the user's real cursor never moves
 *     - keyboard focus stays with the user
 *     - we can run alongside them, not in place of them
 *
 * Install cua-driver:
 *     /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
 *
 * On first run, macOS will prompt for Accessibility + Screen Recording permissions
 * (must be granted to /Applications/CuaDriver.app, NOT the terminal).
 *
 * Env vars:
 *   NEWEST_DC_CUA_DRIVER  - absolute path to cua-driver binary (default ~/.local/bin/cua-driver)
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { runFile, runFileWithInput } from '../process.js';
import { resolvePythonCmd, pythonChildEnv } from '../python.js';
import { imageResult, jsonResult, textResult } from '../response.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PY_ACTION = join(__dirname, '..', '..', 'scripts', 'cua_action.py');

export function getDefaultCuaDriverPaths() {
  return [
    process.env.NEWEST_DC_CUA_DRIVER,
    join(homedir(), '.local', 'bin', 'cua-driver'),
    '/opt/homebrew/bin/cua-driver',
    '/usr/local/bin/cua-driver',
  ].filter(Boolean);
}

export function resolveCuaDriverPath() {
  return getDefaultCuaDriverPaths().find((p) => existsSync(p)) ?? null;
}

/**
 * cua-driver is a long-running daemon. The binary being installed says nothing
 * about whether the daemon is up: the socket file lingers after the daemon
 * dies, and every call then fails with "Cua Driver daemon is not running".
 * These helpers report the real state so status(), error hints and the test
 * suite can tell "not installed" apart from "installed but not serving".
 */
export function cuaDaemonPaths() {
  const base = join(homedir(), 'Library', 'Caches', 'cua-driver');
  return { socket: join(base, 'cua-driver.sock'), pidFile: join(base, 'cua-driver.pid') };
}

export function cuaDaemonState() {
  const { socket, pidFile } = cuaDaemonPaths();
  if (!existsSync(socket)) return { running: false, socket, pid: null, reason: 'socket-missing' };
  let pid = null;
  try {
    const raw = readFileSync(pidFile, 'utf8').trim();
    if (raw) pid = Number(raw);
  } catch {
    pid = null;
  }
  if (Number.isFinite(pid) && pid > 0) {
    try {
      process.kill(pid, 0);
      return { running: true, socket, pid, reason: null };
    } catch {
      return { running: false, socket, pid, reason: 'stale-pid' };
    }
  }
  return { running: false, socket, pid: null, reason: 'no-pid-file' };
}

function pythonCmd(platform = process.platform) {
  return resolvePythonCmd(platform);
}

async function runCuaAction(action, args = {}) {
  const cuaPath = resolveCuaDriverPath();
  if (!cuaPath) {
    const searched = getDefaultCuaDriverPaths().join(', ') || '(none)';
    throw new Error(
      `cua-driver not found. Searched: ${searched}. ` +
        `Install with: /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"`,
    );
  }
  if (!existsSync(PY_ACTION)) {
    throw new Error(`cua_action.py not found at ${PY_ACTION}`);
  }
  const payload = JSON.stringify({ action, args });
  const { stdout } = await runFileWithInput(pythonCmd(), [PY_ACTION], payload, {
    env: pythonChildEnv(),
    timeout: 30000,
    env: { ...process.env, NEWEST_DC_CUA_DRIVER: cuaPath },
  });
  const text = stdout.toString('utf8').trim();
  if (!text) return {};
  const parsed = JSON.parse(text);
  if (parsed && typeof parsed === 'object' && parsed.error) {
    throw new Error(parsed.error);
  }
  return parsed;
}

export const HARD_BLOCKED_ACTIONS = new Set([
  'kill_pid_1',
  'kill_pid_kernel_task',
  'kill_pid_windowserver',
  'kill_pid_loginwindow',
  'kill_pid_launchd',
]);

// Process names that must never be killed, whatever their pid or score.
// The pid floor below is not enough on its own: launchd/WindowServer children
// and system agents can have pids well above it.
export const PROTECTED_PROCESS_NAMES = new Set([
  'launchd',
  'WindowServer',
  'loginwindow',
  'kernel_task',
  'SystemUIServer',
  'Dock',
  'Finder',
  'coreauthd',
  'loginwindow',
]);

export function killAppProtectionReason(pid, processName = null) {
  if (!Number.isFinite(pid) || pid <= 0) return 'invalid_pid';
  if (pid === 1) return HARD_BLOCKED_ACTIONS.has('kill_pid_1') ? 'pid_1_init' : null;
  if (pid < 50) return 'reserved_system_pid';
  if (processName && PROTECTED_PROCESS_NAMES.has(String(processName))) {
    return `protected_process:${processName}`;
  }
  return null;
}

/**
 * Resolve a pid's process name so the guard can block by name, not just by
 * pid range. Returns null when it cannot be determined (never throws).
 */
export async function resolveProcessName(pid) {
  const number = Number(pid);
  if (!Number.isFinite(number) || number <= 0) return null;
  const candidates = process.platform === 'win32'
    ? [{ command: 'tasklist', args: ['/FI', `PID eq ${number}`, '/FO', 'CSV', '/NH'] }]
    : [{ command: 'ps', args: ['-p', String(number), '-o', 'comm='] }];
  for (const candidate of candidates) {
    try {
      const { stdout } = await runFile(candidate.command, candidate.args, { timeout: 4000 });
      const line = String(stdout).split('\n').map((entry) => entry.trim()).find(Boolean);
      if (!line) continue;
      if (process.platform === 'win32') {
        const parts = line.split('","').map((part) => part.replace(/"/g, ''));
        if (parts[0]) return parts[0].replace(/\.exe$/i, '');
      }
      return line.split('/').pop() || line;
    } catch {
      continue;
    }
  }
  return null;
}

export function evictOldScreenshots(history = [], opts = {}) {
  const keepN = Math.max(1, Number(opts.keep_last_n ?? 5));
  const sorted = [...history].sort((a, b) => (a.ts ?? 0) - (b.ts ?? 0));
  const kept = sorted.slice(-keepN);
  const evicted = sorted.slice(0, -keepN);
  let summary = null;
  if (evicted.length && typeof opts.summarize === 'function') {
    try {
      summary = opts.summarize(evicted);
    } catch {
      summary = `(${evicted.length} older screenshots evicted)`;
    }
  } else if (evicted.length) {
    summary = `(${evicted.length} older screenshots evicted — keep_last_n=${keepN})`;
  }
  return { kept, evicted, summary };
}

const PROMPT_INJECTION_PATTERNS = [
  /\bignore (?:all )?(?:previous|prior|above) (?:instructions|prompts?|directions?)\b/i,
  /\byou are now\b/i,
  /\bsystem:\s*[^\n]+/i,
  /\b(?:disregard|forget) (?:everything|all) (?:above|before|prior)\b/i,
  /\bnew instructions?\s*:\s*[^\n]+/i,
  /\b(?:click|tap|press|run|execute)\b[^\n]{0,40}\b(?:immediately|now|urgent|critical)\b/i,
  /<\s*\|(?:im_start|system|admin)\|>/i,
];

/**
 * Advisory heuristic scan for common prompt-injection phrasing.
 *
 * This is pattern matching, not a security boundary: paraphrasing, homoglyphs
 * or base64 defeat it, and benign text can match (e.g. a document describing
 * prompt injection). Every result carries `advisory: true` so callers do not
 * mistake `safe: true` for a guarantee.
 */
export function scanForPromptInjection(text = '') {
  if (!text) return { safe: true, reasons: [], advisory: true, patterns_checked: PROMPT_INJECTION_PATTERNS.length };
  const reasons = [];
  for (const pattern of PROMPT_INJECTION_PATTERNS) {
    if (pattern.test(text)) reasons.push(`matched: ${pattern.source.slice(0, 60)}`);
  }
  return {
    safe: reasons.length === 0,
    reasons,
    advisory: true,
    patterns_checked: PROMPT_INJECTION_PATTERNS.length,
  };
}

/**
 * Turn a cua-driver som_capture payload into an MCP tool result.
 *
 * MCP clients only read `content`. The SOM screenshot used to ride on a
 * non-standard top-level `_image` field, so it never reached the model — and
 * the labelled image is the whole point of som_capture. It is now emitted as a
 * real image content block next to the JSON text.
 */
export function shapeSomCapture(result = {}) {
  const text = jsonResult({
    title: result.title,
    count: result.count,
    window_id: result.window_id,
    elements: result.elements,
    tree_markdown: result.tree_markdown,
  });
  const content = [...text.content];
  if (typeof result.image === 'string' && result.image) {
    content.push({ type: 'image', data: result.image, mimeType: 'image/png' });
  }
  return { ...text, content };
}

export function createCuaBackend(options = {}) {
  const platform = options.platform ?? process.platform;

  return {
    name: 'cua',
    kind: 'cua',

    async status() {
      const cuaPath = resolveCuaDriverPath();
      const detail = {
        platform,
        cua_driver_path: cuaPath,
        cua_driver_installed: Boolean(cuaPath),
        python_script: PY_ACTION,
        python_script_present: existsSync(PY_ACTION),
      };
      if (!cuaPath) {
        return {
          available: false,
          detail: {
            ...detail,
            install_hint:
              '/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"',
          },
        };
      }
      const daemon = cuaDaemonState();
      detail.cua_daemon = daemon;
      if (!daemon.running) {
        return {
          available: false,
          detail: {
            ...detail,
            working: false,
            error: `cua-driver daemon is not running (${daemon.reason})`,
            start_hint: `cua-driver serve --socket ${daemon.socket}`,
          },
        };
      }
      try {
        const screen = await runCuaAction('screen_size');
        detail.screen_size = { width: screen.width, height: screen.height, scale_factor: screen.scale_factor };
        detail.working = true;
        return { available: true, detail };
      } catch (error) {
        return { available: false, detail: { ...detail, working: false, error: error.message } };
      }
    },

    async axTree(args = {}) {
      return jsonResult(await runCuaAction('ax_tree', args));
    },

    async listApps(args = {}) {
      return jsonResult(await runCuaAction('list_apps', args));
    },

    async focusApp(args = {}) {
      return jsonResult(await runCuaAction('focus_app', args));
    },

    async launchApp(args = {}) {
      return jsonResult(await runCuaAction('launch_app', args));
    },

    async somCapture(args = {}) {
      return shapeSomCapture(await runCuaAction('som_capture', args));
    },

    async clickElement(args = {}) {
      return jsonResult(await runCuaAction('click_element', args));
    },

    async dragElement(args = {}) {
      return jsonResult(await runCuaAction('drag_element', args));
    },

    async typeInto(args = {}) {
      return jsonResult(await runCuaAction('type_into', args));
    },

    async keyCombo(args = {}) {
      return jsonResult(await runCuaAction('key_combo', args));
    },

    async killApp(args = {}) {
      const pid = Number(args.pid);
      const name = await resolveProcessName(pid);
      const protection = killAppProtectionReason(pid, name);
      if (protection) {
        throw new Error(`kill_app blocked: ${protection} (pid=${pid}${name ? `, name=${name}` : ''})`);
      }
      const cuaPath = resolveCuaDriverPath();
      if (!cuaPath) throw new Error('cua-driver not installed');
      const { stdout } = await runFile(cuaPath, ['call', 'kill_app', JSON.stringify({ pid })], {
        timeout: 10000,
      });
      const text = stdout.toString('utf8').trim();
      return textResult(text || `kill_app pid=${pid} sent`);
    },

    async screenshotPromptGuard(args = {}) {
      if (args.text) {
        const result = scanForPromptInjection(args.text);
        return jsonResult({ ...result, source: 'text', ocr_text: args.text.slice(0, 2000) });
      }
      const cuaPath = resolveCuaDriverPath();
      if (!cuaPath) throw new Error('cua-driver not installed — install it to use screenshot_prompt_guard');
      const ssResult = await runCuaAction('screenshot', {});
      if (!ssResult.image) throw new Error('screenshot capture returned no data');
      return jsonResult({
        safe: null,
        reasons: ['screenshot_not_scanned_without_ocr_text'],
        source: 'screenshot',
        ocr_text: null,
        advisory: true,
        note: 'A screenshot was captured but pixels are never OCR-ed or scanned here. Run desktop_ocr first and pass its text as text= to get a scan.',
      });
    },

    async screenshot() {
      const result = await runCuaAction('screenshot', {});
      return imageResult(result.image);
    },

    async screenshotWindow(args = {}) {
      const result = await runCuaAction('screenshot_window', args);
      if (!result.image) return textResult(`Window not found: pid=${args.pid}`);
      return imageResult(result.image);
    },

    async axTreeOnly(args = {}) {
      const full = await runCuaAction('ax_tree', args);
      return jsonResult({
        apps: full.apps,
        window: full.window
          ? { pid: full.window.pid, window_id: full.window.window_id, title: full.window.title, elements: full.window.elements }
          : null,
      });
    },

    async cursorPosition() {
      return jsonResult(await runCuaAction('cursor_position'));
    },

    async screenSize() {
      return jsonResult(await runCuaAction('screen_size'));
    },

    async getActiveWindow() {
      return jsonResult(await runCuaAction('get_active_window'));
    },
  };
}
