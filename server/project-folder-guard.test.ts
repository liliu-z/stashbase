import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  inspectProjectFolderEntry,
  isBroadRootFolder,
} from './project-folder-guard.ts';

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'stashbase-folder-guard-'));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { force: true, recursive: true });
  }
}

test('isBroadRootFolder flags system, volume, home, and personal roots without flagging project subfolders', () => {
  const macHome = '/Users/person';
  assert.equal(isBroadRootFolder('/', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Users', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Volumes/WorkSSD', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Volumes/WorkSSD/Client', { homeDir: macHome, platform: 'darwin' }), false);
  assert.equal(isBroadRootFolder(macHome, { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Users/person/Documents', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Users/person/downloads', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(isBroadRootFolder('/Users/person/Desktop', { homeDir: macHome, platform: 'darwin' }), true);
  assert.equal(
    isBroadRootFolder('/Users/person/Library/Mobile Documents/com~apple~CloudDocs', {
      homeDir: macHome,
      platform: 'darwin',
    }),
    true,
  );
  assert.equal(isBroadRootFolder('/Users/person/Documents/Q2 Plan', { homeDir: macHome, platform: 'darwin' }), false);
  assert.equal(isBroadRootFolder('/Users/person/Downloads/LinkedIn Ghostwriter', { homeDir: macHome, platform: 'darwin' }), false);

  const winHome = 'C:/Users/person';
  assert.equal(isBroadRootFolder('C:\\', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('D:/', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Windows', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\Documents', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\AppData', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\OneDrive - Acme Corp', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\OneDrive - Acme Corp\\Documents', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\OneDrive\\Desktop', { homeDir: winHome, platform: 'win32' }), true);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\OneDrive - Acme Corp\\Documents\\Book', { homeDir: winHome, platform: 'win32' }), false);
  assert.equal(isBroadRootFolder('C:\\Users\\person\\Documents\\Book', { homeDir: winHome, platform: 'win32' }), false);
});

test('inspectProjectFolderEntry warns on broad roots and skips already-registered projects', async () => {
  await withTempDir(async (root) => {
    const docs = path.join(root, 'Documents');
    const project = path.join(docs, 'Essay');
    await fs.mkdir(project, { recursive: true });
    await fs.writeFile(path.join(project, 'draft.md'), 'hello', 'utf8');

    const broad = await inspectProjectFolderEntry(docs, {
      homeDir: () => root,
      isRegistered: async () => false,
    });
    assert.deepEqual(broad.warning, { kind: 'broad-root' });
    assert.equal(broad.outcome, 'broad_root');

    const registered = await inspectProjectFolderEntry(docs, {
      homeDir: () => root,
      isRegistered: async () => true,
    });
    assert.equal(registered.warning, null);
    assert.equal(registered.outcome, 'skipped_registered');

    const sub = await inspectProjectFolderEntry(project, {
      homeDir: () => root,
      isRegistered: async () => false,
    });
    assert.equal(sub.warning, null);
    assert.equal(sub.outcome, 'clear');
  });
});

test('inspectProjectFolderEntry stops at entry threshold and ignores excluded caches and hidden dirs', async () => {
  await withTempDir(async (root) => {
    const project = path.join(root, 'MyProject');
    const excluded = path.join(project, 'node_modules', 'pkg');
    const hidden = path.join(project, '.git', 'objects');
    await fs.mkdir(excluded, { recursive: true });
    await fs.mkdir(hidden, { recursive: true });
    for (let i = 0; i < 15; i += 1) {
      await fs.writeFile(path.join(excluded, `dep-${i}.js`), '', 'utf8');
      await fs.writeFile(path.join(hidden, `obj-${i}`), '', 'utf8');
    }
    for (let i = 0; i < 4; i += 1) {
      await fs.writeFile(path.join(project, `note-${i}.md`), '', 'utf8');
    }

    // Excluded and hidden trees never trip the threshold for a small project.
    const small = await inspectProjectFolderEntry(project, {
      entryThreshold: 10,
      homeDir: () => '/nonexistent-home',
      isRegistered: async () => false,
    });
    assert.equal(small.warning, null);
    assert.equal(small.outcome, 'clear');

    // Exceeding the visible entry threshold reports large-folder with that threshold.
    for (let i = 4; i < 12; i += 1) {
      await fs.writeFile(path.join(project, `note-${i}.md`), '', 'utf8');
    }
    const large = await inspectProjectFolderEntry(project, {
      entryThreshold: 10,
      homeDir: () => '/nonexistent-home',
      isRegistered: async () => false,
    });
    assert.deepEqual(large.warning, { entryThreshold: 10, kind: 'large-folder' });
    assert.equal(large.outcome, 'large_folder');
  });
});

test('inspectProjectFolderEntry fails open on missing paths and warns on slow or sprawling timed-out trees', async () => {
  await withTempDir(async (root) => {
    const missing = await inspectProjectFolderEntry(path.join(root, 'missing'), {
      isRegistered: async () => false,
    });
    assert.equal(missing.warning, null);
    assert.equal(missing.outcome, 'failed_open');

    // A tiny flat folder that finishes in-memory after a one-off disk wake-up stays clear.
    const tinyFlat = path.join(root, 'TinyFlat');
    await fs.mkdir(tinyFlat, { recursive: true });
    await fs.writeFile(path.join(tinyFlat, 'only.md'), '# hi', 'utf8');
    let clock = 0;
    const coldTiny = await inspectProjectFolderEntry(tinyFlat, {
      entryThreshold: 100,
      homeDir: () => '/nonexistent-home',
      isRegistered: async () => false,
      now: () => {
        clock += 150;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 50,
    });
    assert.equal(coldTiny.warning, null);
    assert.equal(coldTiny.outcome, 'clear');

    const sprawling = path.join(root, 'Sprawling');
    await fs.mkdir(path.join(sprawling, 'a'), { recursive: true });
    await fs.mkdir(path.join(sprawling, 'b'), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      await fs.writeFile(path.join(sprawling, `top-${i}.md`), '', 'utf8');
    }

    // Slow disk that exhausts the budget with unread subdirectories warns as slow-folder.
    clock = 0;
    const slowUnfinished = await inspectProjectFolderEntry(sprawling, {
      concurrency: 1,
      entryThreshold: 100,
      homeDir: () => '/nonexistent-home',
      isRegistered: async () => false,
      now: () => {
        clock += 60;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 50,
    });
    assert.deepEqual(slowUnfinished.warning, { kind: 'slow-folder' });
    assert.equal(slowUnfinished.outcome, 'slow_folder');

    // Sprawling tree that already crossed timeoutMinEntries with queued subdirs warns as large-folder.
    clock = 0;
    const timedOutLarge = await inspectProjectFolderEntry(sprawling, {
      concurrency: 1,
      entryThreshold: 100,
      homeDir: () => '/nonexistent-home',
      isRegistered: async () => false,
      now: () => {
        clock += 60;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 2,
    });
    assert.deepEqual(timedOutLarge.warning, { kind: 'large-folder' });
    assert.equal(timedOutLarge.outcome, 'large_folder');
  });
});
