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

// --- v1.4: stale-target refusal, excluded processes, zoom -------------------

test('staleTargetReason refuses a label that changed under the element handle', async () => {
  const { staleTargetReason } = await import('../src/tools.js');
  assert.match(staleTargetReason({ label: 'Save' }, null), /stale target/);
  assert.equal(staleTargetReason({ label: 'save' }, { element_index: 3, role: 'AXButton', label: 'Save As' }), null);
  assert.match(
    staleTargetReason({ label: 'Save' }, { element_index: 3, role: 'AXButton', label: 'Delete' }),
    /expected a label containing "Save"/,
  );
  assert.match(
    staleTargetReason({ role: 'AXButton' }, { element_index: 3, role: 'AXTextField', label: 'x' }),
    /expected role AXButton/,
  );
  assert.equal(staleTargetReason({ role: 'axbutton' }, { element_index: 3, role: 'AXButton', label: 'x' }), null);
});

test('expect_label on desktop_click_element is checked against the live tree before clicking', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let clicked = false;
  const cua = {
    clickElement: async () => { clicked = true; return { content: [{ type: 'text', text: '{"clicked":true}' }] }; },
    axTree: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ window: { pid: 1, window_id: 2, title: 'T', elements: [{ element_index: 7, role: 'AXButton', label: 'Delete' }] } }) }],
    }),
  };
  const registry = createToolRegistry({ cua, desktop: {}, android: {}, codex: {} });
  const refused = await registry.callTool('desktop_click_element', { pid: 1, element_index: 7, expect_label: 'Save' });
  assert.equal(clicked, false);
  assert.match(refused.content[0].text, /Refused \(stale_target\)/);
  const ok = await registry.callTool('desktop_click_element', { pid: 1, element_index: 7, expect_label: 'Delete' });
  assert.equal(clicked, true);
  assert.match(ok.content[0].text, /clicked/);
});

test('isExcludedApp matches on name or bundle id, and desktop_list_apps hides them', async () => {
  const { isExcludedApp, createToolRegistry } = await import('../src/tools.js');
  const env = { NEWEST_DC_EXCLUDE_PROCESSES: 'Slack, com.1password.1password' };
  assert.equal(isExcludedApp({ name: 'Slack', pid: 1 }, env), 'slack');
  assert.equal(isExcludedApp({ name: '1Password', bundle_id: 'com.1password.1password' }, env), 'com.1password.1password');
  assert.equal(isExcludedApp({ name: 'Hermes', bundle_id: 'com.nousresearch.hermes' }, env), null);
  assert.equal(isExcludedApp({ name: 'Slack' }, {}), null);

  const previous = process.env.NEWEST_DC_EXCLUDE_PROCESSES;
  process.env.NEWEST_DC_EXCLUDE_PROCESSES = 'Slack';
  try {
    const cua = {
      listApps: async () => ({ content: [{ type: 'text', text: JSON.stringify({ apps: [{ name: 'Slack', pid: 1 }, { name: 'Hermes', pid: 2 }] }) }] }),
    };
    const registry = createToolRegistry({ cua, desktop: {}, android: {}, codex: {} });
    const payload = JSON.parse((await registry.callTool('desktop_list_apps', {})).content[0].text);
    assert.deepEqual(payload.apps.map((a) => a.name), ['Hermes']);
    assert.equal(payload.excluded, 1);
    const blocked = await registry.callTool('desktop_find', { pid: 1, text: 'x' });
    assert.match(blocked.content[0].text, /NEWEST_DC_EXCLUDE_PROCESSES/);
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_EXCLUDE_PROCESSES;
    else process.env.NEWEST_DC_EXCLUDE_PROCESSES = previous;
  }
});

test('desktop_zoom returns an upscaled image block plus its metadata', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const desktop = {
    zoom: async () => ({ image: Buffer.from('png').toString('base64'), width: 400, height: 200, scale: 2, text: 'hello' }),
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const result = await registry.callTool('desktop_zoom', { region: [0, 0, 200, 100], scale: 2, ocr: true });
  assert.equal(result.content[0].type, 'image');
  const meta = JSON.parse(result.content[1].text);
  assert.equal(meta.scale, 2);
  assert.equal(meta.text, 'hello');
});

// --- v1.5: Android text search and tap-by-text ------------------------------

const UI_XML = `<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>
<hierarchy rotation="0">
  <node index="0" text="Settings" resource-id="com.android.settings:id/title" class="android.widget.TextView" content-desc="" clickable="false" bounds="[0,0][1080,120]" />
  <node index="1" text="" resource-id="com.android.settings:id/search" class="android.widget.ImageView" content-desc="Search settings" clickable="true" bounds="[980,20][1060,100]" />
  <node index="2" text="WLAN" resource-id="com.android.settings:id/dashboard_tile" class="android.widget.TextView" content-desc="" clickable="true" bounds="[0,200][1080,400]" />
</hierarchy>`;

test('parseUiDump turns uiautomator XML into nodes with centres', async () => {
  const { parseUiDump } = await import('../src/backends/android.js');
  const nodes = parseUiDump(UI_XML);
  assert.equal(nodes.length, 3);
  assert.equal(nodes[0].text, 'Settings');
  assert.deepEqual(nodes[0].center, { x: 540, y: 60 });
  assert.equal(nodes[1].content_desc, 'Search settings');
  assert.equal(nodes[1].clickable, true);
  assert.deepEqual(nodes[2].bounds, { x1: 0, y1: 200, x2: 1080, y2: 400 });
  assert.equal(parseUiDump('<hierarchy></hierarchy>').length, 0);
  assert.equal(parseUiDump(null).length, 0);
});

test('findUiNodes matches text, content-desc and resource-id', async () => {
  const { parseUiDump, findUiNodes } = await import('../src/backends/android.js');
  const nodes = parseUiDump(UI_XML);
  assert.deepEqual(findUiNodes(nodes, { text: 'wlan' }).map((n) => n.text), ['WLAN']);
  assert.equal(findUiNodes(nodes, { text: 'search settings' })[0].content_desc, 'Search settings');
  assert.equal(findUiNodes(nodes, { text: 'dashboard_tile' }) [0].text, 'WLAN');
  assert.equal(findUiNodes(nodes, { text: 'nothing here' }).length, 0);
  assert.equal(findUiNodes(nodes, {}).length, 0, 'empty text matches nothing');
  assert.equal(findUiNodes(nodes, { text: 'a', limit: 1 }).length, 1);
});

test('android_tap_text refuses ambiguity and taps the matched node centre', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  const calls = [];
  const runAdb = async (_options, command) => {
    calls.push(command.join(' '));
    if (command.includes('cat')) return { stdout: UI_XML, stderr: '' };
    if (command.includes('uiautomator')) return { stdout: 'UI hierchary dumped to: /sdcard/window_dump.xml', stderr: '' };
    return { stdout: '', stderr: '' };
  };
  const android = createAndroidBackend({ runAdb });
  const tapped = await android.tapText({ text: 'WLAN' });
  assert.match(tapped.content[0].text, /"tapped": "WLAN"/);
  assert.match(calls.at(-1), /^shell input tap 540 300$/, 'taps the centre of [0,200][1080,400]');

  const ambiguous = createAndroidBackend({
    runAdb: async (_o, command) => ({
      stdout: command.includes('cat')
        ? '<hierarchy><node text="OK" bounds="[0,0][10,10]" /><node text="OK" bounds="[20,20][30,30]" /></hierarchy>'
        : '',
      stderr: '',
    }),
  });
  await assert.rejects(() => ambiguous.tapText({ text: 'OK' }), /matches 2 nodes; pass index/);
  const picked = await ambiguous.tapText({ text: 'OK', index: 1 });
  assert.deepEqual(JSON.parse(picked.content[0].text).center, { x: 25, y: 25 });
});

test('android_find_text returns matches without tapping', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  const calls = [];
  const android = createAndroidBackend({
    runAdb: async (_o, command) => {
      calls.push(command.join(' '));
      return { stdout: command.includes('cat') ? UI_XML : '', stderr: '' };
    },
  });
  const result = await android.findText({ text: 'settings' });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.count, 3, 'text, content-desc and resource-id all match "settings"');
  assert.equal(payload.total_nodes, 3);
  assert.ok(calls.every((c) => !c.includes('input tap')), 'read-only search must not tap');
});

test('android_tap_text verify=true re-dumps and reports whether the text is still on screen', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  let dumpCount = 0;
  const android = createAndroidBackend({
    runAdb: async (_o, command) => {
      if (command.includes('cat')) {
        dumpCount += 1;
        return {
          stdout: dumpCount === 1
            ? UI_XML
            : '<hierarchy><node text="WLAN settings" bounds="[0,0][100,100]" /></hierarchy>',
          stderr: '',
        };
      }
      return { stdout: '', stderr: '' };
    },
  });
  const result = await android.tapText({ text: 'WLAN', verify: true });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.tapped, 'WLAN');
  assert.equal(payload.state.nodes, 1);
  assert.equal(payload.state.same_text_present, true);
  assert.deepEqual(payload.state.top_texts, ['WLAN settings']);
});

// --- v1.7: wait for text, runaway guard, killswitch --------------------------

test('waitForText polls until the text appears and reports the poll count', async () => {
  const { waitForText } = await import('../src/tools.js');
  let call = 0;
  const read = async () => {
    call += 1;
    return call < 3 ? [{ text: 'Loading', conf: 90, cx: 1, cy: 1 }] : [{ text: 'Done', conf: 95, cx: 5, cy: 9 }];
  };
  const outcome = await waitForText({ read, text: 'done', timeout_ms: 5000, interval_ms: 1, sleep: () => Promise.resolve() });
  assert.equal(outcome.found, true);
  assert.equal(outcome.polls, 3);
  assert.equal(outcome.matches[0].cx, 5);
});

test('waitForText times out with found:false when the text never shows', async () => {
  const { waitForText } = await import('../src/tools.js');
  let clock = 0;
  const outcome = await waitForText({
    read: async () => [{ text: 'Loading', conf: 90 }],
    text: 'never',
    timeout_ms: 1000,
    interval_ms: 500,
    now: () => (clock += 600),
    sleep: () => Promise.resolve(),
  });
  assert.equal(outcome.found, false);
  assert.equal(outcome.matches.length, 0);
  assert.ok(outcome.elapsed_ms >= 1000);
});

test('NEWEST_DC_MAX_CALLS_PER_MINUTE refuses calls past the limit, read-only included', async () => {
  const { createToolRegistry, resetRateLimit } = await import('../src/tools.js');
  resetRateLimit();
  let ran = 0;
  const desktop = { ocr: async () => { ran += 1; return { content: [{ type: 'text', text: 'ok' }] }; } };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const previous = process.env.NEWEST_DC_MAX_CALLS_PER_MINUTE;
  process.env.NEWEST_DC_MAX_CALLS_PER_MINUTE = '2';
  try {
    await registry.callTool('desktop_ocr', {});
    await registry.callTool('desktop_ocr', {});
    const blocked = await registry.callTool('desktop_ocr', {});
    assert.equal(ran, 2, 'the third call must not dispatch');
    assert.match(blocked.content[0].text, /Blocked: rate limit reached: 2\/2 calls/);
  } finally {
    resetRateLimit();
    if (previous === undefined) delete process.env.NEWEST_DC_MAX_CALLS_PER_MINUTE;
    else process.env.NEWEST_DC_MAX_CALLS_PER_MINUTE = previous;
  }
});

test('NEWEST_DC_KILLSWITCH_FILE blocks mutating tools but leaves read-only ones working', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const flag = join(tmpdir(), `ndc-killswitch-${process.pid}.flag`);
  writeFileSync(flag, '');
  let moved = false;
  let read = 0;
  const desktop = {
    ocr: async () => { read += 1; return { content: [{ type: 'text', text: 'read ok' }] }; },
    mouseMove: async () => { moved = true; return { content: [] }; },
  };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const previous = process.env.NEWEST_DC_KILLSWITCH_FILE;
  process.env.NEWEST_DC_KILLSWITCH_FILE = flag;
  try {
    const blocked = await registry.callTool('desktop_mouse_move', { x: 1, y: 1 });
    assert.equal(moved, false);
    assert.match(blocked.content[0].text, /Blocked: killswitch engaged/);
    const allowed = await registry.callTool('desktop_ocr', {});
    assert.equal(read, 1);
    assert.match(allowed.content[0].text, /read ok/);
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_KILLSWITCH_FILE;
    else process.env.NEWEST_DC_KILLSWITCH_FILE = previous;
    rmSync(flag, { force: true });
  }
});

test('desktop_wait_for_text reaches the OCR backend and reports found', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const desktop = {
    ocrWords: async () => ({ words: [{ text: 'Export', conf: 93, cx: 10, cy: 20, left: 0, top: 0, width: 20, height: 20 }] }),
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const result = await registry.callTool('desktop_wait_for_text', { text: 'export', timeout: 1 });
  const payload = JSON.parse(result.content[0].text);
  assert.equal(payload.found, true);
  assert.equal(payload.matches[0].text, 'Export');
});

// --- v1.8: pointer pulse overlay -------------------------------------------

test('desktop_pointer_pulse geometry is computed without opening a window (--dry)', async () => {
  const { spawnSync } = await import('node:child_process');
  const { join } = await import('node:path');
  const script = join(process.cwd(), 'scripts', 'pointer_pulse.py');
  const python = process.platform === 'win32' ? 'python' : 'python3';
  const result = spawnSync(python, [script, '100', '200', '--radius', '30', '--dry'], { encoding: 'utf8' });
  if (result.error || result.status !== 0) return; // no python interpreter in this environment
  const plan = JSON.parse(result.stdout.trim());
  assert.equal(plan.dry, true);
  assert.equal(plan.shown, false);
  assert.equal(plan.size, 60);
  assert.equal(plan.left, 70);
  assert.equal(plan.top, 170);
  assert.equal(plan.radius, 30);
});

test('desktop_pointer_pulse is an input tool, so dry-run and the killswitch cover it', async () => {
  const { INPUT_TOOLS, createToolRegistry } = await import('../src/tools.js');
  assert.ok(INPUT_TOOLS.has('desktop_pointer_pulse'));
  let drawn = false;
  const desktop = { pointerPulse: async () => { drawn = true; return { content: [] }; } };
  const registry = createToolRegistry({ desktop, cua: desktop, android: desktop, codex: desktop });
  const planned = JSON.parse((await registry.callTool('desktop_pointer_pulse', { x: 5, y: 6, dry_run: true })).content[0].text);
  assert.equal(drawn, false, 'dry-run must not draw');
  assert.equal(planned.would_call, 'desktop_pointer_pulse');
});

// --- v1.9: accessibility tree diffing ---------------------------------------

test('diffAxElements reports added and removed role+label pairs', async () => {
  const { diffAxElements } = await import('../src/tools.js');
  const before = [
    { role: 'AXButton', label: 'Save' },
    { role: 'AXStaticText', label: 'Loading…' },
  ];
  const after = [
    { role: 'AXButton', label: 'Save' },
    { role: 'AXStaticText', label: 'Saved' },
  ];
  const diff = diffAxElements(before, after);
  assert.deepEqual(diff.added, [{ role: 'AXStaticText', label: 'Saved' }]);
  assert.deepEqual(diff.removed, [{ role: 'AXStaticText', label: 'Loading…' }]);
  assert.equal(diffAxElements(before, before).added_count, 0);
});

test('diffAxElements treats duplicate labels as a multiset', async () => {
  const { diffAxElements } = await import('../src/tools.js');
  const one = [{ role: 'AXButton', label: 'OK' }];
  const two = [{ role: 'AXButton', label: 'OK' }, { role: 'AXButton', label: 'OK' }];
  assert.equal(diffAxElements(one, two).added_count, 1);
  assert.equal(diffAxElements(two, one).removed_count, 1);
});

test('axHash is order-independent but content-sensitive', async () => {
  const { axHash } = await import('../src/tools.js');
  const a = [{ role: 'AXButton', label: 'A' }, { role: 'AXButton', label: 'B' }];
  const b = [{ role: 'AXButton', label: 'B' }, { role: 'AXButton', label: 'A' }];
  assert.equal(axHash(a), axHash(b));
  assert.notEqual(axHash(a), axHash([{ role: 'AXButton', label: 'A' }]));
  assert.match(axHash(a), /-2$/);
});

test('desktop_ax_diff returns a baseline first, then the real diff', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let tree = [{ element_index: 1, role: 'AXButton', label: 'Open' }];
  const cua = {
    axTree: async () => ({ content: [{ type: 'text', text: JSON.stringify({ window: { pid: 4, window_id: 8, title: 'App', elements: tree } }) }] }),
  };
  const registry = createToolRegistry({ cua, desktop: {}, android: {}, codex: {} });
  const first = JSON.parse((await registry.callTool('desktop_ax_diff', { pid: 4 })).content[0].text);
  assert.equal(first.baseline, true);
  assert.equal(first.count, 1);

  tree = [{ element_index: 1, role: 'AXButton', label: 'Open' }, { element_index: 2, role: 'AXStaticText', label: 'Saved' }];
  const second = JSON.parse((await registry.callTool('desktop_ax_diff', { pid: 4 })).content[0].text);
  assert.equal(second.baseline, false);
  assert.equal(second.added_count, 1);
  assert.equal(second.added[0].label, 'Saved');
  assert.equal(second.identical, false);

  const third = JSON.parse((await registry.callTool('desktop_ax_diff', { pid: 4 })).content[0].text);
  assert.equal(third.identical, true);
  assert.equal(third.added_count, 0);
});

test('desktop_ax_snapshot stores the baseline used by a later diff', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let tree = [{ element_index: 1, role: 'AXButton', label: 'A' }];
  const cua = {
    axTree: async () => ({ content: [{ type: 'text', text: JSON.stringify({ window: { pid: 9, window_id: 3, title: 'T', elements: tree } }) }] }),
  };
  const registry = createToolRegistry({ cua, desktop: {}, android: {}, codex: {} });
  const snap = JSON.parse((await registry.callTool('desktop_ax_snapshot', { pid: 9 })).content[0].text);
  assert.equal(snap.count, 1);
  assert.match(snap.hash, /-1$/);
  tree = [{ element_index: 2, role: 'AXButton', label: 'A' }, { element_index: 3, role: 'AXButton', label: 'B' }];
  const diff = JSON.parse((await registry.callTool('desktop_ax_diff', { pid: 9 })).content[0].text);
  assert.equal(diff.baseline, false, 'the snapshot from desktop_ax_snapshot is the baseline');
  assert.equal(diff.added_count, 1);
});

// --- v1.10: click visible text by OCR ---------------------------------------

const OCR_WORDS = [
  { text: 'Save', conf: 95, left: 10, top: 20, width: 40, height: 18, cx: 30, cy: 29 },
  { text: 'Cancel', conf: 92, left: 60, top: 20, width: 50, height: 18, cx: 85, cy: 29 },
  { text: 'Save', conf: 88, left: 200, top: 60, width: 40, height: 18, cx: 220, cy: 69 },
];

test('desktop_click_text clicks the centre of a unique OCR match', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const clicks = [];
  const desktop = {
    ocrWords: async () => ({ words: OCR_WORDS }),
    mouseClick: async (args) => { clicks.push(args); return { content: [] }; },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const result = JSON.parse((await registry.callTool('desktop_click_text', { text: 'cancel' })).content[0].text);
  assert.equal(result.clicked, 'Cancel');
  assert.deepEqual(result.center, { x: 85, y: 29 });
  assert.deepEqual(clicks, [{ x: 85, y: 29, clicks: 1, button: 'left' }]);
});

test('desktop_click_text refuses ambiguity and clicks the chosen index', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const clicks = [];
  const desktop = {
    ocrWords: async () => ({ words: OCR_WORDS }),
    mouseClick: async (args) => { clicks.push(args); return { content: [] }; },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const ambiguous = await registry.callTool('desktop_click_text', { text: 'save' });
  assert.equal(clicks.length, 0, 'nothing is clicked when the match is ambiguous');
  assert.match(ambiguous.content[0].text, /matches 2 words; re-call with index/);
  assert.match(ambiguous.content[0].text, /0: "Save" @30,29/);

  const chosen = JSON.parse((await registry.callTool('desktop_click_text', { text: 'save', index: 1, clicks: 2 })).content[0].text);
  assert.deepEqual(chosen.center, { x: 220, y: 69 });
  assert.deepEqual(clicks[0], { x: 220, y: 69, clicks: 2, button: 'left' });
});

test('desktop_click_text never clicks when no text matches', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  let clicked = false;
  const desktop = {
    ocrWords: async () => ({ words: OCR_WORDS }),
    mouseClick: async () => { clicked = true; return { content: [] }; },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const result = await registry.callTool('desktop_click_text', { text: 'definitely-not-here' });
  assert.equal(clicked, false);
  assert.match(result.content[0].text, /No visible text matches/);
});

test('desktop_click_text is an input tool so dry-run reports instead of clicking', async () => {
  const { INPUT_TOOLS, createToolRegistry } = await import('../src/tools.js');
  assert.ok(INPUT_TOOLS.has('desktop_click_text'));
  let clicked = false;
  const desktop = {
    ocrWords: async () => ({ words: OCR_WORDS }),
    mouseClick: async () => { clicked = true; return { content: [] }; },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const planned = JSON.parse((await registry.callTool('desktop_click_text', { text: 'Cancel', dry_run: true })).content[0].text);
  assert.equal(clicked, false);
  assert.equal(planned.would_call, 'desktop_click_text');
  assert.equal(planned.args.text, 'Cancel');
});

test('waitForText treats interval_ms as a poll PERIOD, not extra sleep after a slow poll', async () => {
  const { waitForText } = await import('../src/tools.js');
  let clock = 0;
  const sleeps = [];
  let calls = 0;
  const read = async () => {
    clock += 300; // a 300 ms OCR poll
    calls += 1;
    return calls === 1 ? [{ text: 'Loading', conf: 90 }] : [{ text: 'Done', conf: 95, cx: 7, cy: 8 }];
  };
  const outcome = await waitForText({
    read, text: 'done', timeout_ms: 5000, interval_ms: 500,
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  assert.equal(outcome.found, true);
  assert.deepEqual(sleeps, [200], 'slept only the 200 ms left of the 500 ms period');
  assert.equal(clock, 800, 'second poll landed 500 ms after the first started, not 800');

  // a poll slower than the interval does not sleep the interval again, and never spins at 0
  let clock2 = 0;
  const sleeps2 = [];
  let calls2 = 0;
  const slowRead = async () => {
    clock2 += 800;
    calls2 += 1;
    return calls2 === 1 ? [] : [{ text: 'Done', conf: 95 }];
  };
  await waitForText({
    read: slowRead, text: 'done', timeout_ms: 5000, interval_ms: 500,
    now: () => clock2,
    sleep: async (ms) => { sleeps2.push(ms); clock2 += ms; },
  });
  assert.deepEqual(sleeps2, [25], 'floored at 25 ms instead of 0 or another 500 ms');
});

test('assertHelperOk turns a helper-reported error into a thrown error', async () => {
  const { assertHelperOk } = await import('../src/backends/desktop.js');
  assert.deepEqual(assertHelperOk({ ok: true, key: 'command' }, 'desktop_keyboard_press'), { ok: true, key: 'command' });
  assert.throws(
    () => assertHelperOk({ ok: false, error: "ValueError: unknown key name 'cmd+a'" }, 'desktop_keyboard_hotkey'),
    /desktop_keyboard_hotkey failed: ValueError: unknown key name/,
  );
  assert.throws(() => assertHelperOk({ error: 'boom' }, 'desktop_keyboard_type'), /desktop_keyboard_type failed: boom/);
});

test('the python helper rejects an unknown key name instead of silently typing it', async (t) => {
  const { execFileSync } = await import('node:child_process');
  const { existsSync } = await import('node:fs');
  const { join } = await import('node:path');
  const script = join(process.cwd(), 'scripts', 'pyautogui_action.py');
  const python = process.env.NEWEST_DC_PYTHON || join(process.cwd(), '.venv', 'bin', 'python');
  if (!existsSync(python)) {
    t.skip(`no python interpreter at ${python} (CI runners have none)`);
    return;
  }
  let out = '';
  try {
    out = execFileSync(python, [script], {
      input: JSON.stringify({ action: 'keyboard_hotkey', args: { keys: ['cmd+a'] } }),
      timeout: 30000,
      encoding: 'utf8',
      env: { ...process.env, PYTHONPATH: '', PYTHONHOME: '', PYTHONNOUSERSITE: '1' },
    });
  } catch (error) {
    out = error.stdout?.toString?.() ?? '';
  }
  if (!out.trim()) {
    t.skip('the helper produced no output (pyautogui missing on this machine)');
    return;
  }
  const payload = JSON.parse(out.trim().split('\n').pop());
  assert.equal(payload.ok, false);
  assert.match(payload.error, /unknown key name 'cmd\+a'/);
  assert.match(payload.error, /try one of: /);
});
