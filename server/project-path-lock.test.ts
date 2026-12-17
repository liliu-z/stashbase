import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withProjectPathLock } from './project-path-lock.ts';
import {
  clearCurrentFolder,
  openProjectFolder,
  registerProjectFolderAsync,
  runWithFolderRoot,
  runWithWindowId,
} from './folder.ts';
import { createTextExclusiveAsync } from './active-file-operations.ts';
import { writeFileAtomicAsync } from './atomic-write.ts';
import { withGuardedActiveFolder } from './http.ts';
import { saveFileContent } from './file-save.ts';
import { moveProjectFile, deleteProjectFile } from './project-file-mutations.ts';
import { textVersion } from './text-file-transaction.ts';
import { DIRECTORY_LINK } from './__tests__/filesystem-links.ts';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test('ProjectPathLock enforces entry, multi-path, subtree, alias, re-entrancy, and cross-project concurrency', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-path-lock-'));
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  const dirSub = path.join(projA, 'sub');
  fs.mkdirSync(dirSub, { recursive: true });
  fs.mkdirSync(projB, { recursive: true });
  const linkToSub = path.join(projA, 'sub-link');
  fs.symlinkSync(dirSub, linkToSub, DIRECTORY_LINK);

  try {
    // 1. Symmetric multi-path locks (A -> B and B -> A) serialize without deadlocking.
    const events: string[] = [];
    const firstEntered = deferred();
    const releaseFirst = deferred();
    const fileA = path.join(projA, 'a.md');
    const fileB = path.join(projA, 'b.md');
    const moveAB = withProjectPathLock(
      [{ path: fileA, kind: 'entry' }, { path: fileB, kind: 'entry' }],
      async () => {
        events.push('ab:start');
        firstEntered.resolve();
        await releaseFirst.promise;
        // Nested re-entrant acquisition on an owned entry does not deadlock.
        await withProjectPathLock([{ path: fileA, kind: 'entry' }], async () => {
          events.push('ab:reentrant');
        });
        events.push('ab:end');
      },
    );
    await firstEntered.promise;
    const moveBA = withProjectPathLock(
      [{ path: fileB, kind: 'entry' }, { path: fileA, kind: 'entry' }],
      async () => { events.push('ba:start'); events.push('ba:end'); },
    );
    // Unrelated project runs concurrently while projA is locked.
    let projBCompletedWhileALocked = false;
    await withProjectPathLock([{ path: path.join(projB, 'note.md'), kind: 'entry' }], async () => {
      projBCompletedWhileALocked = true;
    });
    assert.equal(projBCompletedWhileALocked, true);
    assert.deepEqual(events, ['ab:start']);
    releaseFirst.resolve();
    await Promise.all([moveAB, moveBA]);
    assert.deepEqual(events, ['ab:start', 'ab:reentrant', 'ab:end', 'ba:start', 'ba:end']);

    // 2. Subtree lock excludes descendant entries, including via symlink aliases, and allows re-entrant child locks.
    const subEvents: string[] = [];
    const subEntered = deferred();
    const releaseSub = deferred();
    const subtreeTask = withProjectPathLock([{ path: dirSub, kind: 'subtree' }], async () => {
      subEvents.push('subtree:start');
      subEntered.resolve();
      await releaseSub.promise;
      await withProjectPathLock([{ path: path.join(linkToSub, 'child.md'), kind: 'entry' }], async () => {
        subEvents.push('subtree:reentrant-alias');
      });
      subEvents.push('subtree:end');
    });
    await subEntered.promise;
    const childViaAlias = withProjectPathLock([{ path: path.join(linkToSub, 'child.md'), kind: 'entry' }], async () => {
      subEvents.push('child-alias:run');
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(subEvents, ['subtree:start']);
    releaseSub.resolve();
    await Promise.all([subtreeTask, childViaAlias]);
    assert.deepEqual(subEvents, ['subtree:start', 'subtree:reentrant-alias', 'subtree:end', 'child-alias:run']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent save on a.md and move a.md -> b.md serialize cleanly without resurrecting a.md', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-save-move-race-'));
  try {
    await registerProjectFolderAsync(root);
    const aPath = path.join(root, 'a.md');
    const bPath = path.join(root, 'b.md');
    fs.writeFileSync(aPath, 'v1', 'utf8');
    const v1 = textVersion('v1');

    // Run save(a.md) and move(a.md -> b.md) concurrently; whichever runs first,
    // the second observes a coherent disk state instead of interleaving.
    const outcomes = await Promise.allSettled([
      runWithFolderRoot(root, () => saveFileContent('a.md', 'v2', { baseVersion: v1 })),
      moveProjectFile(aPath, bPath, { cascade: false }),
    ]);

    const saveOutcome = outcomes[0]!;
    const moveOutcome = outcomes[1]!;
    assert.equal(moveOutcome.status, 'fulfilled');
    if (saveOutcome.status === 'fulfilled') {
      // Save ran before move: a.md is gone and b.md has v2!
      assert.equal(fs.existsSync(aPath), false);
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'v2');
    } else {
      // Move ran before save: save was rejected with FILE_CHANGED and a.md was NOT resurrected!
      assert.equal((saveOutcome.reason as { code?: unknown })?.code, 'FILE_CHANGED');
      assert.equal(fs.existsSync(aPath), false);
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'v1');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent create b.md and move a.md -> b.md never overwrite the created file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-create-move-race-'));
  try {
    await registerProjectFolderAsync(root);
    const aPath = path.join(root, 'a.md');
    const bPath = path.join(root, 'b.md');
    fs.writeFileSync(aPath, 'from-a', 'utf8');

    const outcomes = await Promise.allSettled([
      moveProjectFile(aPath, bPath, { cascade: false }),
      runWithFolderRoot(root, () => saveFileContent('b.md', 'brand-new-b', { baseVersion: 'absent' })),
    ]);

    const moveOutcome = outcomes[0]!;
    const createOutcome = outcomes[1]!;
    // Exactly one must succeed and the other must reject with conflict (409 / FILE_CHANGED).
    const fulfilledCount = outcomes.filter((o) => o.status === 'fulfilled').length;
    assert.equal(fulfilledCount, 1);
    if (moveOutcome.status === 'fulfilled') {
      assert.equal(createOutcome.status, 'rejected');
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'from-a');
      assert.equal(fs.existsSync(aPath), false);
    } else {
      assert.equal(createOutcome.status, 'fulfilled');
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'brand-new-b');
      assert.equal(fs.readFileSync(aPath, 'utf8'), 'from-a');
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent delete and save on the same file serialize without resurrecting a deleted file', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-delete-save-race-'));
  try {
    await registerProjectFolderAsync(root);
    const aPath = path.join(root, 'a.md');
    fs.writeFileSync(aPath, 'v1', 'utf8');
    const v1 = textVersion('v1');

    const outcomes = await Promise.allSettled([
      deleteProjectFile(aPath),
      runWithFolderRoot(root, () => saveFileContent('a.md', 'v2', { baseVersion: v1 })),
    ]);
    assert.equal(outcomes[0]!.status, 'fulfilled');
    if (outcomes[1]!.status === 'rejected') {
      assert.equal((outcomes[1]!.reason as { code?: unknown })?.code, 'FILE_CHANGED');
    }
    // Either way, delete won cleanly when it ran first, or ran after save: file must be deleted.
    assert.equal(fs.existsSync(aPath), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('window project switch while waiting on a path lock never deletes a folder in the newer project (P0-1)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cross-project-delete-'));
  const projA = path.join(root, 'proj-a');
  const projB = path.join(root, 'proj-b');
  const aNotes = path.join(projA, 'notes');
  const bNotes = path.join(projB, 'notes');
  fs.mkdirSync(aNotes, { recursive: true });
  fs.mkdirSync(bNotes, { recursive: true });
  fs.writeFileSync(path.join(aNotes, 'a.md'), 'from A', 'utf8');
  fs.writeFileSync(path.join(bNotes, 'b.md'), 'from B', 'utf8');

  const lockHeld = deferred();
  const releaseLock = deferred();
  try {
    await runWithWindowId('win-switch', async () => {
      await openProjectFolder(projA);
      // Hold a lock on A/notes so the incoming guarded request must wait.
      const holder = withProjectPathLock([{ path: aNotes, kind: 'subtree' }], async () => {
        lockHeld.resolve();
        await releaseLock.promise;
      });
      await lockHeld.promise;

      const fakeRes = {
        headersSent: false,
        statusCode: 200,
        status(code: number) { fakeRes.statusCode = code; return fakeRes; },
        json() { fakeRes.headersSent = true; return fakeRes; },
      };
      const req = { query: { folder: projA } } as never;
      const res = fakeRes as never;

      // Start the guarded folder delete while window is on A.
      const deleting = withGuardedActiveFolder(req, res, async () => {
        await withProjectPathLock([{ path: aNotes, kind: 'subtree' }], async () => {
          const { deleteFolderAsync } = await import('./active-file-operations.ts');
          await deleteFolderAsync('notes');
        });
      });

      // Switch the SAME window to B while the delete is waiting on the lock.
      await openProjectFolder(projB);
      releaseLock.resolve();
      await Promise.all([holder, deleting]);

      assert.equal(fs.existsSync(aNotes), false, 'A/notes should be deleted');
      assert.equal(fs.existsSync(path.join(bNotes, 'b.md')), true, 'B/notes must remain untouched');
    });
  } finally {
    clearCurrentFolder('win-switch');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('concurrent createTextExclusiveAsync (New Note) and moveProjectFile serialize without overwriting (P0-2)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-new-note-move-race-'));
  try {
    await registerProjectFolderAsync(root);
    const aPath = path.join(root, 'a.md');
    const bPath = path.join(root, 'b.md');
    fs.writeFileSync(aPath, 'Original', 'utf8');

    const [created, moved] = await Promise.allSettled([
      runWithFolderRoot(root, () => createTextExclusiveAsync('b.md', 'another draft')),
      moveProjectFile(aPath, bPath, { cascade: false }),
    ]);

    const didCreate = created.status === 'fulfilled' && created.value === true;
    const didMove = moved.status === 'fulfilled';
    assert.equal(Number(didCreate) + Number(didMove), 1, 'exactly one of create or move may claim b.md');
    if (didCreate) {
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'another draft');
      assert.equal(fs.readFileSync(aPath, 'utf8'), 'Original');
    } else {
      assert.equal(fs.readFileSync(bPath, 'utf8'), 'Original');
      assert.equal(fs.existsSync(aPath), false);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('exclusive atomic publish refuses to overwrite a file created externally after beforeRename (P0-2)', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-exclusive-publish-'));
  const target = path.join(root, '.schedules.json');
  try {
    await assert.rejects(
      () => writeFileAtomicAsync(target, '{"tasks":[{"id":"mine"}]}', {
        exclusive: true,
        beforeRename: async () => {
          // Simulate an external process creating the target after recheck, right before publish.
          fs.writeFileSync(target, '{"tasks":[{"id":"external"}]}', 'utf8');
        },
      }),
      (err: NodeJS.ErrnoException) => err.code === 'EEXIST',
    );
    assert.equal(fs.readFileSync(target, 'utf8'), '{"tasks":[{"id":"external"}]}');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
