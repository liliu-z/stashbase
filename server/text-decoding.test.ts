import assert from 'node:assert/strict';
import test from 'node:test';
import { decodeLegacyTextBytes } from './text-decoding.ts';

test('legacy decoding is a read-only fallback for older exports, never for UTF-8 or binary', () => {
  const cp1252 = Buffer.from('Entry fee \x8012 \x96 caf\xe9', 'latin1');
  assert.deepEqual(decodeLegacyTextBytes(cp1252), { content: 'Entry fee €12 – café', encoding: 'windows-1252' });
  // A declared charset wins when the platform decoder knows it.
  const latin2 = Buffer.concat([Buffer.from('<meta charset="iso-8859-2">'), Buffer.from([0xb1])]);
  assert.deepEqual(decodeLegacyTextBytes(latin2), { content: '<meta charset="iso-8859-2">ą', encoding: 'iso-8859-2' });
  assert.equal(decodeLegacyTextBytes(Buffer.from('already UTF-8: café')), undefined);
  assert.equal(decodeLegacyTextBytes(Buffer.concat([Buffer.from('d0cf11e0a1b11ae1', 'hex'), Buffer.from([0x96])])), undefined);
  assert.equal(decodeLegacyTextBytes(Buffer.from([0x96, 0x00, 0x01, 0x02])), undefined);
});
