/**
 * Protected directories cannot be reached under another name the volume
 * accepts. Windows opens `.git` as `GIT~1` (its 8.3 short name), which no
 * directory listing names, case-insensitive volumes create `.GIT` as the
 * project's git directory, and a junction or symlink can make an ordinary
 * folder lead into `.git`. A file written into `.git/hooks` runs on the
 * reader's next git command, so the Agent/MCP tools, the app's own saves,
 * moves, imports and deletes must refuse every such path.
 */
import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createFolderAsync, createTextExclusiveAsync, deleteFolderAsync, renameFolderAsync } from './active-file-operations.ts';
import { saveFileContent } from './file-save.ts';
import { registerProjectFolderAsync, runWithFolderRoot } from './folder.ts';
import { publishStagedImport } from './import-publication.ts';
import { deleteProjectFile, moveProjectFile, writeProjectFile } from './project-file-mutations.ts';
import { readProjectFile } from './project-file-reader.ts';
import { indexer } from './state.ts';

/** The 8.3 short name Windows gave `name` inside `dir`, or null when the
 *  volume keeps none (short names can be turned off per volume). */
function shortNameOf(dir: string, name: string): string | null {
  if (process.platform !== 'win32') return null;
  const listing = execFileSync('cmd.exe', ['/d', '/c', 'dir', '/x', '/a', dir], {
    encoding: 'utf8',
    windowsHide: true,
  });
  for (const line of listing.split(/\r?\n/u)) {
    const match = /\s(\S+~\d+)\s+(.+?)\s*$/u.exec(line);
    if (match?.[2] === name) return match[1] ?? null;
  }
  return null;
}

test('writes cannot reach a protected directory under another name', async (t) => {
  t.mock.method(indexer, 'upsertFile', async () => ({ outcome: 'unchanged' as const }));
  t.mock.method(indexer, 'deleteFile', async () => undefined);
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-protected-aliases-'));
  t.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

  await t.test('a directory that does not exist yet cannot be created under another spelling', async () => {
    const root = path.join(scratch, 'fresh');
    fs.mkdirSync(root);
    await registerProjectFolderAsync(root);
    for (const rel of ['.GIT/hooks/pre-commit', '.Git/config', '.STASHBASE/x.md']) {
      await assert.rejects(writeProjectFile(path.join(root, rel), 'blocked'), { code: 'INVALID_FILE_WRITE' }, rel);
    }
    assert.deepEqual(fs.readdirSync(root), []);
  });

  await t.test('a Windows short name cannot reach .git through the Agent tools or the app', async (st) => {
    const root = path.join(scratch, 'with-git');
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.mkdirSync(path.join(root, 'Long folder name'));
    await registerProjectFolderAsync(root);
    const alias = shortNameOf(root, '.git');
    if (!alias) {
      st.skip('this volume keeps no 8.3 short names');
      return;
    }

    await assert.rejects(
      writeProjectFile(path.join(root, alias, 'hooks', 'pre-commit'), '#!/bin/sh'),
      { code: 'INVALID_FILE_WRITE' },
    );
    await assert.rejects(
      runWithFolderRoot(root, () => saveFileContent(`${alias}/notes.md`, 'blocked')),
      /excluded directory/,
    );
    assert.deepEqual(fs.readdirSync(path.join(root, '.git', 'hooks')), []);
    assert.deepEqual(fs.readdirSync(path.join(root, '.git')), ['hooks']);

    // A short name for an ordinary folder still writes, into that folder.
    const folderAlias = shortNameOf(root, 'Long folder name');
    if (folderAlias) {
      await writeProjectFile(path.join(root, folderAlias, 'kept.md'), 'kept');
      assert.equal(fs.readFileSync(path.join(root, 'Long folder name', 'kept.md'), 'utf8'), 'kept');
    }
  });

  await t.test('a folder link into .git cannot be written, moved into or out of, imported into or deleted from', async () => {
    const root = path.join(scratch, 'linked');
    fs.mkdirSync(path.join(root, '.git', 'hooks'), { recursive: true });
    fs.writeFileSync(path.join(root, '.git', 'config'), 'config');
    fs.writeFileSync(path.join(root, '.git', 'kept.md'), 'kept');
    fs.writeFileSync(path.join(root, 'note.md'), 'note');
    fs.mkdirSync(path.join(root, 'drafts'));
    // A junction needs no administrator rights on Windows; elsewhere the
    // type is ignored and this is a directory symlink.
    fs.symlinkSync(path.join(root, '.git'), path.join(root, 'docs'), 'junction');
    await registerProjectFolderAsync(root);
    const refused = { code: 'INVALID_FILE_WRITE' };

    await assert.rejects(writeProjectFile(path.join(root, 'docs', 'hooks', 'pre-commit'), '#!/bin/sh'), refused);
    await assert.rejects(moveProjectFile(path.join(root, 'note.md'), path.join(root, 'docs', 'hooks', 'note.md')), refused);
    await assert.rejects(moveProjectFile(path.join(root, 'docs', 'kept.md'), path.join(root, 'kept.md')), refused);
    await assert.rejects(deleteProjectFile(path.join(root, 'docs', 'config')), refused);
    await runWithFolderRoot(root, async () => {
      await assert.rejects(saveFileContent('docs/kept.md', 'blocked'), refused);
      await assert.rejects(createTextExclusiveAsync('docs/new.md', 'blocked'), refused);
      await assert.rejects(createFolderAsync('docs/new-folder'), refused);
      await assert.rejects(renameFolderAsync('docs/hooks', 'moved-hooks'), refused);
      await assert.rejects(renameFolderAsync('drafts', 'docs/injected'), refused);
      await assert.rejects(deleteFolderAsync('docs/hooks'), refused);
      await assert.rejects(deleteFolderAsync('docs/missing'), refused);
    });

    const staged = path.join(scratch, 'staged-hook');
    fs.writeFileSync(staged, '#!/bin/sh');
    await assert.rejects(
      publishStagedImport({
        folderRoot: root,
        relativePath: 'docs/hooks/pre-commit',
        stagedPath: staged,
        signal: new AbortController().signal,
      }),
      refused,
    );

    assert.deepEqual(fs.readdirSync(path.join(root, '.git', 'hooks')), []);
    assert.equal(fs.readFileSync(path.join(root, '.git', 'config'), 'utf8'), 'config');
    assert.equal(fs.readFileSync(path.join(root, '.git', 'kept.md'), 'utf8'), 'kept');
    assert.equal(fs.readFileSync(path.join(root, 'note.md'), 'utf8'), 'note');
    assert.ok(fs.statSync(path.join(root, 'drafts')).isDirectory());
  });

  await t.test('read-only access through a protected-directory alias keeps the same permissions as its source', async () => {
    const root = path.join(scratch, 'read-only');
    fs.mkdirSync(path.join(root, 'node_modules', 'package'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules', 'package', 'README.md'), 'dependency documentation');
    fs.symlinkSync(path.join(root, 'node_modules', 'package'), path.join(root, 'dependency-docs'), 'junction');
    await registerProjectFolderAsync(root);
    for (const relative of ['node_modules/package/README.md', 'dependency-docs/README.md']) {
      assert.equal((await readProjectFile(path.join(root, relative))).content, 'dependency documentation');
      // Even an unchanged-save shortcut must enforce write permissions.
      await assert.rejects(writeProjectFile(path.join(root, relative), 'dependency documentation'), { code: 'INVALID_FILE_WRITE' });
    }
    await assert.rejects(readProjectFile(path.join(root, 'dependency-docs', 'missing.md')), { code: 'FILE_NOT_FOUND' });
  });

  await t.test('ordinary names that only resemble protected ones still write', async () => {
    const root = path.join(scratch, 'ordinary');
    fs.mkdirSync(root);
    await registerProjectFolderAsync(root);
    for (const rel of ['notes~1.md', 'git-notes/a.md', 'my.git.md', 'drafts/.github-notes.md']) {
      await writeProjectFile(path.join(root, rel), 'kept');
      assert.equal(fs.readFileSync(path.join(root, rel), 'utf8'), 'kept', rel);
    }
  });
});
