import assert from 'node:assert/strict';
import test from 'node:test';
import vm from 'node:vm';
import { parseDocument } from 'htmlparser2';
import { analyzeHtml } from './html.ts';
import { injectHtmlDataClient } from './html-data.ts';

// The preview iframe renders a user's own document, so the app stylesheet
// never reaches it. What the server injects is the only chrome the frame
// gets, and these are the properties of that injection that matter.

test('previewed HTML carries the app scrollbar anatomy and theme fallback', () => {
  const { preparedHtml } = analyzeHtml('<html><head><title>t</title></head><body><p>x</p></body></html>');
  assert.match(preparedHtml, /scrollbar-width:thin/);
  assert.match(
    preparedHtml,
    /scrollbar-color:rgb\(var\(--stashbase-scrollbar-overlay\)\/\.08\) rgb\(var\(--stashbase-scrollbar-surface\)\)/,
  );
  assert.match(preparedHtml, /::-webkit-scrollbar\{width:10px;height:10px\}/);
  assert.match(preparedHtml, /::-webkit-scrollbar-button\{display:none;width:0;height:0\}/);
  assert.match(
    preparedHtml,
    /::-webkit-scrollbar-track,::-webkit-scrollbar-corner\{background:rgb\(var\(--stashbase-scrollbar-surface\)\)\}/,
  );
  assert.doesNotMatch(preparedHtml, /!important/u);
});

test('the scrollbar rule precedes the page, so a page that styles its own wins', () => {
  const { preparedHtml } = analyzeHtml(
    '<html><head><style>html{scrollbar-color:red blue}</style></head><body><p>x</p></body></html>',
  );
  // Source order is the whole mechanism — same specificity, no
  // `!important`, injected first. A document that said nothing gets a
  // sane default; one that expressed an opinion keeps it.
  assert.ok(preparedHtml.indexOf('scrollbar-width:thin') < preparedHtml.indexOf('red blue'));
});

test('a document with no head still gets the rule ahead of its content', () => {
  const { preparedHtml } = analyzeHtml('<h1>Fragment</h1><p>body only</p>');
  assert.ok(preparedHtml.startsWith('<style>'));
  assert.ok(preparedHtml.indexOf('scrollbar-width:thin') < preparedHtml.indexOf('Fragment'));
});

test('injected chrome never reaches the indexed plaintext', () => {
  // `plaintext` feeds keyword search. Viewer chrome in it would be a
  // search hit on every HTML file in the project.
  const { plaintext } = analyzeHtml('<html><head><title>t</title></head><body><h1>Hi</h1><p>x</p></body></html>');
  assert.doesNotMatch(plaintext, /scrollbar/);
  assert.equal(plaintext, 't\n\n# Hi\n\nx');
});

test('inline markup leaves the text around it joined, as the reader sees it', () => {
  const cases: Array<[html: string, text: string]> = [
    ['<p>between <strong>Acme</strong>, Inc. and the <B\nclass="x">Supplier</B >.</p>', 'between Acme, Inc. and the Supplier.'],
    ['<p><strong>계약서</strong>를 검토한다.</p>', '계약서를 검토한다.'],
    ['<p>Read the <a href="x.html">user guide</a>, then mix H<sub>2</sub>O.</p>', 'Read the user guide, then mix H2O.'],
    // Word processors wrap each run of a word in its own element.
    ['<p><font size="3"><b>계약서</b></font><font size="3"><span>를</span></font></p>', '계약서를'],
    ['<p>docu<wbr>ment<!-- --> 3<!-- -->.</p>', 'document 3.'],
    ['<h2>H<sub>2</sub>O</h2>', '## H2O'],
  ];
  for (const [html, text] of cases) assert.equal(analyzeHtml(html).plaintext, text);
});

test('markup that sets text apart still separates it', () => {
  const cases: Array<[html: string, text: string]> = [
    ['<table><tr><th>Name</th><td>Acme</td></tr><tr><td><b>Total</b></td><td><b>10</b></td></tr></table>', 'Name Acme\nTotal 10'],
    ['<ul><li><b>One</b></li><li><a href="x">Two</a></li></ul>', 'One\nTwo'],
    ['<p><em>First</em></p><p><em>Second</em></p>line<br>break', 'First\nSecond\nline\nbreak'],
    ['<dl><dt>Term</dt><dd>Meaning</dd></dl>', 'Term Meaning'],
    ['a<img alt="">b<input>c<button>d</button>e<select><option>f</option><option>g</option></select>h', 'a b c d e f g h'],
    ['<ruby>漢字<rt>かんじ</rt></ruby>', '漢字 かんじ'],
    // Names that only begin like an inline element are other elements.
    ['one<b-card>two</b-card><article>three</article>', 'one two three'],
  ];
  for (const [html, text] of cases) assert.equal(analyzeHtml(html).plaintext, text);
});

// A search result opens the preview at its position among Find's matches, so
// both must count the same text.
test('Find in the frame matches across inline markup, like keyword search', () => {
  const body = '<p>the <b>계약</b>은 and 계약은</p><p>H<sub>2</sub>O, <a href="x">H2O</a></p><table><tr><td>H2</td><td>O</td></tr></table><script>"H2O"</script>';
  const script = /<script>([\s\S]*)<\/script>$/u.exec(analyzeHtml('').preparedHtml)![1]!;
  const ranges: Array<[text: string, offset: number]> = [];
  const replies: Array<{ total: number }> = [];
  const listeners: Record<string, (event: unknown) => void> = {};
  const parent = { postMessage: (reply: { total: number }) => replies.push(reply) };
  type TextNode = { nodeValue: string };
  const document = {
    addEventListener() {},
    body: parseDocument(body),
    createElement: () => ({}),
    createRange: () => ({
      getBoundingClientRect: () => null,
      getClientRects: () => [],
      setStart: (node: TextNode, offset: number) => ranges.push([node.nodeValue, offset]),
      setEnd: (node: TextNode, offset: number) => ranges.push([node.nodeValue, offset]),
    }),
    getElementById: () => null,
    head: { appendChild() {} },
  };
  vm.runInNewContext(script, {
    document,
    window: { addEventListener: (type: string, listener: (event: unknown) => void) => { listeners[type] = listener; }, parent },
  });
  const find = (query: string, wholeWord = false) => {
    ranges.length = 0;
    listeners.message!({ data: { op: 'set', query, type: 'stashbase-find', wholeWord }, source: parent });
    return replies.at(-1)!.total;
  };
  assert.equal(find('계약은'), 2);
  assert.deepEqual(ranges, [['계약', 0], ['은 and 계약은', 1], ['은 and 계약은', 6], ['은 and 계약은', 9]]);
  assert.equal(find('h2o'), 2);
  assert.equal(find('계약', true), 0);
});

test('the frame forwards the original link for parent-side scope resolution', () => {
  const { preparedHtml } = analyzeHtml(
    '<html><body><a href="next.html#details">Next</a></body></html>',
  );
  assert.match(preparedHtml, /type: 'stashbase-nav',[\s\S]*href: raw,/u);
});

test('the frame routes relative image links and linked images to stashbase-nav', () => {
  const { preparedHtml } = analyzeHtml(
    '<html><body><a href="evidence/lodge-floorplan.png"><img src="assets/thumb.png" alt="Plan"></a></body></html>',
  );
  const script = preparedHtml.slice(preparedHtml.lastIndexOf('<script>') + 8, preparedHtml.lastIndexOf('</script>'));
  const posted: Array<Record<string, unknown>> = [];
  const docListeners: Record<string, (event: unknown) => void> = {};
  const location = { origin: 'http://127.0.0.1:8090', pathname: '/asset/index.html' };
  const parent = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
  vm.runInNewContext(script, {
    URL,
    document: {
      addEventListener: (type: string, listener: (event: unknown) => void) => { docListeners[type] = listener; },
      baseURI: 'http://127.0.0.1:8090/asset/index.html',
      head: { appendChild() {} },
    },
    location,
    window: { addEventListener() {}, parent },
  });
  const anchor = {
    getAttribute: (name: string) => (name === 'href' ? 'evidence/lodge-floorplan.png' : null),
    parentElement: null,
    tagName: 'A',
  };
  const img = {
    currentSrc: 'http://127.0.0.1:8090/asset/assets/thumb.png',
    getAttribute: (name: string) => (name === 'src' ? 'assets/thumb.png' : null),
    parentElement: anchor,
    tagName: 'IMG',
  };
  let prevented = false;
  docListeners.click!({
    preventDefault: () => { prevented = true; },
    target: img,
  });
  assert.equal(prevented, true);
  assert.equal(posted.length, 1);
  assert.equal(posted[0]?.type, 'stashbase-nav');
  assert.equal(posted[0]?.href, 'evidence/lodge-floorplan.png');
  assert.equal(posted[0]?.path, 'evidence/lodge-floorplan.png');
});

test('the frame accepts a bounded scrollbar theme only from its parent', () => {
  const { preparedHtml } = analyzeHtml('<p>content</p>');
  assert.match(preparedHtml, /e\.source !== window\.parent/u);
  assert.match(preparedHtml, /d\.type === 'stashbase-theme'/u);
  assert.match(preparedHtml, /d\.theme !== 'dark' && d\.theme !== 'light'/u);
  assert.match(preparedHtml, /--stashbase-scrollbar-surface/u);
});

test('authored markup reaches the frame unchanged, so scripts and links find their own ids', () => {
  const body = '<h2 id="plan" class="title">Plan</h2><h3 id="modal-title">Delete?</h3><a href="#plan">Top</a>';
  const { preparedHtml, plaintext } = analyzeHtml(`<html><head></head><body>${body}</body></html>`);
  assert.ok(preparedHtml.includes(body));
  assert.equal(plaintext, '## Plan\n\n### Delete?\n\nTop');
});

test('injected chrome adds no lines ahead of authored code', () => {
  const source = [
    '<!doctype html>',
    '<html>',
    '<head>',
    '<title>t</title>',
    '</head>',
    '<body>',
    '<script>document.getElementById("modal-title").textContent = "x";</script>',
    '</body>',
    '</html>',
  ].join('\n');
  const served = injectHtmlDataClient(analyzeHtml(source).preparedHtml);
  const line = (html: string) => html.slice(0, html.indexOf('modal-title')).split('\n').length;
  assert.equal(line(served), line(source));
});
