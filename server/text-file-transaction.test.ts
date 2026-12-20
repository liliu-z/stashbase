import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { runWithFolderRoot } from './folder.ts';
import { saveFileContent, saveTextFileContent } from './file-save.ts';
import { createTextExclusiveAsync, MAX_TEXT_READ_BYTES } from './active-file-operations.ts';
import { readTextSnapshotAsync, textVersion } from './text-file-transaction.ts';
import { applyRenamePlanAsync, planRenameLinksAsync } from './links.ts';
import { DIRECTORY_LINK } from './__tests__/filesystem-links.ts';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-text-transactions-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));
const folder = () => fs.mkdtempSync(path.join(scratch, 'project-'));

test('concurrent versioned saves accept one edit and reject the other without mixing response versions', async (t) => {
  const root = folder();
  fs.writeFileSync(path.join(root, 'note.md'), 'original');
  const results = await Promise.all(['first', 'second'].map((content) =>
    runWithFolderRoot(root, () => saveFileContent('note.md', content, { baseVersion: textVersion('original') })),
  ).map((operation) => operation.then((value) => ({ value }), (error) => ({ error }))));
  const successes = results.filter((result) => 'value' in result);
  const failures = results.filter((result) => 'error' in result);
  assert.equal(successes.length, 1);
  assert.equal(failures.length, 1);
  assert.equal(failures[0].error.code, 'FILE_CHANGED');
  const saved = successes[0].value;
  assert.equal(saved.version, textVersion(saved.content));
  assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), saved.content);
});

test('an external edit during save staging is preserved and the failed transaction releases its queue', async (t) => {
  const root = folder();
  const target = path.join(root, 'note.md');
  fs.writeFileSync(target, 'original');
  const writeFile = fs.promises.writeFile;
  let injected = false;
  const staging = t.mock.method(fs.promises, 'writeFile', async (...args: Parameters<typeof writeFile>) => {
    await writeFile(...args);
    if (!injected && String(args[0]).endsWith('.tmp')) {
      injected = true;
      await writeFile(target, 'external edit');
    }
  });
  await runWithFolderRoot(root, async () => {
    await assert.rejects(saveFileContent('note.md', 'my edit', { baseVersion: textVersion('original') }),
      { code: 'FILE_CHANGED' });
    assert.equal(fs.readFileSync(target, 'utf8'), 'external edit');
    assert.deepEqual(fs.readdirSync(root), ['note.md']);
    staging.mock.restore();
    const saved = await saveFileContent('note.md', 'resolved edit', { baseVersion: textVersion('external edit') });
    assert.equal(saved.version, textVersion('resolved edit'));
  });
});

test('a source snapshot hashes the exact BOM and CRLF bytes returned as content', async () => {
  const root = folder();
  const content = '\uFEFF{\r\n  "value": 1\r\n}\r\n';
  fs.writeFileSync(path.join(root, 'data.json'), content);
  await runWithFolderRoot(root, async () => {
    assert.deepEqual(await readTextSnapshotAsync('data.json'), { content, version: textVersion(content) });
  });
});

test('a rename plan refuses a newer source instead of replacing the new paragraph', async () => {
  const root = folder();
  fs.writeFileSync(path.join(root, 'target.md'), 'target');
  fs.writeFileSync(path.join(root, 'ref.md'), '[target](target.md)\n');
  await runWithFolderRoot(root, async () => {
    const plan = await planRenameLinksAsync([{ kind: 'file', old: 'target.md', new: 'renamed.md' }]);
    fs.renameSync(path.join(root, 'target.md'), path.join(root, 'renamed.md'));
    const edited = '[target](target.md)\nnew user paragraph\n';
    fs.writeFileSync(path.join(root, 'ref.md'), edited);
    const applied = await applyRenamePlanAsync(plan);
    assert.equal(applied.failed.length, 1);
    assert.deepEqual(applied.updated, []);
    assert.equal(fs.readFileSync(path.join(root, 'ref.md'), 'utf8'), edited);
  });
});

test('link rollback restores only unchanged rewrites and preserves later user edits', async () => {
  const root = folder();
  fs.writeFileSync(path.join(root, 'target.md'), 'target');
  for (const name of ['ref.md', 'edited.md']) fs.writeFileSync(path.join(root, name), '[target](target.md)\n');
  await runWithFolderRoot(root, async () => {
    const plan = await planRenameLinksAsync([{ kind: 'file', old: 'target.md', new: 'renamed.md' }]);
    fs.renameSync(path.join(root, 'target.md'), path.join(root, 'renamed.md'));
    const applied = await applyRenamePlanAsync(plan);
    assert.equal(applied.updated.length, 2);
    assert.deepEqual(applied.failed, []);
    const edited = '[target](renamed.md)\nnew user paragraph\n';
    fs.writeFileSync(path.join(root, 'edited.md'), edited);
    await applied.rollback();
    assert.equal(fs.readFileSync(path.join(root, 'ref.md'), 'utf8'), '[target](target.md)\n');
    assert.equal(fs.readFileSync(path.join(root, 'edited.md'), 'utf8'), edited);
  });
});

test('two folder aliases serialize writes to the same source directory entry', async (t) => {
  const root = folder();
  const alias = path.join(scratch, 'alias');
  try { fs.symlinkSync(root, alias, DIRECTORY_LINK); }
  catch { t.skip('directory symlinks unavailable'); return; }
  fs.writeFileSync(path.join(root, 'note.md'), 'original');
  const results = await Promise.allSettled([root, alias].map((scope, index) =>
    runWithFolderRoot(scope, () => saveFileContent('note.md', `edit ${index}`, { baseVersion: textVersion('original') })),
  ));
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  const failure = results.find((result) => result.status === 'rejected');
  assert.equal(failure?.reason.code, 'FILE_CHANGED');
});

test('a cleared source is not searchable and an identical save is a no-op', async () => {
  const { createRetrieval } = await import('./retrieval/index.ts');
  const retrieval = createRetrieval();
  const root = folder();
  const source = path.join(root, 'note.md');
  fs.writeFileSync(source, 'oldneedle');
  await runWithFolderRoot(root, async () => {
    const cleared = await saveFileContent('note.md', '');
    assert.equal(fs.readFileSync(source, 'utf8'), '');
    assert.equal(cleared.indexWarning, undefined);
    assert.equal((await retrieval.search({ query: 'oldneedle', folderRoot: root })).hits.length, 0);
    const retried = await saveFileContent('note.md', '', { baseVersion: textVersion('oldneedle') });
    assert.equal(retried.version, cleared.version);
    assert.equal(retried.changed, false);
  });
  // Eligibility is derived from disk, not from saved state.
  fs.writeFileSync(source, '\uFEFF \n\t');
  assert.equal((await retrieval.search({ query: 'draft', folderRoot: root })).hits.length, 0);
  fs.writeFileSync(source, 'a new draft');
  assert.equal((await retrieval.search({ query: 'draft', folderRoot: root })).hits.length, 1);
});

test('a deleted source refuses a versioned save and is recreated only by an explicit overwrite', async (t) => {
  const root = folder();
  const note = path.join(root, 'note.md');
  fs.writeFileSync(note, 'original');
  const baseVersion = textVersion('original');
  fs.rmSync(note);

  // Autosave writes against the version it read. With no file there is no such
  // version, so the draft is refused rather than silently recreating the file.
  await assert.rejects(
    runWithFolderRoot(root, () => saveFileContent('note.md', 'my draft', { baseVersion })),
    (error: { code?: string }) => error.code === 'FILE_CHANGED',
  );
  assert.equal(fs.existsSync(note), false);

  // The reader's explicit restore carries no base version, and creates it.
  const restored = await runWithFolderRoot(root, () => saveFileContent('note.md', 'my draft'));
  assert.equal(fs.readFileSync(note, 'utf8'), 'my draft');
  assert.equal(restored.version, textVersion('my draft'));
});

test('an absent-version save creates a sibling but never replaces a concurrently created file', async (t) => {
  const root = folder();
  await runWithFolderRoot(root, async () => {
    await saveFileContent('form.json', '{"value":1}', { baseVersion: 'absent' });
    assert.equal(fs.readFileSync(path.join(root, 'form.json'), 'utf8'), '{"value":1}');
    await assert.rejects(saveFileContent('form.json', '{"value":2}', { baseVersion: 'absent' }), { code: 'FILE_CHANGED' });
    assert.equal(fs.readFileSync(path.join(root, 'form.json'), 'utf8'), '{"value":1}');
    fs.writeFileSync(path.join(root, 'raced.json'), '{"agent":true}');
    await assert.rejects(saveFileContent('raced.json', '{}', { baseVersion: 'absent' }), { code: 'FILE_CHANGED' });
    fs.symlinkSync(path.join(root, '..'), path.join(root, 'outside'), DIRECTORY_LINK);
    await assert.rejects(saveFileContent('outside/forbidden.json', '{}', { baseVersion: 'absent' }));
  });
});

test('new text files survive a virtual drive returning EISDIR for hard links without replacing concurrent entries', async (t) => {
  const root = folder();
  t.mock.method(fs.promises, 'link', async (source: fs.PathLike, destination: fs.PathLike) => {
    assert.equal((await fs.promises.stat(source)).isFile(), true);
    if (path.basename(String(destination)) === 'raced.json') {
      await fs.promises.writeFile(destination, '{"external":true}', { flag: 'wx' });
    } else if (path.basename(String(destination)) === 'directory.json') {
      await fs.promises.mkdir(destination);
      await fs.promises.writeFile(path.join(String(destination), 'keep.txt'), 'keep');
    }
    throw Object.assign(new Error('virtual drive rejects hard links'), { code: 'EISDIR', syscall: 'link' });
  });

  await runWithFolderRoot(root, async () => {
    const saved = await saveTextFileContent('checks.mjs', 'export const value = 1;\n', { baseVersion: 'absent' });
    assert.equal(saved.version, textVersion('export const value = 1;\n'));
    assert.equal(fs.readFileSync(path.join(root, 'checks.mjs'), 'utf8'), 'export const value = 1;\n');
    await saveFileContent('new.json', '{"ok":true}', { baseVersion: 'absent' });
    assert.equal(fs.readFileSync(path.join(root, 'new.json'), 'utf8'), '{"ok":true}');
    await assert.rejects(saveTextFileContent('raced.json', '{}', { baseVersion: 'absent' }), { code: 'FILE_CHANGED' });
    assert.equal(fs.readFileSync(path.join(root, 'raced.json'), 'utf8'), '{"external":true}');
    await assert.rejects(saveTextFileContent('directory.json', '{}', { baseVersion: 'absent' }));
    assert.equal(fs.readFileSync(path.join(root, 'directory.json', 'keep.txt'), 'utf8'), 'keep');
    assert.deepEqual(fs.readdirSync(root).sort(), ['checks.mjs', 'directory.json', 'new.json', 'raced.json']);
  });
});

test('a blocked save preserves the original and succeeds once access returns', {
  skip: process.getuid?.() === 0 && 'root bypasses directory permissions',
}, async () => {
  const root = folder();
  const target = path.join(root, 'Client draft.md');
  fs.writeFileSync(target, 'original');
  const save = () => runWithFolderRoot(root, () =>
    saveFileContent('Client draft.md', 'revision', { baseVersion: textVersion('original') }));
  if (process.platform === 'win32') {
    // A Windows editor can allow reads while denying file replacement.
    const lock = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:SB_LOCK_FIXTURE,'Open','Read','Read'); " +
      "try { [Console]::WriteLine('locked'); [Console]::ReadLine() | Out-Null } finally { $f.Dispose() }",
    ], { env: { ...process.env, SB_LOCK_FIXTURE: target }, windowsHide: true, timeout: 20_000 });
    const exited = once(lock, 'exit');
    try {
      const [ready] = await once(lock.stdout, 'data', { signal: AbortSignal.timeout(10_000) });
      assert.match(String(ready), /locked/);
      await assert.rejects(save());
    } finally {
      lock.stdin.end('\n');
      assert.equal((await exited)[0], 0);
    }
  } else {
    // Atomic replacement needs write access to the parent, even for writable files.
    fs.chmodSync(root, 0o555);
    try { await assert.rejects(save()); }
    finally { fs.chmodSync(root, 0o755); }
  }
  assert.deepEqual(fs.readdirSync(root), ['Client draft.md']);
  assert.equal(fs.readFileSync(target, 'utf8'), 'original');
  await save();
  assert.equal(fs.readFileSync(target, 'utf8'), 'revision');
});

test('a 255-byte filename completes create, read, edit, save, agent write, and reopen without ENAMETOOLONG', async () => {
  const root = folder();
  const maxName = '合同 #1 ' + 'a'.repeat(242) + '.md';
  assert.equal(Buffer.byteLength(maxName, 'utf8'), 255);
  await runWithFolderRoot(root, async () => {
    assert.equal(await createTextExclusiveAsync(maxName, '# Initial\n'), true);
    const opened = await readTextSnapshotAsync(maxName);
    assert.ok(opened);
    assert.equal(opened.content, '# Initial\n');

    const edited = await saveFileContent(maxName, '# Edited by user\n', { baseVersion: opened.version });
    assert.equal(edited.changed, true);

    const agentSaved = await saveTextFileContent(maxName, '# Edited by agent\n', { baseVersion: edited.version });
    assert.equal(agentSaved.changed, true);

    const reopened = await readTextSnapshotAsync(maxName);
    assert.equal(reopened?.content, '# Edited by agent\n');
    assert.equal(reopened?.version, agentSaved.version);
    assert.deepEqual(fs.readdirSync(root), [maxName]);
  });
});

test('UTF-8 byte ceiling stays consistent across save, CRLF preservation, and reopen', async () => {
  const root = folder();
  // Each '汉' is 3 UTF-8 bytes; 2_796_202 * 3 = 8_388_606 bytes (MAX_TEXT_READ_BYTES - 2).
  const cjkBase = '汉'.repeat(Math.floor(MAX_TEXT_READ_BYTES / 3));
  const atLimit = `${cjkBase}ab`;
  const overLimit = `${cjkBase}abc`;
  assert.equal(Buffer.byteLength(atLimit, 'utf8'), MAX_TEXT_READ_BYTES);
  assert.equal(Buffer.byteLength(overLimit, 'utf8'), MAX_TEXT_READ_BYTES + 1);

  await runWithFolderRoot(root, async () => {
    // 1. Exactly 8 MiB UTF-8 saves, reopens, and can be shortened.
    const savedAtLimit = await saveFileContent('cjk.md', atLimit);
    const reopened = await readTextSnapshotAsync('cjk.md');
    assert.equal(reopened?.version, savedAtLimit.version);
    assert.equal(Buffer.byteLength(reopened?.content ?? '', 'utf8'), MAX_TEXT_READ_BYTES);

    // 2. 8 MiB + 1 UTF-8 byte is refused BEFORE touching disk, preserving the previous file.
    await assert.rejects(
      saveFileContent('cjk.md', overLimit, { baseVersion: savedAtLimit.version }),
      (err: { code?: string; status?: number }) => err.code === 'FILE_TOO_LARGE' && err.status === 413,
    );
    assert.equal(fs.statSync(path.join(root, 'cjk.md')).size, MAX_TEXT_READ_BYTES);

    const shortened = await saveFileContent('cjk.md', 'short\n', { baseVersion: savedAtLimit.version });
    assert.equal((await readTextSnapshotAsync('cjk.md'))?.content, 'short\n');
    assert.equal(shortened.changed, true);

    // 3. CRLF expansion past 8 MiB is rejected BEFORE writing to disk.
    const crlfOriginal = 'a\r\nb\r\n';
    fs.writeFileSync(path.join(root, 'crlf.md'), crlfOriginal, 'utf8');
    const crlfSnap = await readTextSnapshotAsync('crlf.md');
    assert.ok(crlfSnap);
    // 10 lines of LF expand by +10 bytes when CRLF is preserved, pushing a
    // MAX_TEXT_READ_BYTES - 5 LF draft to MAX_TEXT_READ_BYTES + 5 on disk.
    const lfDraft = `${'a'.repeat(MAX_TEXT_READ_BYTES - 15)}${'\n'.repeat(10)}`;
    assert.equal(Buffer.byteLength(lfDraft, 'utf8'), MAX_TEXT_READ_BYTES - 5);
    await assert.rejects(
      saveFileContent('crlf.md', lfDraft, { baseVersion: crlfSnap.version }),
      (err: { code?: string; status?: number }) => err.code === 'FILE_TOO_LARGE' && err.status === 413,
    );
    assert.equal(fs.readFileSync(path.join(root, 'crlf.md'), 'utf8'), crlfOriginal);
  });
});
