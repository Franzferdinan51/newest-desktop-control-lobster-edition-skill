---
name: desktop-control
description: "Desktop, CUA and Android control via the Newest Desktop Control MCP server."
version: 1.1.0
author: Franzferdinan51
license: MIT
metadata:
  hermes:
    tags: [desktop, computer-use, cua, accessibility, android, adb, mcp, macos]
    requires:
      bins: ["node"]
      python: ["pyautogui", "pillow", "pytesseract", "screeninfo", "psutil"]
    mcp:
      command: node
      args:
        - "{SKILL_DIR}/src/server.js"
      transport: stdio
---

# Desktop Control (Newest Desktop Control)

One MCP server for agent control of a real desktop: screenshots, mouse and
keyboard, native window management, clipboard, OCR, plus an optional
accessibility-driven CUA backend (`trycua/cua-driver`) and ADB Android control.

75 desktop tools, 13 Android tools, 3 diagnostics and 26 legacy aliases —
117 tools in `tools/list`. Read-only tools never touch the cursor; input and
shell tools are meant to be gated by the client (the bundled Hermes plugin does
that for you).

## Hermes Agent

Two ways in — pick one:

### 1. Hermes plugin (recommended, gated)

```bash
cp -R hermes-plugin/desktop-control ~/.hermes/plugins/desktop-control
hermes plugins validate ~/.hermes/plugins/desktop-control
hermes plugins enable desktop-control
```

The plugin forwards each call over stdio to `src/server.js` (no backend logic in
the plugin) and gates the tool set:

| Group | Tools | Default |
|---|---|---|
| `readonly` | screenshots, windows, OCR, clipboard read, pixel, processes, `backend_status`, `permissions_check` | on |
| `cua_read` | AX tree, app list, SOM capture, prompt guard, evict | on |
| `android_read` | devices, screenshot, screen size, activity, UI dump, logcat | on |
| `act` | mouse, keyboard, clipboard write, launch, window moves, CUA clicks, Android input | **off** — needs `allow_input_tools=true` + group `act` |
| `dangerous` | `desktop_terminal`, `desktop_run_script`, `desktop_file_write`, `desktop_kill_process` | **off** — needs `allow_dangerous_tools=true` + group `dangerous` |

Config keys (Hermes → Settings → Plugins → desktop-control — the form is the UI
for these; 23 fields): `desktop_control_repo`, `node_path`, `server_path`,
`enabled_tool_groups`, `allow_input_tools`, `allow_dangerous_tools`,
`request_timeout_s`, plus the server knobs forwarded as `NEWEST_DC_*` when the
form is saved: `ocr_engine`, `ocr_bin`, `python_path`, `lmstudio_url`,
`decide_model`, `decide_vision_model`, `embed_model`, `tool_policy`,
`allowed_tools`, `dry_run`, `screenshot_gate`, `telemetry`, `recipe_file`,
`max_calls_per_minute`, `denied_paths`, `file_roots`. Empty string / zero means
"leave the server default alone".

macOS grant note: Screen Recording and Accessibility are keyed to the launching
app's signature. `Hermes.app` is ad-hoc signed, so its grant is invalidated by
every rebuild — re-grant after a Hermes update, or capture through
`CuaDriver.app` (stable identity, already granted).

### 2. Plain MCP server registration

```bash
hermes mcp add desktop-control -- node /abs/path/to/src/server.js
hermes mcp list                      # should show desktop-control enabled
hermes mcp test desktop-control      # probes tools/list
```

`node scripts/setup-config.js hermes` prints both the command and the
`mcp_servers:` block for `~/.hermes/config.yaml`.

## Install and verify

```bash
git clone https://github.com/Franzferdinan51/desktop-control-lobster-edition-skill.git
cd desktop-control-lobster-edition-skill
bash scripts/install.sh              # creates .venv, installs deps, runs tests, prints the Hermes config
bash scripts/check.sh                # health check (0 ok, 1 required fail, 2 optional only)
npm test                             # node --test
```

`install.sh` installs the Python helpers into a repo-local `.venv` and never
touches the system Python. Interpreter resolution is
`NEWEST_DC_PYTHON` → `<repo>/.venv` → platform default (`src/python.js`), and
both backends plus `check.sh` follow the same order.

Other config targets: `npm run setup:codex`, `setup:claude-desktop`,
`setup:all`, and the legacy `setup:openclaw` (JSON for a generic gateway).

## Interpreter, CUA and Android notes

- **Python helpers** (`scripts/pyautogui_action.py`, `scripts/cua_action.py`)
  drive mouse, keyboard, OCR, pixel and monitor calls. Missing `pyautogui`
  shows up as `backend_status.desktop.detail.pyautogui = false` and a traceback
  from those tools; `check.sh` reports it as an optional check (exit 2).
- **CUA backend** wraps `cua-driver`, a *daemon*: installed ≠ running.
  `cuaDaemonState()`/`backend_status` report `running | socket-missing |
  stale-pid`; start it with the `start_hint` (`cua-driver serve --socket ...`).
  Grant Accessibility + Screen Recording to `/Applications/CuaDriver.app`.
- **Android** needs `adb` on PATH and a device with USB debugging (or an
  emulator). Without it `android_*` tools fail with the adb error.

## Tool groups

### Desktop — read

`desktop_screenshot`, `desktop_screenshot_window`, `desktop_get_screen_size`,
`desktop_get_monitors`, `desktop_cursor_position`, `desktop_get_pixel_color`,
`desktop_get_active_window`, `desktop_get_all_windows`, `desktop_window_list`,
`desktop_get_window_info`, `desktop_ocr`, `desktop_clipboard_read`,
`desktop_find_image`, `desktop_wait_for_image`, `desktop_wait`,
`desktop_list_processes`, `desktop_file_read`

### Desktop — input and mutation

`desktop_mouse_move`, `desktop_mouse_click`, `desktop_mouse_double_click`,
`desktop_mouse_right_click`, `desktop_mouse_middle_click`, `desktop_mouse_hover`,
`desktop_mouse_scroll`, `desktop_scroll_direction`, `desktop_mouse_drag`,
`desktop_key_down`, `desktop_key_up`, `desktop_keyboard_type`,
`desktop_keyboard_press`, `desktop_keyboard_hotkey`, `desktop_keyboard`,
`desktop_clipboard_write`, `desktop_launch_app`, `desktop_window_activate`,
`desktop_focus_window`, `desktop_minimize_window`, `desktop_maximize_window`,
`desktop_restore_window`, `desktop_close_window`, `desktop_move_window`,
`desktop_resize_window`

### CUA (background, accessibility-driven)

`desktop_find`, `desktop_ax_tree`, `desktop_list_apps`, `desktop_som_capture`,
`desktop_click_element`, `desktop_drag_element`, `desktop_type_into`,
`desktop_key_combo`, `desktop_focus_app`, `desktop_launch_app_cua`,
`desktop_kill_app`, `desktop_screenshot_prompt_guard`, `desktop_evict_screenshots`

### Execution (gate these)

`desktop_terminal`, `desktop_run_script`, `desktop_file_write`,
`desktop_kill_process`

### Android (ADB)

`android_devices`, `android_screenshot`, `android_screen_size`,
`android_current_activity`, `android_tap`, `android_swipe`, `android_text`,
`android_key`, `android_launch_app`, `android_ui_dump`, `android_logcat`

### Guard rails and reading

`desktop_zoom(region, scale, ocr)` for small text; `expect_label`/`expect_role`
on click/type/drag refuses a stale `element_index` before acting;
`NEWEST_DC_EXCLUDE_PROCESSES` hides apps from `desktop_list_apps` and refuses
calls that target them. CUA needs the driver running: `cua-driver serve`.

### Safety switches

`NEWEST_DC_KILLSWITCH_FILE` (file exists → all mutating tools refused),
`NEWEST_DC_MAX_CALLS_PER_MINUTE`, `NEWEST_DC_REQUIRE_CONFIRM`, plus
`desktop_wait_for_text` for waiting on OCR text instead of sleeping.

### Agent-loop helpers

`desktop_run_steps` (batch), `desktop_find_text` (OCR words + click coords),
`desktop_wait_for_change` (wait for a frame to change). `return_state: true` on a
CUA act tool appends a compact accessibility snapshot; `dry_run: true` (or
`NEWEST_DC_DRY_RUN=1`) reports instead of acting; `confirm: true` satisfies
`NEWEST_DC_REQUIRE_CONFIRM`. `NEWEST_DC_TELEMETRY=1` logs `{tool, ms, ok}` per
call. `node src/server.js --http 8791 --http-only` serves the same tools over
loopback HTTP with a bearer token (`NEWEST_DC_HTTP_TOKEN`, 32+ chars).

### Clicking text when accessibility is useless

`desktop_click_text(text, index?)` OCRs, matches and clicks the centre; refuses
ambiguity; never clicks a missing label.

OCR reads the whole display, so a label also matches text in windows behind the
one you are looking at. With several matches and no `index`, the tool reads the
frontmost window's frame and clicks the match inside it, reporting
`resolved: "frontmost-window"` plus the ignored candidates. Two matches inside
the frame still refuse — pass `index` from the listed candidates.

A query that finds nothing is retried as a 3x2 grid of region crops at native
resolution (`tiled: true`): small text (a button in a small dialog, a line in a
document) is routinely missed on a full-screen capture even at full resolution.
A first-pass hit and a `region` query never pay for this.

`desktop_decide` answers about layout and state, not fine print — asked whether a
document containing a given string is on screen it may say "no" while the text is
plainly visible. Those questions now come back with a `hint`; use
`desktop_find_text` / `desktop_wait_for_text` for text presence.

### Learning from successful runs

`desktop_run_steps({steps, recipe: "name", recipe_goal})` records the batch
automatically when it succeeds — one call instead of record-by-hand.

Before improvising a multi-step task, `desktop_recipe_list(query=…)` — it may
already be learned. After a run works, `desktop_recipe_record(name, steps, success=true)`;
replay with `desktop_recipe_run(name)` (anchors heal moved buttons; `dry_run: true`
shows the plan). Record failures with `success=false` so a flaky recipe sinks.

### Cheap verdicts (local decision model)

`desktop_decide(question, choices?, state?, screenshot?)` → `{verdict, probability}` in
25-550 ms from d1-omni-2b on LM Studio System One. Use it to check an action landed
or pick the next step without an LLM turn.

### A live end-to-end run (v1.24.0)

Ten steps over the MCP against a TextEdit document, both runs 0 errors:
launch → verified focus → `desktop_find_text` (1 hit, conf 100) →
`desktop_click_text` → `cmd+a` → `desktop_keyboard_type` → `desktop_find_text`
(the new text) → `cmd+s` → file on disk matches → `cmd+w` / `cmd+q`.

One flake seen once: on a freshly opened window the first `cmd+a` arrived before
the selection was live, so the typed text landed next to the old text instead of
replacing it (`a` + new + old on disk). Give a new window ~0.5 s after
`desktop_focus_app` before the first hotkey, and check the saved file rather than
trusting "typed ok".

### Verifying an action

`desktop_ax_snapshot(pid)` then act then `desktop_ax_diff(pid)` → what appeared
and disappeared; `identical: true` means nothing changed.

### Showing the human

`desktop_pointer_pulse(x, y, duration_ms)` flashes a ring where the agent is
working — a visual aid only, never part of an action sequence.

### Android text control

`android_find_text(text)` returns nodes with `bounds`/`center`;
`android_tap_text(text, index?)` taps one node's centre and refuses ambiguity.

### Diagnostics

`backend_status`, `permissions_check`, `codex_mcp_config`

### Compatibility aliases

Older prompts still work: `mouse_click`, `keyboard`, `launch_app`,
`terminal`, `computer_use_*`, … Bare `screenshot` routes if called directly but
is hidden from `tools/list` (browser MCP servers already own that name).

## Requirements

- Node.js 18+ (no npm dependencies)
- Python 3.9+ with `requirements.txt` installed in the repo `.venv`
- `cua-driver` (optional) for the CUA tools; must be *running*
- `adb` (optional) for Android

## Safety

Server-side floor (applies even without the plugin, e.g. after a plain
`hermes mcp add`):

- `NEWEST_DC_TOOL_POLICY=readonly` — refuse input + dangerous tools.
- `NEWEST_DC_TOOL_POLICY=no-dangerous` — refuse `desktop_terminal`,
  `desktop_run_script`, `desktop_file_write`, `desktop_kill_process`.
- `NEWEST_DC_ALLOWED_TOOLS=desktop_ocr,desktop_screenshot` — allowlist; anything
  else is refused.
- Every dangerous call writes an `[audit] {...}` JSON line to stderr.
- `NEWEST_DC_DRY_RUN=1` (or `dry_run: true` on a call) makes input and dangerous
  tools report what they *would* do instead of doing it.
- `desktop_file_read` / `desktop_file_write` refuse key material by default
  (`NEWEST_DC_DENIED_PATHS`) and can be confined with `NEWEST_DC_FILE_ROOTS`.
- `desktop_find` searches one window's AX tree by text/role and returns
  `element_index` handles — one call instead of a full `desktop_ax_tree`.
- `desktop_screenshot_prompt_guard` is **advisory** pattern matching, not a
  security boundary; it does not OCR pixels.

The server can move the real mouse, type, write files, run shell commands and
kill processes. It is an OS-account-level trust boundary, not a sandbox. Use the
Hermes plugin's groups/flags, or `hermes mcp` tool selection, so an agent never
gets `dangerous` tools by default. `desktop_kill_app` hard-blocks pid 1,
`launchd`, `WindowServer`, `loginwindow` and any pid < 50.
