import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectSourceCandidates } from './conversion.ts';
import { clearRecord, markCancelled, readAll } from './conversion-status.ts';
import { deleteDerivedForSource, derivedNoteFor, knownDerivedSourcesUnderFolder, registerDerivedSource } from './derived-store.ts';
import { filesystemPath } from './filesystem-path.ts';
import { buildIndexStatus } from './index-status.ts';
import { hasNoExtractableText, indexableFileSizeError, MAX_INDEXABLE_BYTES } from './indexable.ts';
import {
  cancelFolderSyncsAndWait,
  deleteFolderRuntimeState,
  enqueueFolderSyncOperation,
  getFolderSourceCount,
  getIndexWarning,
  runFolderSyncOperation,
  syncFolderNow,
} from './state.ts';
import { discoverFolderSources, unreadableDirectoryFailures, type FolderSourceInventory } from './sync.ts';
import { getFsChangeCounter } from './watcher.ts';

function tempFolder(t: test.TestContext, name: string): string {
  const folder = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), `stashbase-${name}-`)));
  t.after(async () => {
    await deleteFolderRuntimeState(folder);
    fs.rmSync(folder, { recursive: true, force: true });
  });
  return folder;
}

function relativeSources(root: string, inventory: FolderSourceInventory): string[] {
  return inventory.sources.map((source) => path.relative(root, source).replace(/\\/g, '/')).sort();
}

/** Hold the first scan of `root` until released, and count every scan. */
function gateRootScan(t: test.TestContext, root: string, options: { fail?: NodeJS.ErrnoException } = {}) {
  const state = { scans: 0 };
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, 'readdir', async (candidate: string, ...args: unknown[]) => {
    if (path.resolve(String(candidate)) === path.resolve(root)) {
      state.scans += 1;
      if (state.scans === 1) {
        markStarted();
        await held;
        if (options.fail) throw options.fail;
      }
    }
    return (readdir as Function)(candidate, ...args);
  });
  return { state, started, release };
}

const inventory = (overrides: Partial<FolderSourceInventory> = {}): FolderSourceInventory => ({
  sources: [], unreadableDirectories: [], cancelled: false, inventoryMs: 0, cleanupMs: 0, discoveryMs: 0, ...overrides,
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

test('overlapping sync requests for the same Folder share one scan', async (t) => {
  const root = tempFolder(t, 'share-folder-sync');
  fs.writeFileSync(path.join(root, 'new.md'), 'new source');
  const gate = gateRootScan(t, root);

  const first = syncFolderNow(root, { reason: 'manual sync' });
  await gate.started;
  const second = syncFolderNow(`${root}${path.sep}`, { reason: 'manual sync' });
  gate.release();
  const [firstResult, secondResult] = await Promise.all([first, second]);

  assert.equal(gate.state.scans, 1);
  assert.deepEqual(firstResult, { failed: [] });
  assert.equal(secondResult, firstResult);
  assert.equal(getFolderSourceCount(root), 1);
  fs.writeFileSync(path.join(root, 'second.md'), 'another source');
  await syncFolderNow(root);
  assert.equal(gate.state.scans, 2, 'a later request must read the current disk state again');
  assert.equal(getFolderSourceCount(root), 2);
});

test('a known write queues a fresh scan that later requests can share', async (t) => {
  const folder = tempFolder(t, 'fresh-folder-sync');
  const gate = gateRootScan(t, folder);

  const older = syncFolderNow(folder);
  await gate.started;
  fs.writeFileSync(path.join(folder, 'new.md'), 'written during the older scan');
  const afterWrite = syncFolderNow(folder, { fresh: true });
  const later = syncFolderNow(folder);
  gate.release();
  const [original, fresh, joined] = await Promise.all([older, afterWrite, later]);
  assert.notEqual(original, fresh);
  assert.equal(joined, fresh);
  assert.equal(gate.state.scans, 2);
  assert.equal(getFolderSourceCount(folder), 1);
});

test('joined requests retire together and a new generation does not join them', async (t) => {
  const folder = tempFolder(t, 'retire-shared-sync');
  const gate = gateRootScan(t, folder);

  const older = syncFolderNow(folder);
  await gate.started;
  const joined = syncFolderNow(folder);
  await deleteFolderRuntimeState(folder);
  const current = syncFolderNow(folder);
  gate.release();
  const outcomes = await Promise.all([older, joined, current]);
  assert.deepEqual(outcomes.map(({ cancelled }) => cancelled), [true, true, undefined]);
  assert.equal(gate.state.scans, 2);
});

test('a shared scan failure releases the queue for the next sync', async (t) => {
  const folder = tempFolder(t, 'retry-shared-sync');
  const failure = Object.assign(new Error('controlled scan failure'), { code: 'EIO' });
  const gate = gateRootScan(t, folder, { fail: failure });

  const both = Promise.allSettled([syncFolderNow(folder), syncFolderNow(folder)]);
  await gate.started;
  gate.release();
  assert.deepEqual(await both, [
    { status: 'rejected', reason: failure },
    { status: 'rejected', reason: failure },
  ]);
  assert.equal(gate.state.scans, 1);
  assert.equal(getIndexWarning(folder)?.message, failure.message);
  await syncFolderNow(folder);
  assert.equal(gate.state.scans, 2);
  assert.equal(getIndexWarning(folder), null);
});

test('removing Folder runtime state invalidates an in-flight reconcile', async () => {
  const folder = path.join(os.tmpdir(), 'stashbase-removal-cancels-sync');
  let shouldContinue: (() => boolean) | undefined;
  let releaseScan!: () => void;
  const scanGate = new Promise<void>((resolve) => { releaseScan = resolve; });
  let markStarted!: () => void;
  const started = new Promise<void>((resolve) => { markStarted = resolve; });
  const running = runFolderSyncOperation(folder, { reason: 'app boot' }, async (_root, options) => {
    shouldContinue = options?.shouldContinue;
    markStarted();
    await scanGate;
    return inventory({ sources: [path.join(folder, 'note.md')] });
  });
  let result;
  try {
    await started;
    assert.equal(shouldContinue?.(), true);
    await deleteFolderRuntimeState(folder);
    assert.equal(shouldContinue?.(), false);
  } finally {
    releaseScan();
    result = await running;
  }
  assert.equal(result.cancelled, true);
  assert.equal(getFolderSourceCount(folder), 0, 'a retired scan does not record a count');
});

test('Folder removal waits for a running reconcile and cancels it', async (t) => {
  const folder = tempFolder(t, 'removal-waits-sync');
  const gate = gateRootScan(t, folder);
  const running = syncFolderNow(folder);
  await gate.started;
  let removed = false;
  const cancellation = cancelFolderSyncsAndWait(folder).then(() => { removed = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(removed, false, 'removal must not begin cleanup while the scan can still act');
  gate.release();
  await cancellation;
  assert.equal((await running).cancelled, true);
});

test('a partial Folder reconcile retains its directory warning until a successful retry', async (t) => {
  const folder = path.join(os.tmpdir(), 'stashbase-unreadable-directory-warning');
  t.after(() => deleteFolderRuntimeState(folder));
  const unreadable = [{ path: path.join(folder, 'Library'), code: 'EACCES' as const }];
  const discover = async () => inventory({ unreadableDirectories: unreadable });

  const result = await runFolderSyncOperation(folder, { reason: 'manual sync' }, discover);
  assert.equal(result.failed.length, 1);
  assert.match(getIndexWarning(folder)?.message ?? '', /1 folder\(s\) could not be read.*Library:.*EACCES.*kept its prepared text/);
  assert.equal(getIndexWarning(`${folder}-other`), null);

  unreadable.length = 0;
  await runFolderSyncOperation(folder, { reason: 'retry' }, discover);
  assert.equal(getIndexWarning(folder), null);
});

test('status total counts the last scan\'s searchable sources, and a changed count refreshes the tree', async (t) => {
  const folder = tempFolder(t, 'source-count');
  fs.mkdirSync(path.join(folder, '.hidden'));
  fs.mkdirSync(path.join(folder, 'node_modules'));
  for (const name of ['a.md', 'b.txt', 'movie.mp4', '.hidden/c.md', 'node_modules/d.md']) {
    fs.writeFileSync(path.join(folder, name), 'text');
  }
  assert.equal(buildIndexStatus(folder).total, 0, 'nothing is counted before the first scan');
  await syncFolderNow(folder);
  assert.equal(buildIndexStatus(folder).total, 2);

  const unchanged = getFsChangeCounter();
  await syncFolderNow(folder);
  assert.equal(getFsChangeCounter(), unchanged, 'an unchanged scan does not refresh the tree');
  fs.rmSync(path.join(folder, 'b.txt'));
  await syncFolderNow(folder);
  assert.equal(buildIndexStatus(folder).total, 1);
  assert.ok(getFsChangeCounter() > unchanged, 'a scan that lost a source refreshes the tree');
});

test('direct-text admission rejects empty and oversized input', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-direct-admission-'));
  try {
    const empty = path.join(root, 'empty.json');
    const whitespace = path.join(root, 'space.txt');
    const oversized = path.join(root, 'large.json');
    fs.writeFileSync(empty, '');
    fs.writeFileSync(whitespace, '  \n\t');
    fs.closeSync(fs.openSync(oversized, 'w'));
    fs.truncateSync(oversized, MAX_INDEXABLE_BYTES + 1);
    assert.equal(indexableFileSizeError(empty), 'empty file');
    assert.equal(hasNoExtractableText(whitespace), true);
    assert.match(indexableFileSizeError(oversized) ?? '', /too large/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('discovery admits sources beneath a hidden cloud parent while excluding hidden project directories', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cloud-parent-'));
  const root = path.join(scratch, '.shortcut-targets-by-id', 'drive-id', 'Project');
  const nested = path.join(root, '.private', 'OtherProject');
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true });
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(root, 'notes', 'visible.md'), 'ReplaySSM appears here');
  fs.writeFileSync(path.join(root, '.private', 'hidden.md'), 'Do not search this');
  fs.writeFileSync(path.join(nested, 'owned.md'), 'Visible within the nested project');
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  assert.deepEqual(relativeSources(root, await discoverFolderSources(root)), ['notes/visible.md']);
  assert.deepEqual(relativeSources(nested, await discoverFolderSources(nested)), ['owned.md']);
});

test('discovery excludes video while preserving source files and admitting text', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-media-discovery-'));
  try {
    for (const name of ['movie.mp4', 'note.md']) fs.writeFileSync(path.join(root, name), 'source text');
    assert.deepEqual(relativeSources(root, await discoverFolderSources(root)), ['note.md']);
    assert.deepEqual(fs.readdirSync(root).sort(), ['movie.mp4', 'note.md']);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

for (const code of ['EACCES', 'EPERM']) test(`${code} skips only unreadable subtrees, retains their prepared text, and recovers on the next scan`, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-incomplete-scan-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = path.join(root, 'notes');
  fs.mkdirSync(path.join(child, 'nested'), { recursive: true });
  const prepared = path.join(child, 'paper.pdf');
  const unpublished = path.join(child, 'unpublished.pdf');
  const outsidePrepared = path.join(root, 'removed.pdf');
  fs.writeFileSync(path.join(child, 'nested', 'note.md'), 'still present');
  fs.writeFileSync(path.join(root, 'visible.md'), 'readable text');
  for (const pdf of [prepared, unpublished, outsidePrepared]) {
    registerDerivedSource(pdf);
    fs.writeFileSync(derivedNoteFor(pdf), 'previous prepared text');
    markCancelled(pdf);
    t.after(() => { clearRecord(pdf); deleteDerivedForSource(pdf); });
  }
  let denied = true;
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, 'readdir', async (candidate: string, ...args: unknown[]) => {
    if (denied && candidate === child) throw Object.assign(new Error('temporary access denied'), { code });
    return (readdir as Function)(candidate, ...args);
  });
  // Discovery without an explicit partial-inventory handler remains strict.
  await assert.rejects(collectSourceCandidates(root, () => true), { code });

  const partial = await discoverFolderSources(root);
  assert.deepEqual(relativeSources(root, partial), ['visible.md']);
  const failed = await unreadableDirectoryFailures(root, partial.unreadableDirectories);
  assert.equal(failed.length, 1);
  assert.equal(failed[0].name, 'notes');
  assert.match(failed[0].error, new RegExp(code));
  assert.match(failed[0].error, /skipped.*kept its prepared text/);
  for (const pdf of [prepared, unpublished]) {
    assert.equal(fs.readFileSync(derivedNoteFor(pdf), 'utf8'), 'previous prepared text');
    assert.equal(readAll()[filesystemPath.absolute(pdf)]?.status, 'cancelled');
    assert.ok(knownDerivedSourcesUnderFolder(root).includes(filesystemPath.absolute(pdf)));
  }
  assert.equal(fs.existsSync(derivedNoteFor(outsidePrepared)), false);
  assert.equal(readAll()[filesystemPath.absolute(outsidePrepared)], undefined);

  denied = false;
  const recovered = await discoverFolderSources(root);
  assert.deepEqual(recovered.unreadableDirectories, []);
  assert.deepEqual(relativeSources(root, recovered), ['notes/nested/note.md', 'visible.md']);
  for (const pdf of [prepared, unpublished]) {
    assert.equal(fs.existsSync(derivedNoteFor(pdf)), false);
    assert.equal(readAll()[filesystemPath.absolute(pdf)], undefined);
  }
});

test('a child folder moved away mid-scan is treated as gone while the root remains', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-moved-child-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = path.join(root, 'Series');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(child, 'issue.md'), 'moved away');
  fs.writeFileSync(path.join(root, 'visible.md'), 'readable');
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, 'readdir', async (candidate: string, ...args: unknown[]) => {
    // The user moves the folder after the root listing but before it is read.
    if (candidate === child) fs.rmSync(child, { recursive: true });
    return (readdir as Function)(candidate, ...args);
  });
  const result = await discoverFolderSources(root);
  assert.deepEqual(result.unreadableDirectories, []);
  assert.deepEqual(relativeSources(root, result), ['visible.md']);
});

test('a child folder vanishing with its root stops before prepared-text cleanup', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-unmounted-root-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const child = path.join(root, 'Series');
  fs.mkdirSync(child);
  fs.writeFileSync(path.join(root, 'visible.md'), 'readable');
  const prepared = path.join(root, 'missing.pdf');
  registerDerivedSource(prepared);
  fs.writeFileSync(derivedNoteFor(prepared), 'keep while the drive is gone');
  t.after(() => deleteDerivedForSource(prepared));
  const readdir = fs.promises.readdir.bind(fs.promises);
  t.mock.method(fs.promises, 'readdir', async (candidate: string, ...args: unknown[]) => {
    // An unmounted drive takes the whole project with it.
    if (candidate === child) fs.rmSync(root, { recursive: true });
    return (readdir as Function)(candidate, ...args);
  });
  await assert.rejects(discoverFolderSources(root), { code: 'ENOENT' });
  assert.equal(fs.readFileSync(derivedNoteFor(prepared), 'utf8'), 'keep while the drive is gone');
});

for (const [location, code] of [['root', 'EACCES'], ['root', 'EPERM'], ['child', 'EIO']]) {
  test(`${location} scan failure ${code} still stops before prepared-text cleanup`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-fatal-scan-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const child = path.join(root, 'notes');
    fs.mkdirSync(child);
    fs.writeFileSync(path.join(root, 'visible.md'), 'readable');
    const prepared = path.join(root, 'missing.pdf');
    registerDerivedSource(prepared);
    fs.writeFileSync(derivedNoteFor(prepared), 'keep on failed scan');
    t.after(() => deleteDerivedForSource(prepared));
    const readdir = fs.promises.readdir.bind(fs.promises);
    t.mock.method(fs.promises, 'readdir', async (candidate: string, ...args: unknown[]) => {
      if (candidate === (location === 'root' ? root : child)) throw Object.assign(new Error('scan failed'), { code });
      return (readdir as Function)(candidate, ...args);
    });
    await assert.rejects(discoverFolderSources(root), { code });
    assert.equal(fs.readFileSync(derivedNoteFor(prepared), 'utf8'), 'keep on failed scan');
  });
}

test('P3-12: searchable source discovery counts tables (CSV/TSV/XLSX/ODS) while keeping them out of auto-conversion', async (t) => {
  const { odsSpreadsheetFixture, spreadsheetFixture } = await import('./__tests__/spreadsheet-fixtures.ts');
  const { writeAppConfigStrict } = await import('./app-config.ts');
  const { grepFolder } = await import('./retrieval/grep.ts');
  const { isAutoConvertibleSource } = await import('./conversion-dispatch.ts');

  const folder = tempFolder(t, 'tables-count');
  fs.mkdirSync(path.join(folder, '.hidden'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'nested-project'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'clients.csv'), 'Client\nAcme GmbH\n');
  fs.writeFileSync(path.join(folder, 'model.xlsx'), spreadsheetFixture());
  fs.writeFileSync(path.join(folder, 'spareparts.ods'), odsSpreadsheetFixture());
  fs.writeFileSync(path.join(folder, '~$model.xlsx'), spreadsheetFixture());
  fs.writeFileSync(path.join(folder, '.hidden', 'secret.csv'), 'Client\nHidden\n');
  fs.writeFileSync(path.join(folder, 'photo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  fs.writeFileSync(path.join(folder, 'nested-project', 'owned.csv'), 'Client\nNested\n');

  const nestedRoot = path.join(folder, 'nested-project');
  const openedAt = '2026-01-01T00:00:00Z';
  writeAppConfigStrict({ recentFolders: [{ path: folder, openedAt }, { path: nestedRoot, openedAt }] });
  t.after(() => writeAppConfigStrict({ recentFolders: [] }));

  await syncFolderNow(folder);
  const status = buildIndexStatus(folder);
  // clients.csv + model.xlsx + spareparts.ods = 3; excludes ~$ lock, .hidden, nested project, un-OCR'd image.
  assert.equal(status.total, 3);
  assert.deepEqual(status.pendingConversions, [], 'tables must never enter PDF/DOCX extraction queue');
  assert.equal(isAutoConvertibleSource('clients.csv'), false);
  assert.equal(isAutoConvertibleSource('model.xlsx'), false);
  assert.equal(isAutoConvertibleSource('spareparts.ods'), false);

  // Matches what grep actually finds.
  assert.deepEqual((await grepFolder('Acme GmbH', folder, { caseStrict: false, wholeWord: false })).files.map((f) => f.path), ['clients.csv']);
  assert.deepEqual((await grepFolder('2469', folder, { caseStrict: false, wholeWord: false })).files.map((f) => f.path), ['model.xlsx']);
  assert.deepEqual((await grepFolder('Rotterdam', folder, { caseStrict: false, wholeWord: false })).files.map((f) => f.path), ['spareparts.ods']);

  // An on-demand OCR'd image is counted just as search scans it.
  const photoAbs = path.join(folder, 'photo.png');
  registerDerivedSource(photoAbs);
  fs.writeFileSync(derivedNoteFor(photoAbs), 'OCR text', 'utf8');
  t.after(() => deleteDerivedForSource(photoAbs));
  await syncFolderNow(folder, { fresh: true });
  assert.equal(buildIndexStatus(folder).total, 4);

  // Deleting a table updates the count on re-discovery.
  fs.rmSync(path.join(folder, 'clients.csv'));
  await syncFolderNow(folder, { fresh: true });
  assert.equal(buildIndexStatus(folder).total, 3);
});
