import test from 'node:test';
import assert from 'node:assert/strict';
import { buildAdbArgs, escapeInputText, shellQuote, parseCurrentActivity, parseScreenSize } from '../src/backends/android.js';

test('buildAdbArgs inserts device selector before command', () => {
  assert.deepEqual(buildAdbArgs({ device: 'emulator-5554' }, ['shell', 'input', 'tap', '10', '20']), [
    '-s',
    'emulator-5554',
    'shell',
    'input',
    'tap',
    '10',
    '20',
  ]);
});

test('buildAdbArgs omits selector when device is absent', () => {
  assert.deepEqual(buildAdbArgs({}, ['devices', '-l']), ['devices', '-l']);
});

test('escapeInputText prepares spaces for adb shell input text', () => {
  assert.equal(escapeInputText('hello world'), 'hello%sworld');
});

test('parseScreenSize extracts physical size', () => {
  assert.deepEqual(parseScreenSize('Physical size: 1080x2400\n'), { width: 1080, height: 2400 });
});

test('parseCurrentActivity extracts focused package and activity', () => {
  const output = 'mCurrentFocus=Window{abc u0 com.android.settings/.Settings}\n';
  assert.deepEqual(parseCurrentActivity(output), {
    raw: 'com.android.settings/.Settings',
    package: 'com.android.settings',
    activity: '.Settings',
  });
});

// --- device-shell injection (audit finding) --------------------------------

test('shellQuote wraps a value so the device shell cannot re-parse it', () => {
  assert.equal(shellQuote('plain'), "'plain'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  const payload = 'foo; rm -rf /sdcard/x';
  assert.equal(shellQuote(payload), "'foo; rm -rf /sdcard/x'");
});

test('android text quotes the escaped text for the device shell', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  const captured = [];
  const backend = createAndroidBackend({ runAdb: async (_opts, command) => { captured.push(command); return { stdout: '', stderr: '' }; } });
  await backend.text({ text: 'hi there; reboot' });
  assert.deepEqual(captured[0], ['shell', 'input', 'text', "'hi%sthere;%sreboot'"]);
});

test('android tap/swipe reject non-integer coordinates', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  const backend = createAndroidBackend({ runAdb: async () => ({ stdout: '', stderr: '' }) });
  await assert.rejects(() => backend.tap({ x: '10; id', y: 20 }), /must be an integer/);
  await assert.rejects(() => backend.swipe({ x1: 1, y1: 2, x2: 3, y2: 'x' }), /must be an integer/);
});

test('android key/launchApp reject shell metacharacters', async () => {
  const { createAndroidBackend } = await import('../src/backends/android.js');
  const backend = createAndroidBackend({ runAdb: async () => ({ stdout: '', stderr: '' }) });
  await assert.rejects(() => backend.key({ key: 'KEYCODE_HOME; id' }), /unsupported characters/);
  await assert.rejects(() => backend.launchApp({ package: 'com.app; id' }), /unsupported characters/);
});
