import test from 'node:test';
import assert from 'node:assert/strict';
import { cosineSimilarity, embed, embeddingsUrl, scoreAgainstGoal } from '../src/embed.js';

test('embeddingsUrl normalises a base URL with or without /v1', () => {
  assert.equal(embeddingsUrl('http://localhost:1234'), 'http://localhost:1234/v1/embeddings');
  assert.equal(embeddingsUrl('http://localhost:1234/'), 'http://localhost:1234/v1/embeddings');
  assert.equal(embeddingsUrl('http://localhost:1234/v1'), 'http://localhost:1234/v1/embeddings');
});

test('cosineSimilarity handles identical, orthogonal and malformed vectors', () => {
  assert.equal(cosineSimilarity([1, 0], [1, 0]), 1);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([0, 0], [1, 0]), null);
  assert.equal(cosineSimilarity([1], [1, 2]), null);
  assert.equal(cosineSimilarity(null, [1]), null);
});

test('embed returns vectors in input order even when the reply is shuffled', async () => {
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    assert.equal(url, 'http://localhost:1234/v1/embeddings');
    assert.equal(body.model, 'text-embedding-nomic-embed-text-v1.5');
    assert.deepEqual(body.input, ['a', 'b']);
    return {
      ok: true,
      json: async () => ({
        data: [
          { index: 1, embedding: [0, 1] },
          { index: 0, embedding: [1, 0] },
        ],
      }),
    };
  };
  const vectors = await embed(['a', 'b'], { fetchImpl });
  assert.deepEqual(vectors, [[1, 0], [0, 1]]);
});

test('embed reports HTTP and network failures readably', async () => {
  const failing = async () => ({ ok: false, status: 404, text: async () => 'model not found' });
  await assert.rejects(() => embed(['x'], { fetchImpl: failing }), /HTTP 404: model not found/);
  const refused = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(() => embed(['x'], { fetchImpl: refused }), /embedding model unreachable/);
});

test('scoreAgainstGoal ranks candidates and flags an unrelated screen', async () => {
  // fake embedder: text containing "tent"+  -> near goal; anything else -> orthogonal
  const fetchImpl = async (url, options) => {
    const inputs = JSON.parse(options.body).input;
    return {
      ok: true,
      json: async () => ({
        data: inputs.map((text, index) => ({
          index,
          embedding: /tent|plant/i.test(text) ? [1, 0] : [0, 1],
        })),
      }),
    };
  };
  const result = await scoreAgainstGoal('the grow tent camera shows plants', ['Error: camera offline', 'tent plants closeup', 'search results'], { fetchImpl });
  assert.equal(result.best.label, 'tent plants closeup');
  assert.equal(result.score, 1);
  assert.equal(result.unrelated, false);
  assert.equal(result.topical_only, true);
  assert.match(result.note, /cannot tell success from failure/);
  assert.equal(result.ranked.length, 3);

  const unrelated = await scoreAgainstGoal('the grow tent shows plants', ['Error: camera offline', 'search results'], { fetchImpl });
  assert.equal(unrelated.unrelated, true, 'no candidate is about the goal');
  assert.equal(unrelated.score, 0);
});

test('scoreAgainstGoal validates its inputs', async () => {
  await assert.rejects(() => scoreAgainstGoal('', ['a'], { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) }), /needs a goal/);
  await assert.rejects(() => scoreAgainstGoal('goal', [], { fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) }), /at least one candidate/);
});

test('desktop_goal_score reads the screen text and reports an unreachable embedding server', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const ocrCalls = [];
  const desktop = {
    ocrWords: async (args) => {
      ocrCalls.push(args);
      return { content: [{ type: 'text', text: JSON.stringify({ words: [{ text: 'Save', conf: 99 }], matches: [{ text: 'Save', conf: 99 }], count: 1 }) }] };
    },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const previous = process.env.NEWEST_DC_LMSTUDIO_URL;
  process.env.NEWEST_DC_LMSTUDIO_URL = 'http://127.0.0.1:9'; // closed port: no network in tests
  try {
    const raw = await registry.callTool('desktop_goal_score', { goal: 'the save dialog' });
    assert.equal(ocrCalls.length, 1, 'OCR ran to collect the screen text');
    assert.match(raw.content[0].text, /embedding model unreachable/, 'a readable failure, not a crash');
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_LMSTUDIO_URL;
    else process.env.NEWEST_DC_LMSTUDIO_URL = previous;
  }
});
