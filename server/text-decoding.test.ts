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
  for (const name of ['script.py', 'draft.md']) assert.equal(decodeLegacyTextBytes(name, cp1252), undefined);

  // Delimited exports decode unambiguous Windows-1252 read-only, while rejecting UTF-16 and GB18030.
  const csv1252 = Buffer.concat([Buffer.from('Client;Amount\r\nCaf', 'ascii'), Buffer.from([0xe9]), Buffer.from(';', 'ascii'), Buffer.from([0x80]), Buffer.from(' 120,45\r\n', 'ascii')]);
  assert.deepEqual(decodeLegacyTextBytes('export.csv', csv1252), {
    content: 'Client;Amount\r\nCafé;€ 120,45\r\n',
    encoding: 'windows-1252',
  });
  assert.deepEqual(decodeLegacyTextBytes('export.tsv', Buffer.from('Item\tPrice\r\nCaf\xe9\t\x8012\r\n', 'latin1')), {
    content: 'Item\tPrice\r\nCafé\t€12\r\n',
    encoding: 'windows-1252',
  });
  assert.equal(decodeLegacyTextBytes('export.csv', utf16), undefined);
  const gbkCsv = Buffer.from([0xb2, 0xfa, 0xc6, 0xb7, 0x2c, 0xbd, 0xf0, 0xb6, 0xee, 0x0a]);
  assert.equal(decodeLegacyTextBytes('export.csv', gbkCsv), undefined);
  // Late-appearing GB18030 past a >64 KiB ASCII prefix must stay rejected just like streaming scans.
  const lateGbkCsv = Buffer.concat([Buffer.from('id,note\n' + '1,ascii\n'.repeat(9000), 'ascii'), gbkCsv]);
  assert.equal(decodeLegacyTextBytes('export.csv', lateGbkCsv), undefined);
  assert.equal(decodeLegacyTextBytes('export.csv', Buffer.from([0x66, 0x81, 0x2c, 0x31, 0x0a])), undefined);
});

test('accented Western exports are not mistaken for Chinese', () => {
  for (const content of [
    'Kunde;Straße;Ort\nMüller;Hauptstraße 5;Köln\nJäger;Grünweg 7;München\n',
    'Client;Ville\nLefèvre;Orléans\nFrançois;Besançon\n',
    'Nombre;Ciudad\nMuñoz;Málaga\nIbáñez;Logroño\n',
    // Two accents side by side are also a valid Chinese character.
    'Avaliação;Produção;Edição\nOpções;Ações;Reuniões\n',
  ]) {
    assert.deepEqual(decodeLegacyTextBytes('export.csv', Buffer.from(content, 'latin1')), {
      content,
      encoding: 'windows-1252',
    });
  }

  for (const [label, hex] of [
    ['simplified names', 'd0d5c3fb2cb3c7cad00acdf5f6ce2cc9eedbda0ad5c5edb52ccedfbafe0a'],
    ['traditional names', 'd0d5c3fb2cb5d8d6b70aea9087f8c8412cc55f9eb3c55fb1b1cad00a84a2fb90c6bc2c8f56967ccaa18f56d6ddcad00a'],
    ['a single character', '610af6ce0a'],
  ] as const) {
    assert.equal(decodeLegacyTextBytes('export.csv', Buffer.from(hex, 'hex')), undefined, label);
  }
});
