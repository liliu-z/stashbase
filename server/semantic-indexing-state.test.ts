import assert from 'node:assert/strict';
import os from 'node:os';
import fs from 'node:fs';
import { syncIndex, type FolderSourceInventory } from './sync.ts';
import path from 'node:path';
import test from 'node:test';
import {
  cancelFolderSyncsAndWait,
  deleteFolderRuntimeState,
  enqueueFolderSyncOperation,
  getIndexWarning,
  indexer,
  runFolderSyncOperation,
  syncFolderNow,
} from './state.ts';
import type { Indexer } from './indexer.ts';
import { filesystemPath } from './filesystem-path.ts';
import { MfsDaemonRetiringError } from './mfs-daemon.ts';
import { createProjectOperations } from './project-operations/index.ts';

const noSources = async (): Promise<FolderSourceInventory> => ({
  sources: [], unreadableDirectories: [], cancelled: false, inventoryMs: 0, cleanupMs: 0, discoveryMs: 0,
});

test('a Folder reconcile discovers sources before binding the index, so an unavailable index cannot stop preparation', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-discover-without-index-'));
  t.after(async () => { await deleteFolderRuntimeState(folder); fs.rmSync(folder, { recursive: true, force: true }); });
  const events: string[] = [];
  await assert.rejects(runFolderSyncOperation(folder, { reason: 'manual sync' }, {
    indexer: {} as Indexer,
    discover: async () => { events.push('discover'); return noSources(); },
    bind: async () => { events.push('bind'); throw new Error('MFS daemon exited (code=9, signal=null)'); },
    sync: async () => { events.push('sync'); return { added: [], modified: [], removed: [], failed: [] }; },
  }), /MFS daemon exited/);
  assert.deepEqual(events, ['discover', 'bind']);
  assert.match(getIndexWarning(folder)?.message ?? '', /MFS daemon exited/);
});

test('Folder sync operations are serialized', async () => {
  const events: string[] = [];
  let releaseOlder!: () => void;
  const olderGate = new Promise<void>((resolve) => { releaseOlder = resolve; });
  const older = enqueueFolderSyncOperation('folder-race', async () => {
    events.push('older-start');
    await olderGate;
    events.push('older-finish');
  });
  const newer = enqueueFolderSyncOperation('folder-race', async () => {
    events.push('newer-start');
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(events, ['older-start']);
  releaseOlder();
  await Promise.all([older, newer]);
  assert.deepEqual(events, ['older-start', 'older-finish', 'newer-start']);
});

test('overlapping sync requests for the same Folder receive one reconcile result', async (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-share-folder-sync-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'new.md'), 'new source');
  let startScan!: () => void;
  let releaseScan!: () => void;
  const scanning = new Promise<void>((resolve) => { startScan = resolve; });
  const gate = new Promise<void>((resolve) => { releaseScan = resolve; });
  let scans = 0;
  t.mock.method(indexer, 'bindFolder', async () => undefined);
  t.mock.method(indexer, 'listDocuments', async () => {
    scans++;
    startScan();
    await gate;
    return scans === 1 ? [] : [path.join(root, 'new.md')];
  });
  t.mock.method(indexer, 'upsertFile', async () => ({ outcome: scans === 1 ? 'added' : 'unchanged' }));

  const first = syncFolderNow(root, { reason: 'manual sync' });
  await scanning;
  const second = syncFolderNow(`${root}${path.sep}`, { reason: 'manual sync' });
  releaseScan();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(scans, 1);
  assert.deepEqual(firstResult.added, ['new.md']);
  assert.deepEqual(secondResult, firstResult);
  assert.deepEqual((await syncFolderNow(root)).added, [], 'a later request must read the current disk state again');
  assert.equal(scans, 2);
});

test('a known write queues a fresh scan that later requests can share', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-fresh-folder-sync-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  let releaseScan!: () => void;
  let markStarted!: () => void;
  const held = new Promise<void>((resolve) => { releaseScan = resolve; });
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let scans = 0;
  const status = {
    total: 1, indexed: 1, pendingCount: 0, pending: [], orphanedCount: 0, orphaned: [],
    upToDate: true, indexReady: true,
  };
  const operations = createProjectOperations({
    normalizeSearchScope: async () => ({ folderRoot: folder }),
    indexStatus: async () => status,
  });
  t.mock.method(indexer, 'bindFolder', async () => undefined);
  t.mock.method(indexer, 'listDocuments', async () => {
    if (++scans === 1) {
      markStarted();
      await held;
    }
    return [];
  });
  t.mock.method(indexer, 'upsertFile', async () => ({ outcome: 'added' }));

  const older = syncFolderNow(folder);
  await started;
  fs.writeFileSync(path.join(folder, 'new.md'), 'written during the older scan');
  const reindex = operations.reindex({ folder });
  // Let MCP resolve its folder and enqueue before sending the other requests.
  await new Promise<void>((resolve) => setImmediate(resolve));
  const afterWrite = syncFolderNow(folder, { fresh: true });
  const later = syncFolderNow(folder);
  releaseScan();
  const [original, mcp, fresh, joined] = await Promise.all([older, reindex, afterWrite, later]);
  assert.deepEqual(original.added, []);
  assert.deepEqual(fresh.added, ['new.md']);
  assert.deepEqual(mcp, { folders: [{ folder, ...fresh }], ...status });
  assert.deepEqual(joined, fresh);
  assert.equal(scans, 2);
});

test('joined requests retire together and a new generation does not join them', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-retire-shared-sync-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  let markStarted!: () => void;
  let releaseBind!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const held = new Promise<void>((resolve) => { releaseBind = resolve; });
  let binds = 0;
  t.mock.method(indexer, 'bindFolder', async () => {
    if (++binds === 1) {
      markStarted();
      await held;
    }
  });
  t.mock.method(indexer, 'listDocuments', async () => []);

  const older = syncFolderNow(folder);
  await started;
  const joined = syncFolderNow(folder);
  await deleteFolderRuntimeState(folder);
  const current = syncFolderNow(folder);
  releaseBind();
  const outcomes = await Promise.all([older, joined, current]);
  assert.deepEqual(outcomes.map(({ cancelled }) => cancelled), [true, true, undefined]);
  assert.equal(binds, 2);
});

test('a shared bind failure releases the queue for the next sync', async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-retry-shared-sync-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const failure = new Error('controlled bind failure');
  let binds = 0;
  t.mock.method(indexer, 'bindFolder', async () => {
    if (++binds === 1) throw failure;
  });
  t.mock.method(indexer, 'listDocuments', async () => []);

  assert.deepEqual(await Promise.allSettled([syncFolderNow(folder), syncFolderNow(folder)]), [
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
  assert.equal(binds, 1);
  assert.equal(getIndexWarning(folder)?.message, failure.message);
  await syncFolderNow(folder);
  assert.equal(binds, 2);
  assert.equal(getIndexWarning(folder), null);
});

test('removing Folder runtime state invalidates an in-flight reconcile', async () => {
  const folder = path.join(os.tmpdir(), 'stashbase-removal-cancels-sync');
  let shouldContinue: (() => boolean) | undefined;
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const deps = {
    indexer: {} as Indexer,
    bind: async () => undefined,
    discover: noSources,
    sync: async (_indexer: Indexer, _root: string, options?: { shouldContinue?: () => boolean }) => {
      shouldContinue = options?.shouldContinue;
      markStarted();
      await syncGate;
      throw new Error('MFS daemon closing');
    },
  };
  const running = runFolderSyncOperation(folder, { reason: 'app boot' }, deps);
  let result;
  try {
    await started;
    assert.equal(shouldContinue?.(), true);
    await deleteFolderRuntimeState(folder);
    assert.equal(shouldContinue?.(), false);
  } finally {
    releaseSync();
    result = await running;
  }
  assert.equal(result.cancelled, true);
});

for (const stage of ['upsert', 'delete'] as const) test(`a live Folder reconcile retries daemon retirement during ${stage}`, async (t) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-sync-retirement-'));
  t.after(() => fs.rmSync(folder, { recursive: true, force: true }));
  const source = path.join(folder, 'note.md');
  fs.writeFileSync(source, 'current source');
  let bindCalls = 0;
  let interrupted = false;
  const interruptOnce = () => { if (!interrupted) { interrupted = true; throw new MfsDaemonRetiringError(); } };
  const result = await runFolderSyncOperation(folder, { reason: 'project reconcile' }, {
    indexer: {
      listDocuments: async () => stage === 'delete' ? [path.join(folder, 'removed.md')] : [],
      deleteFile: async () => interruptOnce(),
      upsertFile: async () => { if (stage === 'upsert') interruptOnce(); return { outcome: 'added' }; },
    } as unknown as Indexer,
    bind: async () => { bindCalls += 1; },
    sync: syncIndex,
  });
  assert.equal(result.cancelled, undefined);
  assert.equal(bindCalls, 2);
  assert.deepEqual(result.failed, []);
  assert.deepEqual(result.added, ['note.md']);
});

test('a Folder reconcile rebinds once when runtime reset drops the binding', async () => {
  const folder = path.join(os.tmpdir(), 'stashbase-live-sync-through-binding-reset');
  let bindCalls = 0;
  let syncCalls = 0;
  const result = await runFolderSyncOperation(folder, { reason: 'runtime reset' }, {
    indexer: {} as Indexer,
    bind: async () => { bindCalls += 1; },
    discover: noSources,
    sync: async () => {
      syncCalls += 1;
      if (syncCalls === 1) return {
        added: [], modified: [], removed: [],
        failed: [{ name: path.join(folder, 'paper.pdf'), error: `no bound root matches path '${path.join(folder, 'paper.pdf')}'; call bind_root first` }],
      };
      return { added: ['paper.pdf'], modified: [], removed: [], failed: [] };
    },
  });
  assert.deepEqual(result.failed, []);
  assert.equal(bindCalls, 2);
  assert.equal(syncCalls, 2);
});

test('a partial Folder reconcile retains its directory warning until a successful retry', async (t) => {
  const folder = path.join(os.tmpdir(), 'stashbase-unreadable-directory-warning');
  t.after(() => deleteFolderRuntimeState(folder));
  const failed = [{ name: 'Library', error: 'Directory could not be read (EACCES). Existing index retained.' }];
  const deps = {
    indexer: {} as Indexer,
    bind: async () => undefined,
    discover: noSources,
    sync: async () => ({ added: ['readable.md'], modified: [], removed: [], failed }),
  };

  const result = await runFolderSyncOperation(folder, { reason: 'manual sync' }, deps);
  assert.deepEqual(result.added, ['readable.md']);
  assert.match(getIndexWarning(folder)?.message ?? '', /file\(s\) or folder\(s\).*Library:.*EACCES.*Existing index retained/);
  assert.equal(getIndexWarning(`${folder}-other`), null);

  failed.length = 0;
  await runFolderSyncOperation(folder, { reason: 'retry' }, deps);
  assert.equal(getIndexWarning(folder), null);
});

test('Folder removal interrupts an unresponsive reconcile before waiting', async () => {
  const folder = path.join(os.tmpdir(), 'stashbase-removal-interrupts-sync');
  let releaseSync!: () => void;
  const syncGate = new Promise<void>((resolve) => { releaseSync = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  let interruptCalls = 0;
  const running = enqueueFolderSyncOperation(filesystemPath.identity(folder), async () => {
    markStarted();
    await syncGate;
  });
  await started;
  const cancellation = cancelFolderSyncsAndWait(folder, async () => {
    interruptCalls += 1;
    releaseSync();
  });
  const settledQuickly = await Promise.race([
    cancellation.then(() => true),
    new Promise<false>((resolve) => setTimeout(() => resolve(false), 50)),
  ]);
  if (!settledQuickly) releaseSync();
  await Promise.allSettled([running, cancellation]);
  assert.equal(settledQuickly, true);
  assert.equal(interruptCalls, 1);
});
