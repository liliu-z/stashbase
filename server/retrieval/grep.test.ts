import '../__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GREP_BUDGET, grepFolder, literalMatches } from './grep.ts';
import { AUDIO_COMPLETE_MARKER } from '../audio-transcription.ts';
import { deleteDerivedForSource, derivedNoteFor, registerDerivedSource } from '../derived-store.ts';

const plain = { caseStrict: false, wholeWord: false };

function project(t: test.TestContext, files: Record<string, string | Buffer>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-node-grep-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

test('literal matching follows the MFS rules for case, whole words and special characters', () => {
  // Smart case: lowercase queries ignore case, any uppercase letter makes it exact.
  assert.deepEqual(literalMatches('Theorem theorem THEOREM', 'theorem', plain, 10), [[0, 7], [8, 15], [16, 23]]);
  assert.deepEqual(literalMatches('Theorem theorem THEOREM', 'Theorem', plain, 10), [[0, 7]]);
  assert.deepEqual(literalMatches('Theorem theorem', 'theorem', { caseStrict: true, wholeWord: false }, 10), [[8, 15]]);
  // Whole word is decided after matching, so `artart` hides both of its matches.
  assert.deepEqual(literalMatches('artart art state-of-the-art', 'art', { caseStrict: false, wholeWord: true }, 10), [[7, 10], [24, 27]]);
  assert.deepEqual(literalMatches('_art art2 Ärt', 'ärt', { caseStrict: false, wholeWord: true }, 10), [[10, 13]]);
  // Queries are literal text, including regular-expression syntax and hyphens.
  assert.deepEqual(literalMatches('cost (a+b)* and a-b', '(a+b)*', plain, 10), [[5, 11]]);
  assert.deepEqual(literalMatches('a-b-c', '-b-', plain, 10), [[1, 4]]);
  assert.deepEqual(literalMatches('aaaa', 'aa', plain, 10), [[0, 2], [2, 4]]);
  assert.deepEqual(literalMatches('x x x', 'x', plain, 2), [[0, 1], [2, 3]]);
});

test('Node grep reports lines, UTF-16 ranges and counts the way the MFS adapter did', async (t) => {
  const root = project(t, {
    'notes/a.md': 'first line\r\nweitzenböck 😀 Weitzenböck\rthird aaaa\n',
    'page.html': '<html><head><script>var hidden = "weitzenböck";</script></head><body><h1>Title</h1><p>Weitzenböck body</p></body></html>',
    'long.txt': `${'x'.repeat(400)} needle ${'y'.repeat(400)}`,
  });
  const result = await grepFolder('weitzenböck', root, plain);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.files.map((file) => [file.path, file.totalMatches]), [['notes/a.md', 2], ['page.html', 1]]);
  const [note] = result.files;
  assert.equal(note!.matches[0]!.line, 2);
  // The emoji is two UTF-16 units, so the second match starts at 15.
  assert.deepEqual(note!.matches[0]!.ranges, [[0, 11], [15, 26]]);
  assert.match(result.files[1]!.matches[0]!.text, /Weitzenböck body/);

  const adjacent = await grepFolder('aa', root, plain);
  assert.deepEqual(adjacent.files[0]!.matches, [{ line: 3, text: 'third aaaa', ranges: [[6, 10]] }]);
  assert.equal(adjacent.files[0]!.totalMatches, 1);

  const long = await grepFolder('needle', root, plain);
  const snippet = long.files[0]!.matches[0]!;
  assert.equal(snippet.text.length, 242);
  assert.equal(snippet.text.slice(snippet.ranges[0]![0], snippet.ranges[0]![1]), 'needle');
});

test('a phrase that crosses inline markup in an HTML file is found where the reader sees it', async (t) => {
  const root = project(t, {
    'page.html': '<h1>Terms</h1><p>between <strong>Acme</strong>, Inc. and others</p><p><b>계약서</b>를 <a href="x">검토</a>한다</p>'
      + '<table><tr><td>Acme</td><td>Seoul</td></tr></table>',
  });
  const match = async (query: string) => (await grepFolder(query, root, plain)).files.flatMap((file) => file.matches);
  assert.deepEqual(await match('Acme, Inc.'), [{ line: 1, text: 'between Acme, Inc. and others', ranges: [[8, 18]] }]);
  assert.deepEqual(await match('계약서를 검토한다'), [{ line: 1, text: '계약서를 검토한다', ranges: [[0, 9]] }]);
  assert.deepEqual(await match('Acme Seoul'), [{ line: 1, text: 'Acme Seoul', ranges: [[0, 10]] }]);
  assert.deepEqual(await match('AcmeSeoul'), []);
});

test('HTML search line numbers match read_file source line offsets', async (t) => {
  const html = [
    '<!doctype html>',
    '<html>',
    '<head><title>Quarterly Report</title><style>.hidden { color: red; }</style></head>',
    '<body>',
    '  <h1>Executive Summary</h1>',
    '  <p>Key finding: <strong>revenue</strong> grew 24%.</p>',
    '</body>',
    '</html>',
  ].join('\n');
  const root = project(t, { 'report.html': html });
  const result = await grepFolder('Key finding', root, plain);
  assert.equal(result.files.length, 1);
  const hit = result.files[0]!.matches[0]!;
  assert.equal(hit.line, 6);
  assert.equal(hit.text, 'Key finding: revenue grew 24%.');

  const { readProjectFile } = await import('../project-file-reader.ts');
  const { clearCurrentFolder, openProjectFolder } = await import('../folder.ts');
  await openProjectFolder(root);
  t.after(() => clearCurrentFolder());
  const slice = await readProjectFile(path.join(root, 'report.html'), { offset: hit.line, limit: 1 });
  assert.equal(slice.content.trim(), '<p>Key finding: <strong>revenue</strong> grew 24%.</p>');
});

test('a word written with HTML entities is found by the text the page shows', async (t) => {
  const root = project(t, { 'invoice.html': '<h1>Invoice</h1>\n<p>Kunde: J&uuml;rgen M&uuml;ller</p>' });
  const result = await grepFolder('Jürgen Müller', root, plain);
  assert.deepEqual(result.files.map((file) => [file.path, file.matches[0]!.line, file.matches[0]!.text]), [
    ['invoice.html', 2, 'Kunde: Jürgen Müller'],
  ]);
});

test('scope and type filters apply before the match budget, and per-file caps prevent one file from starving later folders', async (t) => {
  const many = 'hit '.repeat(300);
  const root = project(t, {
    'a.md': many,
    'b.md': many,
    'c.md': many,
    'sub/d.txt': 'hit',
    '.hidden/e.md': 'hit',
    'node_modules/f.md': 'hit',
  });
  const all = await grepFolder('hit', root, plain);
  // Each dense file caps at maxMatchesPerFile (50), so c.md and sub/d.txt are still searched.
  assert.equal(all.truncated, true);
  assert.equal(GREP_BUDGET.maxMatches, 500);
  assert.equal(GREP_BUDGET.maxMatchesPerFile, 50);
  assert.deepEqual(
    all.files.map((file) => [file.path, file.totalMatches]),
    [['a.md', 50], ['b.md', 50], ['c.md', 50], ['sub/d.txt', 1]],
  );

  const scoped = await grepFolder('hit', root, { ...plain, pathPrefix: path.join(root, 'sub') });
  assert.deepEqual(scoped.files.map((file) => file.path), ['sub/d.txt']);
  assert.equal(scoped.truncated, false);
  const typed = await grepFolder('hit', root, { ...plain, extensions: ['.txt'] });
  assert.deepEqual(typed.files.map((file) => file.path), ['sub/d.txt']);
  await assert.rejects(grepFolder('hit', root, { ...plain, pathPrefix: os.tmpdir() }), /outside the bound folder/);
});

test('a search scope can be one file and never reaches names that only start alike', async (t) => {
  const root = project(t, {
    'chap1.md': 'needle',
    'chap1.md.txt': 'needle',
    'chap10.md': 'needle',
    'chapters/one.md': 'needle',
    'chapters/two.md': 'needle',
  });
  const found = async (scope: string) =>
    (await grepFolder('needle', root, { ...plain, pathPrefix: path.join(root, scope) })).files.map((file) => file.path);
  assert.deepEqual(await found('chap1.md'), ['chap1.md']);
  assert.deepEqual(await found('chapters/one.md'), ['chapters/one.md']);
  assert.deepEqual(await found('chapters'), ['chapters/one.md', 'chapters/two.md']);
});

test('multi-term AND matches co-occurring terms while quoted phrases require exact adjacency', async (t) => {
  const root = project(t, {
    'both.md': 'Contract review notes.\nThe penalty clause applies after 30 days.\n',
    'exact.md': 'Contract penalty applies immediately.\n',
    'only-one.md': 'Contract review notes only.\n',
  });
  const multi = await grepFolder('contract penalty', root, plain);
  assert.deepEqual(multi.files.map((file) => file.path), ['both.md', 'exact.md']);
  // Exact phrase match preserves a single highlight range covering the whole phrase.
  const exactFile = multi.files.find((file) => file.path === 'exact.md');
  assert.equal(exactFile?.matches[0]?.ranges.length, 1);
  assert.deepEqual(exactFile?.matches[0]?.ranges[0], [0, 16]);

  const quoted = await grepFolder('"contract penalty"', root, plain);
  assert.deepEqual(quoted.files.map((file) => file.path), ['exact.md']);
});

test('PDF prepared Markdown tolerates soft line wraps and hyphenation in phrase search', async (t) => {
  const root = project(t, { 'scan.pdf': '%PDF-1.4\n' });
  const pdfAbs = path.join(root, 'scan.pdf');
  fs.utimesSync(pdfAbs, 100, 100);
  const derived = derivedNoteFor(pdfAbs);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  fs.writeFileSync(derived, '# Page 1\n\nquarterly\nrevenue forecast\n<!-- stashbase-pdf-conversion: complete -->\n');
  t.after(() => fs.rmSync(derived, { force: true }));

  const res = await grepFolder('"quarterly revenue"', root, plain);
  assert.deepEqual(res.files.map((file) => file.path), ['scan.pdf']);
  assert.equal(res.files[0]?.matches[0]?.pdfPage, 1);
});

test('newly written text is searchable at once, and an aborted search stops', async (t) => {
  const root = project(t, { 'draft.md': 'before' });
  assert.equal((await grepFolder('quillwort', root, plain)).files.length, 0);
  fs.writeFileSync(path.join(root, 'draft.md'), 'now mentions quillwort');
  assert.deepEqual((await grepFolder('quillwort', root, plain)).files.map((file) => file.path), ['draft.md']);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(grepFolder('quillwort', root, { ...plain, signal: controller.signal }), { name: 'AbortError' });
});

test('the 8 MiB limit applies to decoded text, as it did for the index', async (t) => {
  const MiB = 1024 * 1024;
  const line = 'legacy export line\n';
  const body = line.repeat(Math.ceil(4.5 * MiB / line.length));
  const root = project(t, {
    // About 9 MiB on disk, about 4.5 MiB once decoded: searchable.
    'legacy.txt': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(body, 'utf16le')]),
    // About 9 MiB of UTF-8 text: too large.
    'large.txt': body + body,
  });
  const result = await grepFolder('legacy export', root, plain);
  assert.deepEqual(result.files.map((file) => file.path), ['legacy.txt']);
});

test('a file removed after the listing is absent, but an unreadable file makes the result incomplete', async (t) => {
  const root = project(t, { 'gone.md': 'needle', 'kept.md': 'needle', 'locked.md': 'other' });
  const open = fs.promises.open;
  const failing = new Map([['gone.md', 'ENOENT'], ['locked.md', 'EACCES']]);
  t.mock.method(fs.promises, 'open', (file: fs.PathLike, ...rest: [fs.OpenMode?]) => {
    const code = failing.get(path.basename(String(file)));
    if (code) return Promise.reject(Object.assign(new Error(code), { code }));
    return open(file, ...rest);
  });
  failing.delete('locked.md');
  const removed = await grepFolder('needle', root, plain);
  assert.deepEqual(removed.files.map((file) => file.path), ['kept.md']);
  assert.equal(removed.truncated, false);
  failing.set('locked.md', 'EACCES');
  const locked = await grepFolder('needle', root, plain);
  assert.deepEqual(locked.files.map((file) => file.path), ['kept.md']);
  assert.equal(locked.truncated, true);
});

test('sources are searched in UTF-8 byte order of their paths, as MFS ordered documents', async (t) => {
  // JavaScript string order would put the emoji before U+E000.
  const names = ['😀.md', '.md', 'é.md', 'z.md'];
  const root = project(t, Object.fromEntries(names.map((name) => [name, 'needle'])));
  const result = await grepFolder('needle', root, plain);
  assert.deepEqual(result.files.map((file) => file.path), ['z.md', 'é.md', '.md', '😀.md']);
});

test('a nested registered project owns its files, scopes stay inside the project, and scope case follows the disk', async (t) => {
  const { writeAppConfigStrict } = await import('../app-config.ts');
  const root = project(t, { 'a.md': 'needle', 'inner/b.md': 'needle', 'sub/c.md': 'needle' });
  const inner = path.join(root, 'inner');
  const openedAt = '2026-01-01T00:00:00Z';
  writeAppConfigStrict({ recentFolders: [{ path: root, openedAt }, { path: inner, openedAt }] });
  t.after(() => writeAppConfigStrict({ recentFolders: [] }));

  assert.deepEqual((await grepFolder('needle', root, plain)).files.map((file) => file.path), ['a.md', 'sub/c.md']);
  assert.deepEqual((await grepFolder('needle', inner, plain)).files.map((file) => file.path), ['b.md']);
  assert.deepEqual(
    (await grepFolder('needle', root, { ...plain, pathPrefix: path.join(root, 'sub') })).files.map((file) => file.path),
    ['sub/c.md'],
  );
  await assert.rejects(
    grepFolder('needle', inner, { ...plain, pathPrefix: path.join(root, 'sub') }),
    /outside the bound folder/,
  );
  if (process.platform === 'win32') {
    // A scope typed in another case names the same folder on a case-insensitive disk.
    assert.deepEqual(
      (await grepFolder('needle', root, { ...plain, pathPrefix: path.join(root, 'SUB') })).files.map((file) => file.path),
      ['sub/c.md'],
    );
  }
});

test('an unprepared PDF is skipped without marking the result incomplete, and an abort mid-scan stops the search', async (t) => {
  const notes = Object.fromEntries(Array.from({ length: 40 }, (_, index) => [`notes/${index}.md`, 'needle']));
  const root = project(t, { 'paper.pdf': '%PDF-1.4 needle', ...notes });
  const result = await grepFolder('needle', root, plain);
  assert.equal(result.files.length, 40);
  assert.equal(result.files.some((file) => file.path === 'paper.pdf'), false);
  assert.equal(result.truncated, false);

  const controller = new AbortController();
  const search = grepFolder('needle', root, { ...plain, signal: controller.signal });
  setImmediate(() => controller.abort());
  await assert.rejects(search, { name: 'AbortError' });
});

test('an unreadable folder makes only the searches that would have read it incomplete', async (t) => {
  const root = project(t, { 'open/a.md': 'needle', 'locked/b.md': 'needle', 'top.md': 'needle' });
  const readdir = fs.promises.readdir;
  t.mock.method(fs.promises, 'readdir', (directory: fs.PathLike, ...rest: unknown[]) => {
    if (path.basename(String(directory)) === 'locked') {
      return Promise.reject(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    }
    return (readdir as (...args: unknown[]) => Promise<unknown>)(directory, ...rest);
  });
  const everything = await grepFolder('needle', root, plain);
  assert.deepEqual(everything.files.map((file) => file.path), ['open/a.md', 'top.md']);
  assert.equal(everything.truncated, true);
  const open = await grepFolder('needle', root, { ...plain, pathPrefix: path.join(root, 'open') });
  assert.deepEqual(open.files.map((file) => file.path), ['open/a.md']);
  assert.equal(open.truncated, false, 'the locked folder is outside this scope');
  const locked = await grepFolder('needle', root, { ...plain, pathPrefix: path.join(root, 'locked') });
  assert.equal(locked.truncated, true);
});

test('spreadsheets (XLSX/ODS) and delimited tables (CSV/TSV) are searchable with sheet and row locators', async (t) => {
  const { odsSpreadsheetFixture, spreadsheetFixture } = await import('../__tests__/spreadsheet-fixtures.ts');
  const { createRetrieval } = await import('./index.ts');
  const { listImmediateDirectoryAsync } = await import('../file-listing.ts');
  const { runWithFolderRoot } = await import('../folder.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-grep-tables-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'tables'), { recursive: true });
  fs.writeFileSync(path.join(root, 'tables', 'clients.csv'), 'Client,Status\nAcme GmbH,Active\nNordic AG,Review\n');
  fs.writeFileSync(path.join(root, 'tables', 'rates.tsv'), 'Role\tRate\nPrincipal\t1850\n');
  fs.writeFileSync(path.join(root, 'tables', 'model.xlsx'), spreadsheetFixture());
  fs.writeFileSync(path.join(root, 'tables', '~$model.xlsx'), spreadsheetFixture());
  fs.writeFileSync(path.join(root, 'tables', 'spareparts.ods'), odsSpreadsheetFixture());

  // CSV and TSV search directly with 1-based row numbers.
  const csvHit = await grepFolder('Acme GmbH', root, plain);
  assert.deepEqual(csvHit.files.map((file) => file.path), ['tables/clients.csv']);
  assert.equal(csvHit.files[0]?.matches[0]?.line, 2);
  assert.equal(csvHit.files[0]?.matches[0]?.sheet, undefined);

  const tsvHit = await grepFolder('1850', root, plain);
  assert.deepEqual(tsvHit.files.map((file) => file.path), ['tables/rates.tsv']);
  assert.equal(tsvHit.files[0]?.matches[0]?.line, 2);

  // XLSX matches visible sheets, formula saved values, and offset rows while skipping hidden sheets and Office locks.
  const xlsxFormula = await grepFolder('2469', root, plain);
  assert.deepEqual(xlsxFormula.files.map((file) => file.path), ['tables/model.xlsx']);
  assert.equal(xlsxFormula.files[0]?.matches[0]?.sheet, '销售');
  assert.equal(xlsxFormula.files[0]?.matches[0]?.line, 2);

  const xlsxNotes = await grepFolder('Second sheet', root, plain);
  assert.deepEqual(xlsxNotes.files.map((file) => file.path), ['tables/model.xlsx']);
  assert.equal(xlsxNotes.files[0]?.matches[0]?.sheet, 'Notes');
  assert.equal(xlsxNotes.files[0]?.matches[0]?.line, 4);

  // Hidden sheets and metadata boilerplate must never match.
  assert.deepEqual((await grepFolder('Do not show', root, plain)).files, []);
  assert.deepEqual((await grepFolder('visible worksheet', root, plain)).files, []);
  assert.deepEqual((await grepFolder('recalculated', root, plain)).files, []);

  // ODS matches visible cells (including offset rows) and skips hidden sheets.
  const odsHit = await grepFolder('Rotterdam', root, plain);
  assert.deepEqual(odsHit.files.map((file) => file.path), ['tables/spareparts.ods']);
  assert.equal(odsHit.files[0]?.matches[0]?.sheet, 'Notes');
  assert.equal(odsHit.files[0]?.matches[0]?.line, 4);
  assert.deepEqual((await grepFolder('Secret', root, plain)).files, []);

  // Retrieval `data` category covers tables + spreadsheets, emits `sheet` + `sheetRow`
  // for worksheet coordinates, and aligns `startLine` with `read_file` offset.
  const retrieval = createRetrieval();
  const dataSearch = await retrieval.search({
    folderRoot: root,
    query: 'Second sheet',
    types: ['data'],
  });
  const hits = dataSearch.hits;
  assert.equal(hits.length, 1);
  assert.equal(hits[0]?.path, 'tables/model.xlsx');
  assert.equal(hits[0]?.sheet, 'Notes');
  assert.equal(hits[0]?.sheetRow, 4);
  assert.equal(hits[0]?.heading, 'Notes');
  assert.ok((hits[0]?.startLine ?? 0) > 4, 'startLine should point to the derived Markdown line, not the raw sheet row');
  const { readProjectFile } = await import('../project-file-reader.ts');
  const { clearCurrentFolder, openProjectFolder } = await import('../folder.ts');
  await openProjectFolder(root);
  t.after(() => clearCurrentFolder());
  const windowRead = await readProjectFile(path.join(root, 'tables', 'model.xlsx'), {
    offset: hits[0]!.startLine,
    limit: 1,
  });
  assert.match(windowRead.content, /\|\s*4\s*\|\s*Second sheet\s*\|/);

  // Same alignment holds for ODS workbooks across multiple sheets.
  const odsSearch = await retrieval.search({
    folderRoot: root,
    query: 'Rotterdam',
    types: ['data'],
  });
  assert.equal(odsSearch.hits.length, 1);
  assert.equal(odsSearch.hits[0]?.sheet, 'Notes');
  assert.equal(odsSearch.hits[0]?.sheetRow, 4);
  const odsSlice = await readProjectFile(path.join(root, 'tables', 'spareparts.ods'), {
    offset: odsSearch.hits[0]!.startLine,
    limit: 1,
  });
  assert.match(odsSlice.content, /\|\s*4\s*\|\s*Rotterdam dock\s*\|/);

  // Agent directory listing exposes CSV, TSV, XLSX, and ODS while keeping lock files out.
  await runWithFolderRoot(root, async () => {
    const top = await listImmediateDirectoryAsync();
    assert.deepEqual(top.map((entry) => entry.name), ['tables']);
    const listed = await listImmediateDirectoryAsync('tables');
    assert.deepEqual(
      listed.map((entry) => entry.name),
      ['clients.csv', 'model.xlsx', 'rates.tsv', 'spareparts.ods'],
    );
  });
});

test('P2-09: aborting during directory traversal stops further readdir calls and never swallows empty candidate aborts', async (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 8; i += 1) {
    files[`dir-${i}/note.md`] = 'needle';
  }
  const root = project(t, files);

  // Abort as soon as the first readdir returns: none of the 8 child directories may be read.
  const controller = new AbortController();
  const readdir = fs.promises.readdir;
  let readdirCalls = 0;
  t.mock.method(fs.promises, 'readdir', async (directory: fs.PathLike, ...rest: unknown[]) => {
    readdirCalls += 1;
    const entries = await (readdir as (...args: unknown[]) => Promise<unknown>)(directory, ...rest);
    if (readdirCalls === 1) controller.abort();
    return entries;
  });

  await assert.rejects(
    grepFolder('needle', root, { ...plain, signal: controller.signal }),
    { name: 'AbortError' },
  );
  assert.equal(readdirCalls, 1, 'no child directory reads occur after aborting on first readdir');

  // When candidate filtering yields an empty list, an abort during traversal/filtering is still thrown.
  const emptyController = new AbortController();
  let emptyReads = 0;
  t.mock.method(fs.promises, 'readdir', async (directory: fs.PathLike, ...rest: unknown[]) => {
    emptyReads += 1;
    const entries = await (readdir as (...args: unknown[]) => Promise<unknown>)(directory, ...rest);
    if (emptyReads === 1) emptyController.abort();
    return entries;
  });
  await assert.rejects(
    grepFolder('needle', root, { ...plain, extensions: ['.pdf'], signal: emptyController.signal }),
    { name: 'AbortError' },
  );
  assert.equal(emptyReads, 1);
});

test('P2-09: MCP HTTP adapter forwards AbortSignal on search and keywordSearch', async (t) => {
  const { createHttpProjectOperations } = await import('../../mcp/project-operations-http.ts');
  const receivedSignals: Array<AbortSignal | null | undefined> = [];
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    receivedSignals.push(init?.signal);
    return new Response(JSON.stringify({ folder: '/tmp', hits: [], files: [], totalMatches: 0, truncated: false }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  const ops = createHttpProjectOperations('http://127.0.0.1:9999');
  const searchController = new AbortController();
  const keywordController = new AbortController();
  await ops.search({ query: 'needle', topK: 5 }, searchController.signal);
  await ops.keywordSearch({ query: 'needle' }, keywordController.signal);
  assert.equal(receivedSignals[0], searchController.signal);
  assert.equal(receivedSignals[1], keywordController.signal);
});

test('P2-10: blank-prefix truncation in CSV and prepared Markdown reports incomplete results and honors budgets', async (t) => {
  const { createRetrieval } = await import('./index.ts');
  const { preparedTextCandidatePath } = await import('../conversion-dispatch.ts');
  const { deleteDerivedForSource } = await import('../derived-store.ts');
  const maxFile = GREP_BUDGET.maxFileBytes;

  const blankPrefix = ' '.repeat(maxFile);
  const root = project(t, {
    'blank-prefix.csv': `${blankPrefix}needle\n`,
    'empty.csv': '',
    'small-blank.csv': '   \n\t  \n',
    // Multi-byte UTF-8 character (`😀` = 4 bytes) straddling the maxFileBytes boundary.
    'utf8-boundary.csv': `${'a'.repeat(maxFile - 2)}😀needle\n`,
  });

  // Blank-prefix CSV > 5 MiB: zero matches AND truncated = true.
  const blankCsv = await grepFolder('needle', root, { ...plain, pathPrefix: undefined, extensions: ['.csv'] });
  const onlyBlankRoot = project(t, { 'blank-prefix.csv': `${blankPrefix}needle\n` });
  const onlyBlank = await grepFolder('needle', onlyBlankRoot, plain);
  assert.equal(onlyBlank.totalMatches, 0);
  assert.equal(onlyBlank.truncated, true, 'truncated blank-prefix CSV must not report complete zero matches');

  const retrieval = createRetrieval();
  const retrievalRes = await retrieval.search({ query: 'needle', folderRoot: onlyBlankRoot });
  assert.equal(retrievalRes.truncated, true);

  // Normal empty and small whitespace-only CSV remain complete (truncated = false).
  const cleanEmptyRoot = project(t, { 'empty.csv': '', 'small-blank.csv': '   \n\t \n' });
  const cleanEmpty = await grepFolder('needle', cleanEmptyRoot, plain);
  assert.equal(cleanEmpty.totalMatches, 0);
  assert.equal(cleanEmpty.truncated, false);

  // Multi-byte UTF-8 boundary split still decodes cleanly and marks truncated.
  assert.equal(blankCsv.truncated, true);
  const boundaryRoot = project(t, { 'utf8-boundary.csv': `${'a'.repeat(maxFile - 2)}😀needle\n` });
  const boundary = await grepFolder('needle', boundaryRoot, plain);
  assert.equal(boundary.totalMatches, 0);
  assert.equal(boundary.truncated, true);

  // Total byte budget exhaustion across blank-prefix CSVs stops and marks truncated.
  const budgetFiles: Record<string, string> = {};
  const countToExhaust = Math.ceil(GREP_BUDGET.maxBytes / maxFile);
  for (let i = 0; i < countToExhaust; i += 1) {
    budgetFiles[`${String(i).padStart(2, '0')}.csv`] = `${blankPrefix}x`;
  }
  budgetFiles['zz-hit.md'] = 'needle';
  const budgetRoot = project(t, budgetFiles);
  const budgeted = await grepFolder('needle', budgetRoot, plain);
  assert.equal(budgeted.files.length, 0, 'budget consumed by blank-prefix CSVs prevents reading zz-hit.md');
  assert.equal(budgeted.truncated, true);

  // Prepared Markdown (PDF derived note) with > 5 MiB blank prefix also reports truncated = true.
  const pdfRoot = project(t, { 'paper.pdf': '%PDF-1.4\n' });
  const pdfAbs = path.join(pdfRoot, 'paper.pdf');
  fs.utimesSync(pdfAbs, 100, 100);
  const notePath = preparedTextCandidatePath(pdfAbs)!;
  fs.mkdirSync(path.dirname(notePath), { recursive: true });
  fs.writeFileSync(notePath, `${blankPrefix}needle\n<!-- stashbase-pdf-conversion: complete -->`, 'utf8');
  fs.utimesSync(notePath, 200, 200);
  t.after(() => deleteDerivedForSource(pdfAbs));

  const pdfRes = await grepFolder('needle', pdfRoot, plain);
  assert.equal(pdfRes.totalMatches, 0);
  assert.equal(pdfRes.truncated, true, 'prepared Markdown blank-prefix truncation must report truncated');
});

test('keyword search skips untranscribed audio silently and attaches timestampMs to transcribed hits', async (t) => {
  const root = project(t, {
    'notes.md': 'quarterly needle',
    'pending.wav': 'RIFFpending',
    'interview.wav': 'RIFFready',
  });
  const pendingWav = path.join(root, 'pending.wav');
  const readyWav = path.join(root, 'interview.wav');
  fs.utimesSync(pendingWav, 100, 100);
  fs.utimesSync(readyWav, 100, 100);

  // Untranscribed WAV must not trigger skippedUnpreparedCount.
  const before = await grepFolder('needle', root, plain);
  assert.equal(before.skippedUnpreparedCount, undefined);
  assert.deepEqual(before.files.map((f) => f.path), ['notes.md']);

  registerDerivedSource(readyWav);
  const derived = derivedNoteFor(readyWav);
  fs.mkdirSync(path.dirname(derived), { recursive: true });
  fs.writeFileSync(
    derived,
    `[00:05] Opening\n[01:02:03] Crucial needle quote\nContinuation needle line\n\n${AUDIO_COMPLETE_MARKER}`,
    'utf8',
  );
  fs.utimesSync(derived, 200, 200);
  t.after(() => deleteDerivedForSource(readyWav));

  const after = await grepFolder('needle', root, plain);
  assert.equal(after.skippedUnpreparedCount, undefined);
  const wavFile = after.files.find((f) => f.path === 'interview.wav');
  assert.ok(wavFile);
  assert.deepEqual(
    wavFile.matches.map((m) => ({ line: m.line, timestampMs: m.timestampMs })),
    [
      { line: 2, timestampMs: 3_723_000 },
      { line: 3, timestampMs: 3_723_000 },
    ],
  );
});

test('Windows-1252 CSV exports search accurately while unsupported CSV encodings stay incomplete', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-grep-cp1252-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const cp1252Csv = Buffer.concat([
    Buffer.from('Client;Amount\r\nCaf', 'ascii'),
    Buffer.from([0xe9]),
    Buffer.from(';', 'ascii'),
    Buffer.from([0x80]),
    Buffer.from(' 120,45\r\n', 'ascii'),
  ]);
  fs.writeFileSync(path.join(root, 'export.csv'), cp1252Csv);
  fs.writeFileSync(path.join(root, 'utf16.csv'), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Name,Value\r\nCafé,1\r\n', 'utf16le')]));

  const hit = await grepFolder('Café', root, { ...plain, pathPrefix: undefined, extensions: ['.csv'] });
  assert.deepEqual(hit.files.map((file) => file.path), ['export.csv']);
  assert.equal(hit.files[0]?.matches[0]?.line, 2);
  assert.match(hit.files[0]?.matches[0]?.text ?? '', /Café;€ 120,45/);
  assert.equal(hit.truncated, true, 'unsupported utf16.csv leaves search visibly incomplete');
  assert.equal(hit.diagnostics?.skippedOther.decode_error, 1);

  const euroHit = await grepFolder('€ 120,45', root, { ...plain, pathPrefix: undefined, extensions: ['.csv'] });
  assert.deepEqual(euroHit.files.map((file) => file.path), ['export.csv']);
});

test('grepFolder stops early with truncatedBy=timeout when maxElapsedMs is exceeded', async (t) => {
  const files: Record<string, string> = {};
  for (let i = 0; i < 10; i += 1) files[`note-${i}.md`] = 'needle';
  const root = project(t, files);

  const result = await grepFolder('needle', root, { ...plain, maxElapsedMs: 0 });
  assert.equal(result.truncated, true);
  assert.equal(result.diagnostics?.truncatedBy, 'timeout');
  assert.equal(result.diagnostics?.scannedFiles, 0);
});

test('grepFolder caps uncached spreadsheet parses per search without starving text files or cached workbooks', async (t) => {
  const { spreadsheetFixture } = await import('../__tests__/spreadsheet-fixtures.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-grep-sheet-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const xlsx = spreadsheetFixture();
  fs.writeFileSync(path.join(root, 'a-sheet-1.xlsx'), xlsx);
  fs.writeFileSync(path.join(root, 'a-sheet-2.xlsx'), xlsx);
  fs.writeFileSync(path.join(root, 'a-sheet-3.xlsx'), xlsx);
  fs.writeFileSync(path.join(root, 'z-notes.md'), 'Second sheet summary\n');

  const first = await grepFolder('Second sheet', root, { ...plain, maxUncachedSpreadsheets: 1 });
  assert.equal(first.truncated, true);
  assert.equal(first.diagnostics?.truncatedBy, 'max_bytes');
  // First uncached workbook AND trailing markdown file are both found; the other two uncached workbooks are skipped.
  assert.deepEqual(first.files.map((file) => file.path), ['a-sheet-1.xlsx', 'z-notes.md']);

  // On a second search, a-sheet-1.xlsx is now a cache hit (does not consume the uncached budget),
  // so a-sheet-2.xlsx is parsed too.
  const second = await grepFolder('Second sheet', root, { ...plain, maxUncachedSpreadsheets: 1 });
  assert.equal(second.truncated, true);
  assert.deepEqual(second.files.map((file) => file.path), ['a-sheet-1.xlsx', 'a-sheet-2.xlsx', 'z-notes.md']);
});

test('partial spreadsheet results must satisfy every term even when the first fills the page', async (t) => {
  const { worksheetFixture, worksheetRows } = await import('../__tests__/spreadsheet-fixtures.ts');
  const root = project(t, { 'large.xlsx': worksheetFixture('<sheetData>' + worksheetRows(15000, 2) + '</sheetData>') });
  const result = await grepFolder('1 2 absent', root, { ...plain, maxElapsedMs: 60000 });
  assert.deepEqual(result.files, []);
  const found = await grepFolder('1 2', root, { ...plain, maxElapsedMs: 60000 });
  assert.equal(found.files[0]?.totalMatches, 50);
  assert.equal(found.truncated, true);
});

test('quoted phrases and ordinary terms match across sheets with and without a cached preview', async (t) => {
  const { spreadsheetFixture } = await import('../__tests__/spreadsheet-fixtures.ts');
  const root = project(t, { 'small.xlsx': spreadsheetFixture(), 'note.md': 'Second sheet\nStashBase' });
  for (let attempt = 0; attempt < 2; attempt++) {
    const found = await grepFolder('"Second sheet" StashBase', root, plain);
    assert.deepEqual(found.files.map(file => file.path).sort(), ['note.md', 'small.xlsx']);
    assert.deepEqual((await grepFolder('"Second StashBase" sheet', root, plain)).files, []);
  }
});

test('case-distinct terms remain separate in strict and smart case', async (t) => {
  const root = project(t, { 'one.md': 'foo', 'both.md': 'foo\nFOO', 'upper.md': 'FOO' });
  for (const caseStrict of [true, false]) {
    for (const query of ['foo FOO', '"foo" "FOO"']) {
      const found = await grepFolder(query, root, { ...plain, caseStrict });
      assert.deepEqual(found.files.map(file => file.path).sort(), caseStrict ? ['both.md'] : ['both.md', 'upper.md']);
    }
  }
});

test('a full page of AND matches is truncated only when another range remains', async (t) => {
  for (const count of [49, 50, 51]) {
    const root = project(t, { 'dense.md': 'alpha\n'.repeat(count - 2) + 'beta\nbeta\n' });
    const found = await grepFolder('alpha beta', root, plain);
    assert.equal(found.files[0]?.totalMatches, Math.min(count, 50));
    assert.equal(found.truncated, count > 50);
    if (count > 50) assert.equal(found.diagnostics?.truncatedBy, 'max_matches');
  }
});

test('keyword search scans generic UTF-8 text files (like KiCad schematics) while rejecting binaries', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-grep-generic-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'Buckconverter', 'v2'), { recursive: true });
  // Place a multi-byte UTF-8 character ("µ") directly across the 8 KiB sniff boundary.
  const paddedPrefix = 'a'.repeat(8191) + '10µF\n';
  fs.writeFileSync(
    path.join(root, 'Buckconverter', 'v2', 'Buckconvertv2.kicad_sch'),
    `(kicad_sch (version 20231120)\n  (property "Value" "LM2596_BUCK_TARGET")\n${paddedPrefix}  (property "Footprint" "TO-263-5")\n)\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(root, 'Makefile'), 'build:\n\techo LM2596_BUCK_TARGET\n', 'utf8');
  fs.writeFileSync(path.join(root, 'Buckconverter', 'v2', 'firmware.elf'), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02]));
  fs.writeFileSync(path.join(root, 'Buckconverter', 'v2', 'corrupt.raw'), Buffer.from([0xff, 0xfe, 0x80, 0x81]));
  fs.writeFileSync(path.join(root, 'Buckconverter', 'v2', 'board.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

  // Directory-scoped search finds UTF-8 generic text and skips unknown + known binaries cleanly.
  const dirResult = await grepFolder('LM2596_BUCK_TARGET', root, {
    ...plain,
    pathPrefix: path.join(root, 'Buckconverter', 'v2'),
    includeFileMatches: true,
  });
  assert.deepEqual(dirResult.files.map((file) => file.path), ['Buckconverter/v2/Buckconvertv2.kicad_sch']);
  assert.equal(dirResult.files[0]?.matches[0]?.line, 2);
  assert.equal(dirResult.truncated, false);
  // board.png (known image) + firmware.elf (NUL sniff) + corrupt.raw (invalid UTF-8 sniff)
  assert.equal(dirResult.diagnostics?.skippedOther.unsupported_files, 3);

  // Explicit single-file pathPrefix also matches content past the 8 KiB sniff boundary.
  const singleFile = await grepFolder('TO-263-5', root, {
    ...plain,
    pathPrefix: path.join(root, 'Buckconverter', 'v2', 'Buckconvertv2.kicad_sch'),
    includeFileMatches: true,
  });
  assert.deepEqual(singleFile.files.map((file) => file.path), ['Buckconverter/v2/Buckconvertv2.kicad_sch']);
  assert.equal(singleFile.files[0]?.matches[0]?.line, 4);
  assert.equal(singleFile.truncated, false);

  // Extensionless text files like Makefile are searched too.
  const wholeFolder = await grepFolder('LM2596_BUCK_TARGET', root, plain);
  assert.deepEqual(
    wholeFolder.files.map((file) => file.path),
    ['Buckconverter/v2/Buckconvertv2.kicad_sch', 'Makefile'],
  );

  // Explicit category extension filters keep generic files out.
  const notesOnly = await grepFolder('LM2596_BUCK_TARGET', root, {
    ...plain,
    extensions: ['.md', '.txt'],
  });
  assert.deepEqual(notesOnly.files, []);
});

test('phase-2 generic text caps never starve registered documents in phase 1', async (t) => {
  const root = project(t, {
    'a-1.kicad_sch': 'shared_signal\n',
    'a-2.kicad_sch': 'shared_signal\n',
    'a-3.kicad_sch': 'shared_signal\n',
    'z-notes.md': 'shared_signal\n',
  });

  const capped = await grepFolder('shared_signal', root, {
    ...plain,
    genericMaxDocuments: 1,
  });
  assert.equal(capped.truncated, true);
  assert.equal(capped.diagnostics?.truncatedBy, 'max_documents');
  // z-notes.md is scanned in Phase 1 ahead of a-*.kicad_sch, so capping Phase 2
  // to 1 file still guarantees z-notes.md + the first generic file match.
  assert.deepEqual(capped.files.map((file) => file.path), ['a-1.kicad_sch', 'z-notes.md']);
});
