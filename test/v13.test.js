import test from 'node:test';
import assert from 'node:assert/strict';
import { createFrameGate, waitForChange, hashFrame } from '../src/frameGate.js';
import { createHttpServer, tokenMatches, validateToken } from '../src/http.js';
import { createRpcHandler } from '../src/rpc.js';

const TOKEN = 'x'.repeat(40);

// --- frame gate -------------------------------------------------------------

test('frame gate flags a duplicate frame inside the heartbeat window only', () => {
  let clock = 1000;
  const gate = createFrameGate({ hash: (b) => String(b), now: () => clock });
  gate.remember('h1');
  assert.equal(gate.isDuplicate('h1'), true);
  assert.equal(gate.isDuplicate('h2'), false);
  clock += 5000;
  assert.equal(gate.isDuplicate('h1'), false, 'past the heartbeat the same frame is worth resending');
  gate.reset();
  assert.equal(gate.isDuplicate('h1'), false, 'a reset gate has no baseline');
});

test('waitForChange resolves as soon as the frame hash moves', async () => {
  let frames = 0;
  const capture = async () => `frame-${frames++ < 3 ? 0 : 1}`;
  const result = await waitForChange({
    capture,
    hash: (value) => String(value),
    timeout_ms: 2000,
    interval_ms: 1,
    sleep: () => Promise.resolve(),
  });
  assert.equal(result.changed, true);
  assert.ok(result.frames >= 2);
});

test('waitForChange reports changed:false when nothing moves before the timeout', async () => {
  let clock = 0;
  const result = await waitForChange({
    capture: async () => 'same',
    hash: (value) => String(value),
    timeout_ms: 500,
    interval_ms: 100,
    now: () => (clock += 250),
    sleep: () => Promise.resolve(),
  });
  assert.equal(result.changed, false);
  assert.equal(result.hash, 'same');
});

test('hashFrame is stable and content-sensitive', () => {
  assert.equal(hashFrame(Buffer.from('a')), hashFrame(Buffer.from('a')));
  assert.notEqual(hashFrame(Buffer.from('a')), hashFrame(Buffer.from('b')));
});

// --- HTTP transport ----------------------------------------------------------

test('validateToken enforces length and printable ASCII', () => {
  assert.match(validateToken('short'), /at least 32/);
  assert.match(validateToken(`${'a'.repeat(40)} with space`), /printable ASCII|at least 32/);
  assert.equal(validateToken(TOKEN), null);
});

test('tokenMatches compares in constant time and rejects wrong shapes', () => {
  assert.equal(tokenMatches(`Bearer ${TOKEN}`, TOKEN), true);
  assert.equal(tokenMatches(`bearer ${TOKEN}`, TOKEN), true);
  assert.equal(tokenMatches(`Bearer ${'y'.repeat(40)}`, TOKEN), false);
  assert.equal(tokenMatches(TOKEN, TOKEN), false, 'missing Bearer prefix must fail');
  assert.equal(tokenMatches(undefined, TOKEN), false);
});

test('HTTP transport requires the bearer token and serves tools/list', async (t) => {
  const registry = { listTools: () => ({ tools: [{ name: 'x' }] }), callTool: async () => ({ content: [] }) };
  const respond = createRpcHandler({ registry, serverName: 'ndc', serverVersion: '9.9.9' });
  const http = createHttpServer({ respond, token: TOKEN });
  const address = await http.listen(0);
  t.after(() => http.close());
  const base = `http://127.0.0.1:${address.port}`;

  const unauthorized = await fetch(`${base}/mcp`, { method: 'POST', body: '{}' });
  assert.equal(unauthorized.status, 401);
  assert.match(unauthorized.headers.get('www-authenticate') ?? '', /Bearer/);

  const ok = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(ok.status, 200);
  const body = await ok.json();
  assert.deepEqual(body.result.tools, [{ name: 'x' }]);

  const notification = await fetch(`${base}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
  });
  assert.equal(notification.status, 202, 'a notification gets 202 and no body');

  const wrongPath = await fetch(`${base}/tools`, { headers: { authorization: `Bearer ${TOKEN}` } });
  assert.equal(wrongPath.status, 404);

  const health = await fetch(`${base}/healthz`);
  assert.equal(health.status, 200);
});

test('HTTP transport handles JSON-RPC batches and initialize negotiation', async (t) => {
  const registry = { listTools: () => ({ tools: [] }), callTool: async () => ({ content: [] }) };
  const respond = createRpcHandler({ registry, serverName: 'ndc', serverVersion: '1.2.3' });
  const http = createHttpServer({ respond, token: TOKEN });
  const address = await http.listen(0);
  t.after(() => http.close());

  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}` },
    body: JSON.stringify([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '1999-01-01' } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    ]),
  });
  const body = await response.json();
  assert.equal(body.length, 2);
  assert.equal(body[0].result.protocolVersion, '2025-06-18');
  assert.equal(body[0].result.serverInfo.version, '1.2.3');
});

test('createHttpServer refuses to start without a strong token', () => {
  assert.throws(() => createHttpServer({ respond: async () => null, token: 'weak' }), /at least 32/);
});

// --- desktop_find_text (word-level OCR) --------------------------------------

test('filterOcrWords filters by substring and keeps click coordinates', async () => {
  const { filterOcrWords } = await import('../src/tools.js');
  const words = [
    { text: 'Save', conf: 95, left: 10, top: 20, width: 40, height: 18, cx: 30, cy: 29 },
    { text: 'Cancel', conf: 92, left: 60, top: 20, width: 50, height: 18, cx: 85, cy: 29 },
  ];
  const matches = filterOcrWords(words, { text: 'sav' });
  assert.equal(matches.length, 1);
  assert.equal(matches[0].text, 'Save');
  assert.equal(matches[0].cx, 30);
  assert.equal(filterOcrWords(words, {}).length, 2);
  assert.equal(filterOcrWords(words, { limit: 1 }).length, 1);
  assert.equal(filterOcrWords(undefined, { text: 'x' }).length, 0);
});

// --- desktop_run_steps -------------------------------------------------------

test('desktop_run_steps runs steps in order and stops at the first failure', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const calls = [];
  const desktop = {
    ocr: async () => ({ content: [] }),
    wait: async () => { calls.push('wait'); return { content: [{ type: 'text', text: 'waited' }] }; },
    getScreenSize: async () => { calls.push('size'); return { content: [{ type: 'text', text: '{"width":100}' }] }; },
  };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const result = await registry.callTool('desktop_run_steps', {
    steps: [
      { tool: 'desktop_get_screen_size', args: {} },
      { tool: 'desktop_wait', args: { seconds: 0 } },
      { tool: 'desktop_does_not_exist', args: {} },
      { tool: 'desktop_wait', args: { seconds: 0 } },
    ],
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.planned, 4);
  assert.equal(payload.ran, 3, 'must stop at the unknown tool');
  assert.equal(payload.failed, true);
  assert.deepEqual(calls, ['size', 'wait']);
});

test('desktop_run_steps refuses to nest', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const backend = new Proxy({}, { get: () => async () => ({ content: [] }) });
  const registry = createToolRegistry({ desktop: backend, cua: backend, android: backend, codex: backend });
  const result = await registry.callTool('desktop_run_steps', {
    steps: [{ tool: 'desktop_run_steps', args: { steps: [{ tool: 'desktop_ocr' }] } }],
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.failed, true);
  assert.match(payload.results[0].summary, /cannot be nested/);
});

test('desktop_run_steps honours the dry-run gate on every step', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let moved = false;
  const desktop = { mouseMove: async () => { moved = true; return { content: [] }; } };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const result = await registry.callTool('desktop_run_steps', {
    steps: [{ tool: 'desktop_mouse_move', args: { x: 1, y: 2, dry_run: true } }],
  });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(moved, false, 'a dry-run step must not dispatch');
  assert.match(payload.results[0].summary, /dry_run/);
});

// --- confirm gate ------------------------------------------------------------

test('NEWEST_DC_REQUIRE_CONFIRM demands confirm:true before a dangerous tool runs', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let ran = false;
  const desktop = { terminal: async () => { ran = true; return { content: [{ type: 'text', text: 'ok' }] }; } };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const previous = process.env.NEWEST_DC_REQUIRE_CONFIRM;
  process.env.NEWEST_DC_REQUIRE_CONFIRM = 'desktop_terminal';
  try {
    const blocked = await registry.callTool('desktop_terminal', { command: 'echo hi' });
    assert.equal(ran, false);
    assert.match(blocked.content[0].text, /requires confirmation: re-call with confirm: true/);
    const allowed = await registry.callTool('desktop_terminal', { command: 'echo hi', confirm: true });
    assert.equal(ran, true);
    assert.equal(allowed.content[0].text, 'ok');
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_REQUIRE_CONFIRM;
    else process.env.NEWEST_DC_REQUIRE_CONFIRM = previous;
  }
});

// --- return_state + telemetry ------------------------------------------------

test('return_state appends an accessibility snapshot to an act tool', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const cua = {
    keyCombo: async () => ({ content: [{ type: 'text', text: '{"sent":true}' }] }),
    axTree: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ window: { pid: 5, window_id: 9, title: 'Editor', elements: [{ element_index: 1, role: 'AXButton', label: 'Save' }] } }) }],
    }),
  };
  const registry = createToolRegistry({ cua, desktop: {}, android: {}, codex: {} });
  const result = await registry.callTool('desktop_key_combo', { keys: ['cmd', 's'], return_state: true });
  const state = JSON.parse(result.content[result.content.length - 1].text);
  assert.equal(state.state.window.title, 'Editor');
  assert.equal(state.state.elements[0].label, 'Save');
});

test('telemetry counts calls per tool and logs only when enabled', async () => {
  const { createToolRegistry, telemetrySummary, resetTelemetry } = await import('../src/tools.js');
  resetTelemetry();
  const desktop = { ocr: async () => ({ content: [] }), getScreenSize: async () => { throw new Error('boom'); } };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  await registry.callTool('desktop_ocr', {});
  await registry.callTool('desktop_ocr', {});
  await registry.callTool('desktop_get_screen_size', {});
  const summary = telemetrySummary();
  assert.equal(summary.desktop_ocr.count, 2);
  assert.equal(summary.desktop_get_screen_size.errors, 1);
  assert.equal(registry.telemetry().desktop_ocr.count, 2);
});
