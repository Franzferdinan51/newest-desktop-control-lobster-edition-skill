# Newest Desktop Control

[![CI](https://github.com/Franzferdinan51/desktop-control-lobster-edition-skill/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/Franzferdinan51/desktop-control-lobster-edition-skill/actions/workflows/ci.yml)

A cross-platform MCP server that gives AI agents one desktop-control surface — built for **Hermes Agent**, and also usable from Codex CLI, Claude Desktop or any other MCP client on macOS, Linux and Windows.

Newest Desktop Control combines normal foreground desktop automation, native window management, Android ADB control, and an optional CUA backend for accessibility-driven background control where the user's real mouse does not need to move.

## What it does

- Capture desktop or individual-window screenshots.
- Move, click, drag, scroll, hover, right-click, and middle-click the mouse.
- Type text, press keys, and send hotkeys.
- Read/write the clipboard.
- Read pixels, screen size, monitors, processes, and active-window information.
- List, focus, minimize, maximize, restore, move, resize, and close windows.
- Launch applications, paths, and URLs.
- Run local scripts and shell commands and read/write local files.
- Find screen images and wait for UI images to appear.
- OCR visible UI text.
- Control Android phones and emulators through ADB.
- Use optional `cua-driver` tools for accessibility-tree/SOM control without normal cursor movement.
- Register itself in Hermes Agent in one command (`hermes mcp add desktop-control -- node src/server.js`), or run as a gated Hermes plugin from `hermes-plugin/desktop-control`.
- Generate matching MCP configuration for Codex CLI, Claude Desktop and generic MCP clients.
- Report backend, dependency, and permission status.

## Architecture

```text
                  MCP client / AI agent
                         |
                         v
                  src/server.js
                         |
                  src/tools.js
              _________|__________
             /         |          \
            v          v           v
       Desktop       Android       CUA
       backend        ADB       cua-driver
          |
    ______|____________________________
   /             |           |         \
macOS          Linux       Windows   PyAutoGUI
System Events  wmctrl       Win32    screen/input
```

The ordinary desktop backend is intended for broad compatibility. CUA is optional and exists for agents that need structured accessibility data or background-style interaction.

Note: `cua-driver` is a daemon. Having the binary installed is not enough — the
socket has to be served (`cua-driver serve --socket ~/Library/Caches/cua-driver/cua-driver.sock`).
`backend_status` reports `detail.cua_daemon` (`running`, `socket-missing` or
`stale-pid`) plus a `start_hint`, and the live CUA tests skip with that reason
instead of failing.

## Quick start

```bash
git clone https://github.com/Franzferdinan51/desktop-control-lobster-edition-skill.git
cd desktop-control-lobster-edition-skill
bash scripts/install.sh
```

The installer checks the host OS, creates a repo-local `.venv` for the Python
helpers (the system Python is never touched), runs the test suite, and prints
the Hermes Agent configuration.

Then verify the installation:

```bash
npm run check
npm run status
npm test
```

Start the MCP server directly with:

```bash
npm start
```

The server communicates over JSON-RPC/MCP using stdio.

## Hermes Agent

Two supported ways in. The plugin is recommended because it gates the tool set:

```bash
# 1. gated Hermes plugin (read-only tools on by default; input + shell tools off)
cp -R hermes-plugin/desktop-control ~/.hermes/plugins/desktop-control
hermes plugins validate ~/.hermes/plugins/desktop-control
hermes plugins enable desktop-control

# 2. or register the raw MCP server
hermes mcp add desktop-control -- node /abs/path/to/src/server.js
hermes mcp list
hermes mcp test desktop-control
```

| Plugin group | Includes | Default |
|---|---|---|
| `readonly` | screenshots, windows, OCR, clipboard read, pixels, processes, `backend_status`, `permissions_check` | on |
| `cua_read` | `desktop_ax_tree`, `desktop_list_apps`, `desktop_som_capture`, prompt guard, evict | on |
| `android_read` | `android_devices`, `android_screenshot`, `android_ui_dump`, `android_logcat`, … | on |
| `act` | mouse, keyboard, clipboard write, launch, window moves, CUA clicks, Android input | **off** (`allow_input_tools`) |
| `dangerous` | `desktop_terminal`, `desktop_run_script`, `desktop_file_write`, `desktop_kill_process` | **off** (`allow_dangerous_tools`) |

The plugin never reimplements a backend: each call is forwarded over stdio to
`src/server.js`.

## Generate MCP configuration

```bash
npm run setup:hermes           # default: hermes mcp add command + config.yaml block
npm run setup:codex
npm run setup:claude-desktop
npm run setup:all
npm run setup:openclaw         # legacy generic-gateway JSON, kept for old installs
```

You can also call the generator directly:

```bash
node scripts/setup-config.js --help
node scripts/setup-config.js hermes
node scripts/setup-config.js codex
```

### Codex CLI example

```toml
[mcp_servers.newest-desktop-control]
command = "node"
args = ["/absolute/path/to/desktop-control-lobster-edition-skill/src/server.js"]
startup_timeout_sec = 20
tool_timeout_sec = 60
```

## Requirements

### Core

- Node.js 18 or newer (no npm dependencies).
- Python 3.9+; `scripts/install.sh` puts `requirements.txt` into `<repo>/.venv`.
  The helper interpreter is resolved as `NEWEST_DC_PYTHON` → `<repo>/.venv` →
  platform default (`src/python.js`), and `scripts/check.sh` uses the same order.
- A graphical desktop session for normal PyAutoGUI interaction.

Install Python dependencies manually if needed:

```bash
python3 -m pip install -r requirements.txt
```

On Windows use `python` instead of `python3` if that is how Python is installed.

### macOS

The backend uses native macOS facilities where they are more reliable than generic Python wrappers:

- `screencapture` for screenshots.
- `System Events` / AppleScript for window discovery and management.
- `pbcopy` / `pbpaste` for clipboard access.
- `open` for launching applications, files, and URLs.

Grant **Screen Recording** and **Accessibility** permissions to the application or terminal that launches the MCP server. AppleScript window operations may also require Automation permission.

macOS keys these grants to the launching app's code signature. `Hermes.app` is
ad-hoc signed, so its grant is invalidated by every app rebuild and macOS asks
again — re-grant after a Hermes update. `CuaDriver.app` (`com.trycua.driver`) has
a stable identity and keeps its grants across updates. If prompts become
unbearable, capture through the daemon
(`cua-driver call get_desktop_state '{"screenshot_out_file":"/private/tmp/shot.png"}'`,
measured 429 ms / 11.7 MB PNG vs 154 ms / 1.8 MB JPEG for `screencapture`).

### Linux

Linux uses:

- PyAutoGUI for normal screen/input automation.
- `wmctrl` for native window listing, activation, movement, resize, minimize/maximize/restore, and close operations.
- `xdg-open` for launching paths and URLs.
- `wl-copy`/`wl-paste`, `xclip`, or `xsel` for clipboard access.

Install `wmctrl` if it is missing. Example on Debian/Ubuntu:

```bash
sudo apt install wmctrl
```

Wayland compositors can intentionally restrict global input, screenshots, or window manipulation. X11/XWayland generally exposes more of this functionality.

### Windows

Windows uses:

- PyAutoGUI for normal screen/input automation.
- PowerShell plus Win32 APIs for native window discovery, focus, move, resize, minimize, maximize, restore, and close operations.
- PowerShell for clipboard access and shell integration.
- PowerShell `Start-Process` for launching applications, paths, and URLs
  (launching through `cmd.exe start` allowed `&` in a target to inject a second
  command, so it was dropped).

The MCP server should normally run in the same user/elevation session as the applications being controlled. Windows security boundaries can prevent a non-elevated process from manipulating an elevated application.

## Window management

Window management is handled by the operating system backend rather than depending on `PyGetWindow` as a universal abstraction.

Supported operations include:

```text
desktop_get_all_windows
desktop_get_window_info
desktop_focus_window
desktop_window_activate
desktop_screenshot_window
desktop_minimize_window
desktop_maximize_window
desktop_restore_window
desktop_move_window
desktop_resize_window
desktop_close_window
```

Window matching is title-based for the public MCP schemas, with partial-title matching used where the platform allows it. Internal backend paths can also resolve PIDs where available.

`desktop_screenshot_window` resolves native window geometry first, then captures only that screen region instead of relying on PyGetWindow's platform support.

Window managers and operating systems still have the final say. A Wayland compositor, macOS privacy setting, Windows integrity boundary, or application-specific restriction can reject an otherwise valid operation.

## CUA / background desktop control

The optional CUA backend wraps [`trycua/cua`](https://github.com/trycua/cua) `cua-driver`.

Unlike the normal PyAutoGUI path, CUA can work from platform accessibility information and can target elements using structured handles instead of only screen coordinates.

Install it with:

```bash
/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/trycua/cua/main/libs/cua-driver/scripts/install.sh)"
```

Then verify:

```bash
cua-driver --version
npm run status
```

On macOS grant Accessibility and Screen Recording permissions to `/Applications/CuaDriver.app`.

If the driver lives somewhere unusual, set:

```bash
export NEWEST_DC_CUA_DRIVER=/custom/path/to/cua-driver
```

The backend resolves the actual driver path and passes that resolved path through to the Python CUA shim, so Homebrew, `/usr/local`, `~/.local/bin`, and explicit overrides are handled consistently.

Important CUA tools include:

```text
desktop_ax_tree
desktop_list_apps
desktop_som_capture
desktop_click_element
desktop_drag_element
desktop_type_into
desktop_key_combo
desktop_focus_app
desktop_launch_app_cua
desktop_kill_app
desktop_screenshot_prompt_guard
desktop_evict_screenshots
```

A useful agent loop is:

```text
1. desktop_list_apps
2. desktop_som_capture(pid=...)
3. inspect element_index values
4. desktop_click_element(pid=..., element_index=...)
5. optionally capture_after=true for verification
```

## Android

Android control uses ADB and works with physical phones or emulators.

Check connectivity:

```bash
adb devices -l
```

For physical devices, enable Developer Options and USB debugging.

Available Android tools include:

```text
android_devices
android_screenshot
android_screen_size
android_current_activity
android_tap
android_swipe
android_text
android_key
android_launch_app
android_ui_dump
android_logcat
android_find_text
android_tap_text
```

Text-based control: `android_find_text` parses the uiautomator dump and returns
matches with `bounds` and `center` (text, content-desc or resource-id), and
`android_tap_text` taps the centre of the node whose text matches — refusing
when the text is ambiguous unless you pass `index`.

## Desktop tools

The normal desktop tool set includes:

```text
desktop_screenshot
desktop_mouse_move
desktop_mouse_click
desktop_mouse_scroll
desktop_mouse_drag
desktop_mouse_double_click
desktop_mouse_hover
desktop_mouse_right_click
desktop_mouse_middle_click

desktop_keyboard_type
desktop_keyboard_press
desktop_keyboard_hotkey
desktop_keyboard
desktop_key_down
desktop_key_up

desktop_cursor_position
desktop_get_screen_size
desktop_get_pixel_color
desktop_get_monitors

desktop_get_active_window
desktop_get_all_windows
desktop_get_window_info
desktop_focus_window
desktop_window_list
desktop_window_activate
desktop_minimize_window
desktop_maximize_window
desktop_restore_window
desktop_move_window
desktop_resize_window
desktop_close_window
desktop_screenshot_window

desktop_find_image
desktop_wait_for_image
desktop_ocr

desktop_clipboard_read
desktop_clipboard_write
desktop_launch_app
desktop_run_script
desktop_file_read
desktop_file_write
desktop_terminal
desktop_list_processes
desktop_kill_process
```

Compatibility aliases are retained for older prompts and integrations: `mouse_click`, `keyboard`, `launch_app`, `terminal`, `computer_use_*` and friends stay in `tools/list` (117 tools total: 75 desktop, 13 Android, 3 diagnostics, 26 aliases). The bare `screenshot` alias still routes if called directly but is **hidden** from `tools/list`, because browser MCP servers already register that name.

List the exact tool registry on your installed version with:

```bash
npm run inspect:list
```

## Agent loops: batch, verify, wait, act by text

Ideas borrowed from the current crop of computer-use servers (Freefall,
munim-computer-use, vercel-labs/agent-desktop, Windows-MCP):

- **`desktop_run_steps`** — several tool calls in one MCP round-trip
  (`steps=[{tool, args}]`). Stops at the first failure unless
  `continue_on_error=true`. Policy, confirm and dry-run gates still apply to
  every step; in the Hermes plugin each step is gated by the plugin's own
  groups. No nested batches.
- **`return_state: true`** on the CUA act tools (`desktop_click_element`,
  `desktop_drag_element`, `desktop_type_into`, `desktop_key_combo`,
  `desktop_launch_app_cua`, `desktop_focus_app`) appends a compact
  accessibility snapshot to the same response, so one call acts *and* verifies.
- **`desktop_click_text`** — click visible text: OCR the screen, match `text`,
  click the match centre. For apps whose accessibility tree is useless (Electron
  canvases, games) where `desktop_find` finds nothing. Ambiguous matches are
  refused with the candidate list (pass `index`), and nothing is ever clicked
  when the text is absent. Input tool: `act` group only, dry-run aware.
- **`desktop_find_text`** — word-level OCR (`pytesseract.image_to_data`) with
  boxes, so an agent can click visible text: returns
  `{matches:[{text, conf, left, top, width, height, cx, cy}]}`.
- **`desktop_wait_for_change`** — blocks until the frame hash changes (or
  timeout), for page loads and dialogs instead of blind sleeps.
- **Screenshot change-gating** — `desktop_screenshot` with
  `skip_if_unchanged: true` (or `NEWEST_DC_SCREENSHOT_GATE=1`) answers
  `{unchanged: true}` instead of re-sending an identical frame inside the
  heartbeat window.
- **`desktop_zoom`** — crop a region and upscale it 1–6x (optional `ocr: true`)
  so small UI text is readable without sending a whole 4K screen.
- **Stale-target refusal** — pass `expect_label` and/or `expect_role` with
  `desktop_click_element` / `desktop_type_into` / `desktop_drag_element`: the
  live accessibility tree is checked first and a mismatch returns
  `Refused (stale_target): …` instead of clicking whatever now sits at that
  `element_index`. Re-run `desktop_find` for fresh handles.
- **Excluded processes** — `NEWEST_DC_EXCLUDE_PROCESSES="Slack,1Password"`
  hides those apps from `desktop_list_apps` and refuses CUA calls that target
  their pid (matched on name or bundle id).
- **`desktop_wait_for_text`** — poll OCR until the given text appears (or
  timeout): `{found, elapsed_ms, polls, matches}`. Use it instead of a fixed
  sleep after an action that opens a dialog or loads a page.
- **Runaway guard** — `NEWEST_DC_MAX_CALLS_PER_MINUTE=N` refuses calls past N in
  a rolling 60s window.
- **Killswitch** — while the file at `NEWEST_DC_KILLSWITCH_FILE` exists, every
  non-read-only tool is refused; `touch` it to stop an agent, `rm` it to resume.
- **`desktop_pointer_pulse`** — flash a highlight ring at (x, y) for a moment so
  a human watching can see where the agent is acting (the "agent pointer" from
  the newer computer-use servers). Borderless, topmost, self-destroying, draws
  nothing on `dry: true`, and lives in the `act` group because it paints on the
  screen. On macOS it needs Tk (`python3-tk` is bundled with the repo `.venv`
  here); on a headless host it returns `{shown: false, error}`.
- **`desktop_ax_snapshot` / `desktop_ax_diff`** — store a window's accessibility
  tree as a baseline, then diff against it: `{added, removed, added_count,
  removed_count, identical, count, previous_count}`. Indices shift between
  calls, so elements are matched by role+label (multiset, so two identical
  buttons count twice). Turns "did my click do anything?" into a fact.
- **Telemetry** — `NEWEST_DC_TELEMETRY=1` writes one JSON line per call
  (`{tool, ms, ok}`) to stderr; `registry.telemetry()` returns per-tool
  count/errors/avg/max.

## MCP over HTTP (optional)

stdio stays the default. For another process or machine:

```bash
NEWEST_DC_HTTP_TOKEN="$(python3 -c 'import secrets;print(secrets.token_urlsafe(36))')" \
  node src/server.js --http 8791 --http-only
# POST http://127.0.0.1:8791/mcp  with  Authorization: Bearer <token>
```

- `NEWEST_DC_HTTP_HOST` (default `127.0.0.1`), `NEWEST_DC_HTTP_PORT`.
- The token is mandatory, must be 32+ printable ASCII characters and is
  compared in constant time; a missing or wrong token gets `401` with
  `WWW-Authenticate: Bearer`. `GET /healthz` is the only unauthenticated route.
- JSON-RPC batches are accepted; notifications get `202 Accepted` with no body.

### Starting the CUA daemon

The CUA backend needs its driver running (binary alone is not enough):

```bash
cua-driver serve          # foreground; or `open -n -g -a CuaDriver --args serve`
cua-driver status         # "Cua Driver daemon is running" + socket path
cua-driver permissions grant   # one-time Accessibility + Screen Recording
```

With the daemon up, `desktop_find`, `desktop_ax_tree`, `desktop_som_capture`
and `return_state` snapshots work and the live CUA tests stop skipping.

## Diagnostics

```bash
npm run status
npm run check
npm run check -- --json
npm run check -- --no-tests
npm run inspect
npm run inspect:list
```

The diagnostic MCP tools are:

```text
backend_status
permissions_check
codex_mcp_config
```

`backend_status` reports desktop, CUA, Android, and Codex availability along with relevant platform capability details.

## Safety

This server exposes powerful capabilities: input control, process termination, shell execution, file writes, and Android device access.

Do not expose it to untrusted remote clients or agents.

A few protections are built in:

- `desktop_kill_app` blocks PID 1, reserved/system PID ranges and named system
  processes (`launchd`, `WindowServer`, `loginwindow`, `kernel_task`, `Dock`,
  `Finder`, …); `desktop_kill_process` applies the same floor.
- Server-side tool policy (works even with a bare `hermes mcp add`):
  `NEWEST_DC_TOOL_POLICY=readonly` refuses input + dangerous tools,
  `NEWEST_DC_TOOL_POLICY=no-dangerous` refuses `desktop_terminal`,
  `desktop_run_script`, `desktop_file_write`, `desktop_kill_process`,
  `desktop_file_write`, `desktop_kill_process`; `NEWEST_DC_ALLOWED_TOOLS` is a
  comma-separated allowlist.
  Dangerous calls also emit an `[audit]` JSON line on stderr.
- Arguments are validated against each tool's JSON Schema before dispatch, and
  Android `adb shell` values are quoted so the device shell cannot re-parse
  them (textarea/package/key inputs are pattern-checked, coordinates must be
  integers).
- CUA screenshot prompt guarding is an **advisory** heuristic scan over text you
  pass in (`text=`); it does not OCR pixels and is not a security boundary.
- `desktop_file_read` / `desktop_file_write` refuse key material by default
  (`~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.kube`, `~/.password-store`,
  `~/.hermes/secrets`, `~/Library/Keychains`, `/etc/shadow`, `/etc/sudoers` —
  override with `NEWEST_DC_DENIED_PATHS`) and can be confined to directories
  with `NEWEST_DC_FILE_ROOTS=/path/a:/path/b`.
- **Dry-run mode**: `NEWEST_DC_DRY_RUN=1` (or per-call `dry_run: true`) plans
  input and dangerous calls and returns `{dry_run: true, would_call, args}`
  without touching the mouse, keyboard, files or shell.
- CUA screenshot history can be explicitly evicted to reduce unnecessary image/context retention.
- Tool calls return MCP error results instead of intentionally crashing the server on ordinary handler failures.

These protections do **not** turn arbitrary shell or desktop control into a sandbox. The security boundary is still the OS account running the MCP server.

## Codex Computer Use boundary

Codex Computer Use is proprietary. This project does not decompile, patch, re-sign, copy, or bypass the Codex application bundle.

The Codex backend detects supported integration points and can generate compatible MCP configuration. Normal desktop functionality remains available independently through the local desktop backend.

## Performance: one warm Python helper

Every desktop action used to cost a fresh `python3` process: interpreter start,
`import pyautogui`, `import PIL`, `import pytesseract`, one action, exit. The
backend now keeps a single helper alive in `--serve` mode
(`scripts/pyautogui_action.py --serve`): one JSON request per stdin line, one
JSON reply per line, requests serialised so replies cannot interleave.

Measured on this Mac (10 alternating `screen_size` / `cursor_position` calls,
warm-up excluded):

| Mode | Per call |
| --- | --- |
| one process per call (before) | 241 ms |
| warm worker (now) | 2 ms |

The worker is deliberately conservative: a start-up failure (`EWORKER_START`)
falls back to one-shot, while a mid-action timeout or crash rejects loudly and
kills the worker — an action that may already have happened is never retried.
Idle shutdown defaults to 120 s. Env: `NEWEST_DC_WORKER=0` or
`NEWEST_DC_NO_WORKER=1` disables it, `NEWEST_DC_WORKER_IDLE_MS` sets the idle
timeout. `node --test` runs on the one-shot path (a live child would hold the
runner open).

## Native OCR: Apple Vision first, tesseract second

On macOS the OCR path now runs Apple's Vision framework through a small Swift
helper (`scripts/ocr_vision.swift`, compiled once into
`~/.cache/newest-desktop-control/ocr_vision`). Measured on a 5120x2880 Retina
screen:

| | tesseract | Vision |
| --- | --- | --- |
| `desktop_find_text` round trip | 2900 ms | **640 ms** (390 ms after the JPEG capture change) |
| OCR only | 3730 ms | **~290 ms** |
| words found | 477 | 391 |
| AX labels located | 25/30 | 24/30 |
| mean confidence | 81 | **99** |

Vision's accurate recognizer is pathological at full Retina size (25 s for
5120x2880), so the helper downscales to 2560 wide first — which is both ~90x
faster and finds *more* words than at full size. Word boxes are converted to
screen points with `CGDisplayBounds`, so they stay correct even when the helper
is spawned by a background process with no window-server session.

Fallbacks: non-macOS host, `NEWEST_DC_OCR=tesseract`, missing `swiftc`, or any
capture/OCR failure → the tesseract path runs as before.

### Input that lands where you meant it

- **Hotkey names are aliased.** `cmd`, `command`, `meta`, `win` → `command`;
  `alt`/`opt` → `option`; `ctrl` → `ctrl`; `esc`/`escape` → `esc`;
  `return` → `enter`. Unknown names are rejected with the list of valid ones —
  pyautogui silently dropped `cmd`, so `["cmd","a"]` used to type the letter `a`
  into the focused app instead of selecting text.
- **Helper failures surface.** A python helper that returns `{error: …}` now
  raises in the tool call instead of being reported as "Pressed …".
- **`desktop_focus_app` is verified, not assumed.** It checks the frontmost
  window (cua-driver's `focused_pid` is reported even for an app that has no
  window to raise), falls back to AppleScript `activate` on macOS, and answers
  `{activated, via, frontmost}` or an explicit warning. Without this, typing
  aimed at TextEdit landed in the Hermes composer.
- **`desktop_ax_snapshot` / `desktop_ax_diff` / `desktop_find` default to the
  frontmost app's window** when no `pid` is passed.
- **`desktop_click_text` picks the match in the frontmost window.** OCR reads the
  whole display, so "Save" also matches text behind the dialog. With several
  matches and no `index`, it reads the frontmost window's frame (Quartz,
  `front_window_bounds`, ~50 ms), clicks the match inside it, and reports
  `resolved: "frontmost-window"` plus the ignored alternatives. Two matches
  inside the frame still refuse and list candidates, tagging the ones in the
  frontmost window. One match costs nothing extra.
- **`desktop_decide` hints when the question is about specific text.** It reads
  layout and state, not fine print: asked "does this show a document containing
  `e2e-verified-90210`" it answered "no" (0.136) with the text on screen. Those
  questions now come back with a `hint` naming `desktop_find_text`.
- **Small text can be missed on a full-screen capture** (0 hits for "Search" in a
  small window at any max-width; 1 hit, conf 100, as a `region` crop). So a query
  that finds nothing is retried as a 3x2 grid of region crops at native
  resolution (`tiled: true`); a first-pass hit and a `region` query never pay for
  it.
- **The plugin's Settings form configures the server.** OCR engine/binary, Python
  path, decision and embedding model URL/names, tool policy, allow-list, dry run,
  screenshot gate, telemetry, recipe file, rate limit, denied paths and file
  roots live in `hermes-plugin/desktop-control/plugin.yaml`'s `config_schema` and
  reach the Node server as `NEWEST_DC_*` env vars.

End-to-end check on this Mac (v1.23.0): TextEdit opened `/tmp/e2e_note.txt`,
focus verified via `applescript` then `cua-driver`, `cmd+a` + type put
`e2e-verified-90210` on screen (OCR, 1 poll), `cmd+s` wrote it to disk (read back
and matched), `desktop_find_text` → `desktop_click_text` clicked the text at
(376, 162), `desktop_zoom` cropped it, the save sheet was dismissed with Enter.

### `wait_for_text` interval is a period, not an extra wait

Polling used to sleep the full `interval_ms` *after* each OCR (a 390 ms OCR plus a
500 ms interval gave an 890 ms period). The interval is now the target period —
only the time left after the poll is spent sleeping, floored at 25 ms so a poll
slower than the interval cannot spin the CPU. Measured: 3 polls in 1251 ms with
`interval_ms: 400` (~417 ms per period).

### OCR results are cached per frame hash

The captured JPEG is hashed, and the word list is kept under that hash: finding
"Save" and then "Cancel" on the same screen OCRs once. A repeat `desktop_find_text`
on an unchanged screen drops to **~110 ms** (capture + hash, no OCR); a different
frame is OCR'd again as usual. `clearOcrCache()` resets the 8-entry LRU.

### The accessibility tree is NOT the fast path (measured)

It is tempting to check the accessibility tree before OCR, but a full snapshot of
one app takes **0.9-2.1 s** for ~320 elements via `cua-driver` — 3-5x slower than
Vision OCR of the whole screen (390 ms). `desktop_find_text` therefore stays
OCR-first; the AX tools remain for structure (labels, roles, enabled state), not
for speed.

### Capture is the other half of the latency

`screencapture -t png` spends 419 ms encoding a 14.7 MB PNG of a 5K screen;
`-t jpg` writes 2 MB in **130 ms** and Vision decodes it in 257 ms instead of
509 ms. So the whole OCR path now captures JPEG. `desktop_screenshot` defaults to
`format: "jpg"` (140 ms / 2 MB, versus 739 ms / 14.7 MB for PNG — pass
`format: "png"` for lossless pixels), a region screenshot is **68 ms**, and the
Python helper's `grab()` uses `screencapture -R` for regions instead of grabbing
and cropping the whole display (`desktop_zoom` 891 ms → 327 ms). `desktop_find_text`
reports which engine answered (`engine: "vision" | "tesseract"`). Override the
binary location with `NEWEST_DC_OCR_BIN`.

## OCR coordinates are screen points

`pyautogui` screenshots are **device pixels** (5120x2880 on a Retina Mac) while
mouse coordinates are **points** (2560x1440). Tesseract boxes are therefore
divided by the screenshot's pixels-per-point ratio before they are returned, so
`desktop_find_text` / `desktop_click_text` coordinates land on the word you see.
Measured against the Hermes window's accessibility tree: 17 of 29 labelled
elements had an OCR word inside their frame after the fix, 0 of 29 before it
(every coordinate was at 2x).

OCR resolution is tunable with `scale`: `1` (default) is full device pixels —
most accurate, about 4.6 s for a full screen here; `0.5` is about 3x faster
(1.45 s) with slightly fewer small words, and is what `desktop_wait_for_text`
polls with.

## Fast verdicts from the local decision model

`desktop_decide` asks Liquid's `d1-omni-2b` on LM Studio's System One endpoint
(`/v1/systemone`) a typed question — yes/no (`noul`) or multiple choice — and
returns the calibrated probability. It is the same decider pattern Freefall uses,
and it is not an LLM turn: the model answers in one shot.

| call | latency |
| --- | --- |
| yes/no, text only | **25-53 ms** |
| multiple choice, text only | **25 ms** |
| yes/no with a 1280 px screenshot | **~300 ms** (JPEG capture + resize + model ~90 ms) |

```jsonc
// desktop_decide { question: "Did the save complete?", state: "dialog says Saved successfully" }
{ "verdict": "yes", "probability": 0.936, "latency_ms": 53, "model": "d1-omni-2b" }

// desktop_decide { question: "What should the agent do next?", choices: ["close the dialog","click Save again","wait"] }
{ "verdict": "close the dialog", "probability": 0.799, "probabilities": { … } }
```

**Model choice (`model: "auto"` by default).** `auto` asks `/api/v0/models`
which decision-capable models are ALREADY loaded and uses the smallest one — a
cold load costs ~8 s, which defeats the point. `d1-omni-2b` (2.2 GB, vision)
answers yes/no and multiple choice with probabilities; `nvidia-nemotron-3.5-decision-8b-mlx@4bit`
(4.8 GB, chat-style, no vision) is there for harder reasoning and is picked when
it is the loaded model — or name it explicitly. A screenshot requested from a
chat-only model falls back to `d1-omni-2b` and reports `fallback_from`.

Measured on this Mac (both models loaded):

| model | yes/no | multiple choice | with screenshot |
| --- | --- | --- | --- |
| `d1-omni-2b` (auto default) | 53 ms | 36 ms (with probability) | 565 ms |
| `d1-omni-2b`, cached answer | **2 ms** | — | — |
| `nvidia-nemotron-3.5-decision-8b-mlx@4bit` | 122 ms | 128 ms | not supported (falls back) |
| any model, cold load | ~8000 ms | — | — |

Identical questions about identical context are cached (model + question +
state + screenshot bytes, 64 entries, `no_cache: true` bypasses), so a repeated
"is it done yet?" probe costs nothing.

Use it to verify an action landed, pick the next step, or classify what the
screen shows — cheap enough to call between steps. `screenshot: true` (or
`region`) lets the model look at the screen; `min_confidence` flags low-confidence
answers as `uncertain`. If LM Studio is not running the tool fails with a
readable error (`decision model unreachable at http://localhost:1234/v1/systemone`)
and nothing else changes. Env: `NEWEST_DC_LMSTUDIO_URL`,
`NEWEST_DC_DECIDE_MODEL` (default `d1-omni-2b`), `NEWEST_DC_LMSTUDIO_KEY`.

## It learns: recipes that heal themselves

A task that worked once should be cheaper and more reliable the next time.
`desktop_recipe_record` stores the steps of a successful run; `desktop_recipe_run`
replays them, but **never trusts the old coordinates** — each click or move is
anchored to the visible text that was under it, and the anchor is re-resolved
against the live screen before acting.

- **Recording** (`desktop_recipe_record`): pass `steps=[{tool, args}]` from the run.
  For a `desktop_mouse_click` / `desktop_mouse_move`, the word under the click
  point is captured from OCR as the anchor automatically; text steps
  (`desktop_click_text`) anchor on their own text. `success: false` records a
  failure — a failed run is never stored as a plan.
- **Replay** (`desktop_recipe_run`): anchors heal moved buttons. A step whose
  anchor is gone falls back to its recorded coordinates **with a warning**, or
  fails if it had none. `dry_run: true` returns the healed plan without acting.
  Every step still passes the normal policy / dry-run / confirm / rate gates.
- **Scoring** (`desktop_recipe_list`): records are ranked by track record —
  success rate, how often it has worked, recency. Recipes that keep working rise;
  recipes that start failing sink away from the top of the list.
- **Recording is automatic in a batch**: `desktop_run_steps({steps, recipe: "name"})`
  saves the run when the batch succeeds (`recipe.stored/created/anchored/score`
  come back in the reply); a failing batch stores nothing and only counts a
  failure against an existing recipe of that name.
- `desktop_recipe_forget` deletes one. Storage is a single JSON file at
  `~/.cache/newest-desktop-control/recipes.json` (`NEWEST_DC_RECIPE_FILE`
  overrides), written atomically.

Live: a `hover-search` recipe anchored to "Search" recorded with `anchored: 1`,
replayed dry (healed coordinate), then replayed for real — score climbing
2.25 → 3.13 → 3.75 as the successes accumulate.

### Topical goal scoring (embeddings) — and its honest limit

`desktop_goal_score({goal, candidates?})` embeds the goal and candidate texts (or
the current screen's OCR text) with `text-embedding-nomic-embed-text-v1.5` on LM
Studio and ranks by cosine similarity — the cheap half of the JEPA idea, ~10-50 ms.
Live: goal "a code editor showing a markdown skill file" → `Skill viewer with
SKILL.md 0.648` > `Error: file not found 0.491` > `Buddy list 0.403`; goal "the
moon is visible" against screen candidates → **0.400, `unrelated: true`**.

**It is topical, not semantic.** Measured: with the goal "the file was saved and
the save dialog is closed", the model scored `"Error: could not save the file"`
**0.749** above `"Saved successfully"` **0.684**. An error message is about saving,
so it is *closer* to a saving goal. So: use it to catch a totally wrong screen and
to rank candidates, **never as a success verdict** — that is `desktop_decide`
(d1 yes/no, 25-53 ms) or `desktop_goal_run`.

### Act → verify → replan

`desktop_goal_run({name, goal, attempts})` is the closed loop: it runs the recipe
(anchors healed), then asks the local decision model a yes/no question about a
fresh screenshot to confirm the goal actually happened, and re-runs the recipe if
not. Every unverified attempt is counted as a failure for that recipe, so a
recipe that only sometimes works drops down the list instead of being trusted.

Live: `desktop_goal_run(name="hover-search-goal", goal="a macOS window with a
Search field is on screen")` → `ok: true, used_attempts: 1, verdict: yes, 0.757`
in 916 ms; an impossible goal ("is the moon visible?") → `ok: false` after two
attempts at 0.265, two failures recorded, recipe score 2.82.

## Development

Run everything before committing:

```bash
npm test
npm run status
npm run check
```

Useful developer commands:

```bash
npm run inspect
npm run inspect:list
node scripts/inspect.js desktop_get_screen_size '{}'
node scripts/inspect.js --server
```

The main implementation files are:

```text
src/server.js                MCP JSON-RPC server
src/tools.js                 tool schemas, aliases, routing
src/backends/desktop.js      desktop + native window management
src/backends/android.js      ADB backend
src/backends/codex.js        Codex detection/config
src/backends/cua.js          CUA backend
scripts/pyautogui_action.py   PyAutoGUI helper
scripts/cua_action.py         cua-driver helper
scripts/setup-config.js       MCP config generator
scripts/install.sh            installer
scripts/check.sh              health checker
scripts/inspect.js            interactive tool inspector
```

For agent-facing integration guidance, see [`docs/AGENTS.md`](docs/AGENTS.md).

## Testing and CI

CI runs the Node suite on `ubuntu-latest`, `macos-latest` and `windows-latest`,
so the Darwin-only (screencapture, AppleScript window queries, python
resolution) and Windows-only (PowerShell `Start-Process` launching, path and
process handling) code paths are exercised without a desktop session.

`main` is checked by GitHub Actions on every push and pull request.

CI currently covers the Node test suite, Python helper compilation, dependency health, MCP initialization, tool registration, alias routing, Android command construction/parsing, CUA routing and safety behavior, configuration generation, CLI behavior, and regression checks for machine-specific path leakage.

Some live GUI/CUA checks are intentionally skipped in the headless Linux runner because they require a real graphical desktop or an installed `cua-driver`. Run `npm run check` on the target machine to validate those host-specific capabilities.

## License / project status

This is an actively developed agent-control project. Treat OS desktop automation as inherently environment-dependent: operating-system updates, desktop environments, permissions, and security boundaries can change what a host allows.

Bug reports and targeted platform fixes are welcome.
