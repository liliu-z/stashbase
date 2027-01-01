import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  classifyBroadRootFolder,
  inspectFolderTreeSize,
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

test('classifyBroadRootFolder separates system-or-home roots from personal buckets', () => {
  const macHome = '/Users/person';
  assert.equal(classifyBroadRootFolder(macHome, { homeDir: macHome, platform: 'darwin' }), 'system-or-home');
  assert.equal(classifyBroadRootFolder('/Users/person/Library', { homeDir: macHome, platform: 'darwin' }), 'system-or-home');
  assert.equal(classifyBroadRootFolder('/Users/person/Applications', { homeDir: macHome, platform: 'darwin' }), 'system-or-home');
  assert.equal(classifyBroadRootFolder('/Users/person/Downloads', { homeDir: macHome, platform: 'darwin' }), 'personal-bucket');
  assert.equal(classifyBroadRootFolder('/Users/person/Documents', { homeDir: macHome, platform: 'darwin' }), 'personal-bucket');

  const winHome = 'C:/Users/person';
  assert.equal(classifyBroadRootFolder('C:\\Users\\person\\AppData', { homeDir: winHome, platform: 'win32' }), 'system-or-home');
  assert.equal(classifyBroadRootFolder('C:\\Users\\person\\Downloads', { homeDir: winHome, platform: 'win32' }), 'personal-bucket');
});

test('inspectProjectFolderEntry warns on system-or-home roots with personal folder suggestions and lets personal buckets open directly', async () => {
  await withTempDir(async (root) => {
    const docs = path.join(root, 'Documents');
    const downloads = path.join(root, 'Downloads');
    const project = path.join(docs, 'Essay');
    await fs.mkdir(project, { recursive: true });
    await fs.mkdir(downloads, { recursive: true });
    await fs.writeFile(path.join(project, 'draft.md'), 'hello', 'utf8');

    const homeResult = await inspectProjectFolderEntry(root, {
      homeDir: () => root,
      isRegistered: async () => false,
    });
    assert.equal(homeResult.outcome, 'broad_root');
    assert.equal(homeResult.warning?.kind, 'broad-root');
    assert.deepEqual(
      homeResult.warning?.kind === 'broad-root' ? homeResult.warning.suggestedFolders : undefined,
      [
        { name: 'Downloads', path: downloads.replace(/\\/g, '/') },
        { name: 'Documents', path: docs.replace(/\\/g, '/') },
      ],
    );

    const registered = await inspectProjectFolderEntry(root, {
      homeDir: () => root,
      isRegistered: async () => true,
    });
    assert.equal(registered.warning, null);
    assert.equal(registered.outcome, 'skipped_registered');

    // Personal buckets and project subfolders open directly without a blocking pre-entry warning.
    const personal = await inspectProjectFolderEntry(docs, {
      homeDir: () => root,
      isRegistered: async () => false,
    });
    assert.equal(personal.warning, null);
    assert.equal(personal.outcome, 'clear');
    assert.equal(personal.bucketKind, 'personal_bucket');

    const sub = await inspectProjectFolderEntry(project, {
      homeDir: () => root,
      isRegistered: async () => false,
    });
    assert.equal(sub.warning, null);
    assert.equal(sub.outcome, 'clear');
    assert.equal(sub.bucketKind, undefined);

    const missing = await inspectProjectFolderEntry(path.join(root, 'missing'), {
      isRegistered: async () => false,
    });
    assert.equal(missing.warning, null);
    assert.equal(missing.outcome, 'failed_open');
  });
});

test('inspectFolderTreeSize stops at entry threshold and ignores excluded caches and hidden dirs', async () => {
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
    for (let i = 0; i < 9; i += 1) {
      await fs.writeFile(path.join(project, `note-${i}.md`), '', 'utf8');
    }

    const probe = () => inspectFolderTreeSize(project, { entryThreshold: 10 });
    // Only visible entries count. Exactly ten is fine, even with hidden caches.
    await fs.mkdir(path.join(project, 'notes'));
    const atLimit = await probe();
    assert.equal(atLimit.outcome, 'clear');

    // A directory alone can cross the limit without adding another file.
    await fs.mkdir(path.join(project, 'receipts'));
    const large = await probe();
    assert.equal(large.outcome, 'large_folder');
    assert.equal(large.entryThreshold, 10);
  });
});

test('inspectFolderTreeSize flags slow or sprawling timed-out trees without flagging tiny cold folders', async () => {
  await withTempDir(async (root) => {
    // A tiny flat folder that finishes in-memory after a one-off disk wake-up stays clear.
    const tinyFlat = path.join(root, 'TinyFlat');
    await fs.mkdir(tinyFlat, { recursive: true });
    await fs.writeFile(path.join(tinyFlat, 'only.md'), '# hi', 'utf8');
    let clock = 0;
    const coldTiny = await inspectFolderTreeSize(tinyFlat, {
      entryThreshold: 100,
      now: () => {
        clock += 150;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 50,
    });
    assert.equal(coldTiny.outcome, 'clear');

    const sprawling = path.join(root, 'Sprawling');
    await fs.mkdir(path.join(sprawling, 'a'), { recursive: true });
    await fs.mkdir(path.join(sprawling, 'b'), { recursive: true });
    for (let i = 0; i < 6; i += 1) {
      await fs.writeFile(path.join(sprawling, `top-${i}.md`), '', 'utf8');
    }

    // Slow disk that exhausts the budget with unread subdirectories warns as slow-folder.
    clock = 0;
    const slowUnfinished = await inspectFolderTreeSize(sprawling, {
      concurrency: 1,
      entryThreshold: 100,
      now: () => {
        clock += 60;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 50,
    });
    assert.equal(slowUnfinished.outcome, 'slow_folder');

    // Sprawling tree that already crossed timeoutMinEntries with queued subdirs warns as large-folder.
    clock = 0;
    const timedOutLarge = await inspectFolderTreeSize(sprawling, {
      concurrency: 1,
      entryThreshold: 100,
      now: () => {
        clock += 60;
        return clock;
      },
      timeBudgetMs: 100,
      timeoutMinEntries: 2,
    });
    assert.equal(timedOutLarge.outcome, 'large_folder');
  });
});
