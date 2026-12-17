// Goal scoring by embedding similarity (LM Studio /v1/embeddings).
//
// What this is: the cheap, model-free-ish half of the JEPA idea — put the goal
// and candidate screen states in ONE shared space and rank by distance to the
// goal. On this Mac it costs ~10-50 ms (nomic-embed-text v1.5, 768 dims).
//
// What this is NOT: a success verifier. Measured on the real model:
//   goal "the file was saved and the save dialog is closed"
//     "Saved successfully"            0.684
//     "Error: could not save the file" 0.749   <-- WRONG: topical, not semantic
// Embeddings score TOPIC, not polarity — an error message about saving is closer
// to a saving goal than a success message is. So this ranks candidates and can
// gate "is this screen even about the goal" (very low score = unrelated), but the
// yes/no verdict belongs to the d1 decision model (desktop_decide).

import { DEFAULT_BASE_URL } from './decide.js';

export const DEFAULT_EMBED_MODEL = 'text-embedding-nomic-embed-text-v1.5';

/** Below this the screen is not about the goal at all (unrelated text measured 0.38-0.49). */
export const UNRELATED_THRESHOLD = 0.45;

export function embeddingsUrl(baseUrl = DEFAULT_BASE_URL) {
  const trimmed = String(baseUrl).replace(/\/+$/, '');
  return trimmed.endsWith('/v1/embeddings')
    ? trimmed
    : `${trimmed.endsWith('/v1') ? trimmed : `${trimmed}/v1`}/embeddings`;
}

export function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || !a.length) return null;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  if (normA === 0 || normB === 0) return null;
  return dot / (Math.sqrt(normA) * Math.sqrt(normB));
}

/** Embed one or more texts. Returns arrays in the same order as the input. */
export async function embed(texts, {
  model = process.env.NEWEST_DC_EMBED_MODEL || DEFAULT_EMBED_MODEL,
  baseUrl = process.env.NEWEST_DC_LMSTUDIO_URL || DEFAULT_BASE_URL,
  apiKey = process.env.NEWEST_DC_LMSTUDIO_KEY,
  timeout = 15000,
  fetchImpl = globalThis.fetch,
} = {}) {
  const input = (Array.isArray(texts) ? texts : [texts]).map((text) => String(text ?? ''));
  if (!input.length) return [];
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const endpoint = embeddingsUrl(baseUrl);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  let response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'POST', headers, body: JSON.stringify({ model, input }), signal: controller.signal,
    });
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`embedding model timed out after ${timeout}ms`);
    throw new Error(`embedding model unreachable at ${endpoint}: ${error.message}`);
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(`embedding model returned HTTP ${response.status}: ${body.slice(0, 200)}`);
  }
  const body = await response.json();
  const rows = Array.isArray(body?.data) ? body.data : [];
  // Sort by index, not by arrival order.
  const ordered = [...rows].sort((a, b) => Number(a.index ?? 0) - Number(b.index ?? 0));
  return ordered.map((row) => row.embedding);
}

/**
 * Rank candidate texts (or objects with a `text` field) against a goal.
 * Returns {score, ranked, best, topical_only: true}.
 */
export async function scoreAgainstGoal(goal, candidates, options = {}) {
  const goalText = String(goal ?? '').trim();
  if (!goalText) throw new Error('goal score needs a goal');
  const rows = (Array.isArray(candidates) ? candidates : [])
    .map((candidate, index) => (typeof candidate === 'string'
      ? { index, label: candidate.slice(0, 80), text: candidate }
      : { index, label: String(candidate?.label ?? candidate?.text ?? '').slice(0, 80), text: String(candidate?.text ?? '') }))
    .filter((row) => row.text.trim());
  if (!rows.length) throw new Error('goal score needs at least one candidate');

  const vectors = await embed([goalText, ...rows.map((row) => row.text)], options);
  const goalVector = vectors[0];
  const ranked = rows
    .map((row, i) => ({
      label: row.label,
      index: row.index,
      score: Number((cosineSimilarity(goalVector, vectors[i + 1]) ?? 0).toFixed(4)),
    }))
    .sort((a, b) => b.score - a.score);
  const best = ranked[0] ?? null;
  return {
    goal: goalText,
    score: best ? best.score : null,
    best,
    ranked,
    unrelated: Boolean(best && best.score < UNRELATED_THRESHOLD),
    topical_only: true,
    note: 'Embedding similarity ranks topical relevance; it cannot tell success from failure ("error saving" scores higher than "saved"). Use desktop_decide for a yes/no verdict.',
  };
}
