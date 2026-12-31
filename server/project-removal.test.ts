import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { BUILT_IN_AGENT_ADAPTERS } from './agent-adapters.ts';
import { readAppConfigStrict, writeAppConfigStrict } from './app-config.ts';
import { registerAgentAdapter } from './agent-registry.ts';
import { markFailed, readAll } from './conversion-status.ts';
import {
  derivedBatchesFor,
  derivedDir,
  derivedNoteFor,
  flushDerivedManifestAsync,
  publishDerivedBlobAsync,
  registerDerivedSource,
} from './derived-store.ts';
import {
  beginProjectFolderRemovalAsync,
  clearCurrentFolder,
  openProjectFolder,
  registerProjectFolderAsync,
  removeRecentAsync,
  runWithWindowId,
} from './folder.ts';
import { filesystemPath } from './filesystem-path.ts';
import { fileSyncDirectory } from './local-data.ts';
import { LocalSyncStore } from './file-sync/store.ts';
import {
  getFolderPreparationPolicy,
  setFolderPreparationPolicy,
} from './preparation-policy.ts';
import { closeStateDb } from './state-db.ts';
import {
  externalVolumeRoot,
  isConfirmedMissingProjectDirectoryAsync,
  mount,
} from './routes/project.ts';

test('removing a parent preserves nested project preparation, failures, and runtime scope', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-remove-parent-'));
  const parent = filesystemPath.absolute(path.join(scratch, 'Parent'));
  const child = filesystemPath.absolute(path.join(parent, 'Child'));
  const absent = filesystemPath.absolute(path.join(parent, 'Absent'));
  fs.mkdirSync(child, { recursive: true });
  fs.mkdirSync(absent);
  for (const folder of [parent, child, absent]) await registerProjectFolderAsync(folder);
  const stops: Array<[string, string]> = [];
  for (const adapter of BUILT_IN_AGENT_ADAPTERS) {
    registerAgentAdapter({ ...adapter, stopFolder: (folder) => { stops.push([adapter.id, folder]); } });
  }
  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeStateDb();
    for (const adapter of BUILT_IN_AGENT_ADAPTERS) registerAgentAdapter(adapter);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const prepared = new Map<string, string>();
  for (const folder of [parent, child, absent]) {
    const source = filesystemPath.join(folder, 'paper.pdf');
    fs.writeFileSync(source, 'source');
    registerDerivedSource(source);
    const note = derivedNoteFor(source);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, 'prepared text\n<!-- stashbase-pdf-conversion: complete -->');
    markFailed(source, 'fixture failure');
    prepared.set(folder, note);
  }
  fs.rmSync(absent, { recursive: true });
  const release = await beginProjectFolderRemovalAsync(parent);
  await assert.rejects(beginProjectFolderRemovalAsync(child), { code: 'FOLDER_REMOVING' });
  await assert.rejects(registerProjectFolderAsync(path.join(parent, 'New')), { code: 'FOLDER_REMOVING' });
  release();
  const response = await fetch(`http://127.0.0.1:${address.port}/api/projects/remove`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: parent }),
  });
  assert.equal(response.status, 200);
  const registry = await response.json() as { recent: Array<{ path: string }> };
  assert.deepEqual(registry.recent.map((row) => row.path).sort(), [child, absent].sort());
  assert.deepEqual(stops.map(([id]) => id).sort(), ['antigravity', 'claude', 'codex', 'stashbase']);
  assert.ok(stops.every(([, folder]) => folder === parent));
  assert.equal(fs.existsSync(prepared.get(parent)!), false);
  for (const retained of [child, absent]) {
    assert.match(fs.readFileSync(prepared.get(retained)!, 'utf8'), /prepared text/);
    assert.equal(readAll()[filesystemPath.join(retained, 'paper.pdf')]?.status, 'failed');
  }
  assert.equal(readAll()[filesystemPath.join(parent, 'paper.pdf')], undefined);
  assert.equal(fs.existsSync(filesystemPath.join(parent, 'paper.pdf')), true);
});

test('prune-missing removes deleted projects, cleans derived notes/blobs/partials/state, and protects active & healthy projects', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-prune-missing-'));
  const healthy = filesystemPath.absolute(path.join(scratch, 'Healthy'));
  const missing = filesystemPath.absolute(path.join(scratch, 'Deleted'));
  const missingNested = filesystemPath.absolute(path.join(missing, 'Nested'));
  const activeMissing = filesystemPath.absolute(path.join(scratch, 'OpenElsewhere'));
  fs.mkdirSync(healthy, { recursive: true });
  fs.mkdirSync(missingNested, { recursive: true });
  fs.mkdirSync(activeMissing, { recursive: true });

  writeAppConfigStrict({
    agentPreferences: [
      { scope: healthy, agent: 'claude' },
      { scope: missing, agent: 'codex' },
      { scope: missingNested, agent: 'codex' },
    ],
    scheduledTasks: [
      { scope: missing, tasks: {} },
    ],
  });
  for (const folder of [healthy, missing, missingNested, activeMissing]) {
    await registerProjectFolderAsync(folder);
  }
  await runWithWindowId('other-window', () => openProjectFolder(activeMissing));

  // Shared PDF bytes across healthy + missing, plus unique PDF in missing,
  // unique PDF in nested missing, and an interrupted WAV partial transcript.
  const sharedBytes = Buffer.from('%PDF-1.4 shared document bytes');
  const healthySharedPdf = filesystemPath.join(healthy, 'shared.pdf');
  const missingSharedPdf = filesystemPath.join(missing, 'shared.pdf');
  const missingUniquePdf = filesystemPath.join(missing, 'unique.pdf');
  const nestedPdf = filesystemPath.join(missingNested, 'nested.pdf');
  const missingAudio = filesystemPath.join(missing, 'voice.wav');
  fs.writeFileSync(healthySharedPdf, sharedBytes);
  fs.writeFileSync(missingSharedPdf, sharedBytes);
  fs.writeFileSync(missingUniquePdf, Buffer.from('%PDF-1.4 unique missing bytes'));
  fs.writeFileSync(nestedPdf, Buffer.from('%PDF-1.4 nested missing bytes'));
  fs.writeFileSync(missingAudio, Buffer.from('RIFF....WAVE'));

  for (const source of [healthySharedPdf, missingSharedPdf, missingUniquePdf, nestedPdf]) {
    registerDerivedSource(source);
    const note = derivedNoteFor(source);
    fs.mkdirSync(path.dirname(note), { recursive: true });
    fs.writeFileSync(note, `extracted ${path.basename(source)}\n<!-- stashbase-pdf-conversion: complete -->`);
    await publishDerivedBlobAsync(source, note);
  }
  await flushDerivedManifestAsync();
  const missingBatchDir = derivedBatchesFor(missingUniquePdf);
  fs.mkdirSync(missingBatchDir, { recursive: true });
  fs.writeFileSync(path.join(missingBatchDir, 'batch-1.md'), 'partial batch');
  const audioPartial = `${derivedNoteFor(missingAudio)}.partial`;
  fs.writeFileSync(audioPartial, '[00:01] partial transcript');
  markFailed(missingAudio, 'interrupted');
  markFailed(nestedPdf, 'nested failure');
  setFolderPreparationPolicy(missing, 'approved');
  setFolderPreparationPolicy(healthy, 'approved');

  const manifestBefore = JSON.parse(fs.readFileSync(path.join(derivedDir(), 'manifest.json'), 'utf8')) as Record<string, { sourceAbs: string; contentHash?: string }>;
  const blobFor = (src: string) => {
    const entry = Object.values(manifestBefore).find((row) => filesystemPath.equal(row.sourceAbs, src));
    assert.ok(entry?.contentHash, `expected contentHash for ${src}`);
    return path.join(derivedDir(), 'blobs', `${entry.contentHash}.md`);
  };
  const sharedBlob = blobFor(healthySharedPdf);
  const uniqueBlob = blobFor(missingUniquePdf);
  const nestedBlob = blobFor(nestedPdf);
  assert.equal(fs.existsSync(sharedBlob), true);
  assert.equal(fs.existsSync(uniqueBlob), true);
  assert.equal(fs.existsSync(nestedBlob), true);

  // Delete `missing` (along with `missingNested`) and `activeMissing` from disk.
  fs.rmSync(missing, { recursive: true, force: true });
  fs.rmSync(activeMissing, { recursive: true, force: true });

  const app = express();
  app.use(express.json());
  mount(app);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    clearCurrentFolder('other-window');
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeStateDb();
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const response = await fetch(`http://127.0.0.1:${address.port}/api/projects/prune-missing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as {
    removed: string[];
    snapshot: { recent: Array<{ path: string }> };
  };
  assert.deepEqual(payload.removed.sort(), [missing, missingNested].sort());
  assert.deepEqual(payload.snapshot.recent.map((row) => row.path).sort(), [activeMissing, healthy].sort());

  // Derived text, batches, partial transcript, and unreferenced blobs for
  // missing + nested missing are gone; healthy note & shared blob remain.
  assert.equal(fs.existsSync(derivedNoteFor(missingSharedPdf)), false);
  assert.equal(fs.existsSync(derivedNoteFor(missingUniquePdf)), false);
  assert.equal(fs.existsSync(derivedNoteFor(nestedPdf)), false);
  assert.equal(fs.existsSync(missingBatchDir), false);
  assert.equal(fs.existsSync(audioPartial), false);
  assert.equal(fs.existsSync(uniqueBlob), false);
  assert.equal(fs.existsSync(nestedBlob), false);
  assert.equal(fs.existsSync(derivedNoteFor(healthySharedPdf)), true);
  assert.equal(fs.existsSync(sharedBlob), true);

  // Manifest on disk is flushed without dangling entries for removed projects.
  const manifestAfter = JSON.parse(fs.readFileSync(path.join(derivedDir(), 'manifest.json'), 'utf8')) as Record<string, { sourceAbs: string }>;
  assert.equal(
    Object.values(manifestAfter).some((row) => filesystemPath.contains(missing, row.sourceAbs)),
    false,
  );
  assert.equal(
    Object.values(manifestAfter).some((row) => filesystemPath.equal(row.sourceAbs, healthySharedPdf)),
    true,
  );

  // Per-folder conversion status, preparation policy, and config preferences are cleared.
  assert.equal(readAll()[missingAudio], undefined);
  assert.equal(readAll()[nestedPdf], undefined);
  assert.equal(getFolderPreparationPolicy(missing), undefined);
  assert.equal(getFolderPreparationPolicy(healthy), 'approved');
  const configAfter = readAppConfigStrict();
  assert.deepEqual(configAfter.agentPreferences?.map((row) => row.scope), [healthy]);
  assert.deepEqual(configAfter.scheduledTasks ?? [], []);
});

test('missing-directory classifier keeps permission errors, slow mounts, and unmounted external volumes', async () => {
  assert.equal(externalVolumeRoot('/Volumes/WorkSSD/Book', 'darwin'), '/Volumes/WorkSSD');
  assert.equal(externalVolumeRoot('/Users/alice/Book', 'darwin'), null);
  assert.equal(externalVolumeRoot('E:/Book', 'win32'), 'E:/');
  assert.equal(externalVolumeRoot('//nas/share/Book', 'win32'), '//nas/share');
  assert.equal(externalVolumeRoot('/media/alice/usb/Book', 'posix'), '/media/alice/usb');
  assert.equal(externalVolumeRoot('/home/alice/Book', 'posix'), null);

  const dirStat = { isDirectory: () => true } as fs.Stats;
  const fileStat = { isDirectory: () => false } as fs.Stats;
  const errWithCode = (code: string) => Object.assign(new Error(code), { code });

  // Permission error is NOT confirmed missing.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Users/alice/Locked', {
      platform: 'darwin',
      statFn: async () => { throw errWithCode('EACCES'); },
    }),
    false,
  );

  // Slow/hung mount times out safely and is NOT confirmed missing.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Users/alice/Hung', {
      platform: 'darwin',
      timeoutMs: 25,
      statFn: () => new Promise<fs.Stats>(() => undefined),
    }),
    false,
  );

  // Replaced by a regular file IS confirmed missing as a directory.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Users/alice/Replaced', {
      platform: 'darwin',
      statFn: async () => fileStat,
    }),
    true,
  );

  // Unmounted macOS external volume: /Volumes/WorkSSD itself is ENOENT -> keep.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Volumes/WorkSSD/Book', {
      platform: 'darwin',
      statFn: async () => { throw errWithCode('ENOENT'); },
    }),
    false,
  );

  // Mounted macOS external volume: /Volumes/WorkSSD exists, /Volumes/WorkSSD/Book is ENOENT -> prune.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Volumes/WorkSSD/Book', {
      platform: 'darwin',
      statFn: async (target) => {
        if (target === '/Volumes/WorkSSD') return dirStat;
        throw errWithCode('ENOENT');
      },
    }),
    true,
  );

  // Disconnected Windows drive E:/ -> keep; mounted C:/ with deleted folder -> prune.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('E:/Notes', {
      platform: 'win32',
      statFn: async () => { throw errWithCode('ENOENT'); },
    }),
    false,
  );
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('C:/Users/alice/Deleted', {
      platform: 'win32',
      statFn: async (target) => {
        if (target === 'C:/') return dirStat;
        throw errWithCode('ENOENT');
      },
    }),
    true,
  );

  // Unmounted POSIX static mountpoint (/mnt/nas has the same device ID as /mnt) -> keep.
  const rootDevStat = { dev: 100, isDirectory: () => true } as fs.Stats;
  const mountedDevStat = { dev: 200, isDirectory: () => true } as fs.Stats;
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/mnt/nas/Book', {
      platform: 'posix',
      statFn: async (target) => {
        if (target === '/mnt/nas' || target === '/mnt') return rootDevStat;
        throw errWithCode('ENOENT');
      },
    }),
    false,
  );
  // Mounted POSIX volume (/mnt/nas has a distinct device ID from /mnt) -> prune deleted folder.
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/mnt/nas/Book', {
      platform: 'posix',
      statFn: async (target) => {
        if (target === '/mnt') return rootDevStat;
        if (target === '/mnt/nas') return mountedDevStat;
        throw errWithCode('ENOENT');
      },
    }),
    true,
  );

  // Dangling local symlink targeting an unmounted external drive -> keep.
  const symlinkStat = { isDirectory: () => false, isSymbolicLink: () => true } as fs.Stats;
  assert.equal(
    await isConfirmedMissingProjectDirectoryAsync('/Users/alice/Projects/WorkLink', {
      platform: 'darwin',
      statFn: async () => { throw errWithCode('ENOENT'); },
      lstatFn: async () => symlinkStat,
      readlinkFn: async () => '/Volumes/WorkSSD/Work',
    }),
    false,
  );
});

test('local-only removals leave no sync paths by default or with Sync off, but an old registry stays fenced', async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-remove-sync-'));
  const root = filesystemPath.absolute(path.join(scratch, 'Project'));
  const saved = readAppConfigStrict();
  const { STASHBASE_SYNC_BETA: beta, STASHBASE_LOCAL_DATA_ROOT: data } = process.env;
  t.after(() => {
    if (beta === undefined) delete process.env.STASHBASE_SYNC_BETA;
    else process.env.STASHBASE_SYNC_BETA = beta;
    if (data === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = data;
    writeAppConfigStrict(saved);
    fs.rmSync(scratch, { recursive: true, force: true });
  });
  delete process.env.STASHBASE_SYNC_BETA;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(scratch, 'appdata');
  fs.mkdirSync(root);
  writeAppConfigStrict({});
  await registerProjectFolderAsync(root);
  const probe = t.mock.method(fs.promises, 'realpath');
  await removeRecentAsync(root);
  assert.equal(probe.mock.callCount(), 0);
  assert.equal(readAppConfigStrict().syncProjectRemovals, undefined);
  assert.equal(fs.existsSync(fileSyncDirectory()), false);

  process.env.STASHBASE_SYNC_BETA = '0';
  await registerProjectFolderAsync(root);
  await removeRecentAsync(root);
  assert.equal(readAppConfigStrict().syncProjectRemovals, undefined);

  // A damaged registry is still evidence of a prior installation, even with
  // the beta disabled and no running coordinator to pause the old binding.
  await registerProjectFolderAsync(root);
  const store = new LocalSyncStore(fileSyncDirectory());
  try {
    store.reserve({ root, account: 'owner', project: 'project', device: 'test' });
  } finally {
    store.close();
  }
  const marker = path.join(fileSyncDirectory(), 'registry-initialized');
  fs.renameSync(marker, marker + '.missing');
  await removeRecentAsync(root);
  const [fence] = readAppConfigStrict().syncProjectRemovals ?? [];
  assert.equal(fence?.root, root);
  assert.ok(fence?.physical);
  assert.ok(fence?.canonical);

  await registerProjectFolderAsync(root);
  fs.renameSync(marker + '.missing', marker);
  const restarted = new LocalSyncStore(fileSyncDirectory());
  try {
    restarted.restart('owner');
    assert.equal(restarted.bindings()[0]?.mode, 'paused');
  } finally {
    restarted.close();
  }
});
