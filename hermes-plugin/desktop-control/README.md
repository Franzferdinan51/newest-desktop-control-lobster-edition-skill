# desktop-control Hermes plugin

Hermes-first wrapper around the **Newest Desktop Control** Node MCP server
in this repo (`src/server.js`). The plugin adds no backend logic: every tool
call spawns `<node> <repo>/src/server.js`, does the JSON-RPC `initialize`
handshake over stdio, sends one `tools/call`, and shuts the process down
(one ephemeral server per call — no daemon to leak or go stale).

The upstream repo at the root of `desktop-control-lobster-edition-skill/`
owns `src/`, `test/`, and `scripts/`. This `hermes-plugin/` directory is the
only Hermes-facing surface; nothing here is registered in Hermes until the
plugin is installed/enabled through Hermes itself.

## Install / enable (after review)

Copy or install this directory as a Hermes plugin named `desktop-control`,
then enable it and set the config keys below in Hermes plugin settings.
No Python dependencies are required (stdlib only), and no global packages
need installing for the plugin itself — the upstream server needs Node ≥18
(plus whatever its own backends need: Python/pyautogui for the desktop
backend, `cua-driver` for CUA tools, `adb` for Android; see the repo
README). If a runtime dependency is missing, ask ops via Agent Inbox
rather than installing globals from the plugin.

Validate before installing:

```
hermes plugins validate hermes-plugin/desktop-control
hermes plugins doctor hermes-plugin/desktop-control
```

## Config keys

| Key | Type | Default | Notes |
|---|---|---|---|
| `desktop_control_repo` | str | `/Users/duckets/desktop-control-lobster-edition-skill` | Repo folder holding `src/server.js`. Env: `DESKTOP_CONTROL_REPO` |
| `node_path` | str | `node` | Node binary (PATH name or absolute path). Env: `DESKTOP_CONTROL_NODE` |
| `server_path` | str | `""` (auto) | Override for `src/server.js`. Env: `DESKTOP_CONTROL_SERVER` |
| `enabled_tool_groups` | str | `readonly,cua_read,android_read` | Comma-separated groups (below). Env: `DESKTOP_CONTROL_TOOL_GROUPS` |
| `allow_input_tools` | bool | `false` | Master switch for the `act` group — group alone is not enough |
| `allow_dangerous_tools` | bool | `false` | Master switch for the `dangerous` group — group alone is not enough |
| `request_timeout_s` | int | `60` | Per-call wait for the Node server |

Dry-run / safe-first usage: leave the defaults. You get reads only
(screenshots summarised by size, OCR, window/app lists, AX trees, Android
device reads, `backend_status`, `permissions_check`) and every input or
execution tool returns `{ok: false, error: "disabled: …"}` without calling
the server.

## Tool groups

- **`readonly`** (on by default) — `desktop_screenshot`,
  `desktop_get_screen_size`, `desktop_get_monitors`,
  `desktop_cursor_position`, `desktop_get_active_window`,
  `desktop_get_all_windows`, `desktop_window_list`,
  `desktop_get_window_info`, `desktop_ocr`, `desktop_clipboard_read`,
  `desktop_get_pixel_color`, `desktop_list_processes`,
  `desktop_screenshot_window`, `desktop_find_image`, `desktop_wait`,
  `desktop_file_read`, `backend_status`, `permissions_check`.
- **`cua_read`** (on by default) — `desktop_ax_tree`, `desktop_list_apps`,
  `desktop_som_capture`, `desktop_screenshot_prompt_guard`,
  `desktop_evict_screenshots`.
- **`android_read`** (on by default) — `android_devices`,
  `android_screenshot`, `android_screen_size`, `android_current_activity`,
  `android_ui_dump`, `android_logcat`.
- **`act`** (off; needs `allow_input_tools=true` **and** the group) —
  mouse/keyboard/scroll/drag/clicks, clipboard write, app launch, window
  activate/minimize/maximize/close/move/resize, CUA click/drag/type/key
  combo/focus/kill-app, Android tap/swipe/text/key/launch.
- **`dangerous`** (off; needs `allow_dangerous_tools=true` **and** the
  group) — `desktop_terminal`, `desktop_run_script`,
  `desktop_file_write`, `desktop_kill_process`.

All 70 tools are registered so Hermes shows the full surface, but gated
tools refuse at call time. Screenshot image data is summarised
(`mimeType` + base64 length) rather than inlined, to avoid flooding the
conversation; use `desktop_ocr` or a CUA SOM capture for screen text.

## Files

- `plugin.yaml` — manifest v2 (kind, provides_tools, config_schema, tags).
- `__init__.py` — `register(ctx)`; reads config via `ctx.get_config`.
- `tools.py` — tool specs, groups, gating, handlers.
- `mcp_client.py` — stdio JSON-RPC client for the upstream Node server.

No secrets are stored in this package; config values are paths/flags only.
