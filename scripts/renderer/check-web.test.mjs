// The runner's whole reason to exist is that it does not stop at the first
// failure, and that is exactly what an `&&` chain looks like from the outside
// until something fails. Each case below runs fake gates and asserts the
// runner reached every one of them and said so.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { runGates } from './check-web.mjs';

test('the CLI flushes long failure diagnostics before exiting through a pipe', () => {
  const preload = `
    import childProcess from 'node:child_process';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    import { syncBuiltinESMExports } from 'node:module';
    childProcess.spawn = () => {
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      queueMicrotask(() => {
        child.stdout.end('x'.repeat(128 * 1024) + '\\nEND-OF-GATE\\n');
        child.stderr.end();
        child.emit('close', 1);
      });
      return child;
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(preload)}`,
    fileURLToPath(new URL('./check-web.mjs', import.meta.url)),
  ], { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.match(/END-OF-GATE/g)?.length, 12);
  assert.match(result.stdout, /12 of 12 renderer gates failed:/);
});

const fakeGates = [
  { name: 'first', command: 'node', args: ['-e', 'process.exit(0)'] },
  { name: 'second', command: 'node', args: ['-e', 'console.error("second broke");process.exit(3)'] },
  { name: 'third', command: 'node', args: ['-e', 'console.error("third broke");process.exit(1)'] },
  { name: 'fourth', command: 'node', args: ['-e', 'process.exit(0)'] },
];

async function collect(list, options = {}) {
  const lines = [];
  const results = await runGates(list, { log: (line) => lines.push(line), now: () => 0, ...options });
  return { lines, results, text: lines.join('\n') };
}

test('all gates run after failure, and every failure is reported in canonical order', async () => {
  const { results, lines, text } = await collect(fakeGates);
  assert.deepEqual(
    results.map((result) => [result.name, result.passed]),
    [['first', true], ['second', false], ['third', false], ['fourth', true]],
  );
  assert.equal(lines[0], 'running 4 renderer gates: first, second, third, fourth');
  assert.match(text, /2 of 4 renderer gates failed: second, third/);
  assert.match(text, /----- second -----\nsecond broke/);
  assert.match(text, /----- third -----\nthird broke/);
});

test('a clean run says so and reports every gate as passed', async () => {
  const { results, text } = await collect([fakeGates[0], fakeGates[3]]);
  assert.ok(results.every((result) => result.passed));
  assert.match(text, /All 2 renderer gates passed\./);
});

test('a gate whose command cannot be spawned fails instead of throwing', async () => {
  const { results, text } = await collect([
    { name: 'missing', command: 'stashbase-no-such-binary', args: [] },
    fakeGates[0],
  ]);
  assert.deepEqual(
    results.map((result) => [result.name, result.passed]),
    [
      ['missing', false],
      ['first', true],
    ],
  );
  assert.match(text, /1 of 2 renderer gates failed: missing/);
});

test('heavy gates start concurrently with fast gates without overlapping each other and preserve result order', async () => {
  let active = 0;
  let maxActive = 0;
  let activeHeavy = 0;
  let maxActiveHeavy = 0;
  const started = [];
  const list = [
    { name: 'fast-a', command: 'noop', args: [] },
    { name: 'heavy-b', command: 'noop', args: [], heavy: true },
    { name: 'heavy-c', command: 'noop', args: [], heavy: true },
    { name: 'fast-d', command: 'noop', args: [] },
  ];
  const { results } = await collect(list, {
    concurrency: 3,
    run: async (gate) => {
      started.push(gate.name);
      active += 1;
      maxActive = Math.max(maxActive, active);
      if (gate.heavy) {
        activeHeavy += 1;
        maxActiveHeavy = Math.max(maxActiveHeavy, activeHeavy);
      }
      await new Promise((resolve) => setTimeout(resolve, gate.heavy ? 25 : 5));
      if (gate.heavy) activeHeavy -= 1;
      active -= 1;
      return { status: 0, output: '' };
    },
  });
  assert.equal(maxActive, 3);
  assert.equal(maxActiveHeavy, 1);
  assert.equal(started[0], 'heavy-b');
  assert.deepEqual(results.map((r) => r.name), ['fast-a', 'heavy-b', 'heavy-c', 'fast-d']);
});
