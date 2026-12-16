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

/**
 * Parse a uiautomator XML dump into nodes with screen coordinates.
 *
 * No XML library: the dump is a flat list of <node> elements with quoted
 * attributes and the repo ships zero npm dependencies. Structural fidelity
 * (bounds -> centre) matters more than parser generality.
 */
export function parseUiDump(xml) {
  const nodes = [];
  const nodePattern = /<node\b([^>]*)>/g;
  let match;
  while ((match = nodePattern.exec(String(xml ?? ''))) !== null) {
    const node = {};
    const attrPattern = /([\w-]+)="([^"]*)"/g;
    let attr;
    while ((attr = attrPattern.exec(match[1])) !== null) node[attr[1]] = attr[2];
    const bounds = /^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/.exec(node.bounds ?? '');
    if (!bounds) continue;
    const [x1, y1, x2, y2] = bounds.slice(1).map(Number);
    nodes.push({
      text: node.text || null,
      content_desc: node['content-desc'] || null,
      resource_id: node['resource-id'] || null,
      class: node.class || null,
      package: node.package || null,
      clickable: node.clickable === 'true',
      bounds: { x1, y1, x2, y2 },
      center: { x: Math.round((x1 + x2) / 2), y: Math.round((y1 + y2) / 2) },
    });
  }
  return nodes;
}

/** Filter parsed nodes by a case-insensitive substring across text/content-desc/resource-id. */
export function findUiNodes(nodes = [], { text, limit = 10 } = {}) {
  const needle = typeof text === 'string' ? text.trim().toLowerCase() : '';
  if (!needle) return [];
  const out = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    const haystack = [node.text, node.content_desc, node.resource_id].filter(Boolean).join(' ').toLowerCase();
    if (!haystack.includes(needle)) continue;
    out.push(node);
    if (out.length >= Math.max(1, Number(limit) || 10)) break;
  }
  return out;
}

// runAdb is injectable so the device-shell quoting rules can be tested
// without a phone attached.
export function createAndroidBackend(options = {}) {
  const adb = options.runAdb ?? runAdb;

  async function dumpUiXml(args = {}) {
    const dumpPath = '/sdcard/window_dump.xml';
    await adb(args, ['shell', 'uiautomator', 'dump', dumpPath]);
    const { stdout } = await adb(args, ['shell', 'cat', dumpPath], { maxBuffer: 1024 * 1024 * 10 });
    return stdout;
  }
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
      return textResult(await dumpUiXml(args));
    },

    async findText(args = {}) {
      const nodes = parseUiDump(await dumpUiXml(args));
      const matches = findUiNodes(nodes, { text: args.text, limit: args.limit ?? 10 });
      return jsonResult({ count: matches.length, total_nodes: nodes.length, matches });
    },

    async tapText(args = {}) {
      const nodes = parseUiDump(await dumpUiXml(args));
      const matches = findUiNodes(nodes, { text: args.text, limit: args.limit ?? 10 });
      if (!matches.length) throw new Error(`No Android UI node matches "${args.text}"`);
      if (matches.length > 1 && args.index === undefined) {
        throw new Error(`"${args.text}" matches ${matches.length} nodes; pass index (0-based) to pick one`);
      }
      const match = matches[Number(args.index ?? 0)];
      if (!match) throw new Error(`index ${args.index} is out of range (${matches.length} matches)`);
      await adb(args, ['shell', 'input', 'tap', String(match.center.x), String(match.center.y)]);
      const payload = {
        tapped: match.text ?? match.content_desc ?? match.resource_id,
        center: match.center,
        matches: matches.length,
      };
      // return_state parity with the desktop guard: re-dump after tapping so the
      // caller sees whether the screen actually moved.
      if (args.verify === true) {
        const after = parseUiDump(await dumpUiXml(args));
        const stillThere = findUiNodes(after, { text: args.text, limit: 1 }).length > 0;
        payload.state = {
          nodes: after.length,
          same_text_present: stillThere,
          top_texts: after.map((node) => node.text).filter(Boolean).slice(0, 5),
        };
      }
      return jsonResult(payload);
    },

    async logcat(args = {}) {
      const lines = Math.max(1, Math.min(Number(args.lines ?? 200), 2000));
      const { stdout } = await adb(args, ['logcat', '-d', '-t', lines], { maxBuffer: 1024 * 1024 * 20 });
      return textResult(stdout);
    },
  };
}
