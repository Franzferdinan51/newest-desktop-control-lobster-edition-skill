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
  model = process.env.NEWEST_DC_DECIDE_MODEL || DEFAULT_MODEL,
  baseUrl = process.env.NEWEST_DC_LMSTUDIO_URL || DEFAULT_BASE_URL,
  apiKey = process.env.NEWEST_DC_LMSTUDIO_KEY,
  timeout = 30000,
  fetchImpl = globalThis.fetch,
} = {}) {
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
  return { ...shaped, latency_ms: Date.now() - started, model, engine: 'lmstudio-systemone' };
}

/** Capture the screen (or a region) as a small base64 JPEG data URI for the decider. */
export async function captureForDecide({ region, maxWidth = 1280, runner = exec } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'ndc-decide-'));
  const png = join(dir, 'shot.png');
  const jpg = join(dir, 'shot.jpg');
  try {
    const args = ['-x'];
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
