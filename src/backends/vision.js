// Native OCR through Apple's Vision framework (macOS only).
//
// tesseract on a 5120x2880 Retina screenshot costs ~3.7 s per call. Vision on a
// 2560-wide downscale returns word boxes in ~290 ms with higher confidence and
// essentially the same coverage against the accessibility tree (measured:
// 24/30 AX labels vs 25/30, mean confidence 99 vs 81). The capture + OCR round
// trip drops from ~3.7 s to ~0.6 s, which is what makes OCR-based finding and
// waiting usable.
//
// The Swift source is compiled on first use and cached next to the user cache
// dir; if `swiftc` is missing, or on any non-macOS host, callers get `null` and
// fall back to tesseract.

import { execFile, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { REPO_ROOT } from '../python.js';

export const VISION_SOURCE = join(REPO_ROOT, 'scripts', 'ocr_vision.swift');

// Frame-hash → OCR word list. Small LRU: OCR of one screen is reusable until the
// pixels change, since the key is a hash of the captured image itself.
const OCR_CACHE_LIMIT = 8;
const ocrFrameCache = new Map();

export function clearOcrCache() {
  ocrFrameCache.clear();
}

// A leading ~/ in a configured path means the home directory: the plugin's
// Settings form stores ~/.cache/... defaults, and a literal "~" would otherwise
// be looked up inside the process working directory.
export function expandHomePath(value) {
  const text = String(value ?? '');
  if (text === '~') return homedir();
  if (text.startsWith('~/')) return join(homedir(), text.slice(2));
  return text;
}

export function visionBinaryPath(env = process.env) {
  if (env.NEWEST_DC_OCR_BIN) return expandHomePath(env.NEWEST_DC_OCR_BIN);
  return join(homedir(), '.cache', 'newest-desktop-control', 'ocr_vision');
}

/** 'ok' when the binary exists and is newer than the source, else a reason. */
export function visionStatus({ platform = process.platform, env = process.env, source = VISION_SOURCE } = {}) {
  if (platform !== 'darwin') return { available: false, reason: `platform ${platform}` };
  if (env.NEWEST_DC_OCR === 'tesseract') return { available: false, reason: 'NEWEST_DC_OCR=tesseract' };
  const binary = visionBinaryPath(env);
  if (!existsSync(binary)) return { available: false, reason: 'not-compiled', binary };
  if (existsSync(source) && statSync(source).mtimeMs > statSync(binary).mtimeMs) {
    return { available: false, reason: 'stale-binary', binary };
  }
  return { available: true, binary };
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, { timeout: options.timeout ?? 30000, maxBuffer: options.maxBuffer ?? 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(new Error(`${command} failed: ${stderr?.trim() || error.message}`), { code: error.code }));
          return;
        }
        resolve({ stdout, stderr });
      });
  });
}

/** Compile the Swift helper if it is missing or stale. Returns the binary path or null. */
export async function ensureVisionBinary({ platform = process.platform, env = process.env, runner = run } = {}) {
  if (platform !== 'darwin' || env.NEWEST_DC_OCR === 'tesseract') return null;
  const status = visionStatus({ platform, env });
  if (status.available) return status.binary;
  const binary = visionBinaryPath(env);
  mkdirSync(dirname(binary), { recursive: true });
  try {
    await runner('swiftc', ['-O', '-o', binary, VISION_SOURCE], { timeout: 180000 });
    return existsSync(binary) ? binary : null;
  } catch {
    return null; // no swiftc / compile failed — tesseract still works
  }
}

/** Shift words that were OCR'd from a cropped region back into screen points. */
export function applyRegionOffset(words = [], region) {
  if (!Array.isArray(region) || region.length !== 4) return words;
  const [offsetX, offsetY] = region.map(Number);
  if (!Number.isFinite(offsetX) || !Number.isFinite(offsetY)) return words;
  return words.map((word) => ({
    ...word,
    left: word.left + offsetX,
    top: word.top + offsetY,
    cx: word.cx + offsetX,
    cy: word.cy + offsetY,
  }));
}

/**
 * OCR with Vision. Returns { words, count, engine: 'vision', ... } or null when
 * Vision is unavailable (caller then uses tesseract).
 */
export async function ocrWithVision(args = {}, deps = {}) {
  const platform = deps.platform ?? process.platform;
  const env = deps.env ?? process.env;
  const runner = deps.runner ?? run;
  const binary = deps.binary ?? visionBinaryPath(env);
  const status = deps.binary ? { available: true } : visionStatus({ platform, env });
  if (!status.available) return null;

  const region = Array.isArray(args.region) && args.region.length === 4 ? args.region.map(Number) : null;
  // OCR of a frame is 257 ms and the same screen is often OCR'd several times in
  // a row ("find Save", then "find Cancel"). Cache the word list per frame hash.
  const cacheable = deps.cache !== false;
  const dir = deps.tmpDir ?? mkdtempSync(join(tmpdir(), 'ndc-ocr-'));
  // JPEG, not PNG: screencapture spends 419 ms encoding a 14.7 MB PNG but only
  // 130 ms on a 2 MB JPEG of the same screen, and Vision decodes the JPEG in
  // 257 ms vs 509 ms for the PNG (~390 ms total instead of ~640 ms).
  const shot = join(dir, 'shot.jpg');
  try {
    const captureArgs = ['-x', '-t', 'jpg'];
    if (region) captureArgs.push('-R', region.join(','));
    captureArgs.push(shot);
    await runner('screencapture', captureArgs, { timeout: 20000 });

    let frameHash = null;
    if (cacheable) {
      try {
        frameHash = createHash('sha256').update(readFileSync(shot)).digest('hex');
      } catch {
        frameHash = null; // no file to hash (fake runner in tests) — just OCR
      }
    }
    if (frameHash) {
      const hit = ocrFrameCache.get(frameHash);
      if (hit) {
        const words = applyRegionOffset(hit.words, region);
        const minConfHit = Number(args.min_conf ?? args.minConf ?? 0);
        const filteredHit = minConfHit > 0 ? words.filter((word) => Number(word.conf) >= minConfHit) : words;
        return { ...hit, words: filteredHit, count: filteredHit.length, cached: true, frame_hash: frameHash };
      }
    }

    const ocrArgs = [shot];
    if (region) ocrArgs.push('--screen-points', String(region[2]), String(region[3]));
    if (args.language) ocrArgs.push('--lang', args.language === 'eng' ? 'en-US' : String(args.language));
    if (args.max_width) ocrArgs.push('--max-width', String(args.max_width));
    const { stdout } = await runner(binary, ocrArgs, { timeout: 20000 });
    const payload = JSON.parse(stdout);
    if (payload.ok === false) return null;
    if (frameHash) {
      ocrFrameCache.set(frameHash, {
        engine: 'vision',
        words: payload.words ?? [],
        coordinate_space: 'points',
        screen: payload.screen,
        image: payload.image,
        ocr_image: payload.ocr_image,
      });
      while (ocrFrameCache.size > OCR_CACHE_LIMIT) ocrFrameCache.delete(ocrFrameCache.keys().next().value);
    }
    const words = applyRegionOffset(payload.words ?? [], region);
    const minConf = Number(args.min_conf ?? args.minConf ?? 0);
    const filtered = minConf > 0 ? words.filter((word) => Number(word.conf) >= minConf) : words;
    return {
      engine: 'vision',
      words: filtered,
      count: filtered.length,
      coordinate_space: 'points',
      screen: payload.screen,
      image: payload.image,
      ocr_image: payload.ocr_image,
      frame_hash: frameHash ?? undefined,
    };
  } catch {
    return null;
  } finally {
    if (!deps.tmpDir) rmSync(dir, { recursive: true, force: true });
  }
}

/** Blocking availability probe used by health checks. */
export function visionProbe() {
  const status = visionStatus();
  if (status.available) return { available: true, binary: status.binary };
  if (status.reason === 'not-compiled' || status.reason === 'stale-binary') {
    const hasSwift = spawnSync('which', ['swiftc'], { encoding: 'utf8' }).status === 0;
    return { available: false, reason: status.reason, can_compile: hasSwift, binary: status.binary };
  }
  return { available: false, reason: status.reason };
}
