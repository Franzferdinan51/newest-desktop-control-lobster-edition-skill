import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { parseStructuredContent, validateToolArgs, createToolRegistry } from '../src/tools.js';
import { runFileWithInput } from '../src/process.js';

function requestServer(messages, { expect = messages.length, timeoutMs = 5000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', ['src/server.js'], {
      cwd: new URL('..', import.meta.url),
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`server timeout: ${stderr}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
      const lines = stdout.trim().split('\n').filter(Boolean);
      if (lines.length >= expect) {
        clearTimeout(timer);
        child.kill('SIGTERM');
        resolve(lines.map((line) => JSON.parse(line)));
      }
    });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.on('error', (error) => { clearTimeout(timer); reject(error); });
    for (const message of messages) child.stdin.write(`${JSON.stringify(message)}\n`);
  });
}

// --- argument validation ---------------------------------------------------

test('validateToolArgs reports a missing required argument', () => {
  const spec = { name: 'x', inputSchema: { type: 'object', properties: { keys: { type: 'array', items: { type: 'string' } } }, required: ['keys'] } };
  assert.equal(validateToolArgs(spec, {}), "missing required argument 'keys'");
  assert.equal(validateToolArgs(spec, { keys: ['cmd', 'c'] }), null);
});

test('validateToolArgs reports a type mismatch with the actual type', () => {
  const spec = { name: 'x', inputSchema: { type: 'object', properties: { x: { type: 'integer' }, name: { type: 'string' } }, required: [] } };
  assert.equal(validateToolArgs(spec, { x: 'abc' }), "argument 'x' must be integer, got string");
  assert.equal(validateToolArgs(spec, { x: 1.5 }), "argument 'x' must be integer, got number");
  assert.equal(validateToolArgs(spec, { x: 3, name: 'ok' }), null);
});

test('validateToolArgs checks array item types', () => {
  const spec = { name: 'x', inputSchema: { type: 'object', properties: { region: { type: 'array', items: { type: 'integer' } } }, required: [] } };
  assert.equal(validateToolArgs(spec, { region: [0, 0, 'w', 10] }), "argument 'region[2]' must be integer");
});

test('callTool rejects invalid arguments before touching the backend', async () => {
  let called = false;
  const backend = new Proxy({}, { get: () => async () => { called = true; return { content: [] }; } });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const result = await registry.callTool('desktop_keyboard_hotkey', {});
  assert.equal(called, false, 'backend must not be called for invalid arguments');
  assert.match(result.content[0].text, /Invalid arguments for desktop_keyboard_hotkey/);
});

// --- structured content parsing (som_capture / capture_after) --------------

test('parseStructuredContent reads fields out of an MCP text block', () => {
  const shaped = { content: [{ type: 'text', text: JSON.stringify({ title: 'Blender', count: 3, elements: [{ label: 'a' }] }) }, { type: 'image', data: 'x', mimeType: 'image/png' }] };
  const parsed = parseStructuredContent(shaped);
  assert.equal(parsed.title, 'Blender');
  assert.equal(parsed.count, 3);
  assert.equal(parseStructuredContent({ content: [] }).title, undefined);
  assert.equal(parseStructuredContent({ content: [{ type: 'text', text: 'not json' }] }).x, undefined);
});

test('click_element capture_after includes the follow-up snapshot', async () => {
  const click = async () => ({ content: [{ type: 'text', text: JSON.stringify({ clicked: true }) }] });
  const somCapture = async () => ({
    content: [
      { type: 'text', text: JSON.stringify({ title: 'Window A', count: 2, elements: [{ element_index: 1 }, { element_index: 2 }] }) },
      { type: 'image', data: 'aGk=', mimeType: 'image/png' },
    ],
  });
  const cua = new Proxy({ clickElement: click, somCapture }, { get: (t, k) => (t[k] ?? (async () => ({ content: [] }))) });
  const registry = createToolRegistry({ cua, desktop: cua, android: cua, codex: cua });
  const result = await registry.callTool('desktop_click_element', { element_index: 1, capture_after: true });
  const after = result.content.map((block) => JSON.parse(block.text)).find((entry) => entry.capture_after);
  assert.ok(after, 'capture_after block missing');
  assert.equal(after.capture_after.title, 'Window A');
  assert.equal(after.capture_after.elements.length, 2);
  assert.equal(after.capture_after.count, 2);
});

// --- process hardening -----------------------------------------------------

test('runFileWithInput survives a child that exits before reading stdin (EPIPE)', async () => {
  const result = await runFileWithInput(process.execPath, ['-e', 'process.exit(0)'], 'x'.repeat(512 * 1024), { timeout: 5000 });
  assert.equal(result.stdout.length, 0);
});

test('runFileWithInput rejects when the helper floods past maxBuffer', async () => {
  await assert.rejects(
    () => runFileWithInput(process.execPath, ['-e', "process.stdout.write('x'.repeat(4000000))"], '', { timeout: 5000, maxBuffer: 1024 }),
    /more than 1024 bytes/,
  );
});

// --- protocol handling -----------------------------------------------------

test('initialize negotiates an unsupported protocol version down to the default', async () => {
  const [response] = await requestServer([
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
  ]);
  assert.equal(response.result.protocolVersion, '2025-06-18');
});

test('a notification gets no response and does not crash the server', async () => {
  const [response] = await requestServer([
    { jsonrpc: '2.0', method: 'notifications/bogus', params: {} },
    { jsonrpc: '2.0', id: 7, method: 'ping' },
  ], { expect: 1 });
  assert.equal(response.id, 7);
});

test('resources/list and prompts/list answer with empty lists', async () => {
  const responses = await requestServer([
    { jsonrpc: '2.0', id: 1, method: 'resources/list' },
    { jsonrpc: '2.0', id: 2, method: 'prompts/list' },
  ]);
  assert.deepEqual(responses[0].result, { resources: [] });
  assert.deepEqual(responses[1].result, { prompts: [] });
});

// --- server-side tool policy (audit finding: dangerous tools had no gating) --

test('toolPolicyReason blocks dangerous tools under no-dangerous', async () => {
  const { toolPolicyReason } = await import('../src/tools.js');
  const env = { NEWEST_DC_TOOL_POLICY: 'no-dangerous' };
  assert.match(toolPolicyReason('desktop_terminal', env), /no-dangerous/);
  assert.equal(toolPolicyReason('desktop_screenshot', env), null);
});

test('toolPolicyReason readonly blocks input and dangerous tools', async () => {
  const { toolPolicyReason } = await import('../src/tools.js');
  const env = { NEWEST_DC_TOOL_POLICY: 'readonly' };
  assert.match(toolPolicyReason('desktop_mouse_click', env), /readonly/);
  assert.match(toolPolicyReason('desktop_terminal', env), /readonly/);
  assert.equal(toolPolicyReason('desktop_ocr', env), null);
});

test('NEWEST_DC_ALLOWED_TOOLS acts as an allowlist', async () => {
  const { toolPolicyReason } = await import('../src/tools.js');
  const env = { NEWEST_DC_ALLOWED_TOOLS: 'desktop_ocr, desktop_screenshot' };
  assert.equal(toolPolicyReason('desktop_ocr', env), null);
  assert.match(toolPolicyReason('desktop_terminal', env), /not in NEWEST_DC_ALLOWED_TOOLS/);
});

test('callTool refuses a blocked tool without calling the backend', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let called = false;
  const backend = new Proxy({}, { get: () => async () => { called = true; return { content: [] }; } });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const previous = process.env.NEWEST_DC_TOOL_POLICY;
  process.env.NEWEST_DC_TOOL_POLICY = 'no-dangerous';
  try {
    const result = await registry.callTool('desktop_terminal', { command: 'echo hi' });
    assert.equal(called, false);
    assert.match(result.content[0].text, /Blocked: tool 'desktop_terminal'/);
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_TOOL_POLICY;
    else process.env.NEWEST_DC_TOOL_POLICY = previous;
  }
});

// --- desktop_find: accessibility search (Freefall-style element handles) -----

test('findElements filters by text across role/label/value, and by role', async () => {
  const { findElements } = await import('../src/tools.js');
  const elements = [
    { element_index: 1, role: 'AXButton', label: 'Save', frame: { x: 1, y: 2, w: 3, h: 4 } },
    { element_index: 2, role: 'AXTextField', label: 'Name', value: 'untitled' },
    { element_index: 3, role: 'AXButton', label: 'Cancel' },
  ];
  assert.deepEqual(findElements(elements, { text: 'save' }).map((m) => m.element_index), [1]);
  assert.deepEqual(findElements(elements, { text: 'UNTITLED' }).map((m) => m.element_index), [2]);
  assert.deepEqual(findElements(elements, { role: 'AXButton' }).map((m) => m.element_index), [1, 3]);
  assert.deepEqual(findElements(elements, { role: 'button', text: 'cancel' }).map((m) => m.element_index), [3]);
  assert.equal(findElements(elements, { limit: 1 }).length, 1);
  assert.equal(findElements(undefined, { text: 'x' }).length, 0);
});

test('desktop_find returns element handles from a single axTree call', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const axTree = async () => ({
    content: [{
      type: 'text',
      text: JSON.stringify({
        apps: [],
        window: { pid: 99, window_id: 7, title: 'Blender', elements: [
          { element_index: 4, role: 'AXButton', label: 'Render' },
          { element_index: 5, role: 'AXStaticText', label: 'Frame 1' },
        ] },
      }),
    }],
  });
  const cua = new Proxy({ axTree }, { get: (t, k) => (t[k] ?? (async () => ({ content: [] }))) });
  const registry = createToolRegistry({ cua, desktop: cua, android: cua, codex: cua });
  const result = await registry.callTool('desktop_find', { pid: 99, text: 'render' });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.window.title, 'Blender');
  assert.equal(payload.scanned, 2);
  assert.equal(payload.count, 1);
  assert.equal(payload.matches[0].element_index, 4);
});

// --- dry-run mode ------------------------------------------------------------

test('dry-run reports the call without dispatching it', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let called = false;
  const backend = new Proxy({}, { get: () => async () => { called = true; return { content: [] }; } });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const result = await registry.callTool('desktop_mouse_click', { x: 10, y: 20, dry_run: true });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(called, false, 'dry-run must not touch the backend');
  assert.equal(payload.dry_run, true);
  assert.equal(payload.would_call, 'desktop_mouse_click');
  assert.deepEqual(payload.args, { x: 10, y: 20 });
});

test('NEWEST_DC_DRY_RUN blocks dangerous calls too, but still runs read-only tools', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const seen = [];
  const backend = new Proxy({}, { get: (_t, name) => async () => { seen.push(String(name)); return { content: [] }; } });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const previous = process.env.NEWEST_DC_DRY_RUN;
  process.env.NEWEST_DC_DRY_RUN = '1';
  try {
    const dangerous = JSON.parse((await registry.callTool('desktop_terminal', { command: 'echo hi' })).content[0].text);
    assert.equal(dangerous.dry_run, true);
    assert.equal(dangerous.would_call, 'desktop_terminal');
    await registry.callTool('desktop_ocr', {});
    assert.deepEqual(seen, ['ocr'], 'read-only tools must still run in dry-run mode');
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_DRY_RUN;
    else process.env.NEWEST_DC_DRY_RUN = previous;
  }
});

// --- file path policy --------------------------------------------------------

test('filePathPolicyReason refuses key material and honours NEWEST_DC_FILE_ROOTS', async () => {
  const { filePathPolicyReason } = await import('../src/tools.js');
  const os = await import('node:os');
  assert.match(filePathPolicyReason('~/.ssh/id_ed25519'), /protected location/);
  assert.match(filePathPolicyReason(`${os.homedir()}/.hermes/secrets/cannaai_api_token`), /protected location/);
  assert.match(filePathPolicyReason(`${os.homedir()}/Library/Keychains/login.keychain-db`), /protected location/);
  assert.equal(filePathPolicyReason('/tmp/notes.txt'), null);
  const env = { NEWEST_DC_FILE_ROOTS: '/tmp/workspace' };
  assert.equal(filePathPolicyReason('/tmp/workspace/a.txt', env), null);
  assert.match(filePathPolicyReason('/etc/hosts', env), /outside NEWEST_DC_FILE_ROOTS/);
});

test('callTool blocks desktop_file_read of a protected path without calling the backend', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let called = false;
  const backend = new Proxy({}, { get: () => async () => { called = true; return { content: [] }; } });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const result = await registry.callTool('desktop_file_read', { path: '~/.ssh/id_rsa' });
  assert.equal(called, false);
  assert.match(result.content[0].text, /Blocked: path is inside a protected location/);
});
