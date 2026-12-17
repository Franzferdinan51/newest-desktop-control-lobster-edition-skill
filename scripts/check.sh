#!/usr/bin/env bash
# scripts/check.sh
# Pre-flight health check for newest-desktop-control.
#
# Verifies the install is healthy without modifying anything:
#   1. Node.js >= 18
#   2. Python 3 + pip
#   3. Applicable Python deps from requirements.txt
#   4. ADB (optional, for Android)
#   5. The MCP server boots and reports its backends
#   6. The npm test suite passes
#
# Exit codes:
#   0   all checks pass
#   1   required check failed
#   2   optional check failed (ADB or explicitly skipped tests), but everything else is fine

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

RUN_TESTS=1
JSON_OUT=0
QUIET=0

usage() {
  cat <<'EOF'
check.sh — pre-flight health check for newest-desktop-control

Usage:
  bash scripts/check.sh [options]

Options:
  --no-tests   Skip the npm test suite run
  --json       Emit a single JSON document with all check results
  --quiet      Only print failures
  --help, -h   Show this help

Exit codes:
  0   all required and optional checks pass
  1   a required check failed
  2   a non-fatal check (ADB or skipped tests) did not pass
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-tests) RUN_TESTS=0; shift ;;
    --json)     JSON_OUT=1; shift ;;
    --quiet)    QUIET=1; shift ;;
    --help|-h)  usage; exit 0 ;;
    *)          echo "Unknown argument: $1" >&2; usage; exit 2 ;;
  esac
done

UNAME="$(uname -s 2>/dev/null || echo unknown)"
# Interpreter resolution matches src/python.js: explicit override, then the
# repo-local .venv that install.sh creates, then the platform default.
if [[ -n "${NEWEST_DC_PYTHON:-}" ]]; then
  PYTHON_BIN="$NEWEST_DC_PYTHON"
elif [[ -x "$REPO_ROOT/.venv/bin/python" ]]; then
  PYTHON_BIN="$REPO_ROOT/.venv/bin/python"
elif [[ -x "$REPO_ROOT/.venv/Scripts/python.exe" ]]; then
  PYTHON_BIN="$REPO_ROOT/.venv/Scripts/python.exe"
elif [[ "$UNAME" == MINGW* || "$UNAME" == MSYS* || "$UNAME" == CYGWIN* ]]; then
  PYTHON_BIN="python"
else
  PYTHON_BIN="python3"
fi

RESULTS=()
REQUIRED_FAIL=0
OPTIONAL_FAIL=0

record() {
  local name="$1" status="$2" detail="$3" optional="${4:-false}"
  RESULTS+=("${name}|${status}|${detail}")
  if [[ "$status" != "ok" ]]; then
    if [[ "$optional" == "true" ]]; then
      OPTIONAL_FAIL=$((OPTIONAL_FAIL + 1))
    else
      REQUIRED_FAIL=$((REQUIRED_FAIL + 1))
    fi
  fi
  if [[ $QUIET -eq 0 && $JSON_OUT -eq 0 ]]; then
    case "$status" in
      ok)     printf '\033[1;32m  ✓\033[0m %-22s %s\n' "$name" "$detail" ;;
      warn)   printf '\033[1;33m  !\033[0m %-22s %s\n' "$name" "$detail" ;;
      fail)   printf '\033[1;31m  ✗\033[0m %-22s %s\n' "$name" "$detail" ;;
    esac
  fi
}

check_node() {
  if command -v node >/dev/null 2>&1; then
    local major; major="$(node -p 'process.versions.node.split(".")[0]')"
    if [[ "$major" -ge 18 ]]; then record "node" ok "v$major >= 18"; else record "node" fail "v$major < 18 — please upgrade"; fi
  else
    record "node" fail "node not found on PATH"
  fi
}

check_python() {
  if command -v "$PYTHON_BIN" >/dev/null 2>&1; then
    local ver; ver="$("$PYTHON_BIN" -V 2>&1)"
    record "python" ok "$ver"
  else
    record "python" fail "$PYTHON_BIN not found on PATH"
  fi
}

check_pip() {
  if command -v pip >/dev/null 2>&1 || command -v pip3 >/dev/null 2>&1; then
    record "pip" ok "found"
  elif "$PYTHON_BIN" -m pip --version >/dev/null 2>&1; then
    record "pip" ok "via $PYTHON_BIN -m pip"
  else
    record "pip" fail "no pip on PATH and '$PYTHON_BIN -m pip' missing"
  fi
}

check_python_deps() {
  import_name() {
    case "$1" in
      Pillow) echo "PIL" ;;
      opencv-python|opencv-python-headless|opencv-contrib-python) echo "cv2" ;;
      pytesseract|piteract) echo "pytesseract" ;;
      pyautogui) echo "pyautogui" ;;
      pygetwindow) echo "pygetwindow" ;;
      screeninfo) echo "screeninfo" ;;
      psutil) echo "psutil" ;;
      *) echo "$1" ;;
    esac
  }

  local missing=() checked=0 skipped=0 pkg spec mod
  while IFS= read -r pkg; do
    [[ -z "$pkg" || "$pkg" =~ ^# ]] && continue
    spec="${pkg%%;*}"
    spec="$(printf '%s' "$spec" | xargs)"

    # PyGetWindow currently supplies the Windows-specific window helper path.
    # macOS/Linux use native AppleScript/wmctrl paths where implemented, so a
    # non-importable PyGetWindow must not make the whole install look broken.
    if [[ "$spec" == "pygetwindow" && "$UNAME" != MINGW* && "$UNAME" != MSYS* && "$UNAME" != CYGWIN* ]]; then
      skipped=$((skipped + 1))
      continue
    fi

    checked=$((checked + 1))
    mod="$(import_name "$spec")"
    # A foreign PYTHONPATH (e.g. Hermes's own venv for a different Python
    # version) leaks another site-packages into this interpreter and makes
    # working packages look broken, so the probe runs with it stripped.
    if ! env -u PYTHONPATH -u PYTHONHOME PYTHONNOUSERSITE=1 "$PYTHON_BIN" -c "import importlib; importlib.import_module('$mod')" >/dev/null 2>&1; then
      missing+=("$spec")
    fi
  done < "$REPO_ROOT/requirements.txt"

  if [[ ${#missing[@]} -eq 0 ]]; then
    local detail="all $checked packages importable"
    [[ $skipped -gt 0 ]] && detail="$detail ($skipped platform-specific skipped)"
    record "python-deps" ok "$detail"
  else
    # Non-fatal: the PyAutoGUI backend needs these, but a CUA-only install on
    # macOS drives the desktop through cua-driver and never imports them. A
    # missing dep is reported as an optional failure (exit 2), not a broken
    # install (exit 1).
    record "python-deps" warn "missing: ${missing[*]} (optional — bash scripts/install.sh sets up .venv)" true
  fi
}

check_adb() {
  if command -v adb >/dev/null 2>&1; then
    local devices; devices="$(adb devices 2>/dev/null | tail -n +2 | grep -c 'device$' || true)"
    if [[ "$devices" -gt 0 ]]; then record "adb" ok "$devices device(s) connected"; else record "adb" warn "adb installed but no devices connected" true; fi
  else
    record "adb" warn "adb not on PATH — Android tools will be unavailable" true
  fi
}

check_server_status() {
  # Private temp dir: a predictable /tmp path is a symlink/collision target.
  # (mktemp -d because BSD mktemp only accepts a trailing XXXXXX template.)
  local status_dir status_file status_err
  status_dir="$(mktemp -d "${TMPDIR:-/tmp}/ndc-status.XXXXXX")"
  status_file="$status_dir/status.json"
  status_err="$status_dir/status.err"
  if (cd "$REPO_ROOT" && node src/server.js --status >"$status_file" 2>"$status_err"); then
    if node -e "const r = require('$status_file'); if (!r.desktop || !r.android) process.exit(1)" >/dev/null 2>&1; then
      local count; count="$(node -e "const r=require('$status_file'); console.log(Object.keys(r).filter(k => ['desktop','cua','android','codex'].includes(k) && r[k].available).length)")"
      record "server-status" ok "$count backend(s) available (desktop/cua/android/codex)"
    else
      record "server-status" warn "server boots but did not report all backends" true
    fi
  else
    record "server-status" fail "server failed to start — see $status_err"
  fi
}

check_tests() {
  if [[ $RUN_TESTS -eq 0 ]]; then
    record "tests" warn "skipped (--no-tests)" true
    return
  fi
  if (cd "$REPO_ROOT" && npm test --silent >/tmp/ndc-test.log 2>&1); then
    local pass; pass="$(grep -E '^# pass|^ℹ pass' /tmp/ndc-test.log | tail -1 | awk '{print $3}')"
    record "tests" ok "${pass:-unknown} tests pass"
  else
    record "tests" fail "npm test failed — see /tmp/ndc-test.log"
  fi
}

emit_json() {
  node -e '
    const rows = process.argv.slice(1).map((r) => {
      const [name, status, ...rest] = r.split("|");
      return { name, status, detail: rest.join("|") };
    });
    const required = rows.filter((r) => r.status === "fail");
    const optional = rows.filter((r) => r.status === "warn");
    process.stdout.write(JSON.stringify({ ok: required.length === 0, required_failures: required, optional_failures: optional, all: rows }, null, 2) + "\n");
  ' "${RESULTS[@]}"
}

[[ $JSON_OUT -eq 0 ]] && printf '\033[1;36m[check]\033[0m Running health checks for newest-desktop-control\n'

check_node
check_python
check_pip
check_python_deps
check_adb
check_server_status
check_tests

if [[ $JSON_OUT -eq 1 ]]; then
  emit_json
else
  echo
  if [[ $REQUIRED_FAIL -eq 0 && $OPTIONAL_FAIL -eq 0 ]]; then
    printf '\033[1;32m[check]\033[0m All checks passed. ✨\n'
  elif [[ $REQUIRED_FAIL -eq 0 ]]; then
    printf '\033[1;33m[check]\033[0m Required checks passed. %d optional check(s) did not pass.\n' "$OPTIONAL_FAIL"
  else
    printf '\033[1;31m[check]\033[0m %d required check(s) failed.\n' "$REQUIRED_FAIL"
  fi
fi

if [[ $REQUIRED_FAIL -gt 0 ]]; then exit 1; fi
if [[ $OPTIONAL_FAIL -gt 0 ]]; then exit 2; fi
exit 0
