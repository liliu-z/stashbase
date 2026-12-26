import assert from 'node:assert/strict';
import test from 'node:test';
import { htmlToPlaintextWithLines } from './html-plaintext.ts';

test('HTML plaintext handles invalid numeric entities without dropping the document', () => {
  assert.deepEqual(htmlToPlaintextWithLines('<p>Before &#1114112; &#x110000; &#xD800; &#0; after</p>'), {
    text: 'Before � � � � after', sourceLines: [1],
  });
  assert.equal(htmlToPlaintextWithLines('<p>&#128512; &#x1F600; &#39;</p>').text, "😀 😀 '");
});

test('HTML plaintext does not recursively decode escaped entity examples', () => {
  assert.equal(htmlToPlaintextWithLines('<p>&amp;lt; &amp;#65; &lt; &amp; &#65;</p>').text, '&lt; &#65; < & A');
});

test('HTML plaintext decodes named entities, keeping one output line per source line', () => {
  assert.deepEqual(htmlToPlaintextWithLines('<p>M&uuml;ller &mdash; caf&eacute;&hellip;</p>\n<p>10&nbsp;kg &copy 2026</p>'), {
    text: 'Müller — café…\n\n10 kg © 2026', sourceLines: [1, 1, 2],
  });
  assert.deepEqual(htmlToPlaintextWithLines('<p>one&NewLine;two&#10;three</p><p>four</p>'), {
    text: 'one two three\nfour', sourceLines: [1, 1],
  });
});

test('HTML plaintext keeps the text after a plain less-than sign', () => {
  assert.equal(
    htmlToPlaintextWithLines('<p>We saw p < 0.05 for the <b>treatment</b> group</p>').text,
    'We saw p < 0.05 for the treatment group',
  );
  assert.equal(htmlToPlaintextWithLines('<p>if x < 5 and y > 3 stop</p>').text, 'if x < 5 and y > 3 stop');
});

test('HTML plaintext leaves out whole comments, including the markup inside them', () => {
  const html = [
    '<p>Visible intro</p>',
    '<!-- <p>old draft</p>',
    '<h2>Old heading</h2> -->',
    '<!--[if gte mso 9]><xml><o:Author>Word author</o:Author></xml><![endif]-->',
    '<p>Ac<!-- <i>note</i> -->me</p>',
    '<!--[if !mso]><!--><p>Shown outside Word</p><!--<![endif]-->',
    '<h2>Real heading</h2>',
  ].join('\n');
  const { text, sourceLines } = htmlToPlaintextWithLines(html);
  const lines = text.split('\n').map((line, index) => [line, sourceLines[index]]).filter(([line]) => line);
  assert.deepEqual(lines, [
    ['Visible intro', 1],
    ['Acme', 5],
    ['Shown outside Word', 6],
    ['## Real heading', 7],
  ]);
});

test('HTML plaintext handles abbreviated, --!>-closed, heading, and unclosed HTML5 comments', () => {
  assert.equal(htmlToPlaintextWithLines('<p>a<!--> b</p><p>c --> d</p>').text, 'a b\nc --> d');
  assert.equal(htmlToPlaintextWithLines('<p>a<!---> b</p><p>c --> d</p>').text, 'a b\nc --> d');
  assert.equal(
    htmlToPlaintextWithLines('<p>x</p><!-- a --!><p>visible</p><!-- b -->').text,
    'x\nvisible',
  );
  assert.equal(htmlToPlaintextWithLines('<h2>Ac<!-- note --!>me</h2>').text, '## Acme');
  assert.equal(htmlToPlaintextWithLines('<p>Before</p><!-- unclosed <p>hidden</p>').text, 'Before');
});
