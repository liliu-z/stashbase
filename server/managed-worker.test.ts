import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { runManagedWorker } from './managed-worker.ts';

function writeTempWorker(t: test.TestContext, body: string): URL {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-managed-worker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'worker.mjs');
  fs.writeFileSync(file, body, 'utf8');
  return pathToFileURL(file);
}

test('runManagedWorker defaults execArgv to [] and resolves after natural worker exit', async (t) => {
  const entry = writeTempWorker(t, `
    import { parentPort } from 'node:worker_threads';
    parentPort.postMessage({ execArgv: process.execArgv, ok: true });
  `);

  const result = await runManagedWorker<{ execArgv: string[]; ok: boolean }>({
    entry,
    totalTimeoutMs: 5_000,
    onMessage(message, { resolve }) {
      resolve(message as { execArgv: string[]; ok: boolean });
    },
  });

  assert.deepEqual(result, { execArgv: [], ok: true });
});

test('runManagedWorker supports progress messages that reset inactivity timeout', async (t) => {
  const entry = writeTempWorker(t, `
    import { parentPort } from 'node:worker_threads';
    let step = 0;
    const timer = setInterval(() => {
      step += 1;
      if (step < 4) {
        parentPort.postMessage({ type: 'progress', step });
      } else {
        clearInterval(timer);
        parentPort.postMessage({ type: 'done', step });
      }
    }, 35);
  `);

  const seen: number[] = [];
  const finalStep = await runManagedWorker<number>({
    entry,
    inactivityTimeoutMs: 120,
    totalTimeoutMs: 2_000,
    onMessage(message, { resolve, resetInactivity }) {
      const msg = message as { type: string; step: number };
      if (msg.type === 'progress') {
        resetInactivity();
        seen.push(msg.step);
      } else if (msg.type === 'done') {
        resolve(msg.step);
      }
    },
  });

  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(finalStep, 4);
});

test('runManagedWorker terminates hung workers on abort and timeout', async (t) => {
  const entry = writeTempWorker(t, `
    setInterval(() => {}, 10_000);
  `);

  const ac = new AbortController();
  const abortPromise = runManagedWorker<void>({
    entry,
    signal: ac.signal,
    totalTimeoutMs: 5_000,
    onAbortError: () => new Error('custom abort'),
    onMessage() {},
  });
  setTimeout(() => ac.abort(), 30);
  await assert.rejects(abortPromise, /custom abort/);

  await assert.rejects(
    runManagedWorker<void>({
      entry,
      totalTimeoutMs: 60,
      onTimeoutError: (kind, ms) => new Error(`${kind} timeout ${ms}`),
      onMessage() {},
    }),
    /total timeout 60/,
  );
});

test('runManagedWorker falls back to terminate when a worker stays alive after resolving', async (t) => {
  const entry = writeTempWorker(t, `
    import { parentPort } from 'node:worker_threads';
    const keepAlive = setInterval(() => {}, 10_000);
    parentPort.postMessage('ready');
    void keepAlive;
  `);

  const value = await runManagedWorker<string>({
    entry,
    gracefulExitMs: 40,
    totalTimeoutMs: 5_000,
    onMessage(message, { resolve }) {
      resolve(String(message));
    },
  });

  assert.equal(value, 'ready');
});

test('runManagedWorker reports early worker exit cleanly', async (t) => {
  const entry = writeTempWorker(t, `
    process.exit(7);
  `);

  await assert.rejects(
    runManagedWorker<void>({
      entry,
      totalTimeoutMs: 5_000,
      onEarlyExitError: (code) => new Error(`exited:${code}`),
      onMessage() {},
    }),
    /exited:7/,
  );
});
