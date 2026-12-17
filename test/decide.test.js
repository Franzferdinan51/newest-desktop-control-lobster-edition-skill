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

// --- chat-completions decision models (Nemotron) -----------------------------

import { apiForModel, chatUrl, describeDecision, decideChat, groupToken, probabilityFromLogprobs } from '../src/decide.js';

test('apiForModel routes d1 to System One and everything else to chat', () => {
  assert.equal(apiForModel('d1-omni-2b'), 'systemone');
  assert.equal(apiForModel('D1-3b'), 'systemone');
  assert.equal(apiForModel('nvidia-nemotron-3.5-decision-8b-mlx@4bit'), 'chat');
  assert.equal(chatUrl('http://localhost:1234'), 'http://localhost:1234/v1/chat/completions');
  assert.equal(chatUrl('http://localhost:1234/v1'), 'http://localhost:1234/v1/chat/completions');
});

test('groupToken and probabilityFromLogprobs normalise the yes/no mass', () => {
  assert.equal(groupToken('yes'), 'yes');
  assert.equal(groupToken(' Yes'), 'yes');
  assert.equal(groupToken('no'), 'no');
  assert.equal(groupToken('maybe'), null);

  // The shape LM Studio returns for a single-token answer.
  const logprobs = {
    content: [{
      token: 'yes',
      logprob: -1,
      top_logprobs: [
        { token: 'yes', logprob: -1 },
        { token: ' yes', logprob: -4.125 },
        { token: 'Yes', logprob: -4.625 },
        { token: 'no', logprob: -5.1875 },
        { token: 'y', logprob: -5.75 },
      ],
    }],
  };
  const probability = probabilityFromLogprobs(logprobs);
  assert.ok(probability > 0.9, `expected a high yes probability, got ${probability}`);
  assert.ok(probability < 1, 'normalised against the competing no tokens');
  assert.equal(probabilityFromLogprobs({ content: [{ token: 'x', logprob: 0, top_logprobs: [{ token: 'maybe', logprob: -0.1 }] }] }), null);
  assert.equal(probabilityFromLogprobs(null), null);
});

test('describeDecision includes state, options and the one-word instruction', () => {
  const noul = describeDecision({ question: 'Did it save?', state: 'dialog says Saved' });
  assert.match(noul, /Context: dialog says Saved/);
  assert.match(noul, /Answer with exactly one word: yes or no/);
  const choice = describeDecision({ question: 'What next?', choices: ['close', 'wait'] });
  assert.match(choice, /Options: close \| wait/);
});

test('decideChat asks for one yes/no token with logprobs and reports a probability', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, body: JSON.parse(options.body) });
    return {
      ok: true,
      json: async () => ({
        choices: [{
          message: { content: 'yes' },
          logprobs: {
            content: [{
              token: 'yes', logprob: -0.2,
              top_logprobs: [{ token: 'yes', logprob: -0.2 }, { token: 'no', logprob: -3.2 }],
            }],
          },
        }],
      }),
    };
  };
  const result = await decideChat({
    question: 'Did the save complete?', state: 'dialog says Saved', model: 'nemotron-decision',
    fetchImpl, baseUrl: 'http://localhost:1234',
  });
  assert.equal(result.verdict, 'yes');
  assert.equal(result.engine, 'lmstudio-chat');
  assert.ok(result.probability > 0.9);
  assert.equal(calls[0].url, 'http://localhost:1234/v1/chat/completions');
  assert.equal(calls[0].body.logprobs, true);
  assert.equal(calls[0].body.temperature, 0);
  assert.equal(calls[0].body.max_tokens, 4);
});

test('decideChat constrains a choice answer to the option list', async () => {
  const seen = [];
  const fetchImpl = async (url, options) => {
    seen.push(JSON.parse(options.body));
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"choice":"close the dialog"}' } }] }) };
  };
  const result = await decideChat({
    question: 'What should the agent do next?', choices: ['close the dialog', 'click Save again', 'wait'],
    model: 'nemotron-decision', fetchImpl,
  });
  assert.equal(result.verdict, 'close the dialog');
  assert.equal(result.kind, 'choice');
  assert.equal(seen[0].response_format.json_schema.schema.properties.choice.enum.length, 3);
});

test('decideChat rejects an answer that is not yes/no or not an option', async () => {
  const garbage = async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'I think maybe?' } }] }) });
  await assert.rejects(() => decideChat({ question: 'x', model: 'nemotron-decision', fetchImpl: garbage }),
    /did not answer yes\/no/);
  await assert.rejects(
    () => decideChat({ question: 'x', choices: ['a', 'b'], model: 'nemotron-decision', fetchImpl: garbage }),
    /did not pick one of the options/,
  );
});

test('decide routes a non-d1 model to the chat endpoint', async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'no' }, logprobs: { content: [{ token: 'no', logprob: -0.1, top_logprobs: [{ token: 'no', logprob: -0.1 }, { token: 'yes', logprob: -4 }] }] } }] }),
    };
  };
  const result = await decide(null, { question: 'Is it done?', model: 'nvidia-nemotron-3.5-decision-8b-mlx@4bit', fetchImpl });
  assert.equal(urls[0], 'http://localhost:1234/v1/chat/completions');
  assert.equal(result.verdict, 'no');
  assert.equal(result.engine, 'lmstudio-chat');
});

test('a screenshot with a chat-only model falls back to the vision-capable d1 model', async () => {
  const urls = [];
  const fetchImpl = async (url, options) => {
    urls.push(url);
    return { ok: true, json: async () => ({ answers: { verdict: { type: 'noul', noul: 0.9 } } }) };
  };
  const result = await decide(null, {
    question: 'Is the dialog open?', model: 'nvidia-nemotron-3.5-decision-8b-mlx@4bit',
    images: ['data:image/jpeg;base64,AAA'], fetchImpl,
  });
  assert.match(urls[0], /\/v1\/systemone$/, 'vision request goes to the System One model');
  assert.equal(result.model, 'd1-omni-2b');
  assert.equal(result.fallback_from, 'nvidia-nemotron-3.5-decision-8b-mlx@4bit');
});

test('pickLoadedModel never picks a big VLM over a loaded decision model, and never a cold model', async () => {
  const { pickLoadedModel } = await import('../src/decide.js');
  const models = [
    { id: 'qwen4-35b-a3b-mlx-ad', type: 'vlm', state: 'loaded' },
    { id: 'nvidia-nemotron-3.5-decision-8b-mlx@4bit', type: 'llm', state: 'loaded' },
    { id: 'd1-omni-2b', type: 'decision', state: 'loaded' },
    { id: 'text-embedding-nomic-embed-text-v1.5', type: 'embeddings', state: 'loaded' },
    { id: 'd1-3b', type: 'decision', state: 'not-loaded' },
  ];
  assert.equal(pickLoadedModel(models).model, 'd1-omni-2b', 'small decision model wins');
  assert.equal(pickLoadedModel(models, { choices: ['a', 'b'] }).model, 'd1-omni-2b');
  assert.equal(pickLoadedModel(models, { screenshot: true }).model, 'd1-omni-2b');
  // only the VLM loaded => it is the vision fallback
  assert.equal(pickLoadedModel([{ id: 'qwen4-35b-a3b-mlx-ad', type: 'vlm', state: 'loaded' }], { screenshot: true }).model, 'qwen4-35b-a3b-mlx-ad');
  // only a not-loaded model => we never cold-load, we return the default
  assert.equal(pickLoadedModel([{ id: 'd1-3b', type: 'decision', state: 'not-loaded' }]).model, 'd1-omni-2b');
});

test('an identical question with identical state is answered from cache', async () => {
  const { clearDecisionCache } = await import('../src/decide.js');
  clearDecisionCache();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return { ok: true, json: async () => ({ answers: { verdict: { type: 'noul', noul: 0.77 } } }) };
  };
  const first = await decide(null, { question: 'Done?', state: 'same', model: 'd1-omni-2b', fetchImpl });
  const second = await decide(null, { question: 'Done?', state: 'same', model: 'd1-omni-2b', fetchImpl });
  assert.equal(calls, 1, 'second call is served from cache');
  assert.equal(first.cached, undefined);
  assert.equal(second.cached, true);
  assert.equal(second.probability, 0.77);
  await decide(null, { question: 'Done?', state: 'same', model: 'd1-omni-2b', fetchImpl, noCache: true });
  assert.equal(calls, 2, 'no_cache bypasses the cache');
});

test('desktop_decide warns when the question asks about specific on-screen text', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const desktop = { decide: async () => ({ content: [{ type: 'text', text: JSON.stringify({ verdict: 'no', probability: 0.136 }) }] }) };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  const texty = JSON.parse((await registry.callTool('desktop_decide', {
    question: 'Does this screenshot show a document containing "e2e-verified-90210"?', screenshot: true,
  })).content[0].text);
  assert.equal(texty.verdict, 'no', 'the verdict still comes back unchanged');
  assert.match(texty.hint, /use desktop_find_text/);

  const plain = JSON.parse((await registry.callTool('desktop_decide', { question: 'Is a dialog open?', screenshot: true })).content[0].text);
  assert.equal(plain.hint, undefined, 'no hint for a layout question');
});
