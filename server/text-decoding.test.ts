import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeDirectTextBytes, decodeLegacyTextBytes } from './text-decoding.ts';

test('legacy decoding is a read-only fallback for older exports, never for UTF-8, binary or other file types', () => {
  const cp1252 = Buffer.from('Entry fee \x8012 \x96 caf\xe9', 'latin1');
  assert.deepEqual(decodeLegacyTextBytes('notes.txt', cp1252), { content: 'Entry fee €12 – café', encoding: 'windows-1252' });
  // A declared charset wins when the platform decoder knows it.
  const latin2 = Buffer.concat([Buffer.from('<meta charset="iso-8859-2">'), Buffer.from([0xb1])]);
  assert.deepEqual(decodeLegacyTextBytes('page.htm', latin2), { content: '<meta charset="iso-8859-2">ą', encoding: 'iso-8859-2' });
  assert.equal(decodeDirectTextBytes('page.htm', latin2), '<meta charset="iso-8859-2">ą');
  const utf16 = Buffer.from('\ufeffCafé €12', 'utf16le');
  assert.deepEqual(decodeLegacyTextBytes('notes.txt', utf16), { content: 'Café €12', encoding: 'utf-16le' });
  assert.equal(decodeDirectTextBytes('notes.txt', utf16), 'Café €12');
  assert.equal(decodeLegacyTextBytes('notes.txt', Buffer.from('already UTF-8: café')), undefined);
  assert.equal(decodeLegacyTextBytes('page.html', Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from([0x96])])), undefined);
  assert.equal(decodeLegacyTextBytes('notes.txt', Buffer.from([0x96, 0x00, 0x01, 0x02])), undefined);
  // Undefined Windows-1252 control bytes (0x81) and invalid declared-charset sequences stay refused.
  assert.equal(decodeLegacyTextBytes('notes.txt', Buffer.from([0x66, 0x81, 0x6f])), undefined);
  const badSjis = Buffer.concat([Buffer.from('<meta charset="shift_jis">'), Buffer.from([0x81, 0x20])]);
  assert.equal(decodeLegacyTextBytes('page.htm', badSjis), undefined);
  for (const name of ['script.py', 'draft.md', 'table.csv']) assert.equal(decodeLegacyTextBytes(name, cp1252), undefined);
});
