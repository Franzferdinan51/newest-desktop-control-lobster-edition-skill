import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyRegionOffset, ensureVisionBinary, ocrWithVision, visionBinaryPath, visionStatus } from '../src/backends/vision.js';

test('visionStatus refuses non-macOS and the tesseract override', () => {
  assert.equal(visionStatus({ platform: 'linux' }).available, false);
  const env = { NEWEST_DC_OCR: 'tesseract' };
  assert.equal(visionStatus({ platform: 'darwin', env }).available, false);
  assert.equal(visionStatus({ platform: 'darwin', env }).reason, 'NEWEST_DC_OCR=tesseract');
});

test('visionBinaryPath honours NEWEST_DC_OCR_BIN', () => {
  assert.equal(visionBinaryPath({ NEWEST_DC_OCR_BIN: '/tmp/x/ocr_vision' }), '/tmp/x/ocr_vision');
  assert.match(visionBinaryPath({}), /ocr_vision$/);
});

test('visionStatus reports a missing binary as not-compiled', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  try {
    const env = { NEWEST_DC_OCR_BIN: join(dir, 'nope') };
    const status = visionStatus({ platform: 'darwin', env });
    assert.equal(status.available, false);
    assert.equal(status.reason, 'not-compiled');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ensureVisionBinary compiles once via swiftc and returns null on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  const binary = join(dir, 'ocr_vision');
  const env = { NEWEST_DC_OCR_BIN: binary };
  const calls = [];
  const runner = async (command, args) => {
    calls.push([command, ...args]);
    writeFileSync(binary, 'fake-binary');
    return { stdout: '', stderr: '' };
  };
  try {
    const first = await ensureVisionBinary({ platform: 'darwin', env, runner });
    assert.equal(first, binary);
    assert.equal(calls.length, 1);
    assert.equal(calls[0][0], 'swiftc');
    const second = await ensureVisionBinary({ platform: 'darwin', env, runner });
    assert.equal(second, binary);
    assert.equal(calls.length, 1, 'a fresh binary is reused, not recompiled');

    const failing = await ensureVisionBinary({
      platform: 'darwin',
      env: { NEWEST_DC_OCR_BIN: join(dir, 'missing', 'ocr_vision') },
      runner: async () => { throw new Error('swiftc not found'); },
    });
    assert.equal(failing, null, 'no swiftc => tesseract fallback, not a throw');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('applyRegionOffset shifts a cropped OCR back into screen points', () => {
  const words = [{ text: 'Save', left: 10, top: 20, width: 30, height: 12, cx: 25, cy: 26 }];
  assert.deepEqual(applyRegionOffset(words, [500, 300, 200, 100]), [
    { text: 'Save', left: 510, top: 320, width: 30, height: 12, cx: 525, cy: 326 },
  ]);
  assert.deepEqual(applyRegionOffset(words, undefined), words);
});

test('ocrWithVision runs screencapture then the binary and filters by confidence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  const binary = join(dir, 'ocr_vision');
  writeFileSync(binary, 'fake');
  const seen = [];
  const payload = {
    ok: true, engine: 'vision', screen: { width: 2560, height: 1440 },
    image: { width: 5120, height: 2880 }, ocr_image: { width: 2560, height: 1440 },
    words: [
      { text: 'Save', conf: 99, left: 100, top: 200, width: 40, height: 14, cx: 120, cy: 207 },
      { text: 'blurry', conf: 12, left: 0, top: 0, width: 10, height: 5, cx: 5, cy: 2 },
    ],
  };
  const runner = async (command, args) => {
    seen.push([command, ...args]);
    if (command === 'screencapture') return { stdout: '', stderr: '' };
    return { stdout: JSON.stringify(payload), stderr: '' };
  };
  try {
    const result = await ocrWithVision({ min_conf: 40 }, {
      platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, runner, tmpDir: dir,
    });
    assert.equal(result.engine, 'vision');
    assert.equal(result.count, 1);
    assert.equal(result.words[0].text, 'Save');
    assert.equal(seen.length, 2);
    assert.equal(seen[0][0], 'screencapture');
    assert.equal(seen[1][0], binary);
    assert.ok(!seen[1].slice(1).includes(binary), 'the binary path is not passed to itself as an argument');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ocrWithVision passes the region to screencapture and offsets the words', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  const binary = join(dir, 'ocr_vision');
  writeFileSync(binary, 'fake');
  const seen = [];
  const runner = async (command, args) => {
    seen.push([command, ...args]);
    if (command === 'screencapture') return { stdout: '', stderr: '' };
    return {
      stdout: JSON.stringify({
        ok: true,
        words: [{ text: 'OK', conf: 90, left: 5, top: 5, width: 20, height: 10, cx: 15, cy: 10 }],
      }),
      stderr: '',
    };
  };
  try {
    const result = await ocrWithVision({ region: [600, 400, 300, 200], min_conf: 0 }, {
      platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, runner, tmpDir: dir,
    });
    assert.equal(result.words[0].cx, 615, 'region x offset applied');
    assert.equal(result.words[0].cy, 410, 'region y offset applied');
    assert.ok(seen[0].includes('-R'));
    assert.ok(seen[0].includes('jpg'), 'captures JPEG, not PNG');
    assert.ok(seen[1].includes('--screen-points'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ocrWithVision returns null (tesseract fallback) when capture or OCR fails', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  const binary = join(dir, 'ocr_vision');
  writeFileSync(binary, 'fake');
  try {
    const result = await ocrWithVision({}, {
      platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, tmpDir: dir,
      runner: async () => { throw new Error('screencapture failed'); },
    });
    assert.equal(result, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ocrWithVision reuses the word list when the captured frame is byte-identical', async () => {
  const { clearOcrCache, ocrWithVision } = await import('../src/backends/vision.js');
  clearOcrCache();
  const dir = mkdtempSync(join(tmpdir(), 'ndc-vis-'));
  const binary = dir + '/ocr_vision';
  writeFileSync(binary, 'fake');
  let ocrCalls = 0;
  let captures = 0;
  const runner = async (command) => {
    if (command === 'screencapture') {
      captures += 1;
      writeFileSync(join(dir, 'shot.jpg'), 'same-pixels');
      return { stdout: '', stderr: '' };
    }
    ocrCalls += 1;
    return { stdout: JSON.stringify({ ok: true, words: [{ text: 'Save', conf: 99, left: 1, top: 1, width: 2, height: 2, cx: 2, cy: 2 }] }), stderr: '' };
  };
  try {
    const first = await ocrWithVision({}, { platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, runner, tmpDir: dir });
    const second = await ocrWithVision({}, { platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, runner, tmpDir: dir });
    assert.equal(ocrCalls, 1, 'OCR ran once for identical frames');
    assert.equal(captures, 2, 'the frame was still captured to prove it is unchanged');
    assert.equal(second.cached, true);
    assert.equal(second.count, 1);
    assert.equal(first.cached, undefined);
    // a different frame is OCR'd again
    const changing = async (command) => {
      if (command === 'screencapture') { writeFileSync(join(dir, 'shot.jpg'), 'new-pixels'); return { stdout: '', stderr: '' }; }
      ocrCalls += 1;
      return { stdout: JSON.stringify({ ok: true, words: [] }), stderr: '' };
    };
    await ocrWithVision({}, { platform: 'darwin', env: { NEWEST_DC_OCR_BIN: binary }, runner: changing, tmpDir: dir });
    assert.equal(ocrCalls, 2);
  } finally {
    clearOcrCache();
    rmSync(dir, { recursive: true, force: true });
  }
});
