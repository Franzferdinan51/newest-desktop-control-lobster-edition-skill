import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { imageResult, jsonResult, textResult } from '../response.js';

const execFileAsync = promisify(execFile);

export function buildAdbArgs(options = {}, command = []) {
  const args = [];
  if (options.device) args.push('-s', String(options.device));
  args.push(...command.map(String));
  return args;
}

export function escapeInputText(text) {
  return String(text).replace(/ /g, '%s');
}

/**
 * Quote a value for the *device* shell.
 *
 * `adb shell <args...>` joins its arguments with spaces and hands the result to
 * a shell running ON the device, so anything unquoted is re-parsed there: an
 * input text value containing `; <command>` used to run that command on the
 * phone. Callers quote every free-form argument (input text, package, key).
 */
export function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function requireInteger(name, value) {
  const number = Number(value);
  if (!Number.isInteger(number)) throw new Error(`android ${name} must be an integer, got ${JSON.stringify(value)}`);
  return number;
}

function requirePattern(name, value, pattern) {
  if (!pattern.test(String(value))) throw new Error(`android ${name} has unsupported characters: ${JSON.stringify(value)}`);
  return String(value);
}

export function parseScreenSize(output) {
  const match = String(output).match(/Physical size:\s*(\d+)x(\d+)/);
  if (!match) throw new Error('Unable to parse Android screen size');
  return { width: Number(match[1]), height: Number(match[2]) };
}

export function parseCurrentActivity(output) {
  const text = String(output);
  const match = text.match(/(?:mCurrentFocus|mFocusedApp)=.*?\s([A-Za-z0-9_.]+\/[A-Za-z0-9_.$]+)/);
  if (!match) return { raw: null, package: null, activity: null };
  const raw = match[1];
  const slash = raw.indexOf('/');
  return {
    raw,
    package: raw.slice(0, slash),
    activity: raw.slice(slash + 1),
  };
}

async function runAdb(options, command, execOptions = {}) {
  const { stdout, stderr } = await execFileAsync('adb', buildAdbArgs(options, command), {
    timeout: execOptions.timeout ?? 30000,
    maxBuffer: execOptions.maxBuffer ?? 1024 * 1024 * 20,
    encoding: execOptions.encoding ?? 'utf8',
  });
  return { stdout, stderr };
}

// runAdb is injectable so the device-shell quoting rules can be tested
// without a phone attached.
export function createAndroidBackend(options = {}) {
  const adb = options.runAdb ?? runAdb;
  return {
    async status() {
      try {
        const { stdout } = await adb({}, ['version']);
        return { available: true, detail: stdout.trim().split('\n')[0] };
      } catch (error) {
        return { available: false, detail: error.message };
      }
    },

    async devices() {
      const { stdout } = await adb({}, ['devices', '-l']);
      const devices = stdout
        .split('\n')
        .slice(1)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [id, state, ...details] = line.split(/\s+/);
          return { id, state, details: details.join(' ') };
        });
      return jsonResult({ devices });
    },

    async screenshot(args = {}) {
      const { stdout } = await adb(args, ['exec-out', 'screencap', '-p'], {
        encoding: 'buffer',
        maxBuffer: 1024 * 1024 * 30,
      });
      return imageResult(Buffer.from(stdout).toString('base64'));
    },

    async screenSize(args = {}) {
      const { stdout } = await adb(args, ['shell', 'wm', 'size']);
      return jsonResult(parseScreenSize(stdout));
    },

    async currentActivity(args = {}) {
      const { stdout } = await adb(args, ['shell', 'dumpsys', 'window'], { maxBuffer: 1024 * 1024 * 10 });
      return jsonResult(parseCurrentActivity(stdout));
    },

    async tap(args = {}) {
      const x = requireInteger('x', args.x);
      const y = requireInteger('y', args.y);
      await adb(args, ['shell', 'input', 'tap', x, y]);
      return textResult(`Tapped Android device at (${args.x}, ${args.y})`);
    },

    async swipe(args = {}) {
      await adb(args, [
        'shell',
        'input',
        'swipe',
        requireInteger('x1', args.x1),
        requireInteger('y1', args.y1),
        requireInteger('x2', args.x2),
        requireInteger('y2', args.y2),
        requireInteger('duration', args.duration ?? 300),
      ]);
      return textResult(`Swiped Android device from (${args.x1}, ${args.y1}) to (${args.x2}, ${args.y2})`);
    },

    async text(args = {}) {
      // Quoted: the device shell must see one literal argument.
      await adb(args, ['shell', 'input', 'text', shellQuote(escapeInputText(args.text ?? ''))]);
      return textResult(`Typed ${String(args.text ?? '').length} characters on Android device`);
    },

    async key(args = {}) {
      const key = requirePattern('key', args.key ?? '', /^[A-Za-z0-9_]+$/);
      await adb(args, ['shell', 'input', 'keyevent', key]);
      return textResult(`Sent Android key event ${args.key}`);
    },

    async launchApp(args = {}) {
      const pkg = requirePattern('package', args.package ?? '', /^[A-Za-z0-9_.]+$/);
      await adb(args, ['shell', 'monkey', '-p', shellQuote(pkg), '-c', 'android.intent.category.LAUNCHER', '1']);
      return textResult(`Launched Android package ${args.package}`);
    },

    async uiDump(args = {}) {
      const dumpPath = '/sdcard/window_dump.xml';
      await adb(args, ['shell', 'uiautomator', 'dump', dumpPath]);
      const { stdout } = await adb(args, ['shell', 'cat', dumpPath], { maxBuffer: 1024 * 1024 * 10 });
      return textResult(stdout);
    },

    async logcat(args = {}) {
      const lines = Math.max(1, Math.min(Number(args.lines ?? 200), 2000));
      const { stdout } = await adb(args, ['logcat', '-d', '-t', lines], { maxBuffer: 1024 * 1024 * 20 });
      return textResult(stdout);
    },
  };
}
