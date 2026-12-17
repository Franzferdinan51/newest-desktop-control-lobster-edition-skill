"""Hermes tools for desktop-control: a gated subset of the upstream MCP tools.

Handlers take ``(args, **kwargs)`` and return a JSON string; they never
raise into the agent loop. Every call is forwarded over stdio to the
repo's real Node MCP server (see mcp_client.py) — no backend logic here.

Tool groups (config ``enabled_tool_groups``, comma-separated):

- ``readonly``      desktop reads (screenshot, windows, OCR, clipboard read…)
- ``cua_read``      CUA accessibility reads (AX tree, app list, SOM capture…)
- ``android_read``  Android reads (devices, screenshot, UI dump…)
- ``act``           input/mutation: mouse, keyboard, clipboard write, launch,
                    window moves, CUA clicks/typing, Android tap/swipe…
                    Requires ``allow_input_tools=true`` as well. Default OFF.
- ``dangerous``     shell/file/process execution: terminal, run_script,
                    file_write, kill_process. Requires
                    ``allow_dangerous_tools=true`` as well. Default OFF.

`desktop_screenshot_prompt_guard` and `desktop_evict_screenshots` are pure
reads/utilities and sit in ``cua_read``. `desktop_kill_app` sits in ``act``
(the upstream backend hard-blocks protected pids regardless).
"""

from __future__ import annotations

import json
import os

from . import mcp_client

TOOLSET = "desktop_control"

GROUP_READONLY = "readonly"
GROUP_CUA_READ = "cua_read"
GROUP_ANDROID_READ = "android_read"
GROUP_ACT = "act"
GROUP_DANGEROUS = "dangerous"
DEFAULT_GROUPS = (GROUP_READONLY, GROUP_CUA_READ, GROUP_ANDROID_READ)

# name -> (group, description, properties, required)
_SPECS: dict[str, tuple[str, str, dict, list]] = {
    # --- readonly: desktop reads --------------------------------------
    "desktop_screenshot": (GROUP_READONLY, "Capture a desktop screenshot (image summarised; use desktop_ocr for text). Optional region [x,y,w,h].",
                           {"region": {"type": "array", "items": {"type": "integer"}}}, []),
    "desktop_get_screen_size": (GROUP_READONLY, "Get desktop screen size.", {}, []),
    "desktop_get_monitors": (GROUP_READONLY, "List all connected monitors/screens.", {}, []),
    "desktop_cursor_position": (GROUP_READONLY, "Get the desktop cursor position.", {}, []),
    "desktop_get_active_window": (GROUP_READONLY, "Get information about the currently active/focused window.", {}, []),
    "desktop_get_all_windows": (GROUP_READONLY, "List all visible windows with basic info.", {}, []),
    "desktop_window_list": (GROUP_READONLY, "List desktop windows or apps.", {}, []),
    "desktop_get_window_info": (GROUP_READONLY, "Return position, size, and state info for the window matching title.",
                                {"title": {"type": "string"}}, ["title"]),
    "desktop_ocr": (GROUP_READONLY, "Extract text from screen using OCR (optional region).",
                    {"region": {"type": "array", "items": {"type": "integer"}},
                     "language": {"type": "string", "default": "eng"}}, []),
    "desktop_clipboard_read": (GROUP_READONLY, "Read desktop clipboard text.", {}, []),
    "desktop_get_pixel_color": (GROUP_READONLY, "Get a desktop pixel color.",
                                {"x": {"type": "integer"}, "y": {"type": "integer"}}, ["x", "y"]),
    "desktop_list_processes": (GROUP_READONLY, "List running processes (limited).", {}, []),
    "desktop_screenshot_window": (GROUP_READONLY, "Capture a screenshot of a specific window by title.",
                                  {"title": {"type": "string"}}, ["title"]),
    "desktop_find_image": (GROUP_READONLY, "Find an image on screen (template matching). Returns location if found.",
                           {"image_path": {"type": "string"}, "confidence": {"type": "number", "default": 0.9}}, ["image_path"]),
    "desktop_wait": (GROUP_READONLY, "Wait for a number of seconds (useful for timing UI changes).",
                     {"seconds": {"type": "number", "default": 1}}, []),
    "desktop_file_read": (GROUP_READONLY, "Read text from a local file.",
                          {"path": {"type": "string"}, "limit": {"type": "integer", "default": 10000}}, ["path"]),
    "backend_status": (GROUP_READONLY, "Report desktop, CUA, Android, and Codex backend availability.", {}, []),
    "permissions_check": (GROUP_READONLY, "Report local permissions and dependency hints (macOS screen recording/accessibility, ADB).", {}, []),
    # --- cua_read: background-mode accessibility reads -------------------
    "desktop_ax_tree": (GROUP_CUA_READ, "Structured accessibility tree of running apps (optionally one window via pid/window_id). No cursor moves.",
                        {"pid": {"type": "integer"}, "window_id": {"type": "integer"},
                         "max_elements": {"type": "integer", "default": 500},
                         "max_depth": {"type": "integer", "default": 12}}, []),
    "desktop_zoom": (GROUP_READONLY, "Crop and upscale (1-6x) a screen region so small UI text is readable; optional OCR text.",
                     {"region": {"type": "array", "items": {"type": "integer"}},
                      "scale": {"type": "number", "default": 2},
                      "ocr": {"type": "boolean", "default": False}}, ["region"]),
    "desktop_wait_for_text": (GROUP_READONLY, "Block until the given text appears on screen (OCR poll) or time out.",
                              {"text": {"type": "string"},
                               "region": {"type": "array", "items": {"type": "integer"}},
                               "timeout": {"type": "number", "default": 10},
                               "interval_ms": {"type": "integer", "default": 500},
                               "min_conf": {"type": "number", "default": 40},
                               "limit": {"type": "integer", "default": 5}}, ["text"]),
    "desktop_wait_for_change": (GROUP_READONLY, "Block until the screen changes (or timeout) by comparing frame hashes.",
                                {"region": {"type": "array", "items": {"type": "integer"}},
                                 "timeout": {"type": "number", "default": 10},
                                 "interval_ms": {"type": "integer", "default": 250}}, []),
    "desktop_find_text": (GROUP_READONLY, "Word-level OCR search: find visible text and get click coordinates (cx, cy).",
                          {"text": {"type": "string"},
                           "region": {"type": "array", "items": {"type": "integer"}},
                           "min_conf": {"type": "number", "default": 40},
                           "limit": {"type": "integer", "default": 30}}, []),
    "desktop_run_steps": (GROUP_READONLY, "Run several tool calls in one round-trip; every step is gated by this plugin's own tool groups.",
                          {"steps": {"type": "array", "items": {"type": "object"}},
                           "continue_on_error": {"type": "boolean", "default": False}}, ["steps"]),
    "desktop_list_apps": (GROUP_CUA_READ, "List macOS apps (running and installed) with state flags.", {}, []),
    "desktop_recipe_record": (GROUP_READONLY, "Save a successful run as a reusable, self-healing recipe.",
                              {"name": {"type": "string"}, "goal": {"type": "string"},
                               "steps": {"type": "array", "items": {"type": "object"}},
                               "success": {"type": "boolean", "default": True}, "notes": {"type": "string"},
                               "tags": {"type": "array", "items": {"type": "string"}},
                               "duration_ms": {"type": "integer"}}, ["name", "steps"]),
    "desktop_recipe_list": (GROUP_READONLY, "List learned recipes ranked by track record.",
                            {"query": {"type": "string"}, "limit": {"type": "integer", "default": 20}}, []),
    "desktop_recipe_forget": (GROUP_READONLY, "Delete a learned recipe.", {"name": {"type": "string"}}, ["name"]),
    "desktop_goal_score": (GROUP_READONLY, "Rank screen text or candidates by topical similarity to a goal (embeddings).",
                           {"goal": {"type": "string"},
                            "candidates": {"type": "array", "items": {"type": "string"}},
                            "region": {"type": "array", "items": {"type": "integer"}},
                            "limit": {"type": "integer", "default": 400}}, ["goal"]),
    "desktop_goal_run": (GROUP_ACT, "Run a recipe, verify the goal with the decision model, retry if unverified.",
                         {"name": {"type": "string"}, "goal": {"type": "string"},
                          "verify_question": {"type": "string"}, "attempts": {"type": "integer", "default": 2},
                          "min_confidence": {"type": "number", "default": 0.6},
                          "screenshot": {"type": "boolean", "default": True},
                          "max_steps": {"type": "integer"}, "min_conf": {"type": "number"}}, ["name", "goal"]),
    "desktop_recipe_run": (GROUP_ACT, "Replay a learned recipe with anchor healing.",
                           {"name": {"type": "string"}, "dry_run": {"type": "boolean", "default": False},
                            "heal": {"type": "boolean", "default": True},
                            "continue_on_error": {"type": "boolean", "default": False},
                            "min_conf": {"type": "number", "default": 60}}, ["name"]),
    "desktop_decide": (GROUP_READONLY, "Ask the local d1 decision model a yes/no or choice question about the screen.",
                        {"question": {"type": "string"},
                         "choices": {"type": "array", "items": {"type": "string"}},
                         "state": {"type": "string"},
                         "screenshot": {"type": "boolean"}, "region": {"type": "array", "items": {"type": "integer"}},
                         "max_width": {"type": "integer", "default": 1280},
                         "min_confidence": {"type": "number"}, "model": {"type": "string"},
                         "base_url": {"type": "string"}, "timeout": {"type": "integer"}}, ["question"]),
    "desktop_ax_snapshot": (GROUP_CUA_READ, "Store the window accessibility tree as a diff baseline.",
                            {"pid": {"type": "integer"}, "window_id": {"type": "integer"},
                             "max_elements": {"type": "integer", "default": 400}}, []),
    "desktop_ax_diff": (GROUP_CUA_READ, "Report what appeared/disappeared in the accessibility tree since the last snapshot.",
                        {"pid": {"type": "integer"}, "window_id": {"type": "integer"},
                         "max_elements": {"type": "integer", "default": 400},
                         "limit": {"type": "integer", "default": 20}}, []),
    "desktop_find": (GROUP_CUA_READ, "Search one window's accessibility tree for an element by text/role and return element_index handles (one call instead of a full ax_tree). No cursor moves.",
                     {"pid": {"type": "integer"}, "window_id": {"type": "integer"},
                      "text": {"type": "string"}, "role": {"type": "string"},
                      "limit": {"type": "integer", "default": 20},
                      "max_elements": {"type": "integer", "default": 400}}, []),
    "desktop_som_capture": (GROUP_CUA_READ, "Window screenshot with SOM-labelled AX tree; elements carry element_index handles for desktop_click_element.",
                            {"pid": {"type": "integer"}, "window_id": {"type": "integer"},
                             "max_elements": {"type": "integer", "default": 800},
                             "max_depth": {"type": "integer", "default": 15}}, []),
    "desktop_screenshot_prompt_guard": (GROUP_CUA_READ, "ADVISORY heuristic scan for common prompt-injection phrasing in text you pass (text=). It does not OCR pixels and is not a security boundary: results carry advisory:true.",
                                        {"text": {"type": "string"}}, []),
    "desktop_evict_screenshots": (GROUP_CUA_READ, "Keep most recent N screenshots from a history list; summarise the rest.",
                                  {"history": {"type": "array"}, "keep_last_n": {"type": "integer", "default": 5}}, []),
    # --- android_read ------------------------------------------------------
    "android_devices": (GROUP_ANDROID_READ, "List connected Android devices.", {}, []),
    "android_screenshot": (GROUP_ANDROID_READ, "Capture an Android screenshot (image summarised).", {"device": {"type": "string"}}, []),
    "android_screen_size": (GROUP_ANDROID_READ, "Get Android physical screen size.", {"device": {"type": "string"}}, []),
    "android_current_activity": (GROUP_ANDROID_READ, "Get Android focused package and activity.", {"device": {"type": "string"}}, []),
    "android_ui_dump": (GROUP_ANDROID_READ, "Dump Android UI XML.", {"device": {"type": "string"}}, []),
    "android_find_text": (GROUP_ANDROID_READ, "Find Android UI nodes by visible text and get tap coordinates.",
                          {"device": {"type": "string"}, "text": {"type": "string"},
                           "limit": {"type": "integer", "default": 10}}, ["text"]),
    "android_logcat": (GROUP_ANDROID_READ, "Capture Android logcat.", {"device": {"type": "string"}, "lines": {"type": "integer", "default": 200}}, []),
    # --- act: input / mutation (default OFF, needs allow_input_tools) -----
    "desktop_pointer_pulse": (GROUP_ACT, "Flash a highlight ring at (x, y) so a human can see where the agent is acting.",
                              {"x": {"type": "integer"}, "y": {"type": "integer"},
                               "radius": {"type": "integer", "default": 36},
                               "duration_ms": {"type": "integer", "default": 700},
                               "color": {"type": "string"}, "dry": {"type": "boolean", "default": False}},
                              ["x", "y"]),
    "desktop_click_text": (GROUP_ACT, "Click visible text by OCR (for apps whose accessibility tree is useless).",
                           {"text": {"type": "string"}, "index": {"type": "integer"},
                            "min_conf": {"type": "number", "default": 40},
                            "region": {"type": "array", "items": {"type": "integer"}},
                            "clicks": {"type": "integer", "default": 1},
                            "button": {"type": "string", "default": "left"},
                            "limit": {"type": "integer", "default": 10}}, ["text"]),
    "desktop_mouse_move": (GROUP_ACT, "Move the desktop mouse cursor.", {"x": {"type": "integer"}, "y": {"type": "integer"}, "duration": {"type": "number", "default": 0}}, ["x", "y"]),
    "desktop_mouse_click": (GROUP_ACT, "Click on the desktop.", {"x": {"type": "integer"}, "y": {"type": "integer"}, "button": {"type": "string", "default": "left"}, "clicks": {"type": "integer", "default": 1}}, ["x", "y"]),
    "desktop_mouse_double_click": (GROUP_ACT, "Double-click on the desktop.", {"x": {"type": "integer"}, "y": {"type": "integer"}, "button": {"type": "string", "default": "left"}}, ["x", "y"]),
    "desktop_mouse_right_click": (GROUP_ACT, "Right-click on the desktop (optionally at x, y).", {"x": {"type": "integer"}, "y": {"type": "integer"}}, []),
    "desktop_mouse_middle_click": (GROUP_ACT, "Middle-click on the desktop (optionally at x, y).", {"x": {"type": "integer"}, "y": {"type": "integer"}}, []),
    "desktop_mouse_hover": (GROUP_ACT, "Move mouse to (x,y) and hold; triggers hover UI.", {"x": {"type": "integer"}, "y": {"type": "integer"}, "duration": {"type": "number", "default": 0}}, ["x", "y"]),
    "desktop_mouse_scroll": (GROUP_ACT, "Scroll on the desktop.", {"amount": {"type": "integer", "default": -3}}, []),
    "desktop_scroll_direction": (GROUP_ACT, "Scroll in a direction (up/down/left/right).", {"direction": {"type": "string", "default": "down"}, "amount": {"type": "integer", "default": 3}}, []),
    "desktop_mouse_drag": (GROUP_ACT, "Drag mouse to target (or from x,y).", {"x": {"type": "integer"}, "y": {"type": "integer"}, "duration": {"type": "number", "default": 0.5}, "button": {"type": "string", "default": "left"}}, ["x", "y"]),
    "desktop_keyboard_type": (GROUP_ACT, "Type text on the desktop.", {"text": {"type": "string"}, "interval": {"type": "number", "default": 0}}, ["text"]),
    "desktop_keyboard_press": (GROUP_ACT, "Press one desktop key.", {"key": {"type": "string"}}, ["key"]),
    "desktop_keyboard_hotkey": (GROUP_ACT, "Press a desktop key combination.", {"keys": {"type": "array", "items": {"type": "string"}}}, ["keys"]),
    "desktop_keyboard": (GROUP_ACT, "Compatibility keyboard tool: type text or press a key.", {"text": {"type": "string"}, "key": {"type": "string"}, "press": {"type": "string"}, "presses": {"type": "integer", "default": 1}}, []),
    "desktop_key_down": (GROUP_ACT, "Press and hold a key down.", {"key": {"type": "string"}}, ["key"]),
    "desktop_key_up": (GROUP_ACT, "Release a held key.", {"key": {"type": "string"}}, ["key"]),
    "desktop_clipboard_write": (GROUP_ACT, "Write desktop clipboard text.", {"text": {"type": "string"}}, ["text"]),
    "desktop_launch_app": (GROUP_ACT, "Launch/open an app, path, or URL (background by default on macOS; foreground=true to focus).", {"app": {"type": "string"}, "path": {"type": "string"}, "url": {"type": "string"}, "foreground": {"type": "boolean"}}, []),
    "desktop_window_activate": (GROUP_ACT, "Activate a desktop window by title (or pid).", {"title": {"type": "string"}, "pid": {"type": "integer"}}, []),
    "desktop_focus_window": (GROUP_ACT, "Bring window with matching title to foreground.", {"title": {"type": "string"}}, ["title"]),
    "desktop_minimize_window": (GROUP_ACT, "Minimize a window by title.", {"title": {"type": "string"}}, ["title"]),
    "desktop_maximize_window": (GROUP_ACT, "Maximize a window by title.", {"title": {"type": "string"}}, ["title"]),
    "desktop_restore_window": (GROUP_ACT, "Restore a minimized/maximized window by title.", {"title": {"type": "string"}}, ["title"]),
    "desktop_close_window": (GROUP_ACT, "Close a window by title.", {"title": {"type": "string"}}, ["title"]),
    "desktop_move_window": (GROUP_ACT, "Move a window by title to new position.", {"title": {"type": "string"}, "x": {"type": "integer"}, "y": {"type": "integer"}}, ["title", "x", "y"]),
    "desktop_resize_window": (GROUP_ACT, "Resize a window by title.", {"title": {"type": "string"}, "width": {"type": "integer"}, "height": {"type": "integer"}}, ["title", "width", "height"]),
    "desktop_launch_app_cua": (GROUP_ACT, "Launch a macOS app in background via CUA backend (no foreground steal).", {"name": {"type": "string"}, "bundle_id": {"type": "string"}}, []),
    "desktop_focus_app": (GROUP_ACT, "Route input to a background app by pid or name.", {"pid": {"type": "integer"}, "name": {"type": "string"}}, []),
    "desktop_click_element": (GROUP_ACT, "Click by element_index from desktop_som_capture (preferred) or pixels.", {"pid": {"type": "integer"}, "window_id": {"type": "integer"}, "element_index": {"type": "integer"}, "x": {"type": "integer"}, "y": {"type": "integer"}, "button": {"type": "string", "default": "left"}, "action": {"type": "string", "default": "press"}, "capture_after": {"type": "boolean", "default": False}}, []),
    "desktop_drag_element": (GROUP_ACT, "Drag by element_index pair or pixel coordinates.", {"pid": {"type": "integer"}, "window_id": {"type": "integer"}, "from_index": {"type": "integer"}, "to_index": {"type": "integer"}, "from_x": {"type": "integer"}, "from_y": {"type": "integer"}, "to_x": {"type": "integer"}, "to_y": {"type": "integer"}}, []),
    "desktop_type_into": (GROUP_ACT, "Type text into a focused element by element_index (or to pid).", {"pid": {"type": "integer"}, "window_id": {"type": "integer"}, "element_index": {"type": "integer"}, "text": {"type": "string"}}, ["text"]),
    "desktop_key_combo": (GROUP_ACT, "Press a hotkey combination, e.g. [\"cmd\",\"shift\",\"p\"].", {"keys": {"type": "array", "items": {"type": "string"}}, "pid": {"type": "integer"}}, ["keys"]),
    "desktop_kill_app": (GROUP_ACT, "Terminate a process by pid. Upstream hard-blocks pid guards (launchd, WindowServer, pid<50…).", {"pid": {"type": "integer"}}, ["pid"]),
    "android_tap": (GROUP_ACT, "Tap an Android screen coordinate.", {"device": {"type": "string"}, "x": {"type": "integer"}, "y": {"type": "integer"}}, ["x", "y"]),
    "android_swipe": (GROUP_ACT, "Swipe on Android.", {"device": {"type": "string"}, "x1": {"type": "integer"}, "y1": {"type": "integer"}, "x2": {"type": "integer"}, "y2": {"type": "integer"}, "duration": {"type": "integer", "default": 300}}, ["x1", "y1", "x2", "y2"]),
    "android_text": (GROUP_ACT, "Type text on Android.", {"device": {"type": "string"}, "text": {"type": "string"}}, ["text"]),
    "android_key": (GROUP_ACT, "Send an Android key event.", {"device": {"type": "string"}, "key": {"type": "string"}}, ["key"]),
    "android_launch_app": (GROUP_ACT, "Launch an Android app package.", {"device": {"type": "string"}, "package": {"type": "string"}}, ["package"]),
    # --- dangerous: execution/write (default OFF, needs allow_dangerous_tools)
    "desktop_terminal": (GROUP_DANGEROUS, "Run a local shell command. Dangerous: gated behind allow_dangerous_tools.", {"command": {"type": "string"}, "timeout": {"type": "integer", "default": 30}}, ["command"]),
    "desktop_run_script": (GROUP_DANGEROUS, "Run a local Python or shell script. Dangerous: gated behind allow_dangerous_tools.", {"path": {"type": "string"}, "timeout": {"type": "integer", "default": 30}}, ["path"]),
    "desktop_file_write": (GROUP_DANGEROUS, "Write text to a local file. Dangerous: gated behind allow_dangerous_tools.", {"path": {"type": "string"}, "content": {"type": "string"}}, ["path", "content"]),
    "desktop_kill_process": (GROUP_DANGEROUS, "Terminate a process by PID. Dangerous: gated behind allow_dangerous_tools.", {"pid": {"type": "integer"}}, ["pid"]),
}

ALL_GROUPS = (GROUP_READONLY, GROUP_CUA_READ, GROUP_ANDROID_READ, GROUP_ACT, GROUP_DANGEROUS)


def _truthy(value) -> bool:
    if isinstance(value, bool):
        return value
    return str(value or "").strip().lower() in ("1", "true", "yes", "on")


def enabled_groups(settings: dict) -> set[str]:
    raw = settings.get("enabled_tool_groups")
    if raw is None or str(raw).strip() == "":
        # Env override for headless/CI use; config file value wins in Hermes UI.
        raw = os.environ.get("DESKTOP_CONTROL_TOOL_GROUPS", "")
    if str(raw).strip() == "":
        return set(DEFAULT_GROUPS)
    groups = {g.strip() for g in str(raw).split(",") if g.strip()}
    return groups & set(ALL_GROUPS)


def gate_for(settings: dict, tool: str) -> tuple[bool, str]:
    """(allowed, reason). Act/dangerous need their group AND their flag."""
    group = _SPECS[tool][0]
    if group not in enabled_groups(settings):
        return False, (
            f"tool group {group!r} is not enabled; set enabled_tool_groups to include it "
            f"(current: {sorted(enabled_groups(settings))})"
        )
    if group == GROUP_ACT and not _truthy(settings.get("allow_input_tools")):
        return False, "group 'act' additionally requires allow_input_tools=true (default off)"
    if group == GROUP_DANGEROUS and not _truthy(settings.get("allow_dangerous_tools")):
        return False, "group 'dangerous' additionally requires allow_dangerous_tools=true (default off)"
    return True, ""


def _run_steps(settings, args):
    """Batch several tool calls, gating EACH step with this plugin's own rules.

    The server-side desktop_run_steps cannot know which groups this plugin
    enables, so a batch there would be a gating bypass (it could call
    desktop_terminal with dangerous off). Here every step goes through
    gate_for() first, exactly like a standalone call.
    """
    steps = args.get("steps") or []
    continue_on_error = bool(args.get("continue_on_error"))
    results = []
    failed = False
    for index, step in enumerate(steps):
        step = step or {}
        tool = step.get("tool")
        step_args = step.get("args") or {}
        if not isinstance(tool, str) or not tool:
            results.append({"index": index, "tool": tool, "ok": False, "error": "step is missing a tool name"})
            failed = True
            if not continue_on_error:
                break
            continue
        allowed, reason = gate_for(settings, tool)
        if not allowed:
            results.append({"index": index, "tool": tool, "ok": False, "error": f"disabled: {reason}"})
            failed = True
            if not continue_on_error:
                break
            continue
        res = mcp_client.call(settings, tool, step_args)
        ok = bool(res.get("ok"))
        summary = json.dumps(res.get("result"), ensure_ascii=False)[:400] if ok else str(res.get("error"))[:400]
        results.append({"index": index, "tool": tool, "ok": ok, "summary": summary})
        if not ok:
            failed = True
            if not continue_on_error:
                break
    return {"ok": True, "tool": "desktop_run_steps",
            "result": {"ran": len(results), "planned": len(steps), "failed": failed, "results": results}}


def make_handler(name: str, settings_fn):
    def handler(args=None, **_kwargs):
        args = args or {}
        try:
            settings = settings_fn()
            allowed, reason = gate_for(settings, name)
            if not allowed:
                return json.dumps({"ok": False, "tool": name, "error": f"disabled: {reason}"}, ensure_ascii=False)
            if name == "desktop_run_steps":
                return json.dumps(_run_steps(settings, args), ensure_ascii=False)
            result = mcp_client.call(settings, name, args)
            return json.dumps(result, ensure_ascii=False)
        except Exception as exc:  # noqa: BLE001 - tools never raise
            return json.dumps({"ok": False, "tool": name, "error": str(exc)}, ensure_ascii=False)

    handler.__name__ = f"dc_{name}"
    return handler


def schemas() -> list[dict]:
    out = []
    for name, (group, desc, props, required) in _SPECS.items():
        out.append(
            {
                "name": name,
                "group": group,
                "description": desc,
                "parameters": {"type": "object", "properties": props, "required": required},
            }
        )
    return out


def tool_names() -> list[str]:
    return list(_SPECS.keys())
