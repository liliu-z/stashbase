/**
 * J10 end-to-end host integration test for StashBase's primary writing loop:
 * enter empty project -> Agent drafts document -> human edits -> Agent revises
 * (tracked by turn-changes) -> stale save conflict -> merge against latest
 * version -> transient storage outage keeps binding -> close & reopen -> verify
 * final bytes and direct keyword search.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  clearCurrentFolder,
  getCurrentFolder,
  getProjectRegistrySnapshot,
  openProjectFolder,
  runWithWindowId,
} from './folder.ts';
import { listFilesAndFoldersAsync } from './file-listing.ts';
import { saveFileContent } from './file-save.ts';
import { editProjectFile, writeProjectFile } from './project-file-mutations.ts';
import { readProjectFile } from './project-file-reader.ts';
import { grepFolder } from './retrieval/grep.ts';
import { beginTurnBaseline, finishTurn, turnChangeBefore } from './turn-changes.ts';

test('J10 full writing loop: empty project, agent draft, manual edit, conflict resolution, outage recovery, and reopen', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-j10-writing-'));
  const projectDir = path.join(root, 'MyEssay');
  fs.mkdirSync(projectDir);
  const essayAbs = path.join(projectDir, 'essay.md');

  try {
    await runWithWindowId('win-j10', async () => {
      // 1. Enter an empty project.
      const opened = await openProjectFolder(projectDir);
      assert.equal(opened.changed, true);
      assert.equal(opened.snapshot.current?.name, 'MyEssay');
      const initialListing = await listFilesAndFoldersAsync();
      assert.deepEqual(initialListing.files, []);

      // 2. Agent creates the initial draft (with CRLF) and keyword search finds it directly with no index.
      const agentDraft = await writeProjectFile(essayAbs, '# Architecture\r\n\r\nInitial draft paragraph.\r\n');
      assert.equal(agentDraft.changed, true);
      assert.ok(agentDraft.version);
      const searchAfterDraft = await grepFolder('Initial draft', projectDir, { caseStrict: false, wholeWord: false });
      assert.equal(searchAfterDraft.files.length, 1);
      assert.equal(searchAfterDraft.files[0]?.path, 'essay.md');

      // 3. Human manually edits the draft with version check, preserving CRLF.
      const humanEdit = await saveFileContent(
        'essay.md',
        '# Architecture\n\nInitial draft paragraph.\nHuman note added.\n',
        { baseVersion: agentDraft.version },
      );
      assert.equal(humanEdit.changed, true);
      assert.ok(humanEdit.version);
      assert.ok(fs.readFileSync(essayAbs, 'utf8').includes('\r\n'), 'CRLF source convention preserved');

      // 4. Agent revises the document in a tracked turn while human still holds `humanEdit.version`.
      const baseline = await beginTurnBaseline(projectDir);
      const agentRevision = await editProjectFile(
        essayAbs,
        'Initial draft paragraph.',
        'Agent refined opening paragraph.',
      );
      assert.equal(agentRevision.replacements, 1);
      assert.ok(agentRevision.version);
      const changes = await finishTurn(baseline);
      assert.ok(changes);
      assert.equal(changes.files.length, 1);
      assert.equal(changes.files[0]?.change, 'edited');
      assert.match(turnChangeBefore(projectDir, changes.turnId, changes.files[0]!.path)?.before ?? '', /Initial draft paragraph/);

      // 5. Human tries to save using stale version -> refused with FILE_CHANGED; Agent revision stays intact.
      await assert.rejects(
        () => saveFileContent(
          'essay.md',
          '# Architecture\n\nStale human draft.\n',
          { baseVersion: humanEdit.version },
        ),
        (err: { code?: unknown; currentVersion?: unknown }) =>
          err.code === 'FILE_CHANGED' && err.currentVersion === agentRevision.version,
      );
      assert.match(fs.readFileSync(essayAbs, 'utf8'), /Agent refined opening paragraph/);

      // 6. Human merges against latest version and saves.
      const latest = await readProjectFile(essayAbs);
      const mergedText = `${latest.content}\nFinal merged conclusion.\n`;
      const mergedSave = await saveFileContent('essay.md', mergedText, { baseVersion: latest.version });
      assert.equal(mergedSave.changed, true);

      // 7. Temporary storage disappearance keeps the window bound as unavailable, then recovers.
      const parkedDir = path.join(root, 'MyEssay-offline');
      fs.renameSync(projectDir, parkedDir);
      const outageSnapshot = await getProjectRegistrySnapshot();
      assert.equal(outageSnapshot.current?.unavailable, true);
      assert.equal(getCurrentFolder(), opened.snapshot.current?.path);
      fs.renameSync(parkedDir, projectDir);
      const recoveredSnapshot = await getProjectRegistrySnapshot();
      assert.equal(recoveredSnapshot.current?.unavailable, undefined);

      // 8. Close window, reopen the project, and verify persisted prose and direct keyword search.
      clearCurrentFolder('win-j10');
      assert.equal(getCurrentFolder(), null);
      const reopened = await openProjectFolder(projectDir);
      assert.equal(reopened.snapshot.current?.name, 'MyEssay');
      const finalRead = await readProjectFile(essayAbs);
      assert.match(finalRead.content, /Agent refined opening paragraph/);
      assert.match(finalRead.content, /Human note added/);
      assert.match(finalRead.content, /Final merged conclusion/);
      const finalSearch = await grepFolder('Final merged conclusion', projectDir, { caseStrict: false, wholeWord: false });
      assert.equal(finalSearch.files.length, 1);
      assert.equal(finalSearch.files[0]?.path, 'essay.md');
    });
  } finally {
    clearCurrentFolder('win-j10');
    fs.rmSync(root, { recursive: true, force: true });
  }
});
