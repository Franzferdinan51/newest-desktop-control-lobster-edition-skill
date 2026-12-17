import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  anchorFromStep, emptyStore, expandHomePath, findRecipe, isAnchorable, listRecipes, loadStore,
  normalizeName, recipeFile, recordOutcome, removeRecipe, saveStore, scoreRecipe, wordAtPoint,
} from '../src/recipes.js';

function tempStore() {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-recipes-'));
  return { dir, file: join(dir, 'recipes.json') };
}

test('a store round-trips through the file and missing/corrupt files give an empty store', () => {
  const { dir, file } = tempStore();
  try {
    assert.deepEqual(loadStore(file), emptyStore());
    const store = emptyStore();
    recordOutcome(store, { name: 'Save Note', steps: [{ tool: 'desktop_click_text', args: { text: 'Save' } }], success: true });
    saveStore(store, file);
    const loaded = loadStore(file);
    assert.equal(loaded.recipes.length, 1);
    assert.equal(loaded.recipes[0].name, 'save-note');
    writeCorrupt(file);
    assert.deepEqual(loadStore(file), emptyStore());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function writeCorrupt(file) {
  writeFileSync(file, '{not json');
}

test('success stores a recipe, failure never stores one, and repeated use changes the score', () => {
  const store = emptyStore();
  const steps = [{ tool: 'desktop_click_text', args: { text: 'Save' } }];

  const failedFirst = recordOutcome(store, { name: 'Save Note', steps, success: false });
  assert.equal(failedFirst.stored, false);
  assert.equal(store.recipes.length, 0, 'a failed run is not a plan to follow');

  const created = recordOutcome(store, { name: 'Save Note', goal: 'save the note', steps, success: true });
  assert.equal(created.stored, true);
  assert.equal(created.created, true);
  const firstScore = created.score;

  recordOutcome(store, { name: 'Save Note', steps, success: true });
  recordOutcome(store, { name: 'Save Note', steps, success: true });
  const recipe = findRecipe(store, 'save-note');
  assert.equal(recipe.stats.successes, 3);
  assert.equal(recipe.stats.runs, 3);
  assert.ok(scoreRecipe(recipe) > firstScore, 'a recipe that keeps working ranks higher');

  recordOutcome(store, { name: 'Save Note', steps, success: false });
  assert.equal(findRecipe(store, 'save-note').stats.failures, 1);
  const afterFail = scoreRecipe(findRecipe(store, 'save-note'));
  recordOutcome(store, { name: 'Save Note', steps, success: false });
  assert.ok(scoreRecipe(findRecipe(store, 'save-note')) < afterFail, 'failures lower the score');
});

test('a successful re-record refreshes the steps, a failure keeps the old ones', () => {
  const store = emptyStore();
  recordOutcome(store, { name: 'task', steps: [{ tool: 'desktop_mouse_click', args: { x: 1, y: 2 } }], success: true });
  recordOutcome(store, { name: 'task', steps: [{ tool: 'desktop_mouse_click', args: { x: 9, y: 9 } }], success: true });
  assert.deepEqual(findRecipe(store, 'task').steps[0].args, { x: 9, y: 9 });
  recordOutcome(store, { name: 'task', steps: [{ tool: 'desktop_mouse_click', args: { x: 5, y: 5 } }], success: false });
  assert.deepEqual(findRecipe(store, 'task').steps[0].args, { x: 9, y: 9 }, 'a failure does not replace the plan');
});

test('a successful recipe needs a name and at least one step', () => {
  const store = emptyStore();
  assert.throws(() => recordOutcome(store, { name: '', steps: [{ tool: 'x' }] }), /needs a name/);
  assert.throws(() => recordOutcome(store, { name: 'empty', steps: [] }), /at least one step/);
});

test('listRecipes ranks by track record and filters by query', () => {
  const store = emptyStore();
  const steps = [{ tool: 'desktop_click_text', args: { text: 'OK' } }];
  recordOutcome(store, { name: 'lucky', goal: 'once', steps, success: true });
  recordOutcome(store, { name: 'reliable', goal: 'many times', steps, success: true });
  recordOutcome(store, { name: 'reliable', steps, success: true });
  recordOutcome(store, { name: 'reliable', steps, success: true });
  recordOutcome(store, { name: 'shaky', goal: 'often broken', steps, success: true });
  recordOutcome(store, { name: 'shaky', steps, success: false });
  recordOutcome(store, { name: 'shaky', steps, success: false });

  const ranked = listRecipes(store);
  assert.equal(ranked[0].name, 'reliable');
  assert.equal(ranked[ranked.length - 1].name, 'shaky');
  assert.equal(listRecipes(store, { query: 'broken' }).length, 1);
  assert.equal(listRecipes(store, { query: 'broken' })[0].name, 'shaky');
  assert.equal(listRecipes(store, { limit: 2 }).length, 2);
});

test('removeRecipe and normalizeName', () => {
  const store = emptyStore();
  recordOutcome(store, { name: 'Save Note', steps: [{ tool: 'desktop_click_text', args: { text: 'Save' } }], success: true });
  assert.equal(normalizeName('  Save   Note!! '), 'save-note');
  assert.equal(removeRecipe(store, 'SAVE-note'), 1);
  assert.equal(store.recipes.length, 0);
  assert.equal(removeRecipe(store, 'nope'), 0);
});

test('anchors come from text args, and clicks/moves are anchorable', () => {
  assert.deepEqual(anchorFromStep({ tool: 'desktop_click_text', args: { text: 'Save' } }), { text: 'Save', source: 'text' });
  assert.equal(anchorFromStep({ tool: 'desktop_mouse_click', args: { x: 1, y: 2 } }), null);
  assert.equal(isAnchorable('desktop_mouse_click'), true);
  assert.equal(isAnchorable('desktop_screenshot'), false);
});

test('wordAtPoint finds the visible word covering a click point', () => {
  const words = [
    { text: 'Cancel', left: 100, top: 50, width: 60, height: 20 },
    { text: 'Save', left: 180, top: 50, width: 40, height: 20 },
  ];
  assert.equal(wordAtPoint(words, 200, 60), 'Save');
  assert.equal(wordAtPoint(words, 130, 60), 'Cancel');
  assert.equal(wordAtPoint(words, 900, 900), null);
  assert.equal(wordAtPoint(null, 1, 1), null);
});

test('desktop_recipe_record anchors a click step, and recipe_run heals moved coordinates', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { dir, file } = tempStore();
  const previous = process.env.NEWEST_DC_RECIPE_FILE;
  process.env.NEWEST_DC_RECIPE_FILE = file;
  const clicks = [];
  let wordX = 200;
  const desktop = {
    ocrWords: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ words: [{ text: 'Save', left: wordX - 20, top: 40, width: 40, height: 20, cx: wordX, cy: 50, conf: 99 }] }) }],
    }),
    mouseClick: async (args) => {
      clicks.push(args);
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] };
    },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  try {
    // record a run: a click at (200, 50) with "Save" under it
    const recorded = JSON.parse((await registry.callTool('desktop_recipe_record', {
      name: 'Save Dialog', goal: 'click Save', steps: [{ tool: 'desktop_mouse_click', args: { x: 200, y: 50 } }], success: true,
    })).content[0].text);
    assert.equal(recorded.stored, true);
    assert.equal(recorded.anchored, 1, 'the word under the click point became the anchor');

    // the button moved to x=520: a replay should heal to the new position
    wordX = 520;
    const dry = JSON.parse((await registry.callTool('desktop_recipe_run', { name: 'save-dialog', dry_run: true })).content[0].text);
    assert.equal(dry.dry_run, true);
    assert.equal(dry.planned[0].args.x, 520, 'anchor healed the coordinate');
    assert.equal(dry.planned[0].healed, true);
    assert.equal(clicks.length, 0, 'dry run does not act');

    const run = JSON.parse((await registry.callTool('desktop_recipe_run', { name: 'save-dialog' })).content[0].text);
    assert.equal(run.failed, false);
    assert.equal(run.healed_steps, 1);
    assert.equal(clicks.length, 1);
    assert.deepEqual(clicks[0], { x: 520, y: 50 });

    const listed = JSON.parse((await registry.callTool('desktop_recipe_list', { query: 'save' })).content[0].text);
    assert.equal(listed.count, 1);
    assert.equal(listed.recipes[0].stats.successes, 2, 'record + successful replay');
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_RECIPE_FILE;
    else process.env.NEWEST_DC_RECIPE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a recipe whose anchor vanished falls back to recorded coordinates with a warning', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { dir, file } = tempStore();
  const previous = process.env.NEWEST_DC_RECIPE_FILE;
  process.env.NEWEST_DC_RECIPE_FILE = file;
  const clicks = [];
  const desktop = {
    ocrWords: async () => ({ content: [{ type: 'text', text: JSON.stringify({ words: [] }) }] }),
    mouseClick: async (args) => { clicks.push(args); return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }; },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  try {
    await registry.callTool('desktop_recipe_record', {
      name: 'ghost', steps: [{ tool: 'desktop_mouse_click', args: { x: 10, y: 20 }, anchor: { text: 'Gone' } }], success: true,
    });
    const run = JSON.parse((await registry.callTool('desktop_recipe_run', { name: 'ghost' })).content[0].text);
    assert.equal(run.failed, false);
    assert.match(run.results[0].warning, /anchor "Gone" not on screen; using recorded coordinates/);
    assert.deepEqual(clicks[0], { x: 10, y: 20 });
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_RECIPE_FILE;
    else process.env.NEWEST_DC_RECIPE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop_run_steps with recipe= records the batch on success and never on failure', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { dir, file } = tempStore();
  const previous = process.env.NEWEST_DC_RECIPE_FILE;
  process.env.NEWEST_DC_RECIPE_FILE = file;
  const desktop = {
    ocrWords: async () => ({ content: [{ type: 'text', text: JSON.stringify({ words: [{ text: 'Save', left: 190, top: 40, width: 40, height: 20, cx: 210, cy: 50, conf: 99 }] }) }] }),
    mouseMove: async () => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }),
    mouseClick: async () => { throw new Error('boom'); },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  try {
    const ok = JSON.parse((await registry.callTool('desktop_run_steps', {
      steps: [{ tool: 'desktop_mouse_move', args: { x: 210, y: 50 } }], recipe: 'Auto Save', recipe_goal: 'move to Save',
    })).content[0].text);
    assert.equal(ok.failed, false);
    assert.equal(ok.recipe.stored, true);
    assert.equal(ok.recipe.created, true);
    assert.equal(ok.recipe.anchored, 1);

    const listed = JSON.parse((await registry.callTool('desktop_recipe_list', {})).content[0].text);
    assert.equal(listed.recipes[0].name, 'auto-save');
    assert.equal(listed.recipes[0].stats.successes, 1);

    // a failing batch (unknown tool) is never stored as a recipe…
    const bad = JSON.parse((await registry.callTool('desktop_run_steps', {
      steps: [{ tool: 'desktop_nope', args: {} }], recipe: 'Brand New',
    })).content[0].text);
    assert.equal(bad.failed, true);
    assert.equal(bad.recipe.stored, false);
    assert.equal(JSON.parse((await registry.callTool('desktop_recipe_list', { query: 'brand' })).content[0].text).count, 0);

    // …but it does count against an existing recipe, so flaky plans sink
    await registry.callTool('desktop_run_steps', { steps: [{ tool: 'desktop_nope', args: {} }], recipe: 'Auto Save' });
    const after = JSON.parse((await registry.callTool('desktop_recipe_list', { query: 'auto' })).content[0].text);
    assert.equal(after.recipes[0].stats.failures, 1);
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_RECIPE_FILE;
    else process.env.NEWEST_DC_RECIPE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop_goal_run acts, verifies with the decision model, and retries on failure', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { dir, file } = tempStore();
  const previous = process.env.NEWEST_DC_RECIPE_FILE;
  process.env.NEWEST_DC_RECIPE_FILE = file;
  const runs = [];
  const verdicts = [];
  const desktop = {
    ocrWords: async () => ({ content: [{ type: 'text', text: JSON.stringify({ words: [{ text: 'Save', left: 190, top: 40, width: 40, height: 20, cx: 210, cy: 50, conf: 99 }] }) }] }),
    mouseMove: async (args) => { runs.push(args); return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] }; },
    decide: async (args) => {
      const verdict = verdicts.shift() ?? { verdict: 'yes', probability: 0.9 };
      return { content: [{ type: 'text', text: JSON.stringify({ ...verdict, screenshot_bytes: 1000 }) }] };
    },
  };
  const registry = createToolRegistry({ desktop, cua: {}, android: {}, codex: {} });
  try {
    await registry.callTool('desktop_recipe_record', {
      name: 'hover-save', goal: 'hover Save', success: true,
      steps: [{ tool: 'desktop_mouse_move', args: { x: 210, y: 50 } }],
    });

    // first attempt not verified, second verified
    verdicts.push({ verdict: 'no', probability: 0.2 }, { verdict: 'yes', probability: 0.88 });
    const result = JSON.parse((await registry.callTool('desktop_goal_run', {
      name: 'hover-save', goal: 'the cursor is over Save', attempts: 3,
    })).content[0].text);
    assert.equal(result.ok, true);
    assert.equal(result.used_attempts, 2, 'retried once after the failed verification');
    assert.equal(result.history[0].ok, false);
    assert.equal(result.history[1].ok, true);
    assert.equal(runs.length, 2, 'the recipe ran twice');
    assert.equal(result.stats.successes, 3, 'record + two replays');

    // a run that never verifies reports failure after the last attempt
    verdicts.push({ verdict: 'no', probability: 0.1 }, { verdict: 'no', probability: 0.05 });
    const bad = JSON.parse((await registry.callTool('desktop_goal_run', {
      name: 'hover-save', goal: 'the cursor is over Save', attempts: 2,
    })).content[0].text);
    assert.equal(bad.ok, false);
    assert.equal(bad.used_attempts, 2);
    assert.equal(bad.verified_after, null);
    // 1 (the unverified first attempt of the earlier call) + 2 attempts here
    assert.equal(bad.stats.failures, 3, 'each unverified attempt counts against the recipe');
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_RECIPE_FILE;
    else process.env.NEWEST_DC_RECIPE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop_goal_run explains a missing recipe and a missing goal', async () => {
  const { createToolRegistry } = await import('../src/tools.js');
  const { dir, file } = tempStore();
  const previous = process.env.NEWEST_DC_RECIPE_FILE;
  process.env.NEWEST_DC_RECIPE_FILE = file;
  const registry = createToolRegistry({ desktop: { ocrWords: async () => ({ content: [{ type: 'text', text: '{}' }] }) }, cua: {}, android: {}, codex: {} });
  try {
    const missing = await registry.callTool('desktop_goal_run', { name: 'nope', goal: 'x' });
    assert.match(missing.content[0].text, /No recipe named "nope"/);
    await registry.callTool('desktop_recipe_record', { name: 'g', steps: [{ tool: 'desktop_click_text', args: { text: 'OK' } }], success: true });
    const noGoal = await registry.callTool('desktop_goal_run', { name: 'g' });
    assert.match(noGoal.content[0].text, /missing required argument 'goal'/);
  } finally {
    if (previous === undefined) delete process.env.NEWEST_DC_RECIPE_FILE;
    else process.env.NEWEST_DC_RECIPE_FILE = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
test('a configured ~/ path expands to the home directory', () => {
  const home = homedir();
  assert.equal(expandHomePath('~'), home);
  assert.equal(expandHomePath('~/.cache/newest-desktop-control/recipes.json'), join(home, '.cache', 'newest-desktop-control', 'recipes.json'));
  assert.equal(expandHomePath('/absolute/path.json'), '/absolute/path.json');
  assert.equal(expandHomePath('relative.json'), 'relative.json');
  // The Settings form default must point inside the home dir, not a literal "~".
  const resolved = recipeFile({ NEWEST_DC_RECIPE_FILE: '~/.cache/newest-desktop-control/recipes.json' });
  assert.ok(resolved.startsWith(home), `expected ${resolved} under ${home}`);
  assert.ok(!resolved.includes('~'));
});
