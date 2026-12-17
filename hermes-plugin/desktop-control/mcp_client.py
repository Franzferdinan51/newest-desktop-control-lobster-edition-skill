"""Stdio JSON-RPC client for the desktop-control Node MCP server.

The upstream server (``<repo>/src/server.js``) speaks newline-delimited
JSON-RPC 2.0 on stdio: ``initialize``, ``notifications/*``, ``ping``,
``tools/list`` and ``tools/call``. This client drives that real server
over stdio; it never reimplements any backend (desktop/android/cua/codex).

One ephemeral server process per call: spawn, handshake, one
``tools/call``, shutdown. Slower than a persistent daemon by ~100ms of
Node startup, but it cannot leak a hung process into Hermes, needs no
lifecycle hooks, and a crashed backend only fails that one call.
"""

from __future__ import annotations

import json
import os
import queue
import shutil
import subprocess
import threading
import time

DEFAULT_REPO = os.path.expanduser("~/desktop-control-lobster-edition-skill")
PROTOCOL_VERSION = "2025-06-18"
CLIENT_INFO = {"name": "hermes-desktop-control-plugin", "version": "0.1.0"}
MAX_TEXT = 12000


class McpError(RuntimeError):
    pass


def resolve_server(settings: dict) -> tuple[str, str]:
    """Return (node_path, server_js_path) from settings/env/defaults."""
    node = (
        os.environ.get("DESKTOP_CONTROL_NODE")
        or settings.get("node_path")
        or "node"
    ).strip()
    if "/" not in node:
        found = shutil.which(node)
        if found:
            node = found
    # The Settings form stores ~/... defaults, so expand a leading ~ before the
    # path is used (a literal "~" is not a directory).
    repo = os.path.expanduser(
        (
            os.environ.get("DESKTOP_CONTROL_REPO")
            or settings.get("desktop_control_repo")
            or DEFAULT_REPO
        ).strip()
    )
    server = os.path.expanduser((settings.get("server_path") or "").strip())
    if not server:
        env_server = os.environ.get("DESKTOP_CONTROL_SERVER")
        server = env_server or os.path.join(repo, "src", "server.js")
    return node, server


# Settings key -> environment variable read by the Node MCP server. The Hermes
# Settings form (plugin.yaml config_schema) is the UI for these; every non-empty
# value is forwarded to the spawned server so the form actually configures it.
SERVER_ENV_SETTINGS: dict[str, str] = {
    "ocr_engine": "NEWEST_DC_OCR",
    "ocr_bin": "NEWEST_DC_OCR_BIN",
    "python_path": "NEWEST_DC_PYTHON",
    "lmstudio_url": "NEWEST_DC_LMSTUDIO_URL",
    "decide_model": "NEWEST_DC_DECIDE_MODEL",
    "decide_vision_model": "NEWEST_DC_DECIDE_VISION_MODEL",
    "embed_model": "NEWEST_DC_EMBED_MODEL",
    "tool_policy": "NEWEST_DC_TOOL_POLICY",
    "allowed_tools": "NEWEST_DC_ALLOWED_TOOLS",
    "dry_run": "NEWEST_DC_DRY_RUN",
    "screenshot_gate": "NEWEST_DC_SCREENSHOT_GATE",
    "telemetry": "NEWEST_DC_TELEMETRY",
    "recipe_file": "NEWEST_DC_RECIPE_FILE",
    "max_calls_per_minute": "NEWEST_DC_MAX_CALLS_PER_MINUTE",
    "denied_paths": "NEWEST_DC_DENIED_PATHS",
    "file_roots": "NEWEST_DC_FILE_ROOTS",
}

def build_server_env(settings: dict | None = None, base: dict | None = None) -> dict:
    """Return the env for the Node server: os.environ + plugin settings.

    Booleans become "1"/"0"; empty strings, None and zero rate limits are
    skipped so the server keeps its own default. Existing env vars win only
    when the setting is empty (explicit form values override the shell).
    """
    settings = settings or {}
    env = dict(os.environ if base is None else base)
    for key, env_name in SERVER_ENV_SETTINGS.items():
        value = settings.get(key)
        if value is None:
            continue
        if isinstance(value, bool):
            env[env_name] = "1" if value else "0"
            continue
        if isinstance(value, (int, float)):
            if value > 0:
                env[env_name] = str(value)
            continue
        text = str(value).strip()
        if text:
            env[env_name] = text
    return env


class StdioMcpClient:
    """Ephemeral one-call-at-a-time stdio client (see module docstring)."""

    def __init__(self, node: str, server: str, timeout_s: float = 60.0, env: dict | None = None):
        self.node = node
        self.server = server
        self.timeout_s = float(timeout_s)
        self.env = env
        self._proc: subprocess.Popen | None = None
        self._next_id = 0
        self._stderr_tail: list[str] = []
        self._lines: "queue.Queue[str | None]" = queue.Queue()

    # -- lifecycle ------------------------------------------------------
    def _spawn(self) -> None:
        if not os.path.isfile(self.server):
            raise McpError(f"desktop-control server not found: {self.server}")
        if "/" in self.node and not os.path.isfile(self.node):
            raise McpError(f"node binary not found: {self.node}")
        try:
            self._proc = subprocess.Popen(
                [self.node, self.server],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
                bufsize=1,
                env=self.env,
            )
        except OSError as exc:
            raise McpError(f"failed to start desktop-control server: {exc}") from exc
        assert self._proc.stderr is not None
        threading.Thread(target=self._drain_stderr, daemon=True).start()
        threading.Thread(target=self._drain_stdout, daemon=True).start()
        try:
            self._request(
                "initialize",
                {
                    "protocolVersion": PROTOCOL_VERSION,
                    "capabilities": {},
                    "clientInfo": CLIENT_INFO,
                },
            )
            self._notify("notifications/initialized", {})
        except Exception:
            self.close()
            raise

    def _drain_stdout(self) -> None:
        """Push stdout lines onto a queue so reads can carry a real deadline.

        A bare readline() on a pipe blocks forever: a hung server would block
        the Hermes tool call with no way to time it out. The sentinel None is
        queued when the stream closes so the reader can distinguish EOF.
        """
        proc = self._proc
        assert proc is not None and proc.stdout is not None
        try:
            for line in proc.stdout:
                self._lines.put(line)
        except Exception:  # noqa: BLE001 - drain thread must never raise
            pass
        finally:
            self._lines.put(None)

    def _drain_stderr(self) -> None:
        assert self._proc is not None and self._proc.stderr is not None
        try:
            for line in self._proc.stderr:
                self._stderr_tail.append(line.rstrip())
                del self._stderr_tail[:-20]
        except Exception:  # noqa: BLE001 - drain thread must never raise
            pass

    def close(self) -> None:
        proc, self._proc = self._proc, None
        if proc is None:
            return
        try:
            if proc.stdin:
                proc.stdin.close()
        except Exception:  # noqa: BLE001
            pass
        try:
            proc.wait(timeout=5)
        except Exception:  # noqa: BLE001
            try:
                proc.kill()
            except Exception:  # noqa: BLE001
                pass

    def __enter__(self) -> "StdioMcpClient":
        self._spawn()
        return self

    def __exit__(self, *exc) -> None:
        self.close()

    # -- wire -----------------------------------------------------------
    def _send(self, payload: dict) -> None:
        assert self._proc is not None and self._proc.stdin is not None
        self._proc.stdin.write(json.dumps(payload) + "\n")
        self._proc.stdin.flush()

    def _notify(self, method: str, params: dict) -> None:
        self._send({"jsonrpc": "2.0", "method": method, "params": params})

    def _request(self, method: str, params: dict) -> dict:
        self._next_id += 1
        req_id = self._next_id
        self._send({"jsonrpc": "2.0", "id": req_id, "method": method, "params": params})
        assert self._proc is not None and self._proc.stdout is not None
        # Read with a real deadline: the drain thread pushes lines onto a
        # queue, so a hung server times out instead of blocking the caller.
        deadline = time.monotonic() + self.timeout_s
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                tail = "; ".join(self._stderr_tail[-3:])
                raise McpError(
                    f"timeout after {self.timeout_s:.0f}s waiting for {method!r}"
                    + (f"; server stderr: {tail}" if tail else "")
                )
            try:
                line = self._lines.get(timeout=remaining)
            except queue.Empty:
                tail = "; ".join(self._stderr_tail[-3:])
                raise McpError(
                    f"timeout after {self.timeout_s:.0f}s waiting for {method!r}"
                    + (f"; server stderr: {tail}" if tail else "")
                ) from None
            if line is None:
                tail = "; ".join(self._stderr_tail[-3:])
                raise McpError(
                    f"desktop-control server exited during {method!r}"
                    + (f"; stderr: {tail}" if tail else "")
                )
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except json.JSONDecodeError:
                continue
            if msg.get("id") != req_id:
                continue
            if "error" in msg:
                err = msg["error"] or {}
                raise McpError(f"{method} failed: {err.get('message', err)}")
            return msg.get("result") or {}

    # -- MCP operations ---------------------------------------------------
    def list_tools(self) -> list:
        return self._request("tools/list", {}).get("tools", [])

    def call_tool(self, name: str, arguments: dict | None = None) -> dict:
        result = self._request(
            "tools/call", {"name": name, "arguments": arguments or {}}
        )
        return shape_result(name, result)


def shape_result(tool: str, result: dict) -> dict:
    """Flatten an MCP tool result into a compact, agent-friendly dict.

    Image content (screenshots) is summarised by byte length instead of
    inline base64, which would flood the conversation; text content that
    is JSON is parsed, other text is truncated to MAX_TEXT.
    """
    content = result.get("content") or []
    items: list = []
    for item in content:
        if not isinstance(item, dict):
            items.append({"text": _trunc(str(item))})
            continue
        ctype = item.get("type")
        if ctype == "image":
            data = item.get("data") or ""
            items.append(
                {
                    "image": item.get("mimeType", "image/png"),
                    "base64_len": len(data),
                    "note": "image data summarised; use desktop_ocr or a CUA capture for text",
                }
            )
        elif ctype == "text":
            text = item.get("text") or ""
            try:
                items.append(json.loads(text))
            except Exception:  # noqa: BLE001 - plain text stays text
                items.append({"text": _trunc(text)})
        else:
            items.append({k: _trunc(v) if isinstance(v, str) else v for k, v in item.items()})
    out: dict = {"ok": not result.get("isError", False), "tool": tool, "result": items}
    if result.get("isError"):
        out["error"] = _first_text(items) or "tool call failed"
    return out


def _trunc(value, limit: int = MAX_TEXT) -> str:
    s = str(value)
    return s if len(s) <= limit else s[:limit] + f"…[truncated {len(s) - limit} chars]"


def _first_text(items: list) -> str:
    for item in items:
        if isinstance(item, dict) and item.get("text"):
            return str(item["text"])
    return ""


def call(settings: dict, tool: str, arguments: dict | None = None) -> dict:
    """One-shot convenience wrapper used by every Hermes handler."""
    node, server = resolve_server(settings)
    timeout = settings.get("request_timeout_s") or 60
    env = build_server_env(settings)
    with StdioMcpClient(node, server, timeout_s=float(timeout), env=env) as client:
        return client.call_tool(tool, arguments or {})
