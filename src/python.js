/**
 * python.js — resolve which Python interpreter runs the helper scripts.
 *
 * Resolution order:
 *   1. NEWEST_DC_PYTHON env var (explicit override; trusted as given)
 *   2. repo-local virtualenv at <repo>/.venv (created by scripts/install.sh)
 *   3. platform default (python3 on macOS/Linux, python on Windows)
 *
 * The venv comes before the platform default so a repo-local install works
 * without touching the system Python (and without --break-system-packages).
 */

import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { existsSync } from 'node:fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = join(__dirname, '..');

export function venvPythonPath(platform = process.platform, repoRoot = REPO_ROOT) {
  return platform === 'win32'
    ? join(repoRoot, '.venv', 'Scripts', 'python.exe')
    : join(repoRoot, '.venv', 'bin', 'python');
}

export function pythonCandidates(platform = process.platform, repoRoot = REPO_ROOT) {
  const fallback = platform === 'win32' ? 'python' : 'python3';
  return [
    process.env.NEWEST_DC_PYTHON || null,
    venvPythonPath(platform, repoRoot),
    fallback,
  ].filter(Boolean);
}

/**
 * Environment for Python children.
 *
 * A foreign PYTHONPATH leaks another installation's site-packages into our
 * interpreter — launched from Hermes this machine gets a Python 3.14 venv on
 * PYTHONPATH, and our Python 3.11 helper then fails with
 * "cannot import name '_imaging' from 'PIL'". The interpreter is already
 * resolved explicitly, so strip the search-path overrides and keep user site
 * packages out.
 */
export function pythonChildEnv(base = process.env) {
  const env = { ...base };
  delete env.PYTHONPATH;
  delete env.PYTHONHOME;
  env.PYTHONNOUSERSITE = '1';
  return env;
}

export function resolvePythonCmd(platform = process.platform, repoRoot = REPO_ROOT) {
  const [override] = [process.env.NEWEST_DC_PYTHON];
  if (override) return override;
  const venv = venvPythonPath(platform, repoRoot);
  if (existsSync(venv)) return venv;
  return platform === 'win32' ? 'python' : 'python3';
}
