import test from 'node:test';
import assert from 'node:assert/strict';
import { buildQuestions, decide, shapeDecision, systemOneUrl } from '../src/decide.js';

test('systemOneUrl normalises a base URL with or without /v1', () => {
  assert.equal(systemOneUrl('http://localhost:1234'), 'http://localhost:1234/v1/systemone');
  assert.equal(systemOneUrl('http://localhost:1234/'), 'http://localhost:1234/v1/systemone');
  assert.equal(systemOneUrl('http://localhost:1234/v1'), 'http://localhost:1234/v1/systemone');
});

test('buildQuestions makes a noul question from a question, a choice question from choices', () => {
  assert.deepEqual(buildQuestions({ question: 'Did it save?' }), {
    verdict: { type: 'noul', instructions: 'Did it save?' },
  });
  const choice = buildQuestions({ question: 'What next?', choices: ['close', 'retry'] });
  assert.equal(choice.verdict.type, 'choice');
  assert.deepEqual(choice.verdict.criteria, { close: 'close', retry: 'retry' });
  assert.throws(() => buildQuestions({ choices: ['only-one'] }), /at least two|needs a question/);
  assert.throws(() => buildQuestions({}), /needs a question/);
});

test('shapeDecision reads noul and choice answers, rejects junk', () => {
  const noul = shapeDecision({ answers: { verdict: { type: 'noul', noul: 0.93 } } });
  assert.equal(noul.verdict, 'yes');
  assert.equal(noul.probability, 0.93);
  assert.equal(shapeDecision({ answers: { verdict: { noul: 0.2 } } }).verdict, 'no');

  const choice = shapeDecision(
    { answers: { verdict: { type: 'choice', choice: 'close', probabilities: { close: 0.94, retry: 0.06 }, confidence: 0.94 } } },
    { kind: 'choice' },
  );
  assert.equal(choice.verdict, 'close');
  assert.equal(choice.probability, 0.94);

  assert.throws(() => shapeDecision({}), /no answers object/);
  assert.throws(() => shapeDecision({ answers: {} }), /missing "verdict"/);
  assert.throws(() => shapeDecision({ answers: { verdict: { type: 'noul' } } }), /no noul probability/);
});

test('decide posts to System One and shapes the reply', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body), headers: options.headers });
    return {
      ok: true,
      json: async () => ({ answers: { verdict: { type: 'noul', noul: 0.88 } } }),
    };
  };
  const result = await decide(null, {
    question: 'Is the dialog closed?', state: 'clicked Close', fetchImpl, model: 'd1-omni-2b',
    baseUrl: 'http://localhost:1234',
  });
  assert.equal(result.verdict, 'yes');
  assert.equal(result.probability, 0.88);
  assert.equal(result.model, 'd1-omni-2b');
  assert.equal(result.engine, 'lmstudio-systemone');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://localhost:1234/v1/systemone');
  assert.deepEqual(calls[0].body.questions.verdict.type, 'noul');
  assert.equal(calls[0].body.state, 'clicked Close');
  assert.ok(typeof result.latency_ms === 'number');
});

test('decide attaches images when supplied and reports HTTP errors', async () => {
  const seen = [];
  const okFetch = async (url, options) => {
    seen.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ answers: { verdict: { type: 'noul', noul: 0.4 } } }) };
  };
  await decide(null, { question: 'Dialog open?', images: ['data:image/jpeg;base64,AAA'], fetchImpl: okFetch });
  assert.deepEqual(seen[0].images, ['data:image/jpeg;base64,AAA']);

  const failing = async () => ({ ok: false, status: 503, text: async () => 'model not loaded' });
  await assert.rejects(() => decide(null, { question: 'x', fetchImpl: failing }), /HTTP 503: model not loaded/);

  const unreachable = async () => { throw new Error('connect ECONNREFUSED'); };
  await assert.rejects(() => decide(null, { question: 'x', fetchImpl: unreachable }), /decision model unreachable/);
});

test('decide times out with an actionable message', async () => {
  const slow = (url, options) => new Promise((resolve, reject) => {
    options.signal.addEventListener('abort', () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    });
  });
  await assert.rejects(
    () => decide(null, { question: 'x', fetchImpl: slow, timeout: 20 }),
    /timed out after 20ms — is LM Studio running/,
  );
});

test('desktop_decide passes screenshot/region through the backend', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const seen = [];
  const desktop = { decide: async (args) => { seen.push(args); return { content: [{ type: 'text', text: JSON.stringify({ verdict: 'yes', probability: 0.9 }) }] }; } };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const out = JSON.parse((await registry.callTool('desktop_decide', { question: 'Done?', screenshot: true, min_confidence: 0.8 })).content[0].text);
  assert.equal(out.verdict, 'yes');
  assert.deepEqual(seen[0], { question: 'Done?', screenshot: true, min_confidence: 0.8 });
});
