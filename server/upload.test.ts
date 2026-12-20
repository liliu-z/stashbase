import assert from 'node:assert/strict';
import fs from 'node:fs';
import type { Server as HttpServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DIRECTORY_LINK, fileSymlink } from './__tests__/filesystem-links.ts';

test('multipart import stages on disk and accepts long-recording size budgets', async (t) => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-test-'));
  const previous = new Map(['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'STASHBASE_LOCAL_DATA_ROOT']
    .map((name) => [name, process.env[name]]));
  let server: HttpServer | undefined;
  let closeStateDb: (() => void) | undefined;
  t.after(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
    closeStateDb?.();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(testHome, { recursive: true, force: true });
  });

  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, 'LocalAppData');
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(testHome, 'data');

  const [{ default: express }, folder, upload, stateDb] = await Promise.all([
    import('express'),
    import('./folder.ts'),
    import('./routes/upload.ts'),
    import('./state-db.ts'),
  ]);
  closeStateDb = stateDb.closeStateDb;
  assert.ok(upload.MAX_UPLOAD_FILE_BYTES > 512 * 1024 * 1024);

  const project = path.join(testHome, 'Library');
  fs.mkdirSync(project, { recursive: true });
  await folder.openProjectFolder(project);
  const app = express();
  upload.mount(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const tempRoot = path.join(os.tmpdir(), 'stashbase-upload');
  const stagedBefore = new Set(fs.existsSync(tempRoot) ? fs.readdirSync(tempRoot) : []);
  const bytes = Buffer.alloc(2 * 1024 * 1024, 0x5a);
  const body = new FormData();
  body.append('files', new Blob([bytes]), 'recording.wav');
  body.append('paths', 'recording.wav');
  const response = await fetch(`http://127.0.0.1:${address.port}/api/upload`, { method: 'POST', body });
  assert.equal(response.status, 200, await response.text());
  assert.deepEqual(fs.readFileSync(path.join(project, 'recording.wav')), bytes);

  const leftovers = fs.existsSync(tempRoot)
    ? fs.readdirSync(tempRoot).filter((name) => name.endsWith('.upload') && !stagedBefore.has(name))
    : [];
  assert.deepEqual(leftovers, []);
});

test('staged publication is asynchronous, cancellable, and removes its partial target', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-copy-test-'));
  const staged = path.join(root, 'staged.upload');
  const project = path.join(root, 'Library');
  fs.mkdirSync(project);
  fs.closeSync(fs.openSync(staged, 'w'));
  fs.truncateSync(staged, 32 * 1024 * 1024);
  try {
    const { publishStagedImport } = await import('./import-publication.ts');
    const controller = new AbortController();
    const publication = publishStagedImport({
      folderRoot: project,
      relativePath: 'recording.wav',
      stagedPath: staged,
      signal: controller.signal,
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    controller.abort(new Error('test cancelled'));

    await assert.rejects(publication, /abort|cancel/i);
    assert.equal(fs.existsSync(path.join(project, 'recording.wav')), false);
    assert.deepEqual(fs.readdirSync(project), []);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('staged publication never replaces a target created after collision planning', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-race-test-'));
  const staged = path.join(root, 'staged.upload');
  const project = path.join(root, 'Library');
  const target = path.join(project, 'recording.wav');
  fs.mkdirSync(project);
  fs.writeFileSync(staged, 'new recording');
  fs.writeFileSync(target, 'existing recording');
  try {
    const { publishStagedImport } = await import('./import-publication.ts');
    await assert.rejects(
      publishStagedImport({
        folderRoot: project,
        relativePath: 'recording.wav',
        stagedPath: staged,
        signal: new AbortController().signal,
      }),
      /exist|collision|target/i,
    );
    assert.equal(fs.readFileSync(target, 'utf8'), 'existing recording');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('staged publication falls back when the project filesystem rejects hard links', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-no-link-test-'));
  const staged = path.join(root, 'staged.upload');
  const project = path.join(root, 'Library');
  fs.mkdirSync(project);
  fs.writeFileSync(staged, 'portable recording');
  const originalLink = fs.promises.link;
  const originalCopyFile = fs.promises.copyFile;
  let linkErrorCode = 'EOPNOTSUPP';
  fs.promises.link = async () => {
    const error = new Error('hard links unsupported') as NodeJS.ErrnoException;
    error.code = linkErrorCode;
    throw error;
  };
  fs.promises.copyFile = async () => {
    throw new Error('fallback publication must not copy into the visible target');
  };
  try {
    const { publishStagedImport } = await import('./import-publication.ts');
    const occupied = path.join(project, 'occupied.wav');
    fs.writeFileSync(occupied, 'existing user recording');
    const directory = path.join(project, 'directory.wav');
    fs.mkdirSync(directory);
    fs.writeFileSync(path.join(directory, 'keep.txt'), 'keep');
    for (const code of ['EOPNOTSUPP', 'EISDIR']) {
      linkErrorCode = code;
      const result = await publishStagedImport({
        folderRoot: project,
        relativePath: `${code}.wav`,
        stagedPath: staged,
        signal: new AbortController().signal,
      });
      assert.equal(fs.readFileSync(result.path, 'utf8'), 'portable recording');
      await assert.rejects(
        publishStagedImport({
          folderRoot: project,
          relativePath: 'occupied.wav',
          stagedPath: staged,
          signal: new AbortController().signal,
        }),
        /exist/i,
      );
      assert.equal(fs.readFileSync(occupied, 'utf8'), 'existing user recording');
      await assert.rejects(publishStagedImport({
        folderRoot: project,
        relativePath: 'directory.wav',
        stagedPath: staged,
        signal: new AbortController().signal,
      }));
      assert.equal(fs.readFileSync(path.join(directory, 'keep.txt'), 'utf8'), 'keep');
      assert.equal(fs.existsSync(`${staged}.publication.json`), false);
    }
    assert.deepEqual(fs.readdirSync(project).sort(), ['EISDIR.wav', 'EOPNOTSUPP.wav', 'directory.wav', 'occupied.wav']);
  } finally {
    fs.promises.link = originalLink;
    fs.promises.copyFile = originalCopyFile;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup recovery removes an abandoned fallback reservation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-recovery-test-'));
  const project = path.join(root, 'Library');
  const stagingRoot = path.join(root, 'staging');
  const deadPid = 2147483647;
  const id = '00000000-0000-4000-8000-000000000000';
  const staged = path.join(stagingRoot, `${deadPid}-1-${id}.upload`);
  const target = path.join(project, 'recording.wav');
  const temporary = path.join(project, `.sb-import-${deadPid}-0123456789abcdef.tmp`);
  const recordPath = `${staged}.publication.json`;
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.writeFileSync(staged, 'staged recording');
  fs.writeFileSync(temporary, 'complete hidden recording');
  fs.closeSync(fs.openSync(target, 'wx'));
  const reservation = fs.statSync(target);
  const record = {
    schemaVersion: 1,
    pid: deadPid,
    createdAt: Date.now(),
    stagedPath: staged,
    targetPath: target,
    temporaryPath: temporary,
    reservation: { device: String(reservation.dev), inode: String(reservation.ino) },
  };
  fs.writeFileSync(recordPath, `${JSON.stringify(record)}\n{"schemaVersion":1`);
  try {
    const { cleanupStaleUploads } = await import('./routes/upload.ts');
    cleanupStaleUploads(stagingRoot);

    assert.equal(fs.existsSync(target), false);
    assert.equal(fs.existsSync(temporary), false);
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(staged), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup recovery preserves a committed fallback stream', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-commit-recovery-test-'));
  const project = path.join(root, 'Library');
  const stagingRoot = path.join(root, 'staging');
  const deadPid = 2147483647;
  const id = '00000000-0000-4000-8000-000000000001';
  const staged = path.join(stagingRoot, `${deadPid}-1-${id}.upload`);
  const target = path.join(project, 'recording.wav');
  const temporary = path.join(project, `.sb-import-${deadPid}-0123456789abcdef.tmp`);
  const recordPath = `${staged}.publication.json`;
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.writeFileSync(staged, 'staged recording');
  fs.writeFileSync(target, 'complete published recording');
  const committed = fs.statSync(target);
  fs.writeFileSync(recordPath, `${JSON.stringify({
    schemaVersion: 1,
    pid: deadPid,
    createdAt: Date.now(),
    stagedPath: staged,
    targetPath: target,
    temporaryPath: temporary,
    reservation: { device: String(committed.dev), inode: String(committed.ino) },
    committed: true,
  })}\n`);
  try {
    const { cleanupStaleUploads } = await import('./routes/upload.ts');
    cleanupStaleUploads(stagingRoot);

    assert.equal(fs.readFileSync(target, 'utf8'), 'complete published recording');
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(staged), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup recovery preserves a legacy completed fallback rename', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-legacy-recovery-test-'));
  const project = path.join(root, 'Library');
  const stagingRoot = path.join(root, 'staging');
  const deadPid = 2147483647;
  const id = '00000000-0000-4000-8000-000000000002';
  const staged = path.join(stagingRoot, `${deadPid}-1-${id}.upload`);
  const target = path.join(project, 'recording.wav');
  const temporary = path.join(project, `.sb-import-${deadPid}-0123456789abcdef.tmp`);
  const recordPath = `${staged}.publication.json`;
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.writeFileSync(staged, 'staged recording');
  fs.writeFileSync(target, 'legacy complete published recording');
  fs.writeFileSync(recordPath, `${JSON.stringify({
    schemaVersion: 1,
    pid: deadPid,
    createdAt: Date.now(),
    stagedPath: staged,
    targetPath: target,
    temporaryPath: temporary,
    reservation: { device: '-1', inode: '-1' },
  })}\n`);
  try {
    const { cleanupStaleUploads } = await import('./routes/upload.ts');
    cleanupStaleUploads(stagingRoot);

    assert.equal(fs.readFileSync(target, 'utf8'), 'legacy complete published recording');
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(staged), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('startup recovery preserves a target without a durable ownership identity', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-unknown-owner-test-'));
  const project = path.join(root, 'Library');
  const stagingRoot = path.join(root, 'staging');
  const deadPid = 2147483647;
  const id = '00000000-0000-4000-8000-000000000003';
  const staged = path.join(stagingRoot, `${deadPid}-1-${id}.upload`);
  const target = path.join(project, 'recording.wav');
  const temporary = path.join(project, `.sb-import-${deadPid}-0123456789abcdef.tmp`);
  const recordPath = `${staged}.publication.json`;
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(stagingRoot, { recursive: true });
  fs.writeFileSync(staged, 'staged recording');
  fs.writeFileSync(temporary, 'complete hidden recording');
  fs.closeSync(fs.openSync(target, 'wx'));
  fs.writeFileSync(recordPath, `${JSON.stringify({
    schemaVersion: 1,
    pid: deadPid,
    createdAt: Date.now(),
    stagedPath: staged,
    targetPath: target,
    temporaryPath: temporary,
  })}\n`);
  try {
    const { cleanupStaleUploads } = await import('./routes/upload.ts');
    cleanupStaleUploads(stagingRoot);

    assert.equal(fs.existsSync(target), true);
    assert.equal(fs.statSync(target).size, 0);
    assert.equal(fs.existsSync(temporary), false);
    assert.equal(fs.existsSync(recordPath), false);
    assert.equal(fs.existsSync(staged), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('upload route mount reclaims staged files left by a dead server', async () => {
  const tempRoot = path.join(os.tmpdir(), 'stashbase-upload');
  const stale = path.join(tempRoot, '2147483647-1-00000000-0000-4000-8000-000000000000.upload');
  fs.mkdirSync(tempRoot, { recursive: true });
  fs.writeFileSync(stale, 'stale staged bytes');
  try {
    const [{ default: express }, upload] = await Promise.all([
      import('express'),
      import('./routes/upload.ts'),
    ]);
    upload.mount(express());
    assert.equal(fs.existsSync(stale), false);
  } finally {
    fs.rmSync(stale, { force: true });
  }
});

test('staged publication supports 255-byte filenames without ENAMETOOLONG', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-long-name-'));
  const staged = path.join(root, 'staged.upload');
  const project = path.join(root, 'Library');
  const maxComponentName = `${'a'.repeat(251)}.txt`;
  fs.mkdirSync(project);
  fs.writeFileSync(staged, 'long filename payload');
  try {
    const { publishStagedImport } = await import('./import-publication.ts');
    const published = await publishStagedImport({
      folderRoot: project,
      relativePath: maxComponentName,
      stagedPath: staged,
      signal: new AbortController().signal,
    });
    assert.equal(path.basename(published.path), maxComponentName);
    assert.equal(fs.readFileSync(published.path, 'utf8'), 'long filename payload');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local import preflight classifies system/home hard blocks, personal buckets, self-copies, size warnings, and naming conflicts', async () => {
  const { inspectLocalImportAsync, preflightImportEntriesAsync } = await import('./local-import.ts');
  const { classifyBroadRootFolder } = await import('./project-folder-guard.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-local-inspect-'));
  const project = path.join(root, 'project');
  const fakeHome = path.join(root, 'home');
  const docsBucket = path.join(fakeHome, 'Documents');
  const incoming = path.join(root, 'incoming-pack');
  const largeDir = path.join(root, 'big-folder');
  fs.mkdirSync(path.join(project, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(project, 'draft.md'), 'existing');
  fs.mkdirSync(path.join(project, 'incoming-pack'), { recursive: true });
  fs.mkdirSync(docsBucket, { recursive: true });
  fs.mkdirSync(incoming, { recursive: true });
  fs.writeFileSync(path.join(incoming, 'a.md'), 'hello');
  fs.mkdirSync(largeDir, { recursive: true });
  for (let i = 0; i < 6; i += 1) fs.writeFileSync(path.join(largeDir, `f-${i}.txt`), 'x');

  try {
    assert.equal(classifyBroadRootFolder(fakeHome, { homeDir: fakeHome }), 'system-or-home');
    assert.equal(classifyBroadRootFolder(docsBucket, { homeDir: fakeHome }), 'personal-bucket');

    const conflicts = await preflightImportEntriesAsync(project, '', [
      { kind: 'file', name: 'draft.md' },
      { kind: 'file', name: 'fresh.md' },
      { kind: 'folder', name: 'incoming-pack' },
      { kind: 'file', name: 'incoming-pack' },
      { kind: 'folder', name: 'draft.md' },
    ]);
    assert.deepEqual(conflicts, [
      {
        index: 0,
        kind: 'file',
        existingKind: 'file',
        canOverwrite: true,
        name: 'draft.md',
        suggestedName: 'draft-2.md',
      },
      {
        index: 2,
        kind: 'folder',
        existingKind: 'folder',
        canOverwrite: true,
        name: 'incoming-pack',
        suggestedName: 'incoming-pack-2',
      },
      {
        index: 3,
        kind: 'file',
        existingKind: 'folder',
        canOverwrite: false,
        name: 'incoming-pack',
        suggestedName: 'incoming-pack-3',
      },
      {
        index: 4,
        kind: 'folder',
        existingKind: 'file',
        canOverwrite: false,
        name: 'draft.md',
        suggestedName: 'draft.md-2',
      },
    ]);

    const inspectBlocked = await inspectLocalImportAsync({
      folderRoot: project,
      parentPath: 'sub',
      sourcePaths: [fakeHome, project, docsBucket, largeDir, incoming],
      deps: { entryThreshold: 4, homeDir: () => fakeHome },
    });
    assert.deepEqual(inspectBlocked.blocked.map((b) => b.code), [
      'SYSTEM_ROOT_FOLDER',
      'SELF_CONTAINED_FOLDER',
    ]);
    assert.deepEqual(inspectBlocked.warnings.map((w) => w.kind), [
      'personal-bucket',
      'large-folder',
    ]);
    assert.deepEqual(inspectBlocked.conflicts, []);

    const rootInspect = await inspectLocalImportAsync({
      folderRoot: project,
      parentPath: '',
      sourcePaths: [incoming],
      deps: { homeDir: () => fakeHome },
    });
    assert.deepEqual(rootInspect.conflicts, [
      {
        index: 0,
        kind: 'folder',
        existingKind: 'folder',
        canOverwrite: true,
        name: 'incoming-pack',
        suggestedName: 'incoming-pack-2',
      },
    ]);

    // Dropping an existing file from inside the project back onto the same folder
    // must keep rename available while refusing in-place self-overwrite.
    const selfDrop = await inspectLocalImportAsync({
      folderRoot: project,
      parentPath: '',
      sourcePaths: [path.join(project, 'draft.md')],
      deps: { homeDir: () => fakeHome },
    });
    assert.deepEqual(selfDrop.conflicts, [
      {
        index: 0,
        kind: 'file',
        existingKind: 'file',
        canOverwrite: false,
        name: 'draft.md',
        suggestedName: 'draft-2.md',
      },
    ]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local import copies mixed files and folders beyond 500 files, skips symlinks and .git/.DS_Store, respects custom names, and rolls back on failure or abort', async (t) => {
  const { executeLocalImportAsync } = await import('./local-import.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-local-exec-'));
  const project = path.join(root, 'project');
  const srcPack = path.join(root, 'pack');
  const srcNote = path.join(root, 'draft.md');
  const outsideDir = path.join(root, 'secret-dir');
  const outsideTarget = path.join(root, 'secret.txt');
  fs.mkdirSync(project, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(project, 'draft.md'), 'original draft');
  fs.writeFileSync(srcNote, 'incoming draft');
  fs.writeFileSync(path.join(outsideDir, 'nested-secret.txt'), 'outside dir');
  fs.writeFileSync(outsideTarget, 'outside');

  fs.mkdirSync(path.join(srcPack, 'nested'), { recursive: true });
  fs.mkdirSync(path.join(srcPack, '.git'), { recursive: true });
  fs.writeFileSync(path.join(srcPack, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.writeFileSync(path.join(srcPack, '.DS_Store'), 'junk');
  fs.symlinkSync(outsideDir, path.join(srcPack, 'link-dir'), DIRECTORY_LINK);
  const hasFileSymlink = fileSymlink(outsideTarget, path.join(srcPack, 'link.txt'), t);
  for (let i = 0; i < 510; i += 1) {
    fs.writeFileSync(path.join(srcPack, 'nested', `item-${i}.md`), `file ${i}`);
  }

  try {
    const result = await executeLocalImportAsync({
      folderRoot: project,
      parentPath: '',
      items: [
        { sourcePath: srcNote, targetName: 'q3-incoming.md' },
        { sourcePath: srcPack },
      ],
      signal: new AbortController().signal,
    });
    assert.equal(result.skippedSymlinks, 1 + (hasFileSymlink ? 1 : 0));
    assert.equal(fs.readFileSync(path.join(project, 'draft.md'), 'utf8'), 'original draft');
    assert.equal(fs.readFileSync(path.join(project, 'q3-incoming.md'), 'utf8'), 'incoming draft');
    assert.equal(fs.existsSync(path.join(project, 'pack', 'nested', 'item-509.md')), true);
    assert.equal(fs.existsSync(path.join(project, 'pack', '.git')), false);
    assert.equal(fs.existsSync(path.join(project, 'pack', '.DS_Store')), false);
    assert.equal(fs.existsSync(path.join(project, 'pack', 'link-dir')), false);
    if (hasFileSymlink) assert.equal(fs.existsSync(path.join(project, 'pack', 'link.txt')), false);

    // Oversize file failure rolls back earlier items in the same batch.
    const batchDir = path.join(root, 'rollback-batch');
    fs.mkdirSync(batchDir, { recursive: true });
    fs.writeFileSync(path.join(batchDir, 'a-small.txt'), 'ok');
    fs.writeFileSync(path.join(batchDir, 'z-huge.bin'), '0123456789abcdef');
    await assert.rejects(
      () =>
        executeLocalImportAsync({
          folderRoot: project,
          parentPath: '',
          items: [{ sourcePath: batchDir }],
          signal: new AbortController().signal,
          deps: { maxFileBytes: 8 },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'LIMIT_FILE_SIZE',
    );
    assert.equal(fs.existsSync(path.join(project, 'rollback-batch')), false);

    // Pre-aborted signal leaves zero artifacts on disk.
    const aborted = new AbortController();
    aborted.abort(new Error('user cancelled'));
    await assert.rejects(() =>
      executeLocalImportAsync({
        folderRoot: project,
        parentPath: '',
        items: [{ sourcePath: srcNote, targetName: 'never-created.md' }],
        signal: aborted.signal,
      }),
    );
    assert.equal(fs.existsSync(path.join(project, 'never-created.md')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('local import overwrite replaces files, folders, and note bundles atomically, preserves originals on failure, and blocks kind mismatch or self-overwrite', async () => {
  const { executeLocalImportAsync } = await import('./local-import.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-local-overwrite-'));
  const project = path.join(root, 'project');
  const incoming = path.join(root, 'incoming');
  fs.mkdirSync(path.join(project, 'pack'), { recursive: true });
  fs.mkdirSync(path.join(project, 'article_files'), { recursive: true });
  fs.writeFileSync(path.join(project, 'draft.md'), 'old draft');
  fs.writeFileSync(path.join(project, 'pack', 'stale.md'), 'stale');
  fs.writeFileSync(path.join(project, 'article.html'), '<p>old</p>');
  fs.writeFileSync(path.join(project, 'article_files', 'old.png'), 'old-img');

  fs.mkdirSync(path.join(incoming, 'pack', 'nested'), { recursive: true });
  fs.mkdirSync(path.join(incoming, 'article_files'), { recursive: true });
  fs.writeFileSync(path.join(incoming, 'draft.md'), 'new draft');
  fs.writeFileSync(path.join(incoming, 'pack', 'nested', 'fresh.md'), 'fresh');
  fs.writeFileSync(path.join(incoming, 'article.html'), '<p>new</p>');
  fs.writeFileSync(path.join(incoming, 'article_files', 'new.png'), 'new-img');

  try {
    const result = await executeLocalImportAsync({
      folderRoot: project,
      parentPath: '',
      items: [
        { sourcePath: path.join(incoming, 'draft.md'), overwrite: true },
        { sourcePath: path.join(incoming, 'pack'), overwrite: true },
        { sourcePath: path.join(incoming, 'article.html'), overwrite: true },
        { sourcePath: path.join(incoming, 'article_files') },
      ],
      signal: new AbortController().signal,
    });
    assert.equal(fs.readFileSync(path.join(project, 'draft.md'), 'utf8'), 'new draft');
    assert.equal(fs.existsSync(path.join(project, 'pack', 'stale.md')), false);
    assert.equal(fs.readFileSync(path.join(project, 'pack', 'nested', 'fresh.md'), 'utf8'), 'fresh');
    assert.equal(fs.readFileSync(path.join(project, 'article.html'), 'utf8'), '<p>new</p>');
    assert.equal(fs.existsSync(path.join(project, 'article_files', 'old.png')), false);
    assert.equal(fs.readFileSync(path.join(project, 'article_files', 'new.png'), 'utf8'), 'new-img');
    assert.ok(result.paths.includes('draft.md'));
    assert.ok(result.paths.includes('pack'));

    // Failing mid-staging must leave the existing target folder intact and clean staging dirs.
    const oversizePack = path.join(root, 'oversize', 'pack');
    fs.mkdirSync(oversizePack, { recursive: true });
    fs.writeFileSync(path.join(oversizePack, 'too-big.bin'), '0123456789abcdef');
    await assert.rejects(
      () =>
        executeLocalImportAsync({
          folderRoot: project,
          parentPath: '',
          items: [{ sourcePath: oversizePack, overwrite: true }],
          signal: new AbortController().signal,
          deps: { maxFileBytes: 8 },
        }),
      (err: unknown) => (err as { code?: string })?.code === 'LIMIT_FILE_SIZE',
    );
    assert.equal(fs.readFileSync(path.join(project, 'pack', 'nested', 'fresh.md'), 'utf8'), 'fresh');
    assert.equal(
      fs.readdirSync(project).some((name) => name.startsWith('.sb-import-')),
      false,
    );

    // Kind mismatch (file replacing folder or folder replacing file) is refused.
    const fileNamedPack = path.join(root, 'file-mismatch', 'pack');
    fs.mkdirSync(path.dirname(fileNamedPack), { recursive: true });
    fs.writeFileSync(fileNamedPack, 'not a dir');
    await assert.rejects(
      () =>
        executeLocalImportAsync({
          folderRoot: project,
          parentPath: '',
          items: [{ sourcePath: fileNamedPack, overwrite: true }],
          signal: new AbortController().signal,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'KIND_MISMATCH',
    );
    assert.equal(fs.statSync(path.join(project, 'pack')).isDirectory(), true);

    const dirNamedDraft = path.join(root, 'dir-mismatch', 'draft.md');
    fs.mkdirSync(dirNamedDraft, { recursive: true });
    await assert.rejects(
      () =>
        executeLocalImportAsync({
          folderRoot: project,
          parentPath: '',
          items: [{ sourcePath: dirNamedDraft, overwrite: true }],
          signal: new AbortController().signal,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'KIND_MISMATCH',
    );
    assert.equal(fs.readFileSync(path.join(project, 'draft.md'), 'utf8'), 'new draft');

    // Self-overwrite is refused without touching the file.
    await assert.rejects(
      () =>
        executeLocalImportAsync({
          folderRoot: project,
          parentPath: '',
          items: [{ sourcePath: path.join(project, 'draft.md'), overwrite: true }],
          signal: new AbortController().signal,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'SELF_OVERWRITE',
    );
    assert.equal(fs.readFileSync(path.join(project, 'draft.md'), 'utf8'), 'new draft');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('multipart /api/upload replaces explicitly overwritten files and folders while keeping non-overwritten collisions renamed', async (t) => {
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upload-overwrite-'));
  const previous = new Map(['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'STASHBASE_LOCAL_DATA_ROOT']
    .map((name) => [name, process.env[name]]));
  let server: HttpServer | undefined;
  let closeStateDb: (() => void) | undefined;
  t.after(async () => {
    if (server?.listening) await new Promise<void>((resolve) => server?.close(() => resolve()));
    closeStateDb?.();
    for (const [name, value] of previous) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(testHome, { recursive: true, force: true });
  });

  process.env.HOME = testHome;
  process.env.USERPROFILE = testHome;
  process.env.LOCALAPPDATA = path.join(testHome, 'LocalAppData');
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(testHome, 'data');

  const [{ default: express }, folder, upload, stateDb] = await Promise.all([
    import('express'),
    import('./folder.ts'),
    import('./routes/upload.ts'),
    import('./state-db.ts'),
  ]);
  closeStateDb = stateDb.closeStateDb;

  const project = path.join(testHome, 'Library');
  fs.mkdirSync(path.join(project, 'pack'), { recursive: true });
  fs.writeFileSync(path.join(project, 'replace.md'), 'v1');
  fs.writeFileSync(path.join(project, 'keep.md'), 'original');
  fs.writeFileSync(path.join(project, 'pack', 'old.md'), 'old');
  await folder.openProjectFolder(project);

  const app = express();
  upload.mount(app);
  server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve, reject) => {
    server?.once('listening', resolve);
    server?.once('error', reject);
  });
  const address = server.address();
  assert.ok(address && typeof address === 'object');

  const body = new FormData();
  body.set('folder', project);
  body.append('overwrite', 'replace.md');
  body.append('overwrite', 'pack');
  body.append('files', new Blob(['v2']), 'replace.md');
  body.append('paths', 'replace.md');
  body.append('files', new Blob(['second']), 'keep.md');
  body.append('paths', 'keep.md');
  body.append('files', new Blob(['fresh']), 'pack/new.md');
  body.append('paths', 'pack/new.md');

  const response = await fetch(`http://127.0.0.1:${address.port}/api/upload`, { method: 'POST', body });
  const rawBody = await response.text();
  assert.equal(response.status, 200, rawBody);
  const payload = JSON.parse(rawBody) as { files: Array<{ file: string; error?: string }> };
  assert.deepEqual(payload.files, [
    { file: 'replace.md' },
    { file: 'keep-2.md' },
    { file: 'pack/new.md' },
  ]);
  assert.equal(fs.readFileSync(path.join(project, 'replace.md'), 'utf8'), 'v2');
  assert.equal(fs.readFileSync(path.join(project, 'keep.md'), 'utf8'), 'original');
  assert.equal(fs.readFileSync(path.join(project, 'keep-2.md'), 'utf8'), 'second');
  assert.equal(fs.existsSync(path.join(project, 'pack', 'old.md')), false);
  assert.equal(fs.readFileSync(path.join(project, 'pack', 'new.md'), 'utf8'), 'fresh');
});
