import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import { createAndroidBackend } from './backends/android.js';
import { createCodexBackend } from './backends/codex.js';
import { createCuaBackend, killAppProtectionReason, evictOldScreenshots, scanForPromptInjection, resolveCuaDriverPath } from './backends/cua.js';
import { createDesktopBackend } from './backends/desktop.js';
import { execFile as execFileCallback } from 'node:child_process';
import { promisify } from 'node:util';
import { errorResult, jsonResult } from './response.js';
import { UNRELATED_THRESHOLD, scoreAgainstGoal } from './embed.js';
import {
  anchorFromStep, findRecipe, isAnchorable, listRecipes, loadStore, normalizeName,
  recordOutcome, removeRecipe, saveStore, wordAtPoint,
} from './recipes.js';

const desktopToolSpecs = [
  ['desktop_screenshot', 'Capture a desktop screenshot, optionally with region [x,y,w,h]. Pass skip_if_unchanged=true (or set NEWEST_DC_SCREENSHOT_GATE=1) to get {unchanged:true} instead of a duplicate image when the screen has not moved.', { region: { type: 'array', items: { type: 'integer' } }, format: { type: 'string', enum: ['jpg', 'png'], default: 'jpg', description: 'jpg (default) is ~7x smaller and ~5x faster on Retina screens (2 MB / 140 ms vs 14.7 MB / 739 ms). Pass png only when you need lossless pixels.' }, skip_if_unchanged: { type: 'boolean', default: false }, heartbeat_ms: { type: 'integer', default: 2000 } }],
  ['desktop_mouse_move', 'Move the desktop mouse cursor.', { x: { type: 'integer' }, y: { type: 'integer' }, duration: { type: 'number', default: 0 } }, ['x', 'y']],
  ['desktop_mouse_click', 'Click on the desktop.', { x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', default: 'left' }, clicks: { type: 'integer', default: 1 } }],
  ['desktop_mouse_scroll', 'Scroll on the desktop.', { amount: { type: 'integer', default: -3 } }],
  ['desktop_mouse_drag', 'Drag the mouse from current position to target (or start from x,y).', { x: { type: 'integer' }, y: { type: 'integer' }, duration: { type: 'number', default: 0.5 }, button: { type: 'string', default: 'left' } }, ['x', 'y']],
  ['desktop_mouse_double_click', 'Double-click on the desktop.', { x: { type: 'integer' }, y: { type: 'integer' }, button: { type: 'string', default: 'left' } }],
  ['desktop_zoom', 'Crop a screen region and upscale it (1–6x) so small UI text is readable; optional ocr=true also returns the text. Returns an image block plus {width, height, scale}.', { region: { type: 'array', items: { type: 'integer' }, description: '[x, y, width, height]' }, scale: { type: 'number', default: 2 }, ocr: { type: 'boolean', default: false } }, ['region']],
  ['desktop_wait_for_change', 'Block until the screen changes (or timeout). Polls a fresh capture and compares frame hashes, so an agent can wait for a page to load or a dialog to appear instead of sleeping blindly. Returns {changed, elapsed_ms, hash, frames}.', { region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] to watch only part of the screen.' }, timeout: { type: 'number', default: 10 }, interval_ms: { type: 'integer', default: 250 } }],
  ['desktop_find_text', 'Find visible text with word-level OCR and get click coordinates. Returns {count, matches:[{text, conf, left, top, width, height, cx, cy}]}. Pass text= for a case-insensitive substring filter, or omit it for every word.', { text: { type: 'string' }, region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] to OCR only part of the screen.' }, min_conf: { type: 'number', default: 40 }, language: { type: 'string', default: 'eng' }, scale: { type: 'number', default: 1, description: 'OCR resolution factor: 1 = full device pixels (most accurate, slowest), 0.5 = about 3x faster with slightly fewer small words. Coordinates are always returned in screen points.' }, limit: { type: 'integer', default: 30 } }],
  ['desktop_pointer_pulse', 'Flash a highlight ring at (x, y) for a moment so a human watching can see where the agent is acting. Borderless, topmost, self-destroying; it does not click and must not be used to interact. Returns {shown, x, y, radius, duration_ms}.', { x: { type: 'integer' }, y: { type: 'integer' }, radius: { type: 'integer', default: 36 }, duration_ms: { type: 'integer', default: 700 }, color: { type: 'string' }, dry: { type: 'boolean', default: false } }, ['x', 'y']],
  ['desktop_wait_for_text', 'Block until the given text appears on screen (word-level OCR poll), or time out. Returns {found, elapsed_ms, polls, matches}. Use it instead of a fixed sleep after an action that opens a dialog or loads a page.', { text: { type: 'string' }, region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] to OCR only part of the screen.' }, timeout: { type: 'number', default: 10 }, interval_ms: { type: 'integer', default: 500 }, min_conf: { type: 'number', default: 40 }, scale: { type: 'number', default: 0.5, description: 'OCR resolution factor for polling; 0.5 is about 3x faster than full resolution.' }, limit: { type: 'integer', default: 5 } }, ['text']],
  ['desktop_click_text',
    'Click visible text by OCR: find words matching text, then click the centre of the match. For apps whose accessibility tree is useless (Electron canvases, games) where desktop_find returns nothing. Refuses when the text matches more than one word unless index is given, and never clicks when nothing matches.',
    {
      text: { type: 'string' },
      index: { type: 'integer', description: 'Which match to click when several match (0-based). Required if ambiguous.' },
      min_conf: { type: 'number', default: 40 },
      region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] to OCR only part of the screen.' },
      clicks: { type: 'integer', default: 1 },
      button: { type: 'string', default: 'left' },
      limit: { type: 'integer', default: 10 },
    },
    ['text'],
  ],
  ['desktop_goal_score',
    'Rank candidate texts (or the current screen\'s OCR text) by topical similarity to a goal, using the embedding model on LM Studio (~10-50 ms). A cheap, model-free-ish signal in the JEPA spirit: goal and candidates in one shared space. TOPICAL ONLY — it cannot tell success from failure ("Error: could not save" scores higher than "Saved successfully"), so use desktop_decide for a yes/no verdict and this for "is this screen even about the goal" and for choosing between candidates. Embeds the screen text when candidates is omitted.',
    {
      goal: { type: 'string', description: 'What you are trying to achieve, in words.' },
      candidates: { type: 'array', items: { type: 'string' }, description: 'Optional candidate texts to rank; omitted = rank the current screen text.' },
      region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] OCR region.' },
      limit: { type: 'integer', default: 400, description: 'Max OCR words to read from the screen.' },
    },
    ['goal']],
  ['desktop_goal_run',
    'Act -> verify -> replan loop for a learned recipe. Runs the recipe (anchors healed), then asks the local decision model a yes/no question about a fresh screenshot to confirm the goal actually happened; if not, it re-runs the recipe (re-resolving anchors) up to `attempts` times. Returns {ok, attempts, verdict, probability, runs}. Every run is recorded against the recipe, so a recipe that only works sometimes sinks. Use this instead of assuming a click worked.',
    {
      name: { type: 'string', description: 'Recipe name to run.' },
      goal: { type: 'string', description: 'What success looks like, in words (given to the verifier).' },
      verify_question: { type: 'string', description: 'Yes/no question for the decision model. Defaults to a question built from the goal.' },
      attempts: { type: 'integer', default: 2, description: 'How many times to run the recipe (1 = no retry).' },
      min_confidence: { type: 'number', default: 0.6, description: 'Below this probability the check counts as not verified.' },
      embed: { type: 'boolean', default: false, description: 'Also record a topical embed_score per attempt (costs an extra OCR; not a verdict).' },
      screenshot: { type: 'boolean', default: true, description: 'Let the verifier see the screen (default yes).' },
      max_steps: { type: 'integer', description: 'Optional cap on steps per run.' },
    },
    ['name', 'goal']],
  ['desktop_recipe_record',
    'Save a successful task run as a reusable recipe so the same task is faster and more reliable next time. steps=[{tool, args}] from the run you just completed; pass success=false to record that an existing recipe FAILED (a failed run is never stored as a plan). For click/move steps the visible text under the click point is captured automatically as an anchor, so a replay re-finds the target instead of trusting old coordinates.',
    {
      name: { type: 'string', description: 'Short recipe name (slugified), e.g. "save-note".' },
      goal: { type: 'string', description: 'What the recipe accomplishes.' },
      steps: { type: 'array', items: { type: 'object' }, description: 'Array of {tool, args} in the order they worked.' },
      success: { type: 'boolean', default: true, description: 'false = this run failed; only the failure is recorded.' },
      notes: { type: 'string' },
      tags: { type: 'array', items: { type: 'string' } },
      duration_ms: { type: 'integer', default: 0 },
    },
    ['name', 'steps']],
  ['desktop_recipe_list',
    'List learned recipes ranked by track record (success rate, how often they have worked, recency). Search with query to find a recipe for a task before improvising it again.',
    { query: { type: 'string', description: 'Optional substring match on name/goal/tags.' }, limit: { type: 'integer', default: 20 } }],
  ['desktop_recipe_run',
    'Replay a learned recipe. Each step whose target is text-anchored is re-resolved against the live screen first (the anchor heals moved buttons); a step whose anchor cannot be found falls back to its recorded coordinates with a warning, or fails if it had none. The outcome is recorded against the recipe, so recipes that keep working rank higher and ones that start failing drop. dry_run=true returns the healed plan without acting. Every step still passes the normal policy/dry-run/confirm gates.',
    {
      name: { type: 'string', description: 'Recipe name.' },
      dry_run: { type: 'boolean', default: false, description: 'Return the healed plan and do not act.' },
      heal: { type: 'boolean', default: true, description: 'Re-resolve text anchors against the live screen before acting.' },
      continue_on_error: { type: 'boolean', default: false },
      min_conf: { type: 'number', default: 60, description: 'OCR confidence for anchor resolution.' },
    },
    ['name']],
  ['desktop_recipe_forget',
    'Delete a learned recipe by name.',
    { name: { type: 'string' } }, ['name']],
  ['desktop_run_steps', 'Run several tool calls in one MCP round-trip (sequential actions with a verification snapshot). steps=[{tool, args}]; stops at the first failing step unless continue_on_error=true. Pass recipe="name" to save a successful batch as a reusable recipe automatically (clicks/moves get the visible text under them as anchors); a failing batch only counts against an existing recipe of that name. Dry-run, policy and confirm gates still apply to every step. Batch depth is 1 (no nested batches).', { steps: { type: 'array', items: { type: 'object' }, description: 'Array of {tool, args}.' }, continue_on_error: { type: 'boolean', default: false }, return_state: { type: 'boolean', default: false }, recipe: { type: 'string', description: 'Optional recipe name: record this batch on success.' }, recipe_goal: { type: 'string', description: 'What the recipe accomplishes.' }, duration_ms: { type: 'integer', default: 0 } }, ['steps']],
  ['desktop_ocr', 'Extract text from screen using OCR (optional region). Useful for reading UI text.', { region: { type: 'array', items: { type: 'integer' } }, language: { type: 'string', default: 'eng' } }],
  ['desktop_key_down', 'Press and hold a key down.', { key: { type: 'string' } }, ['key']],
  ['desktop_key_up', 'Release a held key.', { key: { type: 'string' } }, ['key']],
  ['desktop_get_active_window', 'Get information about the currently active/focused window.', {}],
  ['desktop_find_image', 'Find an image on screen (template matching). Returns location if found.', { image_path: { type: 'string' }, confidence: { type: 'number', default: 0.9 } }, ['image_path']],
  ['desktop_scroll_direction', 'Scroll in a specific direction (up, down, left, right).', { direction: { type: 'string', default: 'down' }, amount: { type: 'integer', default: 3 } }],
  ['desktop_wait', 'Wait for a number of seconds (useful for timing UI changes).', { seconds: { type: 'number', default: 1 } }],
  ['desktop_get_all_windows', 'List all visible windows with basic info.', {}],
  ['desktop_minimize_window', 'Minimize a window by title.', { title: { type: 'string' } }, ['title']],
  ['desktop_maximize_window', 'Maximize a window by title.', { title: { type: 'string' } }, ['title']],
  ['desktop_restore_window', 'Restore a minimized/maximized window by title.', { title: { type: 'string' } }, ['title']],
  ['desktop_close_window', 'Close a window by title.', { title: { type: 'string' } }, ['title']],
  ['desktop_move_window', 'Move a window by title to new position.', { title: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' } }, ['title', 'x', 'y']],
  ['desktop_resize_window', 'Resize a window by title.', { title: { type: 'string' }, width: { type: 'integer' }, height: { type: 'integer' } }, ['title', 'width', 'height']],
  ['desktop_get_monitors', 'List all connected monitors/screens.', {}],
  ['desktop_list_processes', 'List running processes (limited).', {}],
  ['desktop_kill_process', 'Terminate a process by PID.', { pid: { type: 'integer' } }, ['pid']],
  ['desktop_keyboard_type', 'Type text on the desktop.', { text: { type: 'string' }, interval: { type: 'number', default: 0 } }, ['text']],
  ['desktop_keyboard_press', 'Press one desktop key.', { key: { type: 'string' } }, ['key']],
  ['desktop_keyboard_hotkey', 'Press a desktop key combination.', { keys: { type: 'array', items: { type: 'string' } } }, ['keys']],
  ['desktop_keyboard', 'Compatibility keyboard tool: type text or press a key.', { text: { type: 'string' }, key: { type: 'string' }, press: { type: 'string' }, presses: { type: 'integer', default: 1 } }],
  ['desktop_cursor_position', 'Get the desktop cursor position.', {}],
  ['desktop_get_screen_size', 'Get desktop screen size.', {}],
  ['desktop_get_pixel_color', 'Get a desktop pixel color.', { x: { type: 'integer' }, y: { type: 'integer' } }, ['x', 'y']],
  ['desktop_clipboard_read', 'Read desktop clipboard text.', {}],
  ['desktop_clipboard_write', 'Write desktop clipboard text.', { text: { type: 'string' } }, ['text']],
  ['desktop_launch_app', 'Launch or open an app, app path, or URL. On macOS it opens in the background by default so the MCP client keeps focus; set foreground=true only when needed.', { app: { type: 'string' }, path: { type: 'string' }, url: { type: 'string' }, foreground: { type: 'boolean' } }],
  ['desktop_window_list', 'List desktop windows or apps.', {}],
  ['desktop_window_activate', 'Activate a desktop window by title.', { title: { type: 'string' }, pid: { type: 'integer' } }],
  ['desktop_run_script', 'Run a local Python or shell script.', { path: { type: 'string' }, timeout: { type: 'integer', default: 30 } }, ['path']],
  ['desktop_file_read', 'Read text from a local file.', { path: { type: 'string' }, limit: { type: 'integer', default: 10000 } }, ['path']],
  ['desktop_file_write', 'Write text to a local file.', { path: { type: 'string' }, content: { type: 'string' } }, ['path', 'content']],
  ['desktop_terminal', 'Run a local shell command.', { command: { type: 'string' }, timeout: { type: 'integer', default: 30 } }, ['command']],
  ['desktop_mouse_hover', 'Move the mouse to (x, y) and hold position; useful for triggering hover UI states.', { x: { type: 'integer' }, y: { type: 'integer' }, duration: { type: 'number', default: 0 } }, ['x', 'y']],
  ['desktop_mouse_right_click', 'Right-click on the desktop (optionally at x, y).', { x: { type: 'integer' }, y: { type: 'integer' } }],
  ['desktop_mouse_middle_click', 'Middle-click on the desktop (optionally at x, y).', { x: { type: 'integer' }, y: { type: 'integer' } }],
  ['desktop_focus_window', 'Bring the window with the matching title to the foreground (cross-platform fallback).', { title: { type: 'string' } }, ['title']],
  ['desktop_screenshot_window', 'Capture a screenshot of a specific window by title.', { title: { type: 'string' } }, ['title']],
  ['desktop_get_window_info', 'Return position, size, and state info for the window with the matching title.', { title: { type: 'string' } }, ['title']],
  ['desktop_wait_for_image', 'Poll the screen until an image appears at the given template path, or timeout.', { image_path: { type: 'string' }, timeout: { type: 'number', default: 10 }, confidence: { type: 'number', default: 0.9 } }, ['image_path']],
];

// ---------------------------------------------------------------------------
// CUA (Computer-Use Agent) tools — wrap trycua/cua-driver for background-mode
// desktop control. Unlike the pyautogui-based tools above, these dispatch input
// via platform accessibility APIs (AX on macOS, UIA on Windows, AT-SPI2 on Linux)
// so the user's real cursor never moves. Requires cua-driver installed:
//
//   /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
//
// On macOS, grant Accessibility + Screen Recording permissions to
// /Applications/CuaDriver.app on first run.
// ---------------------------------------------------------------------------
const cuaToolSpecs = [
  [
    'desktop_launch_app_cua',
    'Launch a macOS app in the background (CUA backend variant — does NOT come to foreground). Use this instead of desktop_launch_app when you want the CUA behavior.',
    { name: { type: 'string' }, bundle_id: { type: 'string' } },
  ],
  [
    'desktop_ax_tree',
    'Return a structured accessibility tree of running apps (and optionally one window with element_index handles). Background-mode safe — no cursor moves.',
    {
      pid: { type: 'integer', description: 'Optional pid to deep-snapshot one window.' },
      window_id: { type: 'integer', description: 'Optional explicit window_id (auto-resolved from pid if omitted).' },
      max_elements: { type: 'integer', default: 500 },
      max_depth: { type: 'integer', default: 12 },
    },
  ],
  [
    'desktop_list_apps',
    'List macOS apps (both running and installed-but-not-running) with per-app state flags. Background-mode safe.',
    {},
  ],
  [
    'desktop_focus_app',
    'Resolve an app name to a pid and bring it to the front (cua-driver bring_to_front). This DOES take keyboard focus — the other CUA tools work in the background without it.',
    {
      pid: { type: 'integer' },
      name: { type: 'string', description: 'App name (resolved to pid automatically).' },
    },
  ],
  [
    'desktop_find',
    'Search one window\'s accessibility tree in a single call and get back actionable element_index handles — use this instead of pulling the whole desktop_ax_tree. Matches text against role, label, value, title, help and identifier (case-insensitive substring), optionally restricted by role. Background-mode safe, no cursor moves.',
    {
      pid: { type: 'integer', description: 'Target app pid (required with window_id for element search).' },
      window_id: { type: 'integer', description: 'Explicit window id; auto-resolved from pid when omitted.' },
      text: { type: 'string', description: 'Substring to look for (case-insensitive).' },
      role: { type: 'string', description: 'Restrict to a role, e.g. AXButton.' },
      limit: { type: 'integer', default: 20, description: 'Maximum matches to return.' },
      max_elements: { type: 'integer', default: 400 },
    },
  ],
  [
    'desktop_decide',
    'Ask the local decision model (Liquid d1 on LM Studio System One) a typed yes/no or multiple-choice question about the screen or the last action, in one fast call: ~55 ms text-only, ~700 ms with a screenshot. Returns {verdict, probability, probabilities, confidence, uncertain, latency_ms, model}. Use it for cheap verification ("did the save land?") or picking a next step; set screenshot=true (or region) to let the model look at the screen.',
    {
      question: { type: 'string', description: 'Yes/no question, or the shared question when choices are given.' },
      choices: { type: 'array', items: { type: 'string' }, description: 'Optional options for a multiple-choice decision (2+ entries).' },
      state: { type: 'string', description: 'Context: what just happened, what the screen is.' },
      screenshot: { type: 'boolean', default: false },
      region: { type: 'array', items: { type: 'integer' }, description: 'Optional [x, y, width, height] capture instead of the whole screen.' },
      max_width: { type: 'integer', default: 1280, description: 'Screenshot width sent to the model (smaller is faster).' },
      min_confidence: { type: 'number', default: 0, description: 'Set uncertain=true when the probability is below this.' },
      model: { type: 'string', description: 'Decision model name, or "auto" (default) to use whichever suitable model is ALREADY loaded (a cold load costs ~8 s). d1-omni-2b = flat yes/no + vision; nemotron decision 8B = multiple choice / harder reasoning.' },
      no_cache: { type: 'boolean', default: false, description: 'Skip the decision cache (identical question + state + screenshot is normally free).' },
      base_url: { type: 'string', description: 'LM Studio base URL (default http://localhost:1234).' },
      timeout: { type: 'integer', default: 30000 },
    },
    ['question'],
  ],
  [
    'desktop_ax_snapshot',
    'Store the accessibility tree of one window as the comparison baseline and return a compact summary {window, count, hash, elements}. Pair with desktop_ax_diff to see what an action changed.',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      max_elements: { type: 'integer', default: 400 },
    },
  ],
  [
    'desktop_ax_diff',
    'Compare the window accessibility tree against the previous snapshot (from desktop_ax_snapshot or the last desktop_ax_diff) and report what appeared and what disappeared: {added, removed, added_count, removed_count, identical, count, hash, baseline}. Element indices shift between calls, so matching is by role+label.',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      max_elements: { type: 'integer', default: 400 },
      limit: { type: 'integer', default: 20 },
    },
  ],
  [
    'desktop_som_capture',
    'Capture a window screenshot with SOM-labeled AX tree. Returns {image, title, elements:[{element_index, role, label, frame}], tree_markdown}. Click via desktop_click_element(element_index=N) afterwards.',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      max_elements: { type: 'integer', default: 800 },
      max_depth: { type: 'integer', default: 15 },
    },
  ],
  [
    'desktop_click_element',
    'Click by element_index (preferred — works on backgrounded windows, no cursor move) or pixel coordinates. Use desktop_som_capture first to get element_index handles.',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      element_index: { type: 'integer', description: 'Preferred. Index from prior desktop_som_capture.' },
      x: { type: 'integer' },
      y: { type: 'integer' },
      button: { type: 'string', default: 'left', enum: ['left', 'right', 'middle'] },
      action: { type: 'string', default: 'press', enum: ['press', 'show_menu', 'pick', 'confirm', 'cancel', 'open'] },
      capture_after: { type: 'boolean', default: false, description: 'Capture screenshot after the click for verification.' },
    },
  ],
  [
    'desktop_drag_element',
    'Drag by element_index pair (from_index, to_index) or pixel coordinates.',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      from_index: { type: 'integer' },
      to_index: { type: 'integer' },
      from_x: { type: 'integer' },
      from_y: { type: 'integer' },
      to_x: { type: 'integer' },
      to_y: { type: 'integer' },
    },
  ],
  [
    'desktop_type_into',
    'Type text into a focused element by element_index (preferred) or just to the pid (sends to focused control).',
    {
      pid: { type: 'integer' },
      window_id: { type: 'integer' },
      element_index: { type: 'integer' },
      text: { type: 'string' },
    },
  ],
  [
    'desktop_key_combo',
    'Press a hotkey combination (e.g. ["cmd","shift","p"]).',
    { keys: { type: 'array', items: { type: 'string' } }, pid: { type: 'integer' } },
  ],
  [
    'desktop_kill_app',
    'Terminate a process by pid with safety guards. Refuses pid=1, kernel_task, WindowServer, loginwindow, launchd, and any pid<50. Hard-blocked, not overridable by env.',
    { pid: { type: 'integer' } },
    ['pid'],
  ],
  [
    'desktop_screenshot_prompt_guard',
    'ADVISORY heuristic scan for common prompt-injection phrasing. Pass text= (e.g. OCR output) and it returns {safe, reasons, ocr_text, advisory:true}. Without text= it only captures a screenshot and answers safe:null — it does NOT OCR or scan pixels. Pattern matching is trivially bypassed (paraphrase, homoglyphs, base64), so it is a hint, never a security boundary.',
    { text: { type: 'string' } },
  ],
  [
    'desktop_evict_screenshots',
    'Token-aware eviction: keep the most recent N screenshots, summarize the rest. Pure utility — pass history[] and get back {kept, evicted, summary}.',
    {
      history: { type: 'array', description: 'Array of {ts, data, summary?} items.' },
      keep_last_n: { type: 'integer', default: 5 },
    },
  ],
];

const androidToolSpecs = [
  ['android_devices', 'List connected Android devices.', {}],
  ['android_screenshot', 'Capture an Android screenshot.', { device: { type: 'string' } }],
  ['android_screen_size', 'Get Android physical screen size.', { device: { type: 'string' } }],
  ['android_current_activity', 'Get Android focused package and activity.', { device: { type: 'string' } }],
  ['android_tap', 'Tap an Android screen coordinate.', { device: { type: 'string' }, x: { type: 'integer' }, y: { type: 'integer' } }, ['x', 'y']],
  ['android_swipe', 'Swipe on Android.', { device: { type: 'string' }, x1: { type: 'integer' }, y1: { type: 'integer' }, x2: { type: 'integer' }, y2: { type: 'integer' }, duration: { type: 'integer', default: 300 } }, ['x1', 'y1', 'x2', 'y2']],
  ['android_text', 'Type text on Android.', { device: { type: 'string' }, text: { type: 'string' } }, ['text']],
  ['android_key', 'Send an Android key event.', { device: { type: 'string' }, key: { type: 'string' } }, ['key']],
  ['android_launch_app', 'Launch an Android app package.', { device: { type: 'string' }, package: { type: 'string' } }, ['package']],
  ['android_ui_dump', 'Dump Android UI XML.', { device: { type: 'string' } }],
  ['android_find_text', 'Find Android UI nodes by visible text (or content-desc / resource-id) from a uiautomator dump and get tap coordinates. Returns {count, total_nodes, matches:[{text, content_desc, resource_id, class, clickable, bounds, center}]}.', { device: { type: 'string' }, text: { type: 'string' }, limit: { type: 'integer', default: 10 } }, ['text']],
  ['android_tap_text', 'Tap the Android UI node whose text matches (uiautomator dump, then input tap at its centre). Ambiguous matches are refused unless index is given. Pass verify=true to re-dump after the tap and return state {nodes, same_text_present, top_texts}.', { device: { type: 'string' }, text: { type: 'string' }, index: { type: 'integer', default: 0 }, limit: { type: 'integer', default: 10 }, verify: { type: 'boolean', default: false } }, ['text']],
  ['android_logcat', 'Capture Android logcat.', { device: { type: 'string' }, lines: { type: 'integer', default: 200 } }],
];

const aliasMap = {
  screenshot: 'desktop_screenshot',
  mouse_move: 'desktop_mouse_move',
  mouse_click: 'desktop_mouse_click',
  mouse_scroll: 'desktop_mouse_scroll',
  keyboard_type: 'desktop_keyboard_type',
  keyboard_press: 'desktop_keyboard_press',
  keyboard_hotkey: 'desktop_keyboard_hotkey',
  keyboard: 'desktop_keyboard',
  cursor_position: 'desktop_cursor_position',
  get_screen_size: 'desktop_get_screen_size',
  get_pixel_color: 'desktop_get_pixel_color',
  clipboard_read: 'desktop_clipboard_read',
  clipboard_write: 'desktop_clipboard_write',
  launch_app: 'desktop_launch_app',
  window_list: 'desktop_window_list',
  window_activate: 'desktop_window_activate',
  run_script: 'desktop_run_script',
  file_read: 'desktop_file_read',
  file_write: 'desktop_file_write',
  terminal: 'desktop_terminal',
  computer_use_screenshot: 'desktop_screenshot',
  computer_use_mouse_move: 'desktop_mouse_move',
  computer_use_mouse_click: 'desktop_mouse_click',
  computer_use_mouse_scroll: 'desktop_mouse_scroll',
  computer_use_keyboard: 'desktop_keyboard',
  computer_use_cursor_position: 'desktop_cursor_position',
  computer_use_launch_app: 'desktop_launch_app',
};

// Hidden from tools/list but still callable via callTool: bare `screenshot`
// collides with browser MCP servers in clients that flatten tool names.
const HIDDEN_ALIASES = new Set(['screenshot']);

function toolSpec(name, description, properties = {}, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required } };
}

// ---------------------------------------------------------------------------
// Accessibility search (desktop_find)
// ---------------------------------------------------------------------------

const ELEMENT_TEXT_FIELDS = ['role', 'label', 'value', 'title', 'help', 'identifier', 'description', 'name'];

/**
 * Filter an accessibility element list by text and/or role.
 *
 * One call answers "where is the Save button" without making the agent pull and
 * parse the whole tree (the Freefall pattern: act by element id, not pixels).
 */
export function findElements(elements = [], { text, role, limit = 20 } = {}) {
  const needle = typeof text === 'string' && text.trim() ? text.trim().toLowerCase() : null;
  const roleNeedle = typeof role === 'string' && role.trim() ? role.trim().toLowerCase() : null;
  const out = [];
  for (const element of Array.isArray(elements) ? elements : []) {
    if (!element || typeof element !== 'object') continue;
    if (roleNeedle) {
      const elementRole = String(element.role ?? '').toLowerCase();
      if (elementRole !== roleNeedle && !elementRole.includes(roleNeedle)) continue;
    }
    if (needle) {
      const haystack = ELEMENT_TEXT_FIELDS
        .map((field) => element[field])
        .filter((value) => value !== undefined && value !== null)
        .join(' ')
        .toLowerCase();
      if (!haystack.includes(needle)) continue;
    }
    out.push({
      element_index: element.element_index,
      role: element.role,
      label: element.label ?? element.title ?? element.value ?? element.name ?? null,
      frame: element.frame ?? element.rect ?? null,
    });
    if (out.length >= Math.max(1, Number(limit) || 20)) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Word-level OCR search (desktop_find_text)
// ---------------------------------------------------------------------------

/**
 * Order OCR matches so the most plausible click target comes first.
 * Prefers a match inside the frontmost window's frame (OCR reads the whole
 * display, so "Save" also matches text in windows behind it), then an exact
 * case match, then higher confidence, then screen order. Each match is tagged
 * with `in_front` so callers can see why.
 */
export function rankOcrMatches(matches = [], { text, bounds = null } = {}) {
  const needle = String(text ?? '').trim();
  const inBounds = (match) => {
    if (!bounds || !Number.isFinite(match?.cx) || !Number.isFinite(match?.cy)) return false;
    const left = Number(bounds.left ?? bounds.x);
    const top = Number(bounds.top ?? bounds.y);
    const width = Number(bounds.width);
    const height = Number(bounds.height);
    if (![left, top, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return false;
    return match.cx >= left && match.cx <= left + width && match.cy >= top && match.cy <= top + height;
  };
  return matches
    .map((match, index) => ({ ...match, _order: index, in_front: inBounds(match) }))
    .sort((a, b) => (Number(b.in_front) - Number(a.in_front))
      || (Number(b.text === needle) - Number(a.text === needle))
      || ((Number(b.conf) || 0) - (Number(a.conf) || 0))
      || (a._order - b._order))
    .map(({ _order, ...match }) => match);
}

/**
 * Filter OCR words by a case-insensitive substring, returning the words with
 * their click coordinates. Multi-word queries match inside a single word list
 * (e.g. "save" finds the Save button) and the first match wins per word.
 */
export function filterOcrWords(words = [], { text, limit = 30 } = {}) {
  const needle = typeof text === 'string' && text.trim() ? text.trim().toLowerCase() : null;
  const out = [];
  for (const word of Array.isArray(words) ? words : []) {
    if (!word || typeof word !== 'object') continue;
    const label = String(word.text ?? '');
    if (needle && !label.toLowerCase().includes(needle)) continue;
    out.push({
      text: label,
      conf: word.conf ?? null,
      left: word.left,
      top: word.top,
      width: word.width,
      height: word.height,
      cx: word.cx,
      cy: word.cy,
    });
    if (out.length >= Math.max(1, Number(limit) || 30)) break;
  }
  return out;
}

// ---------------------------------------------------------------------------
// Stale-target refusal and excluded processes
// ---------------------------------------------------------------------------

/**
 * Compare what the caller expected to act on with what is actually in the
 * accessibility tree now. Acting on a stale element_index is how agents click
 * the wrong button after a UI change; refusing loudly is cheaper.
 */
export function staleTargetReason(expect = {}, actual = null) {
  if (!actual) return 'element_index is not in the current accessibility tree (stale target)';
  const wantLabel = expect.label;
  if (wantLabel) {
    const label = String(actual.label ?? '').toLowerCase();
    if (!label.includes(String(wantLabel).toLowerCase())) {
      return `expected a label containing "${wantLabel}" but element ${actual.element_index} is "${actual.label ?? ''}"`;
    }
  }
  const wantRole = expect.role;
  if (wantRole && String(actual.role ?? '').toLowerCase() !== String(wantRole).toLowerCase()) {
    return `expected role ${wantRole} but element ${actual.element_index} is ${actual.role}`;
  }
  return null;
}

/**
 * NEWEST_DC_EXCLUDE_PROCESSES="Slack,1Password" — apps an agent must not see or
 * drive through the CUA path (matched on name or bundle id, case-insensitive).
 */
export function excludedProcesses(env = process.env) {
  return String(env.NEWEST_DC_EXCLUDE_PROCESSES ?? '')
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
}

export function isExcludedApp(app, env = process.env) {
  const list = excludedProcesses(env);
  if (!list.length || !app) return null;
  const names = [app.name, app.bundle_id, app.bundleId, app.process_name]
    .filter(Boolean)
    .map((value) => String(value).toLowerCase());
  for (const rule of list) {
    if (names.some((name) => name === rule || name.includes(rule))) return rule;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Accessibility tree diffing
// ---------------------------------------------------------------------------

/** Stable identity for an element across snapshots (indices are not stable). */
export function axElementKey(element) {
  return `${element?.role ?? ''}::${element?.label ?? element?.title ?? element?.value ?? ''}`;
}

/**
 * Multiset diff of two element lists: which role+label pairs appeared, which
 * disappeared. Indices shift whenever the tree changes, so they are never used
 * to match.
 */
export function diffAxElements(before = [], after = [], { limit = 20 } = {}) {
  const counts = new Map();
  const shape = (list) => new Map(list.map((element) => [axElementKey(element), element]));
  const beforeShapes = shape(before);
  const afterShapes = shape(after);
  for (const element of before) {
    const key = axElementKey(element);
    counts.set(key, (counts.get(key) ?? 0) - 1);
  }
  for (const element of after) {
    const key = axElementKey(element);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const added = [];
  const removed = [];
  for (const [key, delta] of counts.entries()) {
    if (delta > 0) {
      const element = afterShapes.get(key);
      for (let index = 0; index < delta && added.length < limit; index += 1) {
        added.push({ role: element?.role ?? null, label: element?.label ?? element?.title ?? element?.value ?? null });
      }
    } else if (delta < 0) {
      const element = beforeShapes.get(key);
      for (let index = 0; index < -delta && removed.length < limit; index += 1) {
        removed.push({ role: element?.role ?? null, label: element?.label ?? element?.title ?? element?.value ?? null });
      }
    }
  }
  return { added, removed, added_count: added.length, removed_count: removed.length };
}

export function axHash(elements = []) {
  const keys = elements.map(axElementKey).sort();
  let hash = 0;
  for (const key of keys.join('\n')) hash = ((hash << 5) - hash + key.charCodeAt(0)) | 0;
  return (hash >>> 0).toString(16).padStart(8, '0') + `-${keys.length}`;
}

// ---------------------------------------------------------------------------
// Wait for text (OCR poll)
// ---------------------------------------------------------------------------

/**
 * Poll an OCR source until `text` shows up, or the timeout expires.
 *
 * `read` returns the word list (as desktop_find_text does). Injected in tests so
 * the polling contract can be checked without a screen.
 */
// Floor between OCR polls so a poll slower than the interval cannot spin the CPU.
const POLL_FLOOR_MS = 25;

export async function waitForText({
  read,
  text,
  timeout_ms = 10000,
  interval_ms = 500,
  min_conf = 40,
  limit = 5,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  const started = now();
  let polls = 0;
  while (true) {
    const pollStart = now();
    // eslint-disable-next-line no-await-in-loop
    const words = await read();
    polls += 1;
    const matches = filterOcrWords(words, { text, limit });
    const elapsed = now() - started;
    if (matches.length) return { found: true, elapsed_ms: elapsed, polls, matches, _min_conf: min_conf };
    if (elapsed >= timeout_ms) return { found: false, elapsed_ms: elapsed, polls, matches: [] };
    // The interval is the TARGET poll period, not an extra wait on top of the
    // OCR: sleeping the full interval after a 390 ms OCR gave an 890 ms period
    // when the caller asked for 500 ms. Sleep only what is left of the period
    // (never negative), with a small floor so a slow poll cannot spin the CPU.
    const pollCost = now() - pollStart;
    const remaining = Math.max(0, timeout_ms - elapsed);
    const wait = Math.max(POLL_FLOOR_MS, Math.min(interval_ms - pollCost, remaining));
    // eslint-disable-next-line no-await-in-loop
    await sleep(wait);
  }
}

// ---------------------------------------------------------------------------
// Runaway guard (rate limit) and killswitch
// ---------------------------------------------------------------------------

const callTimes = [];

/** Reset the rolling call window (tests). */
export function resetRateLimit() {
  callTimes.length = 0;
}

/**
 * NEWEST_DC_MAX_CALLS_PER_MINUTE=N refuses calls once more than N have been
 * made in the last 60 seconds — the "runaway loop" guard, borrowed from
 * Freefall's killswitch idea and cheap to reason about.
 */
export function rateLimitReason(name, env = process.env, now = Date.now) {
  const limit = Number(env.NEWEST_DC_MAX_CALLS_PER_MINUTE ?? 0);
  if (!Number.isFinite(limit) || limit <= 0) return null;
  const cutoff = now() - 60000;
  while (callTimes.length && callTimes[0] < cutoff) callTimes.shift();
  if (callTimes.length >= limit) {
    return `rate limit reached: ${callTimes.length}/${limit} calls in the last 60s (NEWEST_DC_MAX_CALLS_PER_MINUTE); tool '${name}' refused`;
  }
  callTimes.push(now());
  return null;
}

/**
 * NEWEST_DC_KILLSWITCH_FILE=/path/to/flag — while that file exists, every tool
 * that is not read-only is refused. Creating one empty file stops an agent dead
 * without touching the server process.
 */
export function killswitchReason(name, env = process.env) {
  const file = env.NEWEST_DC_KILLSWITCH_FILE;
  if (!file) return null;
  if (!existsSync(file)) return null;
  if (!INPUT_TOOLS.has(name) && !DANGEROUS_TOOLS.has(name)) return null; // read-only still allowed
  return `killswitch engaged (${file} exists): '${name}' is not read-only; remove the file to resume`;
}

// ---------------------------------------------------------------------------
// Confirmation gate (SafetyGate-lite)
// ---------------------------------------------------------------------------

/**
 * NEWEST_DC_REQUIRE_CONFIRM=desktop_terminal,desktop_file_write
 *
 * Lists tools that must be re-called with `confirm: true` before they run. The
 * first call is refused with the exact reason, so an agent (or a person reading
 * the transcript) sees what was about to happen before it happens.
 */
export function confirmGateReason(name, args = {}, env = process.env) {
  const list = String(env.NEWEST_DC_REQUIRE_CONFIRM ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (!list.length || !list.includes(name)) return null;
  if (args?.confirm === true) return null;
  return `tool '${name}' requires confirmation: re-call with confirm: true`;
}

// ---------------------------------------------------------------------------
// Per-call telemetry (Freefall-style timing)
// ---------------------------------------------------------------------------

const telemetryStats = new Map();

export function telemetryEnabled(env = process.env) {
  return envFlag(env.NEWEST_DC_TELEMETRY);
}

export function recordTelemetry(name, ms, ok, env = process.env) {
  const entry = telemetryStats.get(name) ?? { count: 0, errors: 0, total_ms: 0, max_ms: 0 };
  entry.count += 1;
  if (!ok) entry.errors += 1;
  entry.total_ms += ms;
  entry.max_ms = Math.max(entry.max_ms, ms);
  telemetryStats.set(name, entry);
  if (telemetryEnabled(env)) {
    process.stderr.write(`[telemetry] ${JSON.stringify({ ts: new Date().toISOString(), tool: name, ms: Math.round(ms), ok })}\n`);
  }
}

export function telemetrySummary() {
  const out = {};
  for (const [name, entry] of telemetryStats.entries()) {
    out[name] = {
      count: entry.count,
      errors: entry.errors,
      avg_ms: entry.count ? Math.round(entry.total_ms / entry.count) : 0,
      max_ms: Math.round(entry.max_ms),
    };
  }
  return out;
}

export function resetTelemetry() {
  telemetryStats.clear();
}

// Tools that accept `return_state: true`: after acting they append a compact
// accessibility snapshot so one call acts AND verifies ("act and observe in one
// call", as the newer computer-use MCP servers do).
export const RETURN_STATE_TOOLS = new Set([
  'desktop_click_element',
  'desktop_drag_element',
  'desktop_type_into',
  'desktop_key_combo',
  'desktop_launch_app_cua',
  'desktop_focus_app',
]);

// ---------------------------------------------------------------------------
// Dry-run mode
// ---------------------------------------------------------------------------

function envFlag(value) {
  return ['1', 'true', 'yes', 'on'].includes(String(value ?? '').toLowerCase());
}

export function dryRunEnabled(args = {}, env = process.env) {
  return args?.dry_run === true || envFlag(env.NEWEST_DC_DRY_RUN);
}

export function sanitizeArgsForDryRun(args = {}) {
  const out = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (key === 'dry_run') continue;
    if (typeof value === 'string') out[key] = value.length > 120 ? `${value.slice(0, 120)}…` : value;
    else out[key] = value;
  }
  return out;
}

// ---------------------------------------------------------------------------
// File-path policy for desktop_file_read / desktop_file_write
// ---------------------------------------------------------------------------

// Credential and key material: an agent (or a prompt injection) has no reason
// to read these through a screenshot/OCR tool.
export const DEFAULT_DENIED_PATHS = [
  '~/.ssh',
  '~/.gnupg',
  '~/.aws',
  '~/.kube',
  '~/.password-store',
  '~/.hermes/secrets',
  '~/.hermes/config.yaml',
  '~/Library/Keychains',
  '/etc/shadow',
  '/etc/sudoers',
];

function expandHome(input) {
  const value = String(input);
  if (value === '~') return homedir();
  if (value.startsWith('~/')) return resolve(homedir(), value.slice(2));
  return value;
}

function isInside(child, root) {
  const rel = relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Decide whether desktop_file_read/file_write may touch a path.
 *
 * - `NEWEST_DC_FILE_ROOTS` (colon- or comma-separated) confines file access to
 *   those directories; anything outside is refused.
 * - `DEFAULT_DENIED_PATHS` (overridable via `NEWEST_DC_DENIED_PATHS`) always
 *   refuse key material and Hermes secrets.
 * Returns a reason string when the path must be refused, null when allowed.
 */
export function filePathPolicyReason(filePath, env = process.env) {
  if (typeof filePath !== 'string' || !filePath.trim()) return 'path is empty';
  const resolved = resolve(expandHome(filePath));

  const deniedRaw = env.NEWEST_DC_DENIED_PATHS ?? DEFAULT_DENIED_PATHS.join(',');
  const denied = String(deniedRaw)
    .split(/[,\n]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(expandHome(entry)));
  for (const root of denied) {
    if (isInside(resolved, root)) {
      return `path is inside a protected location (${root})`;
    }
  }

  const roots = String(env.NEWEST_DC_FILE_ROOTS ?? '')
    .split(/[:,]/)
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => resolve(expandHome(entry)));
  if (roots.length && !roots.some((root) => isInside(resolved, root))) {
    return `path is outside NEWEST_DC_FILE_ROOTS (${roots.join(', ')})`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Server-side tool policy
// ---------------------------------------------------------------------------
// The Hermes plugin gates tool groups (act/dangerous off by default), but a
// plain `hermes mcp add desktop-control -- node src/server.js` exposes every
// tool. These env switches give the server itself a floor, and every dangerous
// call is written to stderr so there is an audit trail either way.
export const DANGEROUS_TOOLS = new Set([
  'desktop_terminal',
  'desktop_run_script',
  'desktop_file_write',
  'desktop_kill_process',
]);

export const INPUT_TOOLS = new Set([
  'desktop_pointer_pulse',
  'desktop_click_text',
  'desktop_mouse_move',
  'desktop_mouse_click',
  'desktop_mouse_double_click',
  'desktop_mouse_right_click',
  'desktop_mouse_middle_click',
  'desktop_mouse_hover',
  'desktop_mouse_scroll',
  'desktop_scroll_direction',
  'desktop_mouse_drag',
  'desktop_key_down',
  'desktop_key_up',
  'desktop_keyboard_type',
  'desktop_keyboard_press',
  'desktop_keyboard_hotkey',
  'desktop_keyboard',
  'desktop_clipboard_write',
  'desktop_type_into',
  'desktop_key_combo',
  'desktop_click_element',
  'desktop_drag_element',
  'desktop_focus_app',
  'android_tap',
  'android_swipe',
  'android_text',
  'android_key',
]);

/**
 * Check a call against the server-side policy.
 *
 * NEWEST_DC_TOOL_POLICY:
 *   unset | "full"      → everything allowed (default, backwards compatible)
 *   "readonly"          → input + dangerous tools refused
 *   "no-dangerous"      → dangerous tools refused, input allowed
 * NEWEST_DC_ALLOWED_TOOLS: comma-separated allowlist; anything else refused.
 */
export function toolPolicyReason(name, env = process.env) {
  const target = name;
  const allow = String(env.NEWEST_DC_ALLOWED_TOOLS ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  if (allow.length && !allow.includes(target)) {
    return `tool '${target}' is not in NEWEST_DC_ALLOWED_TOOLS`;
  }
  const policy = String(env.NEWEST_DC_TOOL_POLICY ?? 'full').toLowerCase();
  if (policy === 'readonly' && (INPUT_TOOLS.has(target) || DANGEROUS_TOOLS.has(target))) {
    return `tool '${target}' is blocked by NEWEST_DC_TOOL_POLICY=readonly`;
  }
  if (policy === 'no-dangerous' && DANGEROUS_TOOLS.has(target)) {
    return `tool '${target}' is blocked by NEWEST_DC_TOOL_POLICY=no-dangerous`;
  }
  return null;
}

function auditDangerousCall(name, args) {
  if (!DANGEROUS_TOOLS.has(name)) return;
  try {
    const entry = {
      ts: new Date().toISOString(),
      tool: name,
      // Never log file contents or full commands verbatim beyond a bounded
      // preview; the audit line is for "who ran what kind of thing".
      args: Object.fromEntries(
        Object.entries(args ?? {}).map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 200) : value]),
      ),
      pid: process.pid,
    };
    process.stderr.write(`[audit] ${JSON.stringify(entry)}\n`);
  } catch {
    /* auditing must never break a call */
  }
}

/**
 * Pull the structured JSON payload out of an MCP tool result.
 *
 * Backends answer with `{content: [{type:'text', text: '<json>'}]}` (sometimes
 * followed by an image block). Callers that need the fields must parse the
 * text block; reading properties off the result object yields undefined.
 */
export function parseStructuredContent(result) {
  const text = (result?.content ?? []).find((block) => block?.type === 'text')?.text;
  if (typeof text !== 'string' || !text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function typeOfValue(value) {
  if (Array.isArray(value)) return 'array';
  if (value === null) return 'null';
  if (Number.isInteger(value)) return 'integer';
  return typeof value;
}

function matchesType(value, expected) {
  const actual = typeOfValue(value);
  if (expected === 'number') return actual === 'number' || actual === 'integer';
  if (expected === 'integer') return actual === 'integer';
  return actual === expected;
}

/**
 * Enforce the declared inputSchema (required fields + primitive types) before
 * dispatch, so a missing `keys` array surfaces as a clear argument error
 * instead of a downstream TypeError.
 */
export function validateToolArgs(spec, args = {}) {
  if (!spec?.inputSchema) return null;
  const { properties = {}, required = [] } = spec.inputSchema;
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === '') {
      return `missing required argument '${key}'`;
    }
  }
  for (const [key, schema] of Object.entries(properties)) {
    const value = args[key];
    if (value === undefined || schema?.type === undefined) continue;
    if (!matchesType(value, schema.type)) {
      return `argument '${key}' must be ${schema.type}, got ${typeOfValue(value)}`;
    }
    if (schema.type === 'array' && schema.items?.type) {
      const bad = value.findIndex((item) => !matchesType(item, schema.items.type));
      if (bad !== -1) return `argument '${key}[${bad}]' must be ${schema.items.type}`;
    }
  }
  return null;
}

export function createToolRegistry(backends = {}) {
  const desktop = backends.desktop ?? createDesktopBackend();
  const android = backends.android ?? createAndroidBackend();
  const codex = backends.codex ?? createCodexBackend();
  const cua = backends.cua ?? createCuaBackend();

  const specs = [
    ...desktopToolSpecs.map((spec) => toolSpec(...spec)),
    ...cuaToolSpecs.map((spec) => toolSpec(...spec)),
    ...androidToolSpecs.map((spec) => toolSpec(...spec)),
    toolSpec('backend_status', 'Report desktop, Android, and Codex backend availability.'),
    toolSpec('codex_mcp_config', 'Return a ready-to-use Codex Computer Use MCP config when the supported binary is available.'),
    toolSpec('permissions_check', 'Report local permissions and dependency hints.'),
    ...Object.entries(aliasMap)
      .filter(([alias]) => !HIDDEN_ALIASES.has(alias))
      .map(([alias, target]) => {
        const base = [...desktopToolSpecs, ...androidToolSpecs].find(([name]) => name === target);
        return toolSpec(alias, `Compatibility alias for ${target}.`, base?.[2] ?? {}, base?.[3] ?? []);
      }),
  ];

  const handlers = {
    desktop_screenshot: (args) => desktop.screenshot(args),
    desktop_mouse_move: (args) => desktop.mouseMove(args),
    desktop_mouse_click: (args) => desktop.mouseClick(args),
    desktop_mouse_scroll: (args) => desktop.mouseScroll(args),
    desktop_mouse_drag: (args) => desktop.mouseDrag(args),
    desktop_mouse_double_click: (args) => desktop.mouseDoubleClick(args),
    desktop_key_down: (args) => desktop.keyDown(args),
    desktop_key_up: (args) => desktop.keyUp(args),
    desktop_get_active_window: (args) => desktop.getActiveWindow(args),
    desktop_find_image: (args) => desktop.findImage(args),
    desktop_scroll_direction: (args) => desktop.scrollDirection(args),
    desktop_goal_score: async (args) => {
      try {
        let candidates = Array.isArray(args?.candidates) ? args.candidates.filter((c) => String(c ?? '').trim()) : [];
        if (!candidates.length) {
          const raw = await dispatch('desktop_find_text', {
            region: args?.region, min_conf: 40, limit: args?.limit ?? 400,
          }, 1);
          const payload = parseStructuredContent(raw) ?? {};
          const words = Array.isArray(payload.matches) ? payload.matches : [];
          const text = words.map((word) => word.text).join(' ').trim();
          if (!text) return errorResult('No screen text to score (OCR read 0 words). Pass candidates=[…] instead.');
          candidates = [text];
        }
        const started = Date.now();
        const result = await scoreAgainstGoal(args.goal, candidates);
        return jsonResult({
          ...result,
          threshold: UNRELATED_THRESHOLD,
          latency_ms: Date.now() - started,
          candidates: candidates.length,
        });
      } catch (error) {
        return errorResult(error.message);
      }
    },
    desktop_goal_run: async (args) => {
      const store = loadStore();
      const recipe = findRecipe(store, args?.name);
      if (!recipe) return errorResult(`No recipe named "${args?.name}". Use desktop_recipe_list to see what is learned.`);
      const attempts = Math.max(1, Math.min(5, Number(args?.attempts ?? 2) || 1));
      const goal = String(args?.goal ?? recipe.goal ?? '').trim();
      if (!goal) return errorResult('desktop_goal_run needs a goal (what success looks like)');
      const question = String(
        args?.verify_question ?? `The agent just ran a task to: ${goal}. Looking at this screenshot, does the screen show that it succeeded?`,
      );
      const threshold = Number(args?.min_confidence ?? 0.6);
      const useEmbed = args?.embed === true;
      const started = Date.now();
      const history = [];
      let verified = false;

      for (let attempt = 1; attempt <= attempts; attempt += 1) {
        const runRaw = await dispatch('desktop_recipe_run', { name: recipe.name, min_conf: args?.min_conf ?? 60 }, 1);
        const runText = (runRaw?.content ?? []).find((block) => block?.type === 'text')?.text ?? '';
        let run = {};
        try { run = JSON.parse(runText); } catch { run = { failed: true, raw: runText.slice(0, 200) }; }
        const checkRaw = await dispatch('desktop_decide', {
          question,
          state: `Ran recipe "${recipe.name}" (attempt ${attempt}/${attempts}) for goal: ${goal}`,
          screenshot: args?.screenshot !== false,
          min_confidence: threshold,
        }, 1);
        const checkText = (checkRaw?.content ?? []).find((block) => block?.type === 'text')?.text ?? '';
        let check = {};
        try { check = JSON.parse(checkText); } catch { check = { verdict: null, error: checkText.slice(0, 200) }; }
        const probability = Number(check.probability);
        const ok = check.verdict === 'yes' && (!Number.isFinite(probability) || probability >= threshold);
        // Optional cheap topical signal (off by default: it costs an extra OCR).
        let embedScore = null;
        if (useEmbed) {
          try {
            const scoreRaw = await dispatch('desktop_goal_score', { goal }, 1);
            embedScore = (parseStructuredContent(scoreRaw) ?? {}).score ?? null;
          } catch { embedScore = null; }
        }
        history.push({
          attempt,
          embed_score: embedScore,
          ran_steps: run.ran ?? null,
          run_failed: run.failed === true,
          healed_steps: run.healed_steps ?? null,
          verdict: check.verdict ?? null,
          probability: Number.isFinite(probability) ? probability : null,
          ok,
          error: check.error ?? run.error,
        });
        if (ok && run.failed !== true) {
          verified = true;
          break;
        }
        // The steps executed but the goal was not verified: that is a failure of
        // the recipe, and it has to count so an unreliable recipe sinks.
        try {
          storeRecipe({ name: recipe.name, steps: [], success: false });
        } catch { /* stats are best-effort */ }
      }

      return jsonResult({
        ok: verified,
        name: recipe.name,
        goal,
        attempts,
        used_attempts: history.length,
        verified_after: verified ? history.length : null,
        duration_ms: Date.now() - started,
        history,
        stats: findRecipe(loadStore(), recipe.name)?.stats ?? null,
      });
    },
    desktop_recipe_record: async (args) => {
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      const prepared = await prepareRecipeSteps(steps);
      try {
        const outcome = storeRecipe({
          name: args?.name,
          goal: args?.goal ?? '',
          steps: prepared,
          success: args?.success !== false,
          notes: args?.notes ?? '',
          tags: args?.tags ?? [],
          duration_ms: args?.duration_ms ?? 0,
        });
        return jsonResult({
          stored: outcome.stored,
          created: Boolean(outcome.created),
          name: normalizeName(args?.name),
          steps: prepared.length,
          anchored: prepared.filter((step) => step.anchor).length,
          stats: outcome.recipe?.stats ?? null,
          score: outcome.score ?? null,
          reason: outcome.reason,
        });
      } catch (error) {
        return errorResult(error.message);
      }
    },
    desktop_recipe_list: (args) => {
      const store = loadStore();
      const recipes = listRecipes(store, { query: args?.query ?? '', limit: args?.limit ?? 20 });
      return jsonResult({
        count: recipes.length,
        total: store.recipes.length,
        recipes: recipes.map((recipe) => ({
          name: recipe.name,
          goal: recipe.goal,
          steps: recipe.steps.length,
          anchored_steps: recipe.steps.filter((step) => step.anchor).length,
          stats: recipe.stats,
          score: recipe.score,
          updated_at: recipe.updated_at,
        })),
      });
    },
    desktop_recipe_forget: (args) => {
      const store = loadStore();
      const removed = removeRecipe(store, args?.name);
      if (removed) saveStore(store);
      return jsonResult({ removed: removed > 0, name: normalizeName(args?.name) });
    },
    desktop_recipe_run: async (args) => {
      const store = loadStore();
      const recipe = findRecipe(store, args?.name);
      if (!recipe) return errorResult(`No recipe named "${args?.name}". Use desktop_recipe_list to see what is learned.`);
      const heal = args?.heal !== false;
      const dryRun = args?.dry_run === true;
      const minConf = Number(args?.min_conf ?? 60);
      const started = Date.now();
      const planned = [];
      const results = [];
      let failed = false;

      for (const [index, step] of recipe.steps.entries()) {
        const tool = step.tool;
        const stepArgs = { ...(step.args ?? {}) };
        const plan = { index, tool, args: stepArgs, healed: false };
        if (heal && step.anchor?.text && isAnchorable(tool)) {
          const raw = await dispatch('desktop_find_text', { text: step.anchor.text, min_conf: minConf, limit: 3 }, 1);
          const payload = parseStructuredContent(raw) ?? {};
          const match = Array.isArray(payload.matches) ? payload.matches[0] : null;
          if (match && Number.isFinite(Number(match.cx)) && Number.isFinite(Number(match.cy))) {
            stepArgs.x = Number(match.cx);
            stepArgs.y = Number(match.cy);
            plan.healed = true;
            plan.anchor = step.anchor.text;
          } else if (Number.isFinite(Number(stepArgs.x)) && Number.isFinite(Number(stepArgs.y))) {
            plan.warning = `anchor "${step.anchor.text}" not on screen; using recorded coordinates`;
          } else {
            plan.warning = `anchor "${step.anchor.text}" not on screen and no recorded coordinates`;
            plan.blocked = true;
          }
        }
        if (dryRun) {
          planned.push(plan);
          if (plan.blocked) failed = true;
          continue;
        }
        if (plan.blocked) {
          results.push({ index, tool, ok: false, error: plan.warning });
          failed = true;
          if (!args?.continue_on_error) break;
          continue;
        }
        const stepResult = await dispatch(tool, stepArgs, 1);
        const text = (stepResult?.content ?? []).find((block) => block?.type === 'text')?.text ?? '';
        const ok = !/^"?\s*(error|Blocked:|Invalid arguments|Unknown tool)/i.test(text) && !stepResult?.isError;
        results.push({ index, tool, ok, healed: plan.healed, anchor: plan.anchor, warning: plan.warning, summary: text.slice(0, 300) });
        if (!ok) {
          failed = true;
          if (!args?.continue_on_error) break;
        }
      }

      if (dryRun) {
        return jsonResult({ dry_run: true, name: recipe.name, planned, failed, steps: planned.length });
      }

      const duration = Date.now() - started;
      try {
        recordOutcome(store, { name: recipe.name, steps: recipe.steps, success: !failed, duration_ms: duration });
        saveStore(store);
      } catch { /* a stats write failure must not mask the run result */ }
      const updated = findRecipe(loadStore(), recipe.name);
      return jsonResult({
        name: recipe.name,
        ran: results.length,
        planned: recipe.steps.length,
        failed,
        healed_steps: results.filter((step) => step.healed).length,
        duration_ms: duration,
        stats: updated?.stats ?? null,
        results,
      });
    },
    desktop_run_steps: async (args) => {
      const steps = Array.isArray(args?.steps) ? args.steps : [];
      if (!steps.length) return errorResult('desktop_run_steps requires a non-empty steps array');
      const results = [];
      let failed = false;
      for (const [index, step] of steps.entries()) {
        const tool = step?.tool;
        if (typeof tool !== 'string' || !tool) {
          results.push({ index, ok: false, error: 'step is missing a tool name' });
          failed = true;
          if (!args?.continue_on_error) break;
          continue;
        }
        const stepResult = await dispatch(tool, step.args ?? {}, 1);
        const text = (stepResult?.content ?? []).find((block) => block?.type === 'text')?.text ?? '';
        const ok = !/^"?\s*(error|Blocked:|Invalid arguments|Unknown tool)/i.test(text) && !stepResult?.isError;
        results.push({ index, tool, ok, summary: text.slice(0, 400) });
        if (!ok) {
          failed = true;
          if (!args?.continue_on_error) break;
        }
      }
      const payload = { ran: results.length, planned: steps.length, failed, results };
      // Learning on the way through: name the batch and a successful run is
      // saved as a recipe automatically (a failed one only counts against an
      // existing recipe of that name).
      const recipeName = typeof args?.recipe === 'string' && args.recipe.trim() ? args.recipe.trim() : null;
      if (recipeName) {
        try {
          if (failed) {
            const outcome = storeRecipe({ name: recipeName, steps: [], success: false });
            payload.recipe = { name: normalizeName(recipeName), stored: false, recorded_failure: Boolean(outcome.recipe) };
          } else {
            const prepared = await prepareRecipeSteps(steps);
            const outcome = storeRecipe({
              name: recipeName,
              goal: args?.recipe_goal ?? '',
              steps: prepared,
              success: true,
              duration_ms: args?.duration_ms ?? 0,
            });
            payload.recipe = {
              name: normalizeName(recipeName),
              stored: outcome.stored,
              created: Boolean(outcome.created),
              anchored: prepared.filter((step) => step.anchor).length,
              score: outcome.score ?? null,
            };
          }
        } catch (error) {
          payload.recipe = { name: recipeName, stored: false, error: error.message };
        }
      }
      if (args?.return_state === true) payload.state = await stateSnapshot(args ?? {});
      return jsonResult(payload);
    },
    desktop_wait_for_change: (args) => desktop.waitForChange(args ?? {}),
    desktop_pointer_pulse: (args) => desktop.pointerPulse(args ?? {}),
    desktop_wait_for_text: async (args) => {
      const timeout = Math.max(0, Number(args?.timeout ?? 10)) * 1000;
      const outcome = await waitForText({
        read: async () => {
          const raw = await desktop.ocrWords({
            region: args?.region,
            min_conf: args?.min_conf ?? 40,
            language: args?.language ?? 'eng',
            // Polling runs at half resolution by default: ~3x faster per poll.
            scale: args?.scale ?? 0.5,
          });
          const payload = parseStructuredContent(raw) ?? {};
          return Array.isArray(raw?.words) ? raw.words : (payload.words ?? []);
        },
        text: args?.text,
        timeout_ms: timeout,
        interval_ms: Math.max(50, Number(args?.interval_ms ?? 500)),
        min_conf: args?.min_conf ?? 40,
        limit: args?.limit ?? 5,
      });
      delete outcome._min_conf;
      return jsonResult(outcome);
    },
    desktop_zoom: async (args) => {
      const raw = await desktop.zoom({ region: args?.region, scale: args?.scale ?? 2, ocr: args?.ocr === true });
      const payload = raw?.image ? raw : parseStructuredContent(raw);
      if (!payload?.image) return raw.content ? raw : errorResult(payload?.error ?? 'zoom produced no image');
      const content = [{ type: 'image', data: payload.image, mimeType: 'image/png' }];
      const meta = { width: payload.width, height: payload.height, scale: payload.scale };
      if (payload.text) meta.text = payload.text;
      content.push({ type: 'text', text: JSON.stringify(meta) });
      return { content };
    },
    desktop_click_text: async (args) => {
      const raw = await desktop.ocrWords({
        region: args?.region,
        min_conf: args?.min_conf ?? 40,
        language: 'eng',
        scale: args?.scale,
      });
      const payload = parseStructuredContent(raw);
      const words = Array.isArray(raw?.words) ? raw.words : (payload?.words ?? []);
      let matches = filterOcrWords(words, { text: args?.text, limit: args?.limit ?? 10 });
      if (!matches.length && !args?.region) {
        // Nothing on the full frame: the text may simply be small. Tiles keep
        // native resolution over each sixth of the screen.
        try {
          const tiled = await ocrWordsTiled({ min_conf: args?.min_conf ?? 40, language: 'eng' });
          const tiledMatches = filterOcrWords(tiled, { text: args?.text, limit: args?.limit ?? 10 });
          if (tiledMatches.length) matches = tiledMatches;
        } catch { /* fall through to the not-found error */ }
      }
      if (!matches.length) return errorResult(`No visible text matches "${args?.text}" (OCR read ${words.length} words)`);

      // One match: click it, no extra work. Several: look at the screen once to
      // see which of them is inside the frontmost window's frame — OCR reads the
      // whole display, so "Save" can match a browser link on another window
      // before the dialog button the caller meant.
      if (matches.length === 1 || args?.index !== undefined) {
        const ranked = matches.length > 1 ? rankOcrMatches(matches, { text: args?.text }) : matches;
        const match = ranked[Number(args?.index ?? 0)];
        if (!match) return errorResult(`index ${args?.index} is out of range (${matches.length} matches)`);
        await desktop.mouseClick({ x: match.cx, y: match.cy, clicks: args?.clicks ?? 1, button: args?.button ?? 'left' });
        return jsonResult({
          clicked: match.text,
          center: { x: match.cx, y: match.cy },
          clicks: args?.clicks ?? 1,
          candidates: matches.length,
        });
      }

      let bounds = null;
      try {
        if (typeof desktop.frontWindowBounds === 'function') bounds = await desktop.frontWindowBounds();
      } catch { bounds = null; }
      if (!bounds) {
        try {
          const active = parseStructuredContent(await desktop.getActiveWindow()) ?? {};
          if (Number.isFinite(active?.left) && Number.isFinite(active?.width)) bounds = active;
        } catch { bounds = null; }
      }
      const ranked = rankOcrMatches(matches, { text: args?.text, bounds });
      const inFront = ranked.filter((match) => match.in_front);
      if (inFront.length === 1) {
        const match = inFront[0];
        await desktop.mouseClick({ x: match.cx, y: match.cy, clicks: args?.clicks ?? 1, button: args?.button ?? 'left' });
        return jsonResult({
          clicked: match.text,
          center: { x: match.cx, y: match.cy },
          clicks: args?.clicks ?? 1,
          candidates: matches.length,
          resolved: 'frontmost-window',
          window: bounds ? { app: bounds.app ?? bounds.title ?? null, left: bounds.left, top: bounds.top, width: bounds.width, height: bounds.height } : null,
          ignored: ranked.length - 1,
        });
      }
      return errorResult(
        `"${args?.text}" matches ${matches.length} words; re-call with index (0-based). Candidates: `
        + ranked.slice(0, 5).map((match, index) => `${index}: "${match.text}" @${match.cx},${match.cy}${match.in_front ? ' [frontmost window]' : ''}`).join(' | '),
      );
    },
    desktop_find_text: async (args) => {
      const raw = await desktop.ocrWords({
        region: args?.region,
        min_conf: args?.min_conf ?? 40,
        language: args?.language ?? 'eng',
        scale: args?.scale,
      });
      const payload = parseStructuredContent(raw) ?? {};
      const words = Array.isArray(raw?.words) ? raw.words : (payload.words ?? []);
      const matches = filterOcrWords(words, { text: args?.text, limit: args?.limit ?? 30 });
      if (matches.length || args?.region) {
        return jsonResult({
          count: matches.length,
          total_words: words.length,
          engine: payload.engine ?? 'tesseract',
          matches,
        });
      }
      // Nothing on the full frame: retry in tiles, which keeps native
      // resolution over small areas where tiny text survives.
      try {
        const tiled = await ocrWordsTiled({ min_conf: args?.min_conf ?? 40, language: args?.language ?? 'eng' });
        const tiledMatches = filterOcrWords(tiled, { text: args?.text, limit: args?.limit ?? 30 });
        return jsonResult({
          count: tiledMatches.length,
          total_words: words.length + tiled.length,
          engine: payload.engine ?? 'tesseract',
          matches: tiledMatches,
          tiled: true,
        });
      } catch (error) {
        return jsonResult({
          count: 0, total_words: words.length, engine: payload.engine ?? 'tesseract', matches: [], tiled: false, tiled_error: error.message,
        });
      }
    },
    desktop_ocr: (args) => desktop.ocr(args),
    desktop_keyboard_type: (args) => desktop.keyboardType(args),
    desktop_keyboard_press: (args) => desktop.keyboardPress(args),
    desktop_keyboard_hotkey: (args) => desktop.keyboardHotkey(args),
    desktop_keyboard: (args) => desktop.keyboard(args),
    desktop_cursor_position: (args) => desktop.cursorPosition(args),
    desktop_get_screen_size: (args) => desktop.getScreenSize(args),
    desktop_get_pixel_color: (args) => desktop.getPixelColor(args),
    desktop_clipboard_read: (args) => desktop.clipboardRead(args),
    desktop_clipboard_write: (args) => desktop.clipboardWrite(args),
    desktop_launch_app: (args) => desktop.launchApp(args),
    desktop_window_list: (args) => desktop.windowList(args),
    desktop_window_activate: (args) => desktop.windowActivate(args),
    desktop_run_script: (args) => desktop.runScript(args),
    desktop_file_read: (args) => desktop.fileRead(args),
    desktop_file_write: (args) => desktop.fileWrite(args),
    desktop_terminal: (args) => desktop.terminal(args),
    desktop_mouse_hover: (args) => desktop.mouseHover(args),
    desktop_mouse_right_click: (args) => desktop.rightClick(args),
    desktop_mouse_middle_click: (args) => desktop.middleClick(args),
    desktop_focus_window: (args) => desktop.focusWindow(args),
    desktop_screenshot_window: (args) => desktop.screenshotWindow(args),
    desktop_get_window_info: (args) => desktop.getWindowInfo(args),
    desktop_wait_for_image: (args) => desktop.waitForImage(args),
    desktop_get_all_windows: (args) => desktop.getAllWindows(args),
    desktop_minimize_window: (args) => desktop.minimizeWindow(args),
    desktop_maximize_window: (args) => desktop.maximizeWindow(args),
    desktop_restore_window: (args) => desktop.restoreWindow(args),
    desktop_close_window: (args) => desktop.closeWindow(args),
    desktop_move_window: (args) => desktop.moveWindow(args),
    desktop_resize_window: (args) => desktop.resizeWindow(args),
    desktop_get_monitors: (args) => desktop.getMonitors(args),
    desktop_list_processes: (args) => desktop.listProcesses(args),
    desktop_kill_process: (args) => desktop.killProcess(args),
    desktop_wait: (args) => desktop.wait(args),

    // -----------------------------------------------------------------------
    // CUA (Computer-Use Agent) tools — background-mode desktop control via
    // cua-driver. The user's cursor never moves and keyboard focus stays theirs.
    // Names prefixed desktop_* intentionally: the alias map below redirects
    // launch_app / computer_use_launch_app to desktop_launch_app (desktop backend),
    // NOT the CUA one. To use the CUA variant, call desktop_launch_app_cua.
    // -----------------------------------------------------------------------
    desktop_launch_app_cua: (args) => cua.launchApp(args ?? {}),
    desktop_ax_tree: async (args) => cua.axTree(args ?? {}),
    desktop_list_apps: async (args) => {
      const raw = await cua.listApps(args ?? {});
      const payload = parseStructuredContent(raw);
      const apps = payload?.apps;
      if (!Array.isArray(apps) || !excludedProcesses().length) return raw;
      const kept = apps.filter((app) => !isExcludedApp(app));
      return jsonResult({ ...payload, apps: kept, excluded: apps.length - kept.length });
    },
    desktop_focus_app: async (args) => {
      const focused = parseStructuredContent(await cua.focusApp(args ?? {})) ?? {};
      let front = await readFrontWindow();
      const matches = () => Boolean(
        front && (focused?.focused_pid ? front.pid === focused.focused_pid
          : args?.name && String(front.title ?? '').toLowerCase() === String(args.name).toLowerCase()),
      );
      let via = matches() ? 'cua-driver' : null;
      if (!via && args?.name) {
        const raced = await activateWithAppleScript(args.name);
        if (raced) {
          await new Promise((resolve) => setTimeout(resolve, 400));
          front = await readFrontWindow();
          if (matches()) via = 'applescript';
        }
      }
      return jsonResult({
        ...focused,
        frontmost: front ? { app: front.title ?? null, pid: front.pid ?? null, bundle_id: front.bundle_id ?? null } : null,
        activated: Boolean(via),
        via,
        ...(via ? {} : { warning: 'the app did not come to the front — keystrokes and clicks would go to the frontmost app instead' }),
      });
    },
    desktop_decide: async (args) => {
      const raw = await desktop.decide(args);
      // The vision decision model cannot read small on-screen text (measured:
      // "does this show a document containing e2e-verified-90210" → "no" 0.136
      // while the text was plainly visible). When the question is about text
      // presence, say so instead of letting the verdict be trusted.
      const question = String(args?.question ?? '');
      const textLikely = /\b(text|word|label|title|reads?|says?|containing|spell)\b|"[^"]+"|'[^']+'/i.test(question);
      if (!textLikely) return raw;
      const payload = parseStructuredContent(raw);
      if (!payload) return raw;
      return jsonResult({
        ...payload,
        hint: 'This question is about specific text. The decision model reads layout and state, not fine print — use desktop_find_text / desktop_wait_for_text for text presence, and treat this verdict as a second opinion.',
      });
    },
    desktop_ax_snapshot: async (args) => {
      const snapshot = await readAxElements(args);
      axSnapshots.set(snapshot.key, { elements: snapshot.elements, at: Date.now() });
      return jsonResult({
        window: snapshot.window,
        count: snapshot.elements.length,
        hash: axHash(snapshot.elements),
        elements: snapshot.elements.slice(0, 25),
      });
    },
    desktop_ax_diff: async (args) => {
      const snapshot = await readAxElements(args);
      const previous = axSnapshots.get(snapshot.key);
      const hash = axHash(snapshot.elements);
      axSnapshots.set(snapshot.key, { elements: snapshot.elements, at: Date.now() });
      if (!previous) {
        return jsonResult({ baseline: true, window: snapshot.window, count: snapshot.elements.length, hash, added: [], removed: [], added_count: 0, removed_count: 0, identical: false });
      }
      const diff = diffAxElements(previous.elements, snapshot.elements, { limit: args?.limit ?? 20 });
      return jsonResult({
        baseline: false,
        window: snapshot.window,
        count: snapshot.elements.length,
        previous_count: previous.elements.length,
        hash,
        identical: hash === axHash(previous.elements),
        ...diff,
      });
    },
    desktop_find: async (args) => {
      const raw = await cua.axTree({
        pid: args?.pid,
        window_id: args?.window_id,
        max_elements: args?.max_elements ?? 400,
      });
      const payload = parseStructuredContent(raw);
      const elements = payload?.window?.elements ?? payload?.elements ?? [];
      const matches = findElements(elements, { text: args?.text, role: args?.role, limit: args?.limit ?? 20 });
      return jsonResult({
        window: payload?.window
          ? {
            pid: payload.window.pid ?? args?.pid,
            window_id: payload.window.window_id ?? args?.window_id,
            title: payload.window.title ?? null,
          }
          : null,
        scanned: Array.isArray(elements) ? elements.length : 0,
        count: matches.length,
        matches,
      });
    },
    desktop_som_capture: async (args) => cua.somCapture(args ?? {}),
    desktop_click_element: async (args) => {
      const result = await cua.clickElement(args ?? {});
      if (args?.capture_after) {
        try {
          const after = await cua.somCapture({ pid: args.pid, window_id: args.window_id, max_elements: 50, max_depth: 5 });
          // somCapture answers with an MCP result whose structured fields live
          // inside the JSON text content (plus an image block for the SOM
          // screenshot). Reading `after.elements` off the result object always
          // produced `{}` — parse the text block instead.
          const snapshot = parseStructuredContent(after);
          const captureAfter = {
            elements: Array.isArray(snapshot.elements) ? snapshot.elements.slice(0, 20) : undefined,
            title: snapshot.title,
            count: snapshot.count,
          };
          const extra = [{ type: 'text', text: JSON.stringify({ capture_after: captureAfter }) }];
          return { ...result, content: [...(result.content ?? []), ...extra] };
        } catch {
          return result;
        }
      }
      return result;
    },
    desktop_drag_element: async (args) => cua.dragElement(args ?? {}),
    desktop_type_into: async (args) => cua.typeInto(args ?? {}),
    desktop_key_combo: async (args) => cua.keyCombo(args ?? {}),
    desktop_kill_app: async (args) => {
      // Defense-in-depth: re-check here even though backend does it too
      const reason = killAppProtectionReason(Number(args?.pid));
      if (reason) {
        return errorResult(`kill_app blocked: ${reason} (pid=${args?.pid})`);
      }
      return cua.killApp(args ?? {});
    },
    desktop_screenshot_prompt_guard: async (args) => cua.screenshotPromptGuard(args ?? {}),
    desktop_evict_screenshots: async (args) => {
      const history = Array.isArray(args?.history) ? args.history : [];
      const result = evictOldScreenshots(history, { keep_last_n: Number(args?.keep_last_n ?? 5) });
      return jsonResult(result);
    },
    android_devices: (args) => android.devices(args),
    android_screenshot: (args) => android.screenshot(args),
    android_screen_size: (args) => android.screenSize(args),
    android_current_activity: (args) => android.currentActivity(args),
    android_tap: (args) => android.tap(args),
    android_swipe: (args) => android.swipe(args),
    android_text: (args) => android.text(args),
    android_key: (args) => android.key(args),
    android_launch_app: (args) => android.launchApp(args),
    android_ui_dump: (args) => android.uiDump(args),
    android_find_text: (args) => android.findText(args ?? {}),
    android_tap_text: (args) => android.tapText(args ?? {}),
    android_logcat: (args) => android.logcat(args),
    backend_status: async () => jsonResult({
      desktop: await desktop.status(),
      cua: await cua.status(),
      android: await android.status(),
      codex: await codex.status(),
      cua_driver_path: resolveCuaDriverPath(),
    }),
    codex_mcp_config: async () => jsonResult(codex.mcpConfig()),
    permissions_check: async () => jsonResult({
      macos: {
        screenRecording: 'Required for screenshots through Codex Computer Use or screencapture.',
        accessibility: 'Required for PyAutoGUI mouse and keyboard control.',
        cuaDriver: 'Required for background-mode CUA tools (desktop_ax_tree, desktop_click_element, etc.). Grant Accessibility + Screen Recording to /Applications/CuaDriver.app.',
      },
      android: {
        adb: 'Required for Android device controls.',
        deviceSetup: 'Enable Developer Options and USB debugging, or start an emulator.',
      },
    }),
  };

  const axSnapshots = new Map();

  // Fetch + normalise one window's accessibility tree.
  const execFileAsync = promisify(execFileCallback);

  // Bring an app to the front through macOS itself. cua-driver's bring_to_front
  // reports a pid even when the app has no window to raise (TextEdit launched
  // with no document is exactly that), and then every keystroke still lands in
  // whatever really is frontmost — measured: text meant for TextEdit went into
  // the Hermes composer. So focus is verified, never assumed.
  async function activateWithAppleScript(name) {
    if (process.platform !== 'darwin' || !name) return false;
    try {
      await execFileAsync('osascript', ['-e', `tell application ${JSON.stringify(String(name))} to activate`], { timeout: 8000 });
      return true;
    } catch {
      return false;
    }
  }

  async function readFrontWindow() {
    try {
      const active = parseStructuredContent(await cua.getActiveWindow()) ?? {};
      return active.window ?? null;
    } catch {
      return null;
    }
  }

  // The window whose AX tree to read when the caller named no pid: the frontmost
  // app, instead of nothing (a bare desktop_ax_snapshot used to return
  // {window: null, count: 0} because no pid was passed).
  async function resolveAxTarget(args = {}) {
    if (args?.pid || args?.window_id) return { pid: args?.pid, window_id: args?.window_id };
    const front = await readFrontWindow();
    return { pid: front?.pid, window_id: undefined };
  }

  // Full-screen OCR can miss very small text (measured: "Search" in a small
  // TextEdit window gave 0 hits on the full frame at every max-width, 1 hit at
  // conf 100 when the same area was read as a region crop). So on a miss, and
  // only on a miss, the screen is read again in tiles — each tile is a region
  // capture at native resolution, which is where the small text survives.
  const OCR_TILE_COLS = 3;
  const OCR_TILE_ROWS = 2;

  async function ocrWordsTiled({ min_conf = 40, language = 'eng', limit = 200 } = {}) {
    if (typeof desktop.getScreenSize !== 'function') return [];
    const size = parseStructuredContent(await desktop.getScreenSize()) ?? {};
    const width = Number(size.width);
    const height = Number(size.height);
    if (!(width > 0 && height > 0)) return [];
    const tileWidth = Math.ceil(width / OCR_TILE_COLS);
    const tileHeight = Math.ceil(height / OCR_TILE_ROWS);
    const words = [];
    for (let row = 0; row < OCR_TILE_ROWS; row += 1) {
      for (let col = 0; col < OCR_TILE_COLS; col += 1) {
        // eslint-disable-next-line no-await-in-loop
        const raw = await desktop.ocrWords({
          region: [col * tileWidth, row * tileHeight, tileWidth, tileHeight],
          min_conf,
          language,
        });
        const payload = parseStructuredContent(raw) ?? {};
        const list = Array.isArray(payload.words) ? payload.words : [];
        for (const word of list) words.push(word);
        if (words.length >= limit) return words.slice(0, limit);
      }
    }
    return words;
  }

  async function readAxElements(args = {}) {
    const target = await resolveAxTarget(args);
    const raw = await cua.axTree({ pid: target.pid, window_id: target.window_id, max_elements: args?.max_elements ?? 400 });
    const payload = parseStructuredContent(raw);
    const elements = payload?.window?.elements ?? payload?.elements ?? [];
    return {
      key: `${target.pid ?? 'auto'}:${payload?.window?.window_id ?? target.window_id ?? 'auto'}`,
      window: payload?.window
        ? { pid: payload.window.pid ?? target.pid, window_id: payload.window.window_id ?? target.window_id, title: payload.window.title ?? null }
        : null,
      elements: (Array.isArray(elements) ? elements : []).map((element) => ({
        element_index: element.element_index,
        role: element.role,
        label: element.label ?? element.title ?? element.value ?? element.name ?? null,
      })),
    };
  }

  // Compact accessibility snapshot used by `return_state: true`.
  async function stateSnapshot(args = {}) {
    try {
      const raw = await cua.axTree({ pid: args?.pid, window_id: args?.window_id, max_elements: 60 });
      const payload = parseStructuredContent(raw);
      const elements = payload?.window?.elements ?? payload?.elements ?? [];
      return {
        window: payload?.window
          ? { pid: payload.window.pid ?? args?.pid, window_id: payload.window.window_id ?? args?.window_id, title: payload.window.title ?? null }
          : null,
        elements: (Array.isArray(elements) ? elements : []).slice(0, 25).map((element) => ({
          element_index: element.element_index,
          role: element.role,
          label: element.label ?? element.title ?? element.value ?? null,
        })),
      };
    } catch (error) {
      return { error: String(error?.message ?? error) };
    }
  }

  // Shared recipe helpers: derive anchors from the live screen, then store.
  async function prepareRecipeSteps(steps = []) {
    const prepared = [];
    let ocrWords = null;
    for (const step of steps) {
      const preparedStep = { tool: step?.tool, args: step?.args ?? {} };
      let anchor = step?.anchor ?? anchorFromStep(preparedStep);
      if (!anchor && isAnchorable(preparedStep.tool)) {
        const x = Number(preparedStep.args.x);
        const y = Number(preparedStep.args.y);
        if (Number.isFinite(x) && Number.isFinite(y)) {
          if (ocrWords === null) {
            const raw = await dispatch('desktop_find_text', { min_conf: 40, limit: 200 }, 1);
            const payload = parseStructuredContent(raw) ?? {};
            ocrWords = Array.isArray(payload.words)
              ? payload.words
              : (Array.isArray(payload.matches) ? payload.matches : []);
          }
          const text = wordAtPoint(ocrWords, x, y);
          if (text) anchor = { text, source: 'ocr-at-point' };
        }
      }
      if (anchor) preparedStep.anchor = anchor;
      if (step?.note) preparedStep.note = step.note;
      prepared.push(preparedStep);
    }
    return prepared;
  }

  function storeRecipe({ name, goal = '', steps = [], success = true, notes = '', tags = [], duration_ms = 0 }) {
    const store = loadStore();
    const outcome = recordOutcome(store, { name, goal, steps, success, notes, tags, duration_ms });
    // Save whenever the store actually changed: a recorded FAILURE has
    // stored=false but still bumps the failure count, and that is the evidence
    // that makes a flaky recipe sink.
    if (outcome.recipe) saveStore(store);
    return outcome;
  }

  async function dispatch(name, args = {}, depth = 0) {
    const target = aliasMap[name] ?? name;
    const handler = handlers[target];
    if (!handler) return errorResult(`Unknown tool: ${name}`);
    if (target === 'desktop_run_steps' && depth >= 1) {
      return errorResult('desktop_run_steps cannot be nested');
    }
    const spec = specs.find((entry) => entry.name === target);
    const invalid = validateToolArgs(spec, args ?? {});
    if (invalid) return errorResult(`Invalid arguments for ${name}: ${invalid}`);
    const policy = toolPolicyReason(target);
    if (policy) return errorResult(`Blocked: ${policy}`);
    if (target === 'desktop_file_read' || target === 'desktop_file_write') {
      const fileReason = filePathPolicyReason(args?.path);
      if (fileReason) return errorResult(`Blocked: ${fileReason}`);
    }
    const confirmReason = confirmGateReason(target, args ?? {});
    if (confirmReason) return errorResult(`Blocked: ${confirmReason}`);
    const killReason = killswitchReason(target);
    if (killReason) return errorResult(`Blocked: ${killReason}`);
    const limitReason = rateLimitReason(target);
    if (limitReason) return errorResult(`Blocked: ${limitReason}`);

    // Excluded processes: an agent must not drive (or read) an app the user
    // listed in NEWEST_DC_EXCLUDE_PROCESSES.
    if (excludedProcesses().length && Number.isInteger(Number(args?.pid)) && args?.pid !== undefined) {
      try {
        const listing = parseStructuredContent(await cua.listApps({}));
        const app = (listing?.apps ?? []).find((entry) => Number(entry.pid) === Number(args.pid));
        const rule = isExcludedApp(app);
        if (rule) return errorResult(`Blocked: pid ${args.pid} (${app?.name ?? 'unknown app'}) matches NEWEST_DC_EXCLUDE_PROCESSES rule "${rule}"`);
      } catch {
        // Listing apps is best-effort: never block a call because the lookup failed.
      }
    }

    // Stale-target refusal: when the caller says what it expects to click, check
    // the live accessibility tree first instead of clicking whatever now sits at
    // that element_index.
    if ((target === 'desktop_click_element' || target === 'desktop_type_into' || target === 'desktop_drag_element')
      && (args?.expect_label || args?.expect_role)) {
      try {
        const rawTree = await cua.axTree({ pid: args?.pid, window_id: args?.window_id, max_elements: 400 });
        const tree = parseStructuredContent(rawTree);
        const elements = tree?.window?.elements ?? tree?.elements ?? [];
        const actual = (Array.isArray(elements) ? elements : [])
          .find((element) => Number(element.element_index) === Number(args?.element_index))
          ?? null;
        const reason = staleTargetReason(
          { label: args?.expect_label, role: args?.expect_role },
          actual ? {
            element_index: actual.element_index,
            role: actual.role,
            label: actual.label ?? actual.title ?? actual.value ?? actual.name ?? null,
          } : null,
        );
        if (reason) return errorResult(`Refused (stale_target): ${reason}. Re-run desktop_find to get fresh handles.`);
      } catch (error) {
        return errorResult(`Blocked: could not verify the target element (${error?.message ?? error})`);
      }
    }
    if (dryRunEnabled(args) && (INPUT_TOOLS.has(target) || DANGEROUS_TOOLS.has(target))) {
      // Plan and report, never dispatch. Lets an agent rehearse an automation
      // (Freefall's dry-run idea) without moving the mouse or running shell.
      return jsonResult({
        dry_run: true,
        would_call: target,
        args: sanitizeArgsForDryRun(args),
        note: 'NEWEST_DC_DRY_RUN or dry_run=true is set — nothing was executed.',
      });
    }
    auditDangerousCall(target, args);

    const started = Date.now();
    let result;
    try {
      result = (await handler(args)) ?? { content: [] };
    } catch (error) {
      recordTelemetry(target, Date.now() - started, false);
      return errorResult(error.message);
    }
    recordTelemetry(target, Date.now() - started, true);

    // Act and observe in one call: append a compact accessibility snapshot.
    if (args?.return_state === true && RETURN_STATE_TOOLS.has(target)) {
      const state = await stateSnapshot(args ?? {});
      result = {
        ...result,
        content: [...(result.content ?? []), { type: 'text', text: JSON.stringify({ state }) }],
      };
    }
    return result;
  }

  return {
    listTools() {
      return { tools: specs };
    },
    async callTool(name, args = {}) {
      return dispatch(name, args, 0);
    },
    telemetry: telemetrySummary,
  };
}
