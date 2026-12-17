// Recipes: successful task runs saved as reusable, self-healing plans.
//
// The point is that the agent gets better at a task it has already done: the
// steps of a successful run are stored with an ANCHOR (the visible text that was
// clicked, or the text under the click point), and a replay re-resolves that
// anchor against the live screen instead of trusting the old coordinates. Each
// replay updates the recipe's record, so recipes that keep working rise and
// recipes that start failing sink.
//
// Storage is one JSON file (default ~/.cache/newest-desktop-control/recipes.json,
// NEWEST_DC_RECIPE_FILE overrides). No network, no dependencies.

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const RECIPE_VERSION = 1;

// See vision.js expandHomePath: ~/ in a configured path means the home dir.
export function expandHomePath(value) {
  const text = String(value ?? '');
  if (text === '~') return homedir();
  if (text.startsWith('~/')) return join(homedir(), text.slice(2));
  return text;
}

export function recipeFile(env = process.env) {
  if (env.NEWEST_DC_RECIPE_FILE) return expandHomePath(env.NEWEST_DC_RECIPE_FILE);
  return join(homedir(), '.cache', 'newest-desktop-control', 'recipes.json');
}

export function emptyStore() {
  return { version: RECIPE_VERSION, recipes: [] };
}

export function loadStore(file = recipeFile()) {
  try {
    if (!existsSync(file)) return emptyStore();
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    if (!parsed || !Array.isArray(parsed.recipes)) return emptyStore();
    return { version: RECIPE_VERSION, recipes: parsed.recipes };
  } catch {
    return emptyStore();
  }
}

export function saveStore(store, file = recipeFile()) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(store, null, 2)}\n`);
  renameSync(tmp, file); // atomic: a crash never leaves a half-written store
  return file;
}

/** Which tools can be healed by re-finding visible text at replay time. */
const ANCHORABLE = new Set([
  'desktop_mouse_click',
  'desktop_mouse_double_click',
  'desktop_mouse_move',
  'desktop_mouse_right_click',
  'desktop_mouse_middle_click',
  'desktop_mouse_hover',
  'desktop_click',
]);

/** Text steps carry their anchor for free (the text IS the locator). */
export function anchorFromStep(step) {
  const args = step?.args ?? {};
  if (typeof args.text === 'string' && args.text.trim()) return { text: args.text.trim(), source: 'text' };
  if (typeof args.name === 'string' && args.name.trim()) return { text: args.name.trim(), source: 'name' };
  return null;
}

export function isAnchorable(tool) {
  return ANCHORABLE.has(String(tool));
}

export function normalizeName(name) {
  return String(name ?? '').trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * Success rate weighted by how often the recipe has actually worked: a recipe
 * used ten times successfully outranks one lucky run, and a recipe that started
 * failing drops. Recency breaks ties.
 */
export function scoreRecipe(recipe) {
  const stats = recipe?.stats ?? {};
  const successes = Number(stats.successes ?? 0);
  const failures = Number(stats.failures ?? 0);
  const runs = successes + failures;
  if (runs === 0) return 0;
  const rate = successes / runs;
  const evidence = Math.log2(1 + successes);
  const lastRun = Date.parse(stats.last_run ?? recipe.updated_at ?? 0) || 0;
  const ageDays = lastRun ? Math.max(0, (Date.now() - lastRun) / 86400000) : 365;
  const recency = 1 / (1 + ageDays / 14);
  return Number((rate * (0.5 + evidence) * (0.5 + recency)).toFixed(4));
}

export function listRecipes(store, { query = '', limit = 20 } = {}) {
  const needle = String(query ?? '').trim().toLowerCase();
  const rows = (store?.recipes ?? [])
    .filter((recipe) => {
      if (!needle) return true;
      const haystack = `${recipe.name} ${recipe.goal ?? ''} ${(recipe.tags ?? []).join(' ')}`.toLowerCase();
      return haystack.includes(needle);
    })
    .map((recipe) => ({ ...recipe, score: scoreRecipe(recipe) }))
    .sort((a, b) => b.score - a.score || String(b.updated_at ?? '').localeCompare(String(a.updated_at ?? '')));
  return rows.slice(0, Math.max(1, Number(limit) || 20));
}

export function findRecipe(store, name) {
  const wanted = normalizeName(name);
  return (store?.recipes ?? []).find((recipe) => normalizeName(recipe.name) === wanted) ?? null;
}

export function removeRecipe(store, name) {
  const wanted = normalizeName(name);
  const before = store.recipes.length;
  store.recipes = store.recipes.filter((recipe) => normalizeName(recipe.name) !== wanted);
  return before - store.recipes.length;
}

/**
 * Record an outcome. `success: true` stores the steps (and creates the recipe if
 * it is new, or refreshes its steps and bumps the success count). `success:
 * false` only records the failure against an existing recipe — a failed run is
 * never stored as a plan to follow.
 */
export function recordOutcome(store, { name, goal = '', steps = [], success = true, notes = '', tags = [], duration_ms = 0 } = {}) {
  const key = normalizeName(name);
  if (!key) throw new Error('recipe needs a name');
  const now = new Date().toISOString();
  let recipe = findRecipe(store, name);
  const cleanSteps = (steps ?? []).map((step) => ({
    tool: step.tool,
    args: step.args ?? {},
    ...(step.anchor ? { anchor: step.anchor } : {}),
    ...(step.note ? { note: step.note } : {}),
  }));

  if (!recipe) {
    if (!success) return { stored: false, reason: 'failed run is not stored as a recipe' };
    if (!cleanSteps.length) throw new Error('a successful recipe needs at least one step');
    recipe = {
      name: key,
      goal: String(goal ?? ''),
      steps: cleanSteps,
      tags: tags.map(String),
      notes: String(notes ?? ''),
      stats: { successes: 1, failures: 0, runs: 1, total_ms: Number(duration_ms) || 0, avg_ms: Number(duration_ms) || 0 },
      created_at: now,
      updated_at: now,
    };
    store.recipes.push(recipe);
    return { stored: true, created: true, recipe, score: scoreRecipe(recipe) };
  }

  if (success) {
    recipe.steps = cleanSteps.length ? cleanSteps : recipe.steps;
    if (goal) recipe.goal = String(goal);
    if (notes) recipe.notes = String(notes);
    if (tags?.length) recipe.tags = Array.from(new Set([...(recipe.tags ?? []), ...tags.map(String)]));
    recipe.stats.successes = Number(recipe.stats.successes ?? 0) + 1;
  } else {
    recipe.stats.failures = Number(recipe.stats.failures ?? 0) + 1;
  }
  recipe.stats.runs = Number(recipe.stats.successes ?? 0) + Number(recipe.stats.failures ?? 0);
  recipe.stats.total_ms = Number(recipe.stats.total_ms ?? 0) + (Number(duration_ms) || 0);
  recipe.stats.avg_ms = Math.round(recipe.stats.total_ms / Math.max(1, recipe.stats.runs));
  recipe.stats.last_run = now;
  recipe.updated_at = now;
  return { stored: Boolean(success), created: false, recipe, score: scoreRecipe(recipe) };
}

/** The visible word covering a point, from OCR word boxes. */
export function wordAtPoint(words, x, y, tolerance = 6) {
  if (!Array.isArray(words)) return null;
  let best = null;
  for (const word of words) {
    if (!word || typeof word !== 'object') continue;
    const left = Number(word.left);
    const top = Number(word.top);
    const width = Number(word.width);
    const height = Number(word.height);
    if (![left, top, width, height].every(Number.isFinite)) continue;
    const inside = x >= left - tolerance && x <= left + width + tolerance && y >= top - tolerance && y <= top + height + tolerance;
    if (!inside) continue;
    const distance = Math.hypot(x - (left + width / 2), y - (top + height / 2));
    if (!best || distance < best.distance) best = { distance, text: String(word.text ?? '') };
  }
  return best && best.text ? best.text : null;
}
