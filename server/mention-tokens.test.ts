import assert from 'node:assert/strict';
import test from 'node:test';
import { removeMentionToken } from '../shared/mention-tokens.ts';

test('removing a file mention does not consume a preceding line break or tab', () => {
  assert.equal(removeMentionToken('Instructions\n@draft.md', 'draft.md'), 'Instructions\n');
  assert.equal(removeMentionToken('Instructions\r\n@draft.md', 'draft.md'), 'Instructions\r\n');
  assert.equal(removeMentionToken('Instructions\n@draft.md\nNext step', 'draft.md'), 'Instructions\n\nNext step');
  assert.equal(removeMentionToken('Instructions\t@draft.md', 'draft.md'), 'Instructions\t');
  assert.equal(removeMentionToken('Read @draft.md then edit', 'draft.md'), 'Read then edit');
  assert.equal(removeMentionToken('Read @draft.md', 'draft.md'), 'Read');
});
