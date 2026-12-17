import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import {
  platformClipboardReadCandidates,
  platformLaunchCommand,
  platformShellCommand,
} from '../src/backends/desktop.js';

test('platformLaunchCommand uses macOS open', () => {
  assert.deepEqual(platformLaunchCommand('darwin', { app: 'Safari' }), {
    command: 'open',
    args: ['-g', '-a', 'Safari'],
  });
});

test('platformLaunchCommand can explicitly foreground a macOS app', () => {
  assert.deepEqual(platformLaunchCommand('darwin', { app: 'Safari', foreground: true }), {
    command: 'open',
    args: ['-a', 'Safari'],
  });
});

test('platformLaunchCommand uses Linux xdg-open', () => {
  assert.deepEqual(platformLaunchCommand('linux', { url: 'https://example.com' }), {
    command: 'xdg-open',
    args: ['https://example.com'],
  });
});

test('platformLaunchCommand launches on Windows through PowerShell, not cmd.exe', () => {
  assert.deepEqual(platformLaunchCommand('win32', { path: 'C:\\Temp\\app.exe' }), {
    command: 'powershell.exe',
    args: ['-NoProfile', '-Command', "Start-Process 'C:\\Temp\\app.exe'"],
  });
});

test('platformLaunchCommand escapes single quotes so a target cannot break out', () => {
  const command = platformLaunchCommand('win32', { path: "C:\\Temp\\it's & calc.exe" });
  assert.equal(command.command, 'powershell.exe');
  assert.equal(command.args[2], "Start-Process 'C:\\Temp\\it''s & calc.exe'");
});

test('platformShellCommand chooses a native shell per platform', () => {
  assert.deepEqual(platformShellCommand('win32', 'Get-Location'), {
    command: 'powershell.exe',
    args: ['-NoProfile', '-Command', 'Get-Location'],
  });
  assert.deepEqual(platformShellCommand('linux', 'pwd'), {
    command: '/bin/sh',
    args: ['-lc', 'pwd'],
  });
});

test('platformClipboardReadCandidates includes Linux and Windows options', () => {
  assert.deepEqual(platformClipboardReadCandidates('win32')[0], {
    command: 'powershell.exe',
    args: ['-NoProfile', '-Command', 'Get-Clipboard'],
  });
  assert.ok(platformClipboardReadCandidates('linux').some((candidate) => candidate.command === 'wl-paste'));
  assert.ok(platformClipboardReadCandidates('linux').some((candidate) => candidate.command === 'xclip'));
});
