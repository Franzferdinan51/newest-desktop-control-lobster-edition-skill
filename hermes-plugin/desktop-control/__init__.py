"""desktop-control Hermes plugin — Newest Desktop Control over stdio MCP.

Registers a gated subset of the upstream Node MCP tools (see tools.py for
groups). This package only forwards calls to ``<desktop_control_repo>/src/
server.js``; all backend behaviour stays in that repo.
"""

from __future__ import annotations

from . import mcp_client, tools

__all__ = ["register"]

TOOLSET = "desktop_control"

_CONFIG_KEYS = (
    "desktop_control_repo",
    "node_path",
    "server_path",
    "enabled_tool_groups",
    "allow_input_tools",
    "allow_dangerous_tools",
    "request_timeout_s",
)


def _settings_from_ctx(ctx) -> dict:
    getter = getattr(ctx, "get_config", None)
    out: dict = {}
    defaults = {
        "desktop_control_repo": mcp_client.DEFAULT_REPO,
        "node_path": "node",
        "server_path": "",
        "enabled_tool_groups": ",".join(tools.DEFAULT_GROUPS),
        "allow_input_tools": False,
        "allow_dangerous_tools": False,
        "request_timeout_s": 60,
    }
    for key in _CONFIG_KEYS:
        value = defaults[key]
        if callable(getter):
            try:
                got = getter(key, value)
            except Exception:  # noqa: BLE001 - fall back to defaults
                got = None
            if got is not None and got != "":
                value = got
        out[key] = value
    return out


def register(ctx) -> None:
    def settings_fn() -> dict:
        return _settings_from_ctx(ctx)

    for schema in tools.schemas():
        name = schema["name"]
        ctx.register_tool(
            name=name,
            toolset=TOOLSET,
            schema={
                "name": name,
                "description": schema["description"],
                "parameters": schema["parameters"],
            },
            handler=tools.make_handler(name, settings_fn),
            description=schema["description"],
        )
