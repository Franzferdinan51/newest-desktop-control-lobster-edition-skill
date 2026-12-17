import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { createPythonWorker } from '../src/pyWorker.js';

const FAKE = join(process.cwd(), 'test', 'fixtures', 'fake_worker.js');

function fakeWorker(options = {}) {
  return createPythonWorker({ python: process.execPath, script: FAKE, idleMs: 0, ...options });
}

test('the worker serves several actions from one process', async () => {
  const worker = fakeWorker();
  try {
    const first = JSON.parse(await worker.run('one', { a: 1 }));
    const second = JSON.parse(await worker.run('two', { b: 2 }));
    assert.equal(first.pid, second.pid, 'same child pid => no process per call');
    assert.deepEqual(second.args, { b: 2 });
    assert.equal(worker.pid, first.pid);
  } finally {
    worker.close();
  }
});

test('concurrent calls are serialised and all resolve', async () => {
  const worker = fakeWorker();
  try {
    const results = await Promise.all([
      worker.run('slow'),
      worker.run('fast', { n: 1 }),
      worker.run('fast', { n: 2 }),
    ]);
    assert.equal(results.length, 3);
    assert.equal(JSON.parse(results[0]).action, 'slow');
    assert.equal(JSON.parse(results[2]).args.n, 2);
  } finally {
    worker.close();
  }
});

test('a timeout rejects and stops the worker; the queue keeps working afterwards', async () => {
  const worker = fakeWorker();
  try {
    await assert.rejects(() => worker.run('slow', {}, { timeout: 50 }), /timed out after 50ms/);
    const after = JSON.parse(await worker.run('fast', { ok: true }));
    assert.ok(after.pid > 0, 'a fresh worker is started for the next call');
  } finally {
    worker.close();
  }
});

test('a crash rejects the in-flight call with EWORKER_EXIT and the worker restarts', async () => {
  const worker = fakeWorker();
  try {
    await assert.rejects(async () => {
      const line = await worker.run('crash');
      return line;
    }, (err) => err.code === 'EWORKER_EXIT');
    const next = JSON.parse(await worker.run('after'));
    assert.ok(next.pid > 0);
  } finally {
    worker.close();
  }
});

test('a bad interpreter surfaces EWORKER_START so the caller can fall back', async () => {
  const worker = createPythonWorker({ python: '/nonexistent/python-xyz', script: FAKE, idleMs: 0 });
  try {
    await assert.rejects(() => worker.run('x'), (err) => err.code === 'EWORKER_START');
  } finally {
    worker.close();
  }
});
