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
