import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearCurrentFolder,
  getActiveFolders,
  getCurrentFolder,
  openProjectFolder,
  runWithFolderRoot,
  runWithWindowId,
} from './folder.ts';
import { filesystemPath } from './filesystem-path.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('releasing one window folder context preserves other live windows', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-window-context-'));
  const first = path.join(root, 'first');
  const second = path.join(root, 'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);

  try {
    await runWithWindowId('win-first', () => openProjectFolder(first));
    await runWithWindowId('win-second', () => openProjectFolder(second));
    const active = getActiveFolders();
    const firstWindow = active.find((entry) => entry.windowId === 'win-first' && filesystemPath.equal(entry.path, first));
    const secondWindow = active.find((entry) => entry.windowId === 'win-second' && filesystemPath.equal(entry.path, second));
    assert.ok(firstWindow);
    assert.ok(secondWindow);

    clearCurrentFolder(firstWindow.windowId);
    const remaining = getActiveFolders();
    assert.equal(remaining.some((entry) => entry.windowId === 'win-first'), false);
    assert.equal(remaining.some((entry) => entry.windowId === 'win-second'), true);
  } finally {
    clearCurrentFolder('win-first');
    clearCurrentFolder('win-second');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent runWithFolderRoot scopes with >128-char shared prefixes never collide or pollute window bindings', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-long-prefix-'));
  const deepPrefix = path.join(root, 'segment-'.repeat(18).slice(0, 140));
  const projectA = path.join(deepPrefix, 'project-alpha');
  const projectB = path.join(deepPrefix, 'project-beta');
  fs.mkdirSync(projectA, { recursive: true });
  fs.mkdirSync(projectB, { recursive: true });

  const aEntered = deferred();
  const bEntered = deferred();
  const releaseA = deferred();
  const releaseB = deferred();

  try {
    const scopeA = runWithFolderRoot(projectA, async () => {
      assert.equal(filesystemPath.equal(getCurrentFolder()!, projectA), true);
      aEntered.resolve();
      await bEntered.promise;
      // Even while B is active concurrently with the same 128-char prefix, A keeps its own root.
      assert.equal(filesystemPath.equal(getCurrentFolder()!, projectA), true);
      releaseA.resolve();
      await releaseB.promise;
      return getCurrentFolder();
    });

    const scopeB = runWithFolderRoot(projectB, async () => {
      await aEntered.promise;
      assert.equal(filesystemPath.equal(getCurrentFolder()!, projectB), true);
      // Explicit folder scopes must never appear as real window bindings.
      assert.equal(getActiveFolders().some((entry) => filesystemPath.equal(entry.path, projectB)), false);
      bEntered.resolve();
      await releaseA.promise;
      assert.equal(filesystemPath.equal(getCurrentFolder()!, projectB), true);
      releaseB.resolve();
      return getCurrentFolder();
    });

    const [resultA, resultB] = await Promise.all([scopeA, scopeB]);
    assert.equal(filesystemPath.equal(resultA!, projectA), true);
    assert.equal(filesystemPath.equal(resultB!, projectB), true);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
