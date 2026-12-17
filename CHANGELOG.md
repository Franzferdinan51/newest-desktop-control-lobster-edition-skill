# Changelog

## [1.24.0] — 2026-12-17

Closes the two accuracy limits the end-to-end run exposed.

### Added
- **`desktop_click_text` resolves an ambiguous word by the frontmost window.**
  OCR reads the whole display, so "Save" also matches text in windows behind the
  dialog. When more than one word matches and no `index` is given, the tool now
  reads the frontmost window's frame (`front_window_bounds`, Quartz,
  ~50 ms — the osascript geometry fails on Chromium apps), prefers the match
  inside it, and clicks that one, reporting
  `resolved: "frontmost-window"`, the window, and `ignored`. If two matches are
  inside the frame it still refuses and lists the candidates, tagging which ones
  are in the frontmost window. A single match costs nothing extra.
- **`front_window_bounds` helper action** (`scripts/pyautogui_action.py`):
  frontmost layer-0 on-screen window via `CGWindowListCopyWindowInfo`.
- **`desktop_decide` warns when the question is about specific text.** The vision
  decision model reads layout and state, not fine print — asked "does this show
  a document containing `e2e-verified-90210`" it answered "no" (0.136) while the
  text was plainly on screen. Such questions now carry a `hint` pointing at
  `desktop_find_text` / `desktop_wait_for_text`; the verdict is returned as-is.

### Tested
- 254 Node tests pass locally, 0 skipped (9 new: `rankOcrMatches` ordering with
  and without a frame, nonsense frames, the resolve path, the still-ambiguous
  path with `index`, the single-match fast path, the decide text hint, and the
  tiled fallback: miss retries in tiles, region/first-pass-hit skip tiling,
  click_text resolves a tiled-only match).
- Measured on this Mac: `front_window_bounds` → `{pid: 1079, app: "Comet",
  left: 144, top: 235, width: 1167, height: 1042}` in ~50 ms (Quartz); the
  osascript geometry in `desktop_get_active_window` returned no geometry for
  Comet at all.

- **`desktop_find_text` / `desktop_click_text` retry in tiles on a miss.**
  Small document text can be missed on a full-screen capture even at full
  resolution ("Search" in a small TextEdit window: 0 hits on the full frame at
  2560/3200/3840/5120 px wide, 1 hit at conf 100 when the same area is read as a
  region crop). A query that finds nothing now reads the screen again as a 3x2
  grid of region crops at native resolution and reports `tiled: true`. A hit on
  the first pass never pays for this, and a `region` query never tiles.
- **The Hermes plugin's Settings form now configures the server.** 16 server
  knobs (OCR engine/binary, Python path, decision + embedding model URLs and
  names, tool policy, allow-list, dry run, screenshot gate, telemetry, recipe
  file, rate limit, denied paths, file roots) are in `config_schema` and are
  forwarded to the spawned Node server as `NEWEST_DC_*` env vars
  (`build_server_env` in `mcp_client.py`). Verified live: with
  `allowed_tools=desktop_get_screen_size` the server answered
  `Blocked: tool 'desktop_ocr' is not in NEWEST_DC_ALLOWED_TOOLS`, and the
  control call returned `{width:2560,height:1440}`.

## [1.23.0] — 2026-12-17

Found by an end-to-end computer-use run against TextEdit (launch a file → focus →
select all → type → save → verify on disk → click the text → close → quit).

### Fixed
- **`desktop_keyboard_hotkey` typed the letter instead of pressing a combo.**
  `pyautogui` knows `command`, not `cmd`, and an unknown key name was dropped:
  `["cmd","a"]` put an `a` into the focused app and selected nothing. The python
  helper now maps aliases (`cmd`/`command`/`meta`/`win` → `command`, `alt`/`opt` →
  `option`, `ctrl` → `ctrl`, `esc`/`escape` → `esc`, `return` → `enter`, …) and
  raises a clear error for anything unknown, so `desktop_keyboard_hotkey` answers
  `Pressed desktop hotkey command+a`.
- **Keyboard helpers reported success when the helper had failed.** Every
  keyboard tool returned "Pressed …" without looking at the helper's payload; a
  refused hotkey looked like a working one. `assertHelperOk()` now turns
  `{error: …}` into a thrown error for `keyboard_type`, `keyboard_press` and
  `keyboard_hotkey`.
- **`desktop_focus_app` claimed focus it did not have.** cua-driver reports a
  `focused_pid` even for an app with no window to raise, so keystrokes meant for
  TextEdit landed in the Hermes composer. Focus is now verified against the
  frontmost window, with an AppleScript `activate` fallback, and the reply says
  `{activated, via: "cua-driver"|"applescript", frontmost}` — or a warning that
  input would go elsewhere.
- **`desktop_ax_snapshot` / `desktop_ax_diff` / `desktop_find` returned
  `{window: null, count: 0}`** when no pid was passed. They now default to the
  frontmost app's window.

### Tested
- 245 Node tests pass locally (2 new: helper error surfacing, and the python
  helper refusing an unknown key name instead of typing it — that one skips on
  CI runners, which ship no python and no pyautogui).
- End-to-end over MCP on this Mac: opened `/tmp/e2e_note.txt` in TextEdit, focus
  verified (`via: applescript` then `cua-driver`), `cmd+a` + type put
  `e2e-verified-90210` on screen (OCR, 1 poll), `cmd+s` wrote it to disk (file
  read back matched), `desktop_find_text` → `desktop_click_text` hit the text at
  (376, 162), `desktop_zoom` returned a crop, close + save sheet handled.

### Known limits seen in that run
- `desktop_click_text` picks the first OCR match anywhere on screen: asked for
  "Save" it clicked a "save" link in another window before the dialog's button.
- `desktop_decide` (d1-omni-2b vision) answered "no" (0.136) to "does this show a
  document containing e2e-verified-90210" while the text was plainly on screen —
  small on-screen text is not readable by the decision model. Use OCR for text
  presence, `desktop_decide` for layout/state questions.

## [1.22.0] — 2026-12-17

### Fixed
- **`desktop_wait_for_text` slept the interval on top of the OCR.** Each poll is
  ~390 ms, then it waited the full `interval_ms` (default 500), so the real period
  was ~890 ms whatever the caller asked for. The interval is now a target PERIOD:
  only the remainder after the poll is slept, floored at 25 ms so a poll slower
  than the interval cannot spin the CPU. Live: 3 polls in 1251 ms at
  `interval_ms: 400` (~417 ms per period).

### Tested
- 243 Node tests pass locally, 0 skipped (1 new: a 300 ms poll with
  `interval_ms: 500` sleeps 200 ms and the next poll starts 500 ms in; an 800 ms
  poll sleeps the 25 ms floor).
- Live over MCP: `desktop_wait_for_text` timeout 0.9 s / interval 400 ms → 3 polls
  in 1251 ms; "Search" found on the first poll in 383 ms.


## [1.21.0] — 2026-12-16

### Added
- **`desktop_goal_score`** (`src/embed.js`): rank candidates — or the current
  screen's OCR text when `candidates` is omitted — against a goal by embedding
  similarity (LM Studio `/v1/embeddings`, nomic-embed-text v1.5, 768-dim, 10-50 ms).
  Returns `{score, best, ranked, unrelated, topical_only}`; `unrelated: true`
  below 0.45 (measured: an unrelated goal scored 0.400).
  Documented limit, measured: it scores TOPIC, not polarity — "Error: could not
  save the file" (0.749) ranks above "Saved successfully" (0.684) for a saving
  goal, so it is a coarse gate and a ranker, never a verdict (that stays with
  `desktop_decide`).
- `desktop_goal_run({embed: true})` records an `embed_score` per attempt
  (off by default: it costs an extra OCR).
- Plugin `readonly` group gains `desktop_goal_score` (88 tools registered).

### Explored, not adopted
- Cloned `facebookresearch/jepa-wms` (Meta FAIR, arXiv 2512.24497, LeCun et al.)
  to `~/Projects/jepa-wms` for reference only — 28 MB of source, nothing
  installed. Its planning checkpoints need CUDA (single-GPU), conda+uv+torchcodec,
  multi-GB weights (V-JEPA 2 ViT-g / DINOv3 ViT-L) and ~20 GB of RoboCasa assets,
  and its environments are robot simulations, not desktop screens. This Mac has
  19 GiB free and MPS, so it is parked until there is a screen-domain action
  dataset.

### Changed
- Tool count is 117 (75 desktop, 13 Android, 3 diagnostics, 26 aliases).

### Tested
- 242 Node tests pass locally, 0 skipped (7 new: URL normalisation, cosine
  edge cases, index-ordered vectors, HTTP/network errors, ranking + unrelated
  threshold, input validation, tool-level OCR path + readable failure).
- Live over MCP: candidates ranked 0.648 / 0.491 / 0.403 in 54 ms; screen-text
  mode 564 ms; unrelated goal flagged at 0.400.


## [1.20.0] — 2026-12-16

### Added
- **`desktop_goal_run` — act → verify → replan.** Runs a recipe (anchors healed),
  then asks the local decision model a yes/no question about a fresh screenshot
  (default question built from the goal, `min_confidence` 0.6), and retries up to
  `attempts` times when the check is not verified. An unverified attempt counts as
  a failure for the recipe, so a recipe that only sometimes works sinks. Returns
  `{ok, attempts, used_attempts, verified_after, duration_ms, history, stats}`.
- Plugin `act` group gains `desktop_goal_run` (87 tools registered).

### Changed
- Tool count is 116 (74 desktop, 13 Android, 3 diagnostics, 26 aliases).

### Tested
- 235 Node tests pass locally, 0 skipped (2 new: verify-fail → retry → verified
  with the failure counted, never-verified exhaustion; missing recipe and
  missing goal messages).
- Live over MCP: verified in one attempt (`ok: true, 0.757, 916 ms`); an
  impossible goal rejected after two attempts (`ok: false, 0.265`) with both
  failures recorded; recipe score 2.82 after the mix.


## [1.19.0] — 2026-12-16

### Added
- **Automatic recipe recording in a batch**: `desktop_run_steps({steps, recipe:
  "name", recipe_goal})` stores the batch as a recipe when it succeeds and
  reports `recipe: {name, stored, created, anchored, score}` in the reply. A
  failing batch stores nothing and only records a failure against an existing
  recipe of that name, so flaky plans sink without polluting the store.
- `prepareRecipeSteps()` / `storeRecipe()` shared by the batch path and
  `desktop_recipe_record`, so anchors are derived identically both ways.

### Fixed
- **Failures were never persisted.** `recordOutcome(..., success: false)` returns
  `stored: false`, and the caller only saved the store when `stored` was true —
  so a recorded failure lived in memory for one call and vanished. The score
  therefore never dropped across sessions for a recipe that had started failing.
  The store is now saved whenever a recipe record changed (any outcome), covered
  by a test that records a failure and asserts the persisted `failures` count.

### Tested
- 233 Node tests pass locally, 0 skipped (1 new: batch → recipe auto-record,
  failing batch creates nothing, failure counts against an existing recipe).
- Live over MCP: `desktop_run_steps(recipe="hover-search-auto")` → `stored: true,
  created: true, anchored: 1, score 2.25`; replay healed to the current Search
  box (452 ms, `healed_steps: 1`, score 3.13); failing batch → `stored: false,
  recorded_failure: false` and no new recipe; both test recipes removed after.


## [1.18.0] — 2026-12-16

### Added
- **Learned recipes with anchor healing** (`src/recipes.js`):
  - `desktop_recipe_record` — save a successful run's `steps=[{tool,args}]`. Click
    and move steps get the word under the point captured from OCR as an anchor
    (`source: "ocr-at-point"`); text steps anchor on their own text.
    `success: false` records a failure for an existing recipe; a failed run is
    never stored as a plan.
  - `desktop_recipe_run` — replay with healing: anchored clicks/moves have their
    coordinates re-resolved from the live screen before acting; a missing anchor
    falls back to recorded coordinates with a warning, or fails if there were
    none. `dry_run: true` returns the healed plan without acting;
    `heal: false` replays raw coordinates. Each step still passes the normal
    policy/dry-run/confirm/rate gates.
  - `desktop_recipe_list` — ranked by track record (`scoreRecipe`: success rate ×
    how often it worked × recency), with `query` search.
  - `desktop_recipe_forget` — delete a recipe.
  - Store: `~/.cache/newest-desktop-control/recipes.json`
    (`NEWEST_DC_RECIPE_FILE`), atomic write, tolerant of a corrupt file.
- Hermes plugin is 86 tools: `desktop_recipe_record/list/forget` in `readonly`,
  `desktop_recipe_run` in `act`.

### Changed
- Tool count is 115 (73 desktop, 13 Android, 3 diagnostics, 26 aliases).

### Tested
- 232 Node tests pass locally, 0 skipped (12 new: store round-trip + corrupt
  file, success/failure accounting and score movement, steps refreshed on
  success and preserved on failure, ranking + query, names/removal, anchors,
  `wordAtPoint`, record→heal→replay with moved coordinates, missing-anchor
  fallback with warning).
- Live over MCP: recipe recorded with 1 anchored step; dry run healed to the
  current "Search" box; real run moved the cursor there (ok, healed 1);
  score 2.25 → 3.13 → 3.75 across replays; test recipe removed afterwards.


## [1.17.0] — 2026-12-16

### Added
- **Frame-hash OCR cache** (`src/backends/vision.js`): the captured JPEG is hashed
  and its word list cached (8-entry LRU, `clearOcrCache()`). A repeat
  `desktop_find_text` on an unchanged screen skips OCR entirely — **~110 ms**
  instead of 390-530 ms — and a different frame is OCR'd again. Region results
  are cached too (the region offset is applied on read, so one entry serves the
  whole-frame and cropped views).

### Measured / recorded
- **The accessibility tree is not a faster path**: a `desktop_ax_snapshot` of one
  app takes 895-2107 ms for ~320 elements via cua-driver, 3-5x slower than Vision
  OCR of the whole screen (390 ms). `desktop_find_text` stays OCR-first; checking
  AX before OCR would have made it slower. Documented in the README.
- cua-driver daemon was restarted during this work; `cua-driver permissions
  status` now reports Accessibility ✅ and Screen Recording ✅ (was "unknown").

### Tested
- 222 Node tests pass locally, 0 skipped (1 new: identical frame → one OCR for
  two calls, changed frame → OCR again).
- Live over MCP: find_text cold 529 ms, repeat 412 ms → cached 110 ms,
  region find_text 178 ms.


## [1.16.0] — 2026-12-16

### Changed
- **JPEG capture everywhere it pays.** `screencapture -t png` costs 419 ms to
  encode 14.7 MB at Retina size; `-t jpg` is 130 ms / 2.0 MB, and Vision decodes
  the JPEG in 257 ms vs 509 ms for PNG. `desktop_find_text` **640 → 390 ms**,
  `desktop_wait_for_text` first poll **4190 → 368 ms**, `desktop_decide` with a
  screenshot **565 → 303 ms**.
- **`desktop_screenshot` defaults to `format: "jpg"`** — 140 ms / 2.0 MB against
  739 ms / 14.7 MB for PNG (the 19 MB base64 reply was the real cost). A region
  screenshot takes 68 ms. `format: "png"` stays available for lossless pixels.
- **Python helper `grab()`** uses `screencapture -R` for regions instead of
  grabbing and cropping the whole display: `desktop_zoom` **891 → 327 ms**.

### Tested
- 221 Node tests pass locally, 0 skipped.
- Live over MCP: find_text 390/405 ms (`engine: vision`), wait_for_text 368 ms on
  the first poll, decide+screenshot 303 ms, screenshot jpg 140 ms / png 739 ms,
  region screenshot 68 ms (jpg) and 68 ms (png), zoom 327 ms.


## [1.15.0] — 2026-12-16

### Added
- **Nemotron support in `desktop_decide`.** Chat-style decision models
  (`nvidia-nemotron-3.5-decision-8b-mlx@4bit`) now work alongside Liquid d1:
  `src/decide.js` routes non-`d1` models to `/v1/chat/completions`, asks for a
  single yes/no token with `logprobs` and normalises the yes/no token mass into
  a probability, and constrains multiple choice with a `json_schema` enum
  (`{"choice": …}`). Measured warm: **122 ms** yes/no, **128 ms** choice.
- **`model: "auto"`** (new default) — reads `/api/v0/models` and uses the
  smallest ALREADY-LOADED decision model. A cold load costs ~8 s (measured 8011
  ms vs 425 ms warm), so auto never triggers one. Preference: `decision` type
  (d1-omni-2b, 2.2 GB) → `llm` (Nemotron 8B, 4.8 GB) → big `vlm` only when
  nothing else is loaded. Result carries `model` + `model_reason`.
- **Decision cache** — identical question + state + screenshot bytes are served
  from a 64-entry LRU in **2 ms** instead of 53-565 ms; `no_cache: true` bypasses.
- **Vision fallback** — asking for `screenshot: true` with a chat-only model
  (Nemotron has no vision: LM Studio answers 400 "does not support image inputs")
  silently uses the vision-capable `d1-omni-2b` and reports `fallback_from`.

### Fixed
- `desktop_decide` dropped `choices`/`question` on the way to the chat provider
  (it rebuilt the question spec but never forwarded the original), so a
  multiple-choice call was answered as yes/no. Fixed and covered by a test.
- Choice fallback no longer fuzzy-matches options shorter than 3 characters
  ("a"/"b" matched almost any sentence); short options must come back as valid
  JSON.

### Tested
- 221 Node tests pass locally, 0 skipped (11 new: model routing, token
  grouping, logprob normalisation, description building, one-token yes/no with
  logprobs, constrained choice, garbage-answer rejection, automatic routing,
  screenshot→vision fallback, loaded-model selection incl. "never cold-load",
  cache hit + `no_cache`).
- Live over MCP: auto yes/no 53 ms (0.921), cached repeat 2 ms, auto choice
  36 ms ("close the dialog" 0.799 with probability), screenshot yes/no 565 ms
  (0.843), explicit Nemotron 122 ms / 128 ms, Nemotron+screenshot → d1 with
  `fallback_from`, cold Nemotron load 8011 ms vs 425 ms warm.


## [1.14.0] — 2026-12-16

### Added
- **`desktop_decide`** — fast typed verdicts from the local Liquid `d1-omni-2b`
  decision model on LM Studio's System One endpoint (`/v1/systemone`), the same
  decider pattern Freefall uses. Yes/no (`noul`) or multiple-choice, optional
  screenshot (downscaled to 1280 px JPEG) or `region`, optional
  `min_confidence` → `uncertain`. Measured live: yes/no text **53 ms**,
  multiple-choice text **25 ms**, yes/no with a screenshot **554 ms** (capture
  460 ms + model 93 ms, 200 KB JPEG). Errors are actionable
  (`decision model unreachable at …`, `timed out after Nms — is LM Studio running…`).
  `src/decide.js` holds the client (`systemOneUrl`, `buildQuestions`,
  `shapeDecision`, `decide`, `captureForDecide`); env `NEWEST_DC_LMSTUDIO_URL`,
  `NEWEST_DC_DECIDE_MODEL`, `NEWEST_DC_LMSTUDIO_KEY`.

### Changed
- Hermes plugin is 82 tools (`desktop_decide` in `readonly`).
- Tool count is 111 (69 desktop, 13 Android, 3 diagnostics, 26 aliases).

### Tested
- 211 Node tests pass locally, 0 skipped (7 new: URL normalisation, question
  building, reply shaping incl. junk rejection, POST + state + image, HTTP 503 /
  unreachable errors, timeout message, tool → backend routing).
- Live over MCP against LM Studio: `noul` 0.936 in 53 ms; choice
  "close the dialog" 0.799 in 25 ms; screenshot yes/no 0.923 in 554 ms.


## [1.13.0] — 2026-12-16

### Added
- **Apple Vision OCR** (`scripts/ocr_vision.swift` + `src/backends/vision.js`):
  the macOS OCR path now uses VNRecognizeTextRequest instead of tesseract.
  `desktop_find_text` round trip **2900 ms → 640 ms**; OCR itself 3730 ms → ~290
  ms; mean confidence 81 → 99 with the same coverage against the accessibility
  tree (24/30 vs 25/30 AX labels). The Swift helper compiles on first use into
  `~/.cache/newest-desktop-control/ocr_vision` (`NEWEST_DC_OCR_BIN` overrides the
  path) and is skipped entirely on non-macOS hosts, with
  `NEWEST_DC_OCR=tesseract`, or when `swiftc` is missing.
- `desktop_find_text` reports `engine: "vision" | "tesseract"`.

### Fixed
- **A foreign `PYTHONPATH` broke the Python helper.** Launched from Hermes, the
  environment carries a Python 3.14 venv on `PYTHONPATH`; our Python 3.11 helper
  then died with `cannot import name '_imaging' from 'PIL'`. Python children now
  run with `PYTHONPATH`/`PYTHONHOME` stripped and `PYTHONNOUSERSITE=1`
  (`pythonChildEnv()`), for both the worker and the one-shot paths and for the
  CUA shim — and `scripts/check.sh`'s dependency probe now strips it too
  (it had been reporting pytesseract/opencv as missing when they were installed).
- Non-JSON helper output surfaced as a bare `JSON.parse` SyntaxError; it is now
  `python helper returned non-JSON output for "<action>": <first line>`.

### Changed
- Vision downscales to 2560 wide before recognition: at full Retina size the
  accurate recognizer takes ~25 s vs ~290 ms at 2560, and finds fewer words.

### Tested
- 204 Node tests pass locally, 0 skipped (8 new: platform/override status, binary
  path override, missing-binary reason, compile-once + failure fallback, region
  offset, full capture→OCR flow with confidence filter, region offsets in the
  flow, failure→null fallback).
- Live over MCP: `desktop_find_text` 629-671 ms with `engine: "vision"`;
  `desktop_wait_for_text("Search")` found on the first poll in 669 ms (was 4.2 s).


## [1.12.0] — 2026-12-16

### Added
- **Warm Python helper** (`src/pyWorker.js` + `scripts/pyautogui_action.py --serve`):
  one long-lived worker serves every desktop action as JSON lines instead of a
  fresh `python3` + `import pyautogui` per call. Measured: **241 ms → 2 ms** per
  simple call (10 alternating `screen_size`/`cursor_position` calls, warm-up
  excluded); a full `desktop_screenshot` over the worker is 707 ms including the
  18 MB payload. Requests are serialised, a start-up failure falls back to
  one-shot (`EWORKER_START`), and a timeout/crash rejects the call and kills the
  worker — never re-runs an action that may already have happened. Idle shutdown
  120 s; `NEWEST_DC_NO_WORKER=1` / `NEWEST_DC_WORKER=0` / `NEWEST_DC_WORKER_IDLE_MS`.
- **OCRd `scale` parameter** on `desktop_find_text`, `desktop_wait_for_text` and
  `desktop_click_text`: `1` (default, full device pixels — most accurate, 4.65 s
  for a full screen here) or `0.5` (1.45 s, about 3x faster, slightly fewer
  small words, what `desktop_wait_for_text` polls with).

### Fixed
- **OCR coordinates were in device pixels, not screen points** — on a Retina Mac
  every `desktop_find_text` / `desktop_click_text` coordinate was at 2x (5120 px
  screen, 2560 pt mouse space), so a click landed far from the word it matched.
  Boxes are now divided by the screenshot's pixels-per-point ratio (new
  `to_point_box()` helper, offset-aware for `region`). Measured against the
  Hermes window's AX tree: **17 of 29** labelled elements now have an OCR word
  inside their frame, **0 of 29** did before.

### Tested
- 196 Node tests pass locally, 0 skipped (5 new worker tests: process reuse,
  serialisation of concurrent calls, timeout-kills-and-recovers, crash
  `EWORKER_EXIT` then restart, bad interpreter `EWORKER_START`).
- Live over MCP with the worker: `desktop_get_screen_size` 234 ms cold → 1 ms →
  0 ms; screenshot with the full base64 payload returned intact; `desktop_find_text`
  returned `total_words: 408` with point-space coordinates.


## [1.11.0] — 2026-12-16

### Removed
- **`desktop_rs_lookup`** (and its `rs_lookup` alias) — a one-off personal
  RuneScape lookup helper that had no business being part of a general desktop
  control server. Gone with it: the `rsLookup` backend method, the
  `NEWEST_DC_RS_TOOL_PATH` / `DUCKETS_RS_TOOL_PATH` env overrides and the
  `~/Desktop/rs-agent-tools` path probing, two tests that only covered those
  paths, and the matching docs rows.

### Changed
- Tool count is 110 (68 desktop, 13 Android, 3 diagnostics, 26 aliases).

### Tested
- 190 Node tests pass locally, 0 skipped (192 minus the two RS path tests that
  tested the removed helper).


## [1.10.0] — 2026-12-16

### Added
- **`desktop_click_text(text, index, min_conf, region, clicks, button, limit)`**
  — OCR the screen, match the text, click the centre of the match. The
  OCR-driven fallback for apps whose accessibility tree is useless (Electron
  canvases, games, remote desktops) where `desktop_find` returns nothing.
  Ambiguous matches are refused with a candidate list (`index` picks one) and
  nothing is clicked when no text matches — both asserted in tests. Registered
  as an input tool, so dry-run / killswitch / rate guard apply, and exposed only
  in the plugin's `act` group.

### Changed
- Hermes plugin is 81 tools (`desktop_click_text` in `act`).
- Tool count is 112 (69 desktop, 13 Android, 3 diagnostics, 27 aliases).

### Tested
- 192 Node tests pass locally, 0 skipped (4 new tests: unique match clicks the
  right centre, ambiguity refusal then the chosen index, no-match never clicks,
  dry-run reports instead of clicking).
- Live over stdio: `desktop_click_text("History", dry_run: true)` returned the
  plan without clicking; a text that is not on screen returned
  `No visible text matches … (OCR read 744 words)`.


## [1.9.0] — 2026-12-16

### Added
- **`desktop_ax_snapshot` / `desktop_ax_diff`** — store one window's
  accessibility tree as a baseline, then diff a later read against it:
  `{added, removed, added_count, removed_count, identical, count,
  previous_count, hash, baseline}`. Element indices shift on every change, so
  matching is by `role::label` as a **multiset** (two identical buttons count
  twice) — the exported `diffAxElements()` and `axHash()` are unit tested.
  `desktop_ax_snapshot`'s baseline is reused by the next `desktop_ax_diff`.

### Changed
- Hermes plugin is 80 tools (`desktop_ax_snapshot`, `desktop_ax_diff` in
  `cua_read`).
- Tool count is 111 (68 desktop, 13 Android, 3 diagnostics, 27 aliases).

### Tested
- 188 Node tests pass locally, 0 skipped (5 new tests: pair diff, multiset
  duplicates, hash order-independence, baseline-then-diff, snapshot as
  baseline).
- Live on the Hermes window (pid 88842): `desktop_ax_snapshot` captured 266
  elements (`hash 3a2623a9-266`) and a `desktop_ax_diff` moments later reported
  `removed: 19, count: 247` — the tree genuinely moved between the two calls,
  so change detection works against a real window.


## [1.8.0] — 2026-12-16

### Added
- **`desktop_pointer_pulse(x, y, radius, duration_ms, color, dry)`** — flash a
  highlight ring where the agent is acting, so a human watching the machine can
  follow along ("agent pointer", as in the newer computer-use MCP servers).
  Implemented as a borderless, topmost, self-destroying Tk window in
  `scripts/pointer_pulse.py`; `dry: true` prints the geometry without drawing.
  Registered as an input tool, so the dry-run gate, the killswitch and the rate
  guard all cover it; exposed in the plugin's `act` group only.

### Fixed
- The overlay's render sequence on macOS: a Tk window that is
  `overrideredirect(True)` before its first map never appears (no window, no
  error, Tk 9.0). The script now maps the window, calls `update()`, then goes
  borderless and lifts. Verified by screenshotting mid-pulse.

### Changed
- Hermes plugin is 78 tools (`desktop_pointer_pulse` in `act`, off by default).
- Tool count is 109 (66 desktop, 13 Android, 3 diagnostics, 27 aliases).

### Tested
- 183 Node tests pass locally, 0 skipped (`--dry` geometry is checked through
  the real script, and dry-run/killswitch coverage of the new tool is asserted).
- Live: pulse at (1200, 700) reported `shown: true` through the MCP server and
  a screenshot taken mid-pulse found the ring at the requested coordinates.


## [1.7.0] — 2026-12-16

### Added
- **`desktop_wait_for_text`** — polls word-level OCR until the given text
  appears (or the timeout expires) and returns `{found, elapsed_ms, polls,
  matches}`. The exported `waitForText()` takes an injectable reader, so the
  polling contract is unit tested without a screen.
- **Runaway guard** — `NEWEST_DC_MAX_CALLS_PER_MINUTE=N` refuses calls once more
  than N have run in a rolling 60-second window (Freefall's killswitch idea).
- **File killswitch** — while `NEWEST_DC_KILLSWITCH_FILE` exists, every
  non-read-only tool is refused with the file path in the reason; read-only
  tools keep working so an operator can still look at the machine. `touch` to
  engage, `rm` to resume — no restart, no process hunting.

### Changed
- Hermes plugin is 77 tools (`desktop_wait_for_text` in `readonly`).
- Tool count is 108 (65 desktop, 13 Android, 3 diagnostics, 27 aliases).

### Tested
- 181 Node tests pass locally, 0 skipped (5 new tests: polling, timeout,
  rate-limit refusal, killswitch blocking a move while allowing OCR, and the
  tool handler path).
- Live over stdio: `desktop_wait_for_text("History")` → `found: true`, one poll,
  `cx 694 / cy 31`; a text that is not on screen → `found: false` after the
  timeout.


## [1.6.0] — 2026-12-16

### Added
- **`android_tap_text(..., verify: true)`** — after tapping, the UI is dumped
  again and the result carries `state {nodes, same_text_present, top_texts}`,
  the Android equivalent of the desktop `return_state` snapshot.
- **Windows CI job** — the suite now also runs on `windows-latest`, covering
  PowerShell `Start-Process` launching, adb quoting and path/process handling.
  The matrix is now ubuntu + macos + windows.

### Fixed
- **Windows test compatibility** — the new Windows job found 5 failures, all test
  harness assumptions rather than product bugs: the two `check.sh` tests are now
  POSIX-gated (the checker is a bash script built on `mktemp`), the two
  `runFileWithInput` tests spawn `process.execPath` instead of `/bin/sh`, and
  `setup-config`'s `--out` test uses `os.tmpdir()` instead of `/tmp`.

### Tested
- 176 Node tests pass locally, 0 skipped (new test drives `verify: true` through
  two uiautomator dumps with the injectable `runAdb`).


## [1.5.0] — 2026-12-16

### Added
- **`android_find_text`** — parse the uiautomator dump into nodes with `bounds`
  and `center`, matching text, content-desc or resource-id (exported
  `parseUiDump()` / `findUiNodes()`, regex-based so the repo keeps zero npm
  dependencies).
- **`android_tap_text`** — tap the centre of the node whose text matches;
  ambiguous matches are refused unless `index` is passed, and an unknown text
  errors instead of tapping blind.
- **macOS CI job** — the workflow now runs the suite on `macos-latest` as well
  as `ubuntu-latest`, so Darwin-only branches (screencapture, AppleScript
  window queries, python resolution) are exercised headless.

### Changed
- Hermes plugin is 76 tools: `android_find_text` joins `android_read`
  (`android_tap_text` is deliberately not exposed — it is an input tool and
  belongs behind `allow_input_tools`).
- Tool count is 107 (64 desktop, 13 Android, 3 diagnostics, 27 aliases).

### Tested
- 175 Node tests pass locally, 0 skipped (4 new Android tests cover XML
  parsing, matching, ambiguity refusal and the exact `adb shell input tap`
  command line through the injectable `runAdb`).
- Live against the attached Pixel (`ZT4227P8NK`, Fleet Deck):
  `android_ui_dump` returned 4,385 bytes and `android_find_text("‹ BACK")`
  reported 1 of 171 nodes with `bounds {0,603,401,681}` and `center (201,642)`.


## [1.4.0] — 2026-12-16

### Added
- **`desktop_zoom`** — crop a screen region and upscale it 1–6x (LANCZOS) with
  optional OCR; returns an image block plus `{width, height, scale, text}`.
- **Stale-target refusal** — `expect_label` / `expect_role` on
  `desktop_click_element`, `desktop_type_into` and `desktop_drag_element` make
  the server check the live accessibility tree before acting and refuse with
  `Refused (stale_target): …` on a mismatch (`staleTargetReason()` exported and
  unit tested).
- **`NEWEST_DC_EXCLUDE_PROCESSES`** — hide apps (name or bundle id) from
  `desktop_list_apps`, which now reports how many were excluded, and refuse CUA
  calls whose `pid` belongs to one of them.

### Changed
- Hermes plugin is 75 tools (`desktop_zoom` added to `readonly`).
- Tool count is 105 (64 desktop, 11 Android, 3 diagnostics, 27 aliases).
- README documents how to start the CUA driver daemon; with `cua-driver serve`
  running the CUA path is live.

### Tested
- **171 Node tests pass, 0 fail, 0 skipped** — the 9 previously skipped CUA
  tests now run against the live daemon (`node --test test/cua.test.js` →
  64 pass).
- Live: `desktop_list_apps` returned real apps; `desktop_find` on Hermes
  scanned 262 elements and found 3 handles for "Search"; `desktop_zoom` on a
  700×120 region returned a 2800×480 image block plus OCR text;
  `desktop_click_element(expect_label:"Definitely Not This")` was refused with
  `Refused (stale_target): expected a label containing "Definitely Not This" but
  element 26 is "Search chats"`.


## [1.3.0] — 2026-12-16

Agent-loop and transport upgrades, drawn from Freefall plus the current
computer-use MCP servers (munim-computer-use, vercel-labs/agent-desktop,
Windows-MCP, CursorTouch/Windows-MCP).

### Added
- **`desktop_run_steps`** — batch several tool calls in one MCP round-trip;
  stops at the first failure unless `continue_on_error`. Gates (policy, file
  path, confirm, dry-run) apply per step, batches cannot nest, and the Hermes
  plugin runs its own copy so each step passes the plugin's tool groups (a
  server-side batch would otherwise bypass them).
- **`return_state: true`** on the CUA act tools — appends a compact
  accessibility snapshot to the same response ("act and observe in one call").
- **`desktop_find_text`** — word-level OCR with boxes
  (`pytesseract.image_to_data`): `{matches:[{text, conf, left, top, width,
  height, cx, cy}]}`, optional `text` filter, region and `min_conf`.
- **`desktop_wait_for_change`** + **screenshot change-gating** — frame hashes let
  an agent wait for a page/dialog, and `skip_if_unchanged: true` (or
  `NEWEST_DC_SCREENSHOT_GATE=1`) answers `{unchanged: true}` instead of
  re-sending an identical screenshot inside the heartbeat window.
- **Per-call telemetry** — `NEWEST_DC_TELEMETRY=1` emits `{tool, ms, ok}` JSONL
  on stderr; `registry.telemetry()` aggregates count/errors/avg/max per tool.
- **Confirmation gate** — `NEWEST_DC_REQUIRE_CONFIRM=desktop_terminal,…` makes
  the listed tools refuse until re-called with `confirm: true`.
- **MCP over HTTP (optional)** — `node src/server.js --http <port>` serves the
  same tools over loopback HTTP in JSON-response mode: mandatory bearer token
  (32+ printable ASCII, constant-time compare), `401` + `WWW-Authenticate` on
  failure, JSON-RPC batches, `202` for notifications, `GET /healthz`.

### Changed
- Request handling moved to `src/rpc.js` so stdio and HTTP share one code path;
  `src/http.js` (transport + auth) and `src/frameGate.js` (change gating) are
  new modules.
- Hermes plugin: `desktop_find`, `desktop_find_text`, `desktop_wait_for_change`
  and `desktop_run_steps` added (74 tools); `desktop_find`/`desktop_find_text`/
  `desktop_wait_for_change` sit in `readonly`, and the plugin's batch handler
  gates every step with its own group rules.
- Tool count is 104 (63 desktop, 11 Android, 3 diagnostics, 27 aliases).

### Tested
- 158 Node tests pass locally; `scripts/check.sh` all checks passed.
- Live over stdio: `desktop_find_text` found 2 of 598 OCR words for "File" with
  coordinates; `desktop_run_steps` ran 2 steps; `desktop_wait_for_change`
  returned `{changed:true}` in ~1s; a repeat screenshot inside the heartbeat
  returned `{unchanged:true}`.
- Live over HTTP: 401 without a token, `initialize` + `tools/call` with one.


## [1.2.0] — 2026-12-16

Second pass on top of the Hermes-first release: the three capabilities Freefall
proved matter (act by element handle, dry-run, path safety).

### Added
- **`desktop_find`** — search one window's accessibility tree by text and/or
  role in a single call and get `element_index` handles back
  (`{window, scanned, count, matches}`). Replaces "pull the whole
  desktop_ax_tree and parse it yourself". Pure `findElements()` export is unit
  tested; added to the Hermes plugin's `cua_read` group (71 tools there).
- **Dry-run mode** — `NEWEST_DC_DRY_RUN=1` or per-call `dry_run: true` makes any
  input or dangerous tool return `{dry_run: true, would_call, args}` without
  touching mouse, keyboard, files or shell. Read-only tools still run.
- **File-path policy** for `desktop_file_read` / `desktop_file_write`:
  `DEFAULT_DENIED_PATHS` refuses key material (`~/.ssh`, `~/.gnupg`, `~/.aws`,
  `~/.kube`, `~/.password-store`, `~/.hermes/secrets`, `~/.hermes/config.yaml`,
  `~/Library/Keychains`, `/etc/shadow`, `/etc/sudoers`) and
  `NEWEST_DC_FILE_ROOTS` optionally confines file access to given directories.
  Overrides: `NEWEST_DC_DENIED_PATHS`.

### Changed
- README no longer claims Windows launches go through `cmd.exe start`
  (it is PowerShell `Start-Process` since 1.1.0 for injection safety).
- The Hermes plugin's `desktop_screenshot_prompt_guard` description now matches
  the server's: advisory heuristic text scan, not OCR, not a boundary.
- Tool count is 101 (60 desktop, 11 Android, 3 diagnostics, 27 aliases) in
  README, SKILL.md and docs/AGENTS.md.

### Tested
- 142 Node tests pass locally; `scripts/check.sh` all checks passed.
- End-to-end through the Hermes plugin against the real stdio server:
  `dry_run` returned without dispatching, `desktop_file_read` of `~/.ssh/id_rsa`
  was refused, `desktop_find` reached cua-driver (clean error while the daemon
  is down).


## [1.1.0] — 2026-12-16

Hermes-first release: OpenClaw is no longer the reference platform.

### Added
- **`hermes-plugin/desktop-control/`** — a real Hermes plugin (manifest_version 2)
  that forwards every call over stdio to `src/server.js` and gates the tool set
  by group: `readonly`, `cua_read`, `android_read` on; `act` needs
  `allow_input_tools`; `dangerous` needs `allow_dangerous_tools`. 70 tools,
  `request_timeout_s` with real deadline handling.
- **`src/python.js`** — one interpreter resolver (`NEWEST_DC_PYTHON` → repo
  `.venv` → platform default) shared by the desktop and CUA backends, `check.sh`.
- **`cuaDaemonState()`** — distinguishes *installed* from *running*. `status()`
  reports `detail.cua_daemon` (`running` / `socket-missing` / `stale-pid`) and a
  `start_hint`; a dead daemon no longer looks like a working backend.
- `test/python.test.js`, plus tests for the dead-daemon skip and the Hermes
  config target.

### Changed
- `scripts/install.sh` builds a repo-local `.venv` instead of running
  `pip install --user --break-system-packages`; the default config target is
  now `hermes`.
- `scripts/setup-config.js hermes` emits the command that actually works
  (`hermes mcp add desktop-control -- node <server.js>`) plus the
  `mcp_servers:` block for `~/.hermes/config.yaml`. The old JSON `mcpServers`
  blob was not read by Hermes. `openclaw` remains as a legacy target.
- `scripts/check.sh` treats missing Python deps as an optional check (exit 2)
  and resolves the interpreter the same way `src/python.js` does.
- Live CUA tests skip with a reason when the daemon is not serving.
- `src/server.js` takes its version from `package.json`, validates
  `tools/call` params, and answers `resources/list` / `prompts/list`.
- `SKILL.md` rewritten as a Hermes skill manifest (the old frontmatter carried
  OpenClaw metadata and a stale repo name); README leads with Hermes Agent.

### Hardened (audit round)
- `desktop_som_capture` returns its screenshot as a real MCP `image` content
  block (was a top-level `_image` field clients ignored); `capture_after` on
  `desktop_click_element` now parses that result instead of always `{}`.
- `runFileWithInput`: stdin EPIPE no longer crashes the server, output is capped
  at maxBuffer, and `server.js` installs uncaught/unhandled guards.
- `tools/call` validates args against the declared schema (required + types).
- `initialize` negotiates an unknown protocol version down to `2025-06-18`;
  notifications are never answered; oversized frames are rejected.
- `--status` flushes stdout before exiting (was truncating JSON on a pipe).
- Python helpers: `find_image`/`wait_for_image` fall back to exact match when
  OpenCV is absent (and `opencv-python-headless` is now in requirements);
  `wait_for_image` no longer swallows real errors; `get_active_window` works on
  macOS via System Events; `kill_process` rejects pid<=0 and protected pids;
  `cua_action.py` reads stdin as bytes.
- `desktop_file_read` reads at most `limit` bytes; `desktop_screenshot` verifies
  `region` is four integers; `desktop_wait`/`wait_for_image` get a timeout that
  matches their own wait; AppleScript escaping collapses newlines; `presses`
  must be a positive number; `desktop_focus_app` description no longer claims
  it does not steal focus.
- Docs: tool counts corrected (100 tools / 27 aliases, hidden `screenshot`
  alias), CHANGELOG version ordering reconciled.

### Security (audit round 2)
- **Android command injection fixed**: `adb shell` values are now single-quoted
  for the device shell (`shellQuote`), coordinates must be integers, and key
  names / package names are pattern-checked — an `input text` value containing
  `; <command>` could previously run that command on the phone.
- **Named-process kill guard**: `killAppProtectionReason(pid, name)` blocks
  `launchd`, `WindowServer`, `loginwindow`, `kernel_task`, `Dock`, `Finder`,
  `SystemUIServer`, `coreauthd`; the pid is resolved via `resolveProcessName()`.
- **Server-side tool policy + audit**: `NEWEST_DC_TOOL_POLICY=readonly|no-dangerous`
  and `NEWEST_DC_ALLOWED_TOOLS` are enforced inside the server, so a bare
  `hermes mcp add` install is not ungated; dangerous calls emit an `[audit]` line.
- Windows `desktop_launch_app` no longer routes through `cmd.exe start`
  (a target like `foo & calc` injected a second command); it uses PowerShell
  with escaped quotes.
- `desktop_screenshot_prompt_guard` is documented and flagged as **advisory**
  pattern matching — it does not OCR pixels and is not a security boundary.
- `scripts/check.sh` uses a private temp directory instead of the predictable
  `/tmp/ndc-status.json`.
- `scripts/install.sh` downloads the cua-driver installer, prints its sha256 and
  supports `NEWEST_DC_CUA_INSTALL_SHA256` pinning instead of a blind `curl | bash`.

### Deferred
- SafetyGate-style risk/confirmation, dry-run mode and accessibility `find`
  (studied from Freefall) are not in this release.


All notable changes to **newest-desktop-control** are documented here. The
format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added
- **CUA (Computer-Use Agent) backend** wrapping [trycua/cua-driver](https://github.com/trycua/cua).
  Hermes Agent proved this is the right architecture: instead of moving the user's
  real cursor, dispatch input via platform accessibility APIs (AX on macOS, UIA on
  Windows, AT-SPI2 on Linux). User keeps their cursor, keyboard focus, and screen
  state; agent runs alongside.
  - **Install:** `/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"` — installs `~/.local/bin/cua-driver` + `/Applications/CuaDriver.app`. Grant Accessibility + Screen Recording to CuaDriver on first run.
  - **Env override:** `NEWEST_DC_CUA_DRIVER=/path/to/cua-driver`
- **12 new CUA tools** (wired through `src/backends/cua.js`):
  - `desktop_ax_tree` — structured accessibility tree (apps + per-window elements with `element_index` handles). Background-mode safe.
  - `desktop_list_apps` — list running + installed macOS apps with state flags.
  - `desktop_focus_app` — route input to a background app without stealing focus.
  - `desktop_launch_app_cua` — launch an app in the background (CUA variant).
  - `desktop_som_capture` — screenshot + SOM-labeled AX tree in one call.
  - `desktop_click_element` — click by `element_index` (preferred, works on backgrounded windows) or pixel.
  - `desktop_drag_element` — drag by element indices or pixel coords.
  - `desktop_type_into` — type text into a focused element by index or pid.
  - `desktop_key_combo` — press a hotkey combination (`cmd+shift+p`, etc).
  - `desktop_kill_app` — guarded `kill_app`. Refuses `pid=1`, kernel_task, WindowServer, loginwindow, launchd, and any `pid<50`. Hard-blocked, not overridable by env.
  - `desktop_screenshot_prompt_guard` — OCR + prompt-injection scan on text or screenshot.
  - `desktop_evict_screenshots` — token-aware eviction (keep last N, summarize older).
- **`scripts/cua_action.py`** — thin Python shim over `cua-driver call <tool> '<json>'`.
  15 actions (screenshot, ax_tree, list_apps, focus_app, som_capture, click_element,
  drag_element, type_into, key_combo, etc). Auto-resolves `window_id` from `list_windows`.
- **`src/backends/cua.js`** — JS backend module. Exports `createCuaBackend()`,
  `getDefaultCuaDriverPaths()`, `resolveCuaDriverPath()`, `killAppProtectionReason()`,
  `evictOldScreenshots()`, `scanForPromptInjection()`, `HARD_BLOCKED_ACTIONS`.
- **`capture_after: true`** flag on `desktop_click_element` — automatically re-snap
  the SOM tree after the click and return the first 20 elements + title for verification.
- **Hard-block destructive actions** at the tool layer (`killAppProtectionReason`):
  pid=1, reserved system pids (<50), invalid pids (NaN, negative, zero, non-numeric).
- **Prompt-injection guard** (`scanForPromptInjection`) — catches 7 common attack
  patterns: "ignore previous instructions", "you are now", "system:" lines,
  "disregard everything above", "new instructions:", chat template tokens
  (`<|im_start|>`), and "click immediately" urgency injection.
- **60 CUA tests** in `test/cua.test.js` covering: path resolution, status,
  hard-block guards, token-aware eviction, prompt injection, live `cua-driver`
  integration (auto-skipped if `cua-driver` missing), registry wiring, alias
  routing (launch_app still routes to desktop backend, not CUA), schema sanity.
- **`backend_status`** now includes a `cua` block with `cua_driver_path` and
  working/screen_size detail.
- **`permissions_check`** mentions CuaDriver.app entitlements for macOS.

### Changed
- `desktop_launch_app` keeps the desktop (pyautogui) behavior. Use
  `desktop_launch_app_cua` for the CUA variant. Aliases `launch_app` and
  `computer_use_launch_app` still route to `desktop_launch_app` (desktop backend).
- `backend_status` now reports 4 backends (desktop, cua, android, codex) + a top-level
  `cua_driver_path`.

## [1.0.1] — 2026-06-22

### Added
- **7 new desktop tool handlers** (wired through `src/backends/desktop.js` and
  `src/tools.js`):
  - `desktop_mouse_hover` — move-and-hold the cursor at `(x, y)` to trigger
    hover UI states.
  - `desktop_mouse_right_click` — right-click at a coordinate (or current
    cursor position).
  - `desktop_mouse_middle_click` — middle-click at a coordinate.
  - `desktop_focus_window` — cross-platform fallback that brings a window
    with the given title to the foreground.
  - `desktop_screenshot_window` — capture a screenshot of a specific
    window by title (returns PNG).
  - `desktop_get_window_info` — return position, size, and state info for a
    window by title.
  - `desktop_wait_for_image` — poll the screen until an image template
    appears, with timeout and confidence controls.
- **`scripts/check.sh`** — pre-flight health check. Verifies Node, Python,
  pip, the Python deps from `requirements.txt`, ADB, server boot, and
  the test suite. Supports `--json`, `--no-tests`, and `--quiet` flags.
  Returns distinct exit codes for required vs optional failures (handy for
  CI).
- **`scripts/inspect.js`** — interactive REPL for calling MCP tools and
  inspecting their responses. Useful for debugging and for trying out a
  tool before wiring it into an agent. Supports one-shot calls, tool
  listing, and a `--server` flag that boots the MCP server in status mode.
- **6 new npm scripts** — `setup`, `setup:openclaw`, `setup:hermes`,
  `setup:codex`, `setup:claude-desktop`, `setup:all`, `verify`, `check`,
  `inspect`.
- **`docs/AGENTS.md`** — integration guide for AI agents that consume this
  server. Includes tool groupings, safety guidance, and worked examples.
- **3 new tests** — covering the 7 new tool handlers, the `--path`
  override in `setup-config.js`, and tool-list advertisement.

### Changed
- **`desktop_rs_lookup`** is now env-overridable. The hardcoded
  machine-specific path is gone. The new resolution order is
  `NEWEST_DC_RS_TOOL_PATH` → `DUCKETS_RS_TOOL_PATH` → `~/rs-agent-tools/...` → friendly error message.
- **README.md** now leads with a "Quick Install" section that covers
  every supported agent framework.

## [1.0.0] — 2026-05-06

### Added
- Initial release of the consolidated Node.js MCP gateway.
- 40+ tools across desktop, Android, and Codex Computer Use backends.
- Cross-platform support for macOS, Linux, and Windows.
- Compatibility aliases for the older `screenshot`, `mouse_click`,
  `keyboard`, and `computer_use_*` tool names.
- 18-test test suite covering MCP initialization, tool registration,
  alias routing, Android command construction, Android parsers, and Codex
  config generation.
- `requirements.txt` and updated `SKILL.md` Python-dep declarations.
- Fix for 11 missing tool handlers, duplicate code blocks, and the
  `SKILL.md` path.
