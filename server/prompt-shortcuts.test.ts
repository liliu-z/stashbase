import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listFilesAndFoldersAsync } from './file-listing.ts';
import { runWithFolderRoot } from './folder.ts';
import { isRetrievalEligiblePath } from './indexable.ts';
import {
  changeShortcut,
  clearDismissedShortcutSuggestions,
  dismissShortcutSuggestion,
  parseShortcutsFile,
  readProjectShortcuts,
} from './prompt-shortcuts.ts';

test('reserve explicit IDs and isolate entry errors', () => {
  const { shortcuts } = parseShortcutsFile(
    JSON.stringify({
      shortcuts: [
        { label: 'Hello' },
        { label: 'Hello' },
        { id: 'hello', label: 'First' },
        { id: 'hello', label: 'Second' },
        null,
        { label: ' ' },
        { label: 'a'.repeat(81) },
        { label: 'a', prompt: 42 },
        { id: 'bad id', label: 'No' },
        { label: 'Long', prompt: 'x'.repeat(32001) },
      ],
    }),
  );
  assert.deepEqual(
    shortcuts.slice(0, 3).map((item) => item.id),
    ['hello-2', 'hello-3', 'hello'],
  );
  assert.ok(shortcuts.slice(3).every((item) => item.problem));
  assert.equal(shortcuts[0]?.prompt, 'Hello');
  assert.equal(parseShortcutsFile('   ').problem, null);
  assert.equal(isRetrievalEligiblePath('.shortcuts.json'), false);
});

test('project files preserve metadata, omitted prompts and versions across edits', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcuts-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '.shortcuts.json');
  const read = () => readProjectShortcuts(root);
  assert.deepEqual((await read()).shortcuts, []);
  const original = JSON.stringify({ meta: 1, shortcuts: [{ label: 'First', extra: true }, null] });
  await fs.writeFile(file, original);
  const first = await read();
  assert.equal(await fs.readFile(file, 'utf8'), original);
  await changeShortcut(root, first.version, { id: 'first', label: 'Renamed' });
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), {
    meta: 1,
    shortcuts: [{ label: 'Renamed', id: 'first', extra: true }, null],
  });
  const renamed = (await read()).shortcuts[0];
  assert.equal(renamed?.prompt, 'Renamed');
  assert.equal(renamed?.usesLabel, true);
  await changeShortcut(root, (await read()).version, { id: 'first', label: 'Renamed again' });
  assert.deepEqual((await read()).shortcuts[0], {
    id: 'first',
    label: 'Renamed again',
    prompt: 'Renamed again',
    usesLabel: true,
    problem: null,
  });
  await assert.rejects(changeShortcut(root, first.version, 'first'), { code: 'FILE_CHANGED' });
  await changeShortcut(root, (await read()).version, { label: 'First', prompt: 'Fixed' });
  await changeShortcut(root, (await read()).version, {
    id: 'first-2',
    label: 'Changed',
    prompt: 'Fixed',
  });
  assert.equal((await read()).shortcuts[2]?.prompt, 'Fixed');
  for (const id of ['first-2', 'first', 'shortcut-1'])
    await changeShortcut(root, (await read()).version, id);
  assert.deepEqual(JSON.parse(await fs.readFile(file, 'utf8')), { meta: 1, shortcuts: [] });
  for (const broken of ['{', '[]', '{"shortcuts":null}']) {
    await fs.writeFile(file, broken);
    const result = await read();
    assert.ok(result.problem);
    await assert.rejects(changeShortcut(root, result.version, { label: 'No' }));
    assert.equal(await fs.readFile(file, 'utf8'), broken);
  }
});

test('concurrent creation checks absence and keeps the winning file hidden by default', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-create-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const writes = await Promise.allSettled(
    ['One', 'Two'].map((label) => changeShortcut(root, null, { label })),
  );
  assert.equal(writes.filter((write) => write.status === 'fulfilled').length, 1);
  const refusal = writes.find((write) => write.status === 'rejected');
  assert.equal(refusal?.reason.code, 'FILE_CHANGED');
  const list = (showHidden: boolean) =>
    runWithFolderRoot(root, () => listFilesAndFoldersAsync({ showHidden }));
  assert.equal((await list(false)).files.length, 0);
  assert.equal((await list(true)).files.length, 1);
  assert.equal((await readProjectShortcuts(root)).shortcuts.length, 1);
});

test('an unreadable shortcut path cannot be replaced by a save', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-unreadable-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '.shortcuts.json');
  await fs.mkdir(file);
  assert.ok((await readProjectShortcuts(root)).problem);
  await assert.rejects(changeShortcut(root, null, { label: 'No' }));
  assert.ok((await fs.stat(file)).isDirectory());
});

test('allows editing at the 30-shortcut limit and rejects adding a 31st with SHORTCUT_LIMIT', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-limit-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '.shortcuts.json');
  const full = Array.from({ length: 30 }, (_, index) => ({
    id: `item-${index + 1}`,
    label: `Item ${index + 1}`,
  }));
  await fs.writeFile(file, JSON.stringify({ shortcuts: full }));
  const initial = await readProjectShortcuts(root);
  await changeShortcut(root, initial.version, { id: 'item-30', label: 'Updated 30' });
  const updated = await readProjectShortcuts(root);
  assert.equal(updated.shortcuts[29]?.label, 'Updated 30');
  await assert.rejects(changeShortcut(root, updated.version, { label: 'Item 31' }), {
    code: 'SHORTCUT_LIMIT',
    status: 400,
  });
});

test('UTF-8 BOM shortcut files can be read and edited without losing their BOM', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-bom-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const file = path.join(root, '.shortcuts.json');
  const original = '\uFEFF' + JSON.stringify({ meta: 'keep', shortcuts: [{ id: 'draft', label: 'Draft' }] });
  await fs.writeFile(file, original);
  const initial = await readProjectShortcuts(root);
  assert.equal(initial.problem, null);
  assert.equal(initial.shortcuts[0]?.label, 'Draft');
  assert.equal(await fs.readFile(file, 'utf8'), original);
  await changeShortcut(root, initial.version, { id: 'draft', label: 'Revised' });
  const saved = await fs.readFile(file, 'utf8');
  assert.ok(saved.startsWith('\uFEFF'));
  assert.deepEqual(JSON.parse(saved.slice(1)), { meta: 'keep', shortcuts: [{ id: 'draft', label: 'Revised' }] });
  assert.equal((await readProjectShortcuts(root)).shortcuts[0]?.label, 'Revised');
  await assert.rejects(changeShortcut(root, initial.version, 'draft'), { code: 'FILE_CHANGED' });
});

test('surfaces a built-in project memory suggestion only when both .shortcuts.json and root instructions are absent', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-suggestion-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // Nested instruction files do not count as a root project instruction file.
  await fs.mkdir(path.join(root, 'notes'));
  await fs.writeFile(path.join(root, 'notes', 'AGENTS.md'), '# nested\n');

  const initial = await readProjectShortcuts(root);
  assert.deepEqual(initial.shortcuts, []);
  assert.equal(initial.version, null);
  assert.equal(initial.problem, null);
  assert.equal(initial.suggestions?.length, 1);
  assert.equal(initial.suggestions?.[0]?.id, 'set-up-project-memory');
  assert.equal(initial.suggestions?.[0]?.label, 'Set up project memory');
  assert.match(initial.suggestions?.[0]?.prompt ?? '', /AGENTS\.md/u);
  assert.doesNotMatch(initial.suggestions?.[0]?.prompt ?? '', /CLAUDE\.md/u);
  assert.match(initial.suggestions?.[0]?.prompt ?? '', /context\//u);
  assert.match(initial.suggestions?.[0]?.prompt ?? '', /workflows\//u);
  // Reading suggestions never creates `.shortcuts.json` or any other file.
  assert.deepEqual(await fs.readdir(root), ['notes']);

  // Any root instruction file (case-insensitive) suppresses the built-in suggestion.
  for (const name of ['AGENTS.md', 'claude.md', 'CONTEXT.md']) {
    const file = path.join(root, name);
    await fs.writeFile(file, '# instructions\n');
    assert.deepEqual((await readProjectShortcuts(root)).suggestions, []);
    await fs.rm(file);
  }
  assert.equal((await readProjectShortcuts(root)).suggestions?.length, 1);

  // An explicit `.shortcuts.json` — even an empty list — opts out of the built-in suggestion.
  await fs.writeFile(path.join(root, '.shortcuts.json'), JSON.stringify({ shortcuts: [] }));
  assert.deepEqual((await readProjectShortcuts(root)).suggestions, []);
});

test('dismissing a built-in suggestion persists per project in app data without touching the folder', async (t) => {
  const projectA = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-dismiss-a-'));
  const projectB = await fs.mkdtemp(path.join(os.tmpdir(), 'shortcut-dismiss-b-'));
  t.after(async () => {
    clearDismissedShortcutSuggestions(projectA);
    clearDismissedShortcutSuggestions(projectB);
    await fs.rm(projectA, { recursive: true, force: true });
    await fs.rm(projectB, { recursive: true, force: true });
  });

  assert.equal((await readProjectShortcuts(projectA)).suggestions?.length, 1);
  assert.equal((await readProjectShortcuts(projectB)).suggestions?.length, 1);

  dismissShortcutSuggestion(projectA, 'set-up-project-memory');
  assert.deepEqual((await readProjectShortcuts(projectA)).suggestions, []);
  assert.deepEqual(await fs.readdir(projectA), []);
  assert.equal((await readProjectShortcuts(projectB)).suggestions?.length, 1);

  clearDismissedShortcutSuggestions(projectA);
  assert.equal((await readProjectShortcuts(projectA)).suggestions?.length, 1);
});
