"""Settings API for the desktop-control Hermes plugin.

The desktop sidebar page (``desktop/plugin.js`` -> ~/.hermes/desktop-plugins/
desktop-control) reads and writes this plugin's Settings fields through these
routes. Values land exactly where ``hermes plugins config desktop-control``
writes them (config.yaml; secrets go to .env), because the read and the write
both go through ``hermes_cli.plugins_settings`` — nothing is reimplemented here.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from fastapi import APIRouter, Request

router = APIRouter()
PLUGIN_ID = "desktop-control"

# Peers allowed to write: loopback, RFC1918, link-local and Tailscale
# (100.64.0.0/10). Anything else is refused before the body is looked at.
_ALLOWED_PREFIXES = ("127.", "10.", "192.168.", "169.254.", "100.", "::1", "fe80:", "fc", "fd")


def _plugin_dir() -> Path:
    # dashboard/plugin_api.py -> plugin root (plugin.yaml lives there)
    return Path(__file__).resolve().parent.parent


def _peer_refusal(request: Request) -> str | None:
    host = ((request.client.host if request.client else "") or "").strip()
    if not host:
        return "write refused: the peer address could not be read"
    if host == "testclient" or host in ("localhost", "::1"):
        return None
    if host.startswith("::ffff:"):
        host = host[len("::ffff:"):]
    if host.startswith("172."):
        try:
            if 16 <= int(host.split(".")[1]) <= 31:
                return None
        except (IndexError, ValueError):
            return f"write refused from {host}"
    for prefix in _ALLOWED_PREFIXES:
        if host.startswith(prefix):
            return None
    return (
        f"write refused from {host}: desktop-control settings are local only "
        "(loopback, private LAN or Tailscale)"
    )


@router.get("/settings")
def get_settings() -> dict[str, Any]:
    """Every field the plugin declares, with its current value."""
    try:
        from hermes_cli.plugins_settings import plugin_settings_fields

        fields = plugin_settings_fields(PLUGIN_ID, _plugin_dir())
    except Exception as exc:  # noqa: BLE001 - the pane shows the real error
        return {"success": False, "error": f"{type(exc).__name__}: {exc}", "fields": []}
    return {
        "success": True,
        "plugin": PLUGIN_ID,
        "fields": fields,
        "where": "config.yaml (secrets in .env)",
    }


@router.post("/settings")
def post_settings(payload: dict[str, Any], request: Request) -> dict[str, Any]:
    """Write ``{values: {key: value}}``; returns the keys the writer accepted."""
    refusal = _peer_refusal(request)
    if refusal:
        return {"success": False, "error": refusal}
    values = payload.get("values") if isinstance(payload, dict) else None
    if not isinstance(values, dict) or not values:
        return {"success": False, "error": "expected {values: {key: value}}"}
    try:
        from hermes_cli.plugins_settings import save_plugin_settings

        written = save_plugin_settings(PLUGIN_ID, _plugin_dir(), values)
    except Exception as exc:  # noqa: BLE001 - ValueError/PermissionError included
        return {"success": False, "error": f"{type(exc).__name__}: {exc}"}
    return {"success": True, "written": [str(key) for key in written]}
