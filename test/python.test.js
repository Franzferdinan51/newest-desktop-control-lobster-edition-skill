import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolvePythonCmd, venvPythonPath, pythonCandidates, REPO_ROOT } from '../src/python.js';

test('NEWEST_DC_PYTHON overrides everything', () => {
  const prev = process.env.NEWEST_DC_PYTHON;
  try {
    process.env.NEWEST_DC_PYTHON = '/opt/custom/python3.12';
    assert.equal(resolvePythonCmd('darwin', '/tmp/does-not-exist'), '/opt/custom/python3.12');
  } finally {
    if (prev === undefined) delete process.env.NEWEST_DC_PYTHON;
    else process.env.NEWEST_DC_PYTHON = prev;
  }
});

test('a repo-local .venv wins over the platform default', () => {
  const prev = process.env.NEWEST_DC_PYTHON;
  const root = mkdtempSync(join(tmpdir(), 'ndc-venv-'));
  try {
    delete process.env.NEWEST_DC_PYTHON;
    mkdirSync(join(root, '.venv', 'bin'), { recursive: true });
    writeFileSync(join(root, '.venv', 'bin', 'python'), '#!/bin/sh\n');
    assert.equal(resolvePythonCmd('darwin', root), join(root, '.venv', 'bin', 'python'));
  } finally {
    rmSync(root, { recursive: true, force: true });
    if (prev !== undefined) process.env.NEWEST_DC_PYTHON = prev;
  }
});

test('falls back to the platform default when no venv exists', () => {
  const prev = process.env.NEWEST_DC_PYTHON;
  try {
    delete process.env.NEWEST_DC_PYTHON;
    assert.equal(resolvePythonCmd('darwin', '/tmp/no-such-repo-root'), 'python3');
    assert.equal(resolvePythonCmd('win32', '/tmp/no-such-repo-root'), 'python');
  } finally {
    if (prev !== undefined) process.env.NEWEST_DC_PYTHON = prev;
  }
});

test('venvPythonPath uses Scripts/python.exe on Windows and bin/python elsewhere', () => {
  assert.match(venvPythonPath('win32', '/repo'), /Scripts[\\/]python\.exe$/);
  assert.match(venvPythonPath('darwin', '/repo'), /\.venv[\\/]bin[\\/]python$/);
});

test('pythonCandidates lists override, venv, then fallback in order', () => {
  const prev = process.env.NEWEST_DC_PYTHON;
  try {
    delete process.env.NEWEST_DC_PYTHON;
    const candidates = pythonCandidates('darwin', '/repo');
    assert.equal(candidates.length, 2);
    assert.equal(candidates[0], venvPythonPath('darwin', '/repo'));
    assert.equal(candidates[1], 'python3');
  } finally {
    if (prev !== undefined) process.env.NEWEST_DC_PYTHON = prev;
  }
});

test('REPO_ROOT points at the repository root', () => {
  assert.match(REPO_ROOT, /desktop-control-lobster-edition-skill$/);
});
