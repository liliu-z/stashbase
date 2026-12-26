#!/usr/bin/env node
// The renderer gate runner. A serial `&&` chain stops at the first failure and
// hides every gate behind it, so one run reports one problem and the next run
// finds the next. This runs every gate to completion as its own child process
// with bounded concurrency, prints one status line each as it finishes, replays
// the output of the ones that failed in canonical order, and exits non-zero if
// any did.
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const repositoryRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_CONCURRENCY = 3;

// The order a reviewer reads a failure in: structure, then shape, then
// behaviour, then the two builds — the application, then the production-
// equivalent Storybook the stories are reviewed in. Every gate still runs
// whatever the ones before it reported.
export const gates = [
  { name: 'architecture', command: 'pnpm', args: ['test:renderer-architecture'] },
  { name: 'size', command: 'pnpm', args: ['check:renderer-size'] },
  { name: 'conventions', command: 'pnpm', args: ['check:renderer-conventions'] },
  { name: 'unused', command: 'pnpm', args: ['check:unused'] },
  { name: 'duplication', command: 'pnpm', args: ['check:renderer-dupes'] },
  { name: 'format', command: 'pnpm', args: ['format:web'] },
  { name: 'lint', command: 'pnpm', args: ['lint:web'] },
  { name: 'coverage', command: 'pnpm', args: ['test:renderer:coverage'], heavy: true },
  { name: 'accessibility', command: 'pnpm', args: ['test:renderer:a11y'], heavy: true },
  { name: 'typecheck', command: 'pnpm', args: ['typecheck:web'] },
  { name: 'build', command: 'pnpm', args: ['build:web'] },
  { name: 'storybook', command: 'pnpm', args: ['build:storybook'] },
];

function spawnGate(gate, cwd) {
  return new Promise((resolve) => {
    // Windows exposes `pnpm` as a `.cmd` shim, and Node refuses to spawn one
    // without a shell. Only the package runner needs that, and its arguments are
    // literal script names. A gate naming a real executable is spawned directly,
    // so its arguments reach it unmangled by cmd.exe.
    const shell = process.platform === 'win32' && gate.command === 'pnpm';
    let child;
    try {
      child = spawn(gate.command, gate.args, { cwd, shell, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      resolve({ status: 1, output: `${error instanceof Error ? error.message : String(error)}\n` });
      return;
    }

    const chunks = [];
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => chunks.push(chunk));
    child.stderr?.on('data', (chunk) => chunks.push(chunk));
    child.once('error', (error) => {
      resolve({ status: 1, output: `${error.message}\n` });
    });
    child.once('close', (code) => {
      resolve({ status: code ?? 1, output: chunks.join('') });
    });
  });
}

export async function runGates(list = gates, options = {}) {
  const {
    cwd = repositoryRoot,
    run = spawnGate,
    log = (line) => console.log(line),
    now = () => Date.now(),
    concurrency = DEFAULT_CONCURRENCY,
  } = options;

  log(`running ${list.length} renderer gates: ${list.map((gate) => gate.name).join(', ')}`);

  // Run at most one heavy gate (coverage, Playwright a11y) at a time so
  // multi-worker Vitest and headless Chromium never starve each other on
  // 4-vCPU CI runners, while fast/medium gates overlap in the remaining slots.
  // Results and failure diagnostics still report in canonical `list` order.
  const heavyQueue = [];
  const lightQueue = [];
  list.forEach((gate, index) => {
    (gate.heavy ? heavyQueue : lightQueue).push({ gate, index });
  });

  const results = new Array(list.length);
  const runEntry = async ({ gate, index }) => {
    const started = now();
    const outcome = await run(gate, cwd);
    const passed = outcome.status === 0;
    results[index] = { name: gate.name, passed, output: outcome.output ?? '' };
    log(`${passed ? 'pass' : 'FAIL'}  ${gate.name} (${Math.round((now() - started) / 1000)}s)`);
  };

  let heavyCursor = 0;
  let lightCursor = 0;
  const drainHeavy = async () => {
    while (heavyCursor < heavyQueue.length) {
      await runEntry(heavyQueue[heavyCursor++]);
    }
  };
  const drainLight = async () => {
    while (lightCursor < lightQueue.length) {
      await runEntry(lightQueue[lightCursor++]);
    }
  };

  const workerCount = Math.max(1, Math.min(concurrency, list.length));
  if (heavyQueue.length === 0) {
    await Promise.all(Array.from({ length: workerCount }, () => drainLight()));
  } else if (workerCount === 1) {
    await drainHeavy();
    await drainLight();
  } else {
    const lightWorkers = Math.max(1, Math.min(workerCount - 1, lightQueue.length));
    await Promise.all([
      drainHeavy().then(() => drainLight()),
      ...Array.from({ length: lightWorkers }, () => drainLight()),
    ]);
  }

  const failed = results.filter((result) => !result.passed);
  for (const result of failed) {
    log(`\n----- ${result.name} -----\n${result.output.trimEnd()}`);
  }
  log(
    failed.length === 0
      ? `\nAll ${results.length} renderer gates passed.`
      : `\n${failed.length} of ${results.length} renderer gates failed: ${failed
          .map((result) => result.name)
          .join(', ')}`,
  );

  return results;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const results = await runGates();
  // Failure diagnostics can exceed a pipe buffer. Let Node flush them before
  // exiting; process.exit() truncates the error tail in hosted CI logs.
  process.exitCode = results.every((result) => result.passed) ? 0 : 1;
}
