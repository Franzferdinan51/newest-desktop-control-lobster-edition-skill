import { createHash } from 'node:crypto';

/**
 * Screen-change gating (Freefall's ChangeGate, simplified).
 *
 * Screenshots are hashed; an unchanged frame inside the heartbeat window is not
 * worth re-sending to a model. `waitForChange` polls until the frame hash moves
 * so an agent can block on "something happened" instead of sleeping blindly.
 */

export function hashFrame(buffer) {
  return createHash('sha256').update(buffer).digest('hex');
}

export function createFrameGate({ hash = hashFrame, now = Date.now } = {}) {
  let lastHash = null;
  let lastAt = 0;
  return {
    /** Would this frame be a duplicate of the last one sent? */
    isDuplicate(currentHash, { heartbeat_ms = 2000 } = {}) {
      if (lastHash === null) return false;
      if (currentHash !== lastHash) return false;
      return (now() - lastAt) < heartbeat_ms;
    },
    remember(currentHash) {
      lastHash = currentHash;
      lastAt = now();
    },
    reset() {
      lastHash = null;
      lastAt = 0;
    },
    get state() {
      return { hash: lastHash, at: lastAt };
    },
    hash,
  };
}

/**
 * Poll `capture` until the frame hash differs from the baseline, or time out.
 * Returns {changed, elapsed_ms, hash, frames}.
 */
export async function waitForChange({
  capture,
  hash = hashFrame,
  timeout_ms = 10000,
  interval_ms = 250,
  now = Date.now,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}) {
  const started = now();
  const baseline = hash(await capture());
  let frames = 1;
  while (now() - started < timeout_ms) {
    // eslint-disable-next-line no-await-in-loop
    await sleep(interval_ms);
    // eslint-disable-next-line no-await-in-loop
    const current = hash(await capture());
    frames += 1;
    if (current !== baseline) {
      return { changed: true, elapsed_ms: now() - started, hash: current, frames };
    }
  }
  return { changed: false, elapsed_ms: now() - started, hash: baseline, frames };
}
