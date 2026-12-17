// Local decision model client: Liquid AI d1 (d1-omni-2b) on LM Studio's
// System One endpoint (/v1/systemone), the same idea Freefall uses for its
// decider.
//
// A decision model does not chat. It answers typed questions in ONE call and
// returns calibrated numbers: `noul` (yes/no probability), `choice` over labels,
// `score` over ordered levels — optionally with an image. On this Mac a
// text-only verdict is ~55 ms and a 5K screenshot verdict ~700 ms, so an agent
// can ask "did the save land?" or "which of these is the dialog?" without
// spending an LLM turn.
//
// Every failure returns null/throws a readable error so callers can fall back to
// reading the screen themselves — the decider is a shortcut, never a single
// point of failure.

import { execFile } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const DEFAULT_MODEL = 'd1-omni-2b';
export const DEFAULT_BASE_URL = 'http://localhost:1234';
export const AUTO_MODEL = 'auto';

/** LM Studio model list with loaded state + type (/api/v0/models). */
export async function listModels({ baseUrl = DEFAULT_BASE_URL, timeout = 5000, fetchImpl = globalThis.fetch } = {}) {
  const root = String(baseUrl).replace(/\/+$/, '').replace(/\/v1$/, '');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  try {
    const response = await fetchImpl(`${root}/api/v0/models`, { signal: controller.signal });
    if (!response.ok) return [];
    const body = await response.json();
    return Array.isArray(body?.data) ? body.data : [];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}

const VISION_CAPABLE = new Set(['decision', 'vlm']);

// Small LRU of decided answers (keyed by model + question + state + images).
const CACHE_LIMIT = 64;
const decisionCache = new Map();

export function clearDecisionCache() {
  decisionCache.clear();
}

/**
 * Pick a model that is ALREADY LOADED — a cold load costs ~8 s, which defeats
 * the point of a fast verdict. Preference order:
 *   1. with a screenshot: a loaded vision-capable model (d1 decision models)
 *   2. a loaded decision model (d1) for yes/no — smallest and fastest
 *   3. a loaded LLM decision model (Nemotron) for multiple-choice questions
 */
export function pickLoadedModel(models = [], { screenshot = false, choices = null } = {}) {
  const loaded = (models ?? []).filter((model) => model?.state === 'loaded' && model.type !== 'embeddings');
  const decisions = loaded.filter((model) => model.type === 'decision');
  const llms = loaded.filter((model) => model.type === 'llm');
  const vlms = loaded.filter((model) => model.type === 'vlm');
  // Small decision models (d1-omni-2b, ~2 GB) first: they answer yes/no AND
  // multiple choice with probabilities in tens of milliseconds. General LLMs
  // (Nemotron 8B) next. Big VLMs (35B) only when nothing else is loaded — they
  // cost the most memory.
  const ordered = [...decisions, ...llms];
  if (screenshot) {
    const vision = ordered.find((model) => VISION_CAPABLE.has(model.type)) ?? vlms[0];
    if (vision) return { model: vision.id, reason: `loaded vision-capable ${vision.type} model` };
  }
  const chosen = ordered[0] ?? vlms[0];
  if (chosen) return { model: chosen.id, reason: `loaded ${chosen.type} model` };
  return { model: DEFAULT_MODEL, reason: 'nothing loaded; default' };
}

export function chatUrl(baseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(baseUrl).replace(/\/+$/, '');
  return trimmed.endsWith('/v1/chat/completions')
    ? trimmed
    : `${trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`}/chat/completions`;
}

/** d1 models answer on System One; every other decision model (Nemotron) is a chat model. */
export function apiForModel(model) {
  return /^d1/i.test(String(model ?? '')) ? 'systemone' : 'chat';
}

export function systemOneUrl(baseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(baseUrl).replace(/\/+$/, '');
  const root = trimmed.endsWith('/v1') ? trimmed.slice(0, -3) : trimmed;
  return `${root}/v1/systemone`;
}

function exec(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: options.timeout ?? 30000, maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) reject(new Error(`${command} failed: ${stderr?.trim() || error.message}`));
        else resolve({ stdout, stderr });
      });
  });
}

/** Build the System One `questions` object from simple tool arguments. */
export function buildQuestions({ question, choices, label = 'verdict' } = {}) {
  if (Array.isArray(choices) && choices.length) {
    if (choices.length < 2) throw new Error('choices needs at least two options');
    const criteria = Object.fromEntries(choices.map((choice) => [String(choice), String(choice)]));
    return { [label]: { type: 'choice', instructions: String(question ?? 'Which option applies?'), criteria } };
  }
  if (!question) throw new Error('desktop_decide needs a question (or choices)');
  return { [label]: { type: 'noul', instructions: String(question) } };
}

/** Normalise a System One reply for one question into a verdict object. */
export function shapeDecision(payload, { label = 'verdict', kind = 'noul' } = {}) {
  const answers = payload?.answers;
  if (!answers || typeof answers !== 'object') throw new Error('decision reply has no answers object');
  const row = answers[label];
  if (!row || typeof row !== 'object') throw new Error(`decision reply is missing "${label}"`);
  if (kind === 'choice') {
    const choice = row.choice;
    if (typeof choice !== 'string') throw new Error('decision reply has no choice');
    const probabilities = row.probabilities && typeof row.probabilities === 'object' ? row.probabilities : null;
    return {
      kind,
      verdict: choice,
      probability: probabilities ? Number(probabilities[choice]) : null,
      probabilities,
      confidence: row.confidence ?? null,
    };
  }
  const probability = typeof row.noul === 'number' ? row.noul : null;
  if (probability === null || !Number.isFinite(probability)) throw new Error('decision reply has no noul probability');
  return {
    kind,
    verdict: probability >= 0.5 ? 'yes' : 'no',
    probability,
    probabilities: { yes: probability, no: 1 - probability },
    confidence: row.confidence ?? row.noul ?? null,
  };
}

const YES_TOKENS = new Set(['yes', 'ye', 'y']);
const NO_TOKENS = new Set(['no', 'n']);

export function groupToken(token) {
  const key = String(token ?? '').trim().toLowerCase();
  if (YES_TOKENS.has(key)) return 'yes';
  if (NO_TOKENS.has(key)) return 'no';
  return null;
}

/**
 * Turn the first-token top_logprobs into a yes/no probability.
 *
 * Nemotron-style chat decision models answer with a single word, so the logprob
 * of that word is the model's belief. Absolute probabilities are soft because
 * the same answer appears as several token variants ("yes", " yes", "Yes"), so
 * the yes/no mass is normalised against each other.
 */
export function probabilityFromLogprobs(logprobs) {
  const tokens = logprobs?.content?.[0]?.top_logprobs
    ?? logprobs?.content?.[0]?.topLogprobs
    ?? logprobs?.top_logprobs
    ?? null;
  if (!Array.isArray(tokens) || !tokens.length) return null;
  let yes = 0;
  let no = 0;
  for (const entry of tokens) {
    const logprob = Number(entry?.logprob);
    if (!Number.isFinite(logprob)) continue;
    const weight = Math.exp(logprob);
    const group = groupToken(entry?.token);
    if (group === 'yes') yes += weight;
    else if (group === 'no') no += weight;
  }
  if (yes + no === 0) return null;
  return yes / (yes + no);
}

export function describeDecision({ question, choices, state = '' } = {}) {
  const lines = [];
  if (state) lines.push(`Context: ${state}`);
  if (Array.isArray(choices) && choices.length) {
    lines.push(`${question ?? 'Which option applies?'}`);
    lines.push(`Options: ${choices.join(' | ')}`);
    lines.push('Answer with exactly one of the options, nothing else.');
  } else {
    lines.push(`${question}`);
    lines.push('Answer with exactly one word: yes or no.');
  }
  return lines.join('\n');
}

/**
 * Chat-completions decision models (Nemotron): one short completion, either a
 * single yes/no token with logprobs (for the probability) or a JSON-constrained
 * option pick.
 */
export async function decideChat({
  question, choices, state = '', images = [],
  model, baseUrl = DEFAULT_BASE_URL, apiKey, timeout = 30000, fetchImpl = globalThis.fetch,
  label = 'verdict',
} = {}) {
  const kind = Array.isArray(choices) && choices.length ? 'choice' : 'noul';
  const endpoint = chatUrl(baseUrl);
  const content = describeDecision({ question, choices, state });
  const userMessage = images?.length
    ? [{ type: 'text', text: content }, ...images.map((url) => ({ type: 'image_url', image_url: { url } }))]
    : content;
  const payload = {
    model,
    messages: [
      { role: 'system', content: 'You are a decision model for a computer-control agent. Be literal and brief.' },
      { role: 'user', content: userMessage },
    ],
    temperature: 0,
    max_tokens: kind === 'choice' ? 48 : 4,
  };
  if (kind === 'choice') {
    payload.max_tokens = 96;
    payload.response_format = {
      type: 'json_schema',
      json_schema: {
        name: 'decision',
        strict: true,
        schema: {
          type: 'object',
          properties: { choice: { type: 'string', enum: choices.map(String) } },
          required: ['choice'],
          additionalProperties: false,
        },
      },
    };
  } else {
    payload.logprobs = true;
    payload.top_logprobs = 10;
  }

  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response;
  try {
    response = await fetchImpl(endpoint, { method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`decision model timed out after ${timeout}ms — is LM Studio running with ${model} loaded?`);
    }
    throw new Error(`decision model unreachable at ${endpoint}: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`decision model returned HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  const body = await response.json();
  const choice = body?.choices?.[0];
  const content_ = choice?.message?.content ?? '';

  if (kind === 'choice') {
    let picked = null;
    try {
      picked = JSON.parse(content_)?.choice ?? null;
    } catch {
      // Fallback only for real words: "a"/"b" style options would match almost
      // any sentence, so short options must come back as valid JSON.
      const match = choices
        .map(String)
        .filter((option) => option.length >= 3)
        .find((option) => content_.toLowerCase().includes(option.toLowerCase()));
      picked = match ?? null;
    }
    if (!picked || !choices.map(String).includes(String(picked))) {
      throw new Error(`decision model did not pick one of the options (got: ${String(content_).slice(0, 80)})`);
    }
    return {
      kind, verdict: String(picked), probability: null,
      probabilities: null, confidence: null,
      latency_ms: Date.now() - started, model, engine: 'lmstudio-chat',
    };
  }

  const probability = probabilityFromLogprobs(choice?.logprobs);
  const word = String(content_).trim().toLowerCase();
  let verdict = probability !== null ? (probability >= 0.5 ? 'yes' : 'no') : null;
  if (verdict === null) {
    if (word.startsWith('yes')) verdict = 'yes';
    else if (word.startsWith('no')) verdict = 'no';
  }
  if (verdict === null) {
    throw new Error(`decision model did not answer yes/no (got: ${String(content_).slice(0, 80)})`);
  }
  return {
    kind,
    verdict,
    probability: probability ?? (verdict === 'yes' ? 1 : 0),
    probabilities: probability !== null ? { yes: probability, no: 1 - probability } : null,
    confidence: probability,
    latency_ms: Date.now() - started,
    model,
    engine: 'lmstudio-chat',
  };
}

/**
 * Ask the local decision model. `image` is a data URI (already base64).
 * Returns { verdict, probability, probabilities, confidence, latency_ms, model }.
 */
export async function decide(questionSpec, {
  state = '',
  question,
  choices,
  label = 'verdict',
  images = [],
  model = process.env.NEWEST_DC_DECIDE_MODEL || AUTO_MODEL,
  baseUrl = process.env.NEWEST_DC_LMSTUDIO_URL || DEFAULT_BASE_URL,
  apiKey = process.env.NEWEST_DC_LMSTUDIO_KEY,
  timeout = 30000,
  fetchImpl = globalThis.fetch,
  api: chosenApi,
  visionModel = process.env.NEWEST_DC_DECIDE_VISION_MODEL || 'd1-omni-2b',
  noCache = false,
} = {}) {
  let usedModel = model;
  let modelReason = null;
  if (!usedModel || usedModel === AUTO_MODEL) {
    const models = await listModels({ baseUrl, fetchImpl });
    const picked = pickLoadedModel(models, { screenshot: Array.isArray(images) && images.length > 0, choices });
    usedModel = picked.model;
    modelReason = picked.reason;
  }

  // Identical questions about identical context (including the screenshot bytes)
  // must not be recomputed: repeated "is it done yet?" probes cost nothing.
  const cacheKey = noCache ? null : JSON.stringify([usedModel, question ?? null, choices ?? null, state ?? '', images ?? []]);
  if (cacheKey && decisionCache.has(cacheKey)) {
    const hit = decisionCache.get(cacheKey);
    decisionCache.delete(cacheKey);
    decisionCache.set(cacheKey, hit);
    return { ...hit, cached: true, latency_ms: 0 };
  }
  const remember = (result) => {
    if (!cacheKey) return result;
    decisionCache.set(cacheKey, result);
    while (decisionCache.size > CACHE_LIMIT) decisionCache.delete(decisionCache.keys().next().value);
    return result;
  };

  let resolvedApi = chosenApi ?? apiForModel(usedModel);
  let fallbackFrom = null;
  // Chat-style decision models (Nemotron) have no vision. When the caller wants
  // the model to look at the screen, hand that to the vision-capable d1 model
  // instead of failing with an HTTP 400 from LM Studio.
  if (Array.isArray(images) && images.length && resolvedApi === 'chat') {
    fallbackFrom = usedModel;
    usedModel = visionModel;
    resolvedApi = apiForModel(usedModel);
  }
  if (resolvedApi === 'chat') {
    const result = await decideChat({ question, choices, state, images, model: usedModel, baseUrl, apiKey, timeout, fetchImpl, label });
    let out = result;
    if (fallbackFrom) out = { ...out, fallback_from: fallbackFrom };
    if (modelReason) out = { ...out, model_reason: modelReason };
    return remember(out);
  }
  model = usedModel;
  const spec = questionSpec ?? buildQuestions({ question, choices, label });
  const kind = Object.values(spec)[0]?.type ?? 'noul';
  const payload = { model, state: String(state ?? ''), questions: spec };
  if (images?.length) payload.images = images;
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response;
  try {
    response = await fetchImpl(systemOneUrl(baseUrl), {
      method: 'POST', headers, body: JSON.stringify(payload), signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`decision model timed out after ${timeout}ms — is LM Studio running with ${model} loaded?`);
    }
    throw new Error(`decision model unreachable at ${systemOneUrl(baseUrl)}: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`decision model returned HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  const body = await response.json();
  const shaped = shapeDecision(body, { label, kind });
  const result = { ...shaped, latency_ms: Date.now() - started, model, engine: 'lmstudio-systemone' };
  let out = result;
  if (modelReason) out = { ...out, model_reason: modelReason };
  if (fallbackFrom) out = { ...out, fallback_from: fallbackFrom };
  return remember(out);
}

/** Capture the screen (or a region) as a small base64 JPEG data URI for the decider. */
export async function captureForDecide({ region, maxWidth = 1280, runner = exec } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ndc-decide-'));
  const png = join(dir, 'shot.jpg');
  const jpg = join(dir, 'shot-small.jpg');
  try {
    // Capture straight to JPEG (130 ms vs 419 ms for PNG at Retina size).
    const args = ['-x', '-t', 'jpg'];
    if (Array.isArray(region) && region.length === 4) args.push('-R', region.map(Number).join(','));
    args.push(png);
    await runner('screencapture', args, { timeout: 20000 });
    // sips resizes without loading the image into this process, and a small
    // JPEG keeps the decision call fast (12 MB PNG would dominate the latency).
    await runner('sips', ['-Z', String(maxWidth), '-s', 'format', 'jpeg', '-s', 'formatOptions', '60', png, '--out', jpg], { timeout: 20000 });
    const bytes = await readFile(jpg);
    const size = await stat(jpg);
    return { dataUri: `data:image/jpeg;base64,${bytes.toString('base64')}`, bytes: size.size };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
