import test from 'node:test';
import assert from 'node:assert/strict';
import { createToolRegistry, rankOcrMatches } from '../src/tools.js';

const words = (list) => ({
  content: [{
    type: 'text',
    text: JSON.stringify({
      engine: 'vision',
      words: list.map(([text, cx, cy, conf = 99]) => ({ text, left: cx - 10, top: cy - 5, width: 20, height: 10, cx, cy, conf })),
    }),
  }],
});

function registryWith({ ocr, activeWindow = null, clicks = [] }) {
  const desktop = {
    ocrWords: async () => ocr,
    mouseClick: async (args) => { clicks.push(args); return { content: [{ type: 'text', text: '{"ok":true}' }] }; },
    getActiveWindow: async () => {
      if (!activeWindow) throw new Error('should not be called');
      return { content: [{ type: 'text', text: JSON.stringify(activeWindow) }] };
    },
  };
  return { registry: createToolRegistry({ desktop, cua: {}, android: {}, codex: {} }), clicks };
}

test('rankOcrMatches puts a match inside the frontmost window first', () => {
  const matches = [
    { text: 'save', cx: 651, cy: 232, conf: 100 },   // a link in a window behind
    { text: 'savea', cx: 641, cy: 290, conf: 100 },
    { text: 'Save', cx: 647, cy: 344, conf: 100 },   // the dialog button, frontmost
  ];
  const bounds = { left: 600, top: 300, width: 300, height: 200 };
  const ranked = rankOcrMatches(matches, { text: 'Save', bounds });
  assert.equal(ranked[0].text, 'Save');
  assert.equal(ranked[0].in_front, true);
  assert.equal(ranked[1].in_front, false);
  assert.equal(ranked.filter((m) => m.in_front).length, 1, 'only the dialog button is in the frame');

  // without bounds, exact case then confidence decide
  const plain = rankOcrMatches(matches, { text: 'Save' });
  assert.equal(plain[0].text, 'Save', 'exact case wins when there is no frame');
  assert.ok(plain.every((m) => m.in_front === false));
});

test('rankOcrMatches ignores a nonsense frame and keeps screen order', () => {
  const matches = [{ text: 'OK', cx: 10, cy: 10, conf: 90 }, { text: 'OK', cx: 20, cy: 20, conf: 90 }];
  assert.equal(rankOcrMatches(matches, { text: 'OK', bounds: { left: 0, top: 0, width: 0, height: 0 } })[0].cx, 10);
  assert.equal(rankOcrMatches(matches, { text: 'OK', bounds: null })[0].cx, 10);
});

test('desktop_click_text resolves the ambiguity with the frontmost window frame', async () => {
  const ocr = words([['save', 651, 232], ['savea', 641, 290], ['Save', 647, 344]]);
  const { registry, clicks } = registryWith({ ocr, activeWindow: { app: 'TextEdit', left: 600, top: 300, width: 300, height: 200 } });
  const raw = await registry.callTool('desktop_click_text', { text: 'Save' });
  const payload = JSON.parse(raw.content[0].text);
  assert.equal(raw.isError, undefined);
  assert.equal(payload.clicked, 'Save');
  assert.deepEqual(payload.center, { x: 647, y: 344 });
  assert.equal(payload.resolved, 'frontmost-window');
  assert.equal(payload.candidates, 3);
  assert.equal(payload.ignored, 2);
  assert.equal(clicks.length, 1);
  assert.equal(clicks[0].x, 647);
});

test('desktop_click_text still asks for an index when two matches are in the frame', async () => {
  const ocr = words([['Save', 640, 340], ['Save', 700, 380], ['save', 10, 10]]);
  const { registry, clicks } = registryWith({ ocr, activeWindow: { app: 'TextEdit', left: 600, top: 300, width: 300, height: 200 } });
  const raw = await registry.callTool('desktop_click_text', { text: 'Save' });
  assert.equal(raw.isError, true);
  assert.match(raw.content[0].text, /matches 3 words; re-call with index/);
  assert.match(raw.content[0].text, /\[frontmost window\]/);
  assert.equal(clicks.length, 0, 'nothing was clicked');

  // and an explicit index still works, counted over the ranked order
  const chosen = await registry.callTool('desktop_click_text', { text: 'Save', index: 1 });
  assert.equal(JSON.parse(chosen.content[0].text).center.x, 700);
});

test('desktop_click_text does not query the active window for a single match', async () => {
  const ocr = words([['Save', 640, 340], ['Cancel', 700, 340]]);
  const { registry, clicks } = registryWith({ ocr, activeWindow: null }); // throws if called
  const payload = JSON.parse((await registry.callTool('desktop_click_text', { text: 'Save' })).content[0].text);
  assert.equal(payload.clicked, 'Save');
  assert.equal(payload.candidates, 1);
  assert.equal(clicks.length, 1);
});

// --- tiled fallback for small text ------------------------------------------

function tiledRegistry() {
  const calls = [];
  const clicks = [];
  const desktop = {
    getScreenSize: async () => ({ content: [{ type: 'text', text: JSON.stringify({ width: 2560, height: 1440 }) }] }),
    ocrWords: async (args = {}) => {
      calls.push(args.region ?? null);
      // only the top-left tile can read the tiny word
      const inFirstTile = Array.isArray(args.region) && args.region[0] === 0 && args.region[1] === 0;
      const words = inFirstTile
        ? [{ text: 'Search', cx: 180, cy: 150, conf: 100 }]
        : [{ text: 'Body text', cx: 1800, cy: 900, conf: 99 }];
      return { content: [{ type: 'text', text: JSON.stringify({ engine: 'vision', words }) }] };
    },
    mouseClick: async (args) => { clicks.push(args); return { content: [{ type: 'text', text: '{"ok":true}' }] }; },
    getActiveWindow: async () => { throw new Error('not needed'); },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  return { registry, calls, clicks };
}

test('desktop_find_text retries in tiles when the full frame has no match', async () => {
  const { registry, calls } = tiledRegistry();
  const payload = JSON.parse((await registry.callTool('desktop_find_text', { text: 'Search', min_conf: 40 })).content[0].text);
  assert.equal(payload.count, 1);
  assert.equal(payload.tiled, true);
  assert.equal(payload.matches[0].text, 'Search');
  assert.equal(payload.matches[0].cx, 180);
  assert.equal(calls[0], null, 'full frame first');
  assert.deepEqual(calls[1], [0, 0, 854, 720], 'then tile (0,0) of a 3x2 grid');
});

test('desktop_find_text skips tiling for a region query and when the first pass hits', async () => {
  const { registry, calls } = tiledRegistry();
  await registry.callTool('desktop_find_text', { text: 'Search', region: [0, 0, 400, 300] });
  assert.equal(calls.length, 1, 'region query reads one crop, no tiles');
  assert.deepEqual(calls[0], [0, 0, 400, 300]);

  const second = tiledRegistry();
  // "Body text" is on the full frame, so no tiling happens
  const hit = JSON.parse((await second.registry.callTool('desktop_find_text', { text: 'Body' })).content[0].text);
  assert.equal(hit.count, 1);
  assert.equal(hit.tiled, undefined);
  assert.equal(second.calls.length, 1);
});

test('desktop_click_text clicks a match that only the tiled pass can read', async () => {
  const { registry, calls, clicks } = tiledRegistry();
  const payload = JSON.parse((await registry.callTool('desktop_click_text', { text: 'Search' })).content[0].text);
  assert.equal(payload.clicked, 'Search');
  assert.deepEqual(payload.center, { x: 180, y: 150 });
  assert.equal(clicks.length, 1);
  assert.equal(calls.length, 7, 'full frame, then all six tiles (the scan completes)');
});
