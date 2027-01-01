import assert from 'node:assert/strict';
import test from 'node:test';
import { moveTargetAsync } from './rename-helpers.ts';

test('a folder cannot move into itself under a non-canonical spelling', async () => {
  // Validation normalizes "Folder\sub" and "Folder//sub" to "Folder/sub";
  // the into-itself check must compare that spelling, not the raw one.
  for (const dir of ['Folder/sub', 'Folder\\sub', 'Folder//sub', 'Folder/sub/']) {
    assert.deepEqual(await moveTargetAsync('Folder', dir), {
      error: 'a folder cannot move into itself',
      status: 400,
    });
  }
  assert.deepEqual(await moveTargetAsync('Folder', 'Folder'), {
    error: 'a folder cannot move into itself',
    status: 400,
  });
});

test('moving to the root keeps only the leaf name', async () => {
  assert.deepEqual(await moveTargetAsync('Notes/draft.md', ''), { path: 'draft.md' });
});
