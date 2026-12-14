import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { withProjectPathLock } from './project-path-lock.ts';
import { runWithFolderRoot, registerProjectFolderAsync } from './folder.ts';
import { saveFileContent } from './file-save.ts';
import { moveProjectFile, deleteProjectFile } from './project-file-mutations.ts';
import { textVersion } from './text-file-transaction.ts';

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
  fs.symlinkSync(dirSub, linkToSub);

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
