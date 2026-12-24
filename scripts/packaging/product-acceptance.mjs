// Only drive packaged HTTP and stdio endpoints. Never import a host reader,
// search implementation or parser to compute the expected answers.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { SPEECH_MODEL } from '../../server/speech/model-manifest.ts';
import { speechFixturePcm, speechModelFile } from '../profiling/speech-fixture.mjs';

const samples = path.resolve(import.meta.dirname, '../fixtures/manual-test/template');
const receipt = 'MS-2609-B';
const hidden = 'VOID-ALDER-77';
const xlsx = 'sources/data.xlsx';
const csv = 'sources/fees-nl.csv';
const ods = 'sources/travel.ods';
const docx = 'sources/interview.docx';
const normalize = name => name.replaceAll('\\', '/');

export function copySources(folder, client) {
  fs.cpSync(path.join(samples, client, 'sources'), path.join(folder, 'sources'), { recursive: true });
}

export async function installSpeechFixture(root, home, args) {
  const file = await speechModelFile(root, [...args, '--download']);
  const models = path.join(home, '.stashbase', 'speech', 'models');
  fs.mkdirSync(models, { recursive: true });
  // The packaged host verifies the model against its own pinned SHA-256.
  fs.copyFileSync(file, path.join(models, SPEECH_MODEL.sha256 + '.gguf'), fs.constants.COPYFILE_FICLONE);
}

async function dictate(api, folder) {
  const model = await api('GET', '/api/speech/model', undefined, 60_000);
  assert.equal(model.phase, 'ready', JSON.stringify(model));
  const audio = speechFixturePcm(fs.readFileSync(path.resolve(samples, '../../speech/jfk.wav')));
  const id = randomUUID();
  const endpoint = '/api/speech/jobs/' + id;
  await api('POST', '/api/speech/jobs?folder=' + encodeURIComponent(folder), { id, conversation: 'acceptance' });
  let sequence = 0;
  try {
    for (let i = 0; i < audio.length; i += 32000) {
      const pcm = audio.subarray(i, i + 32000).toString('base64');
      const job = await api('POST', endpoint + '/audio', { sequence, pcm }, 120_000);
      assert.equal(job.nextSequence, ++sequence, JSON.stringify(job));
    }
    let job = await api('POST', endpoint + '/finish', { sequence }, 120_000);
    const deadline = Date.now() + 120_000;
    while (job.phase === 'processing' && Date.now() < deadline) {
      await sleep(200);
      job = await api('GET', endpoint);
    }
    assert.equal(job.phase, 'ready', JSON.stringify(job));
    assert.match(job.text, /country can do for you/iu);
  } finally {
    await api('DELETE', endpoint);
  }
}

export async function acceptProject({ api, rawApi, mcp, folder, checkAsset, fetchAsset }) {
  const failures = [];
  async function check(label, run) {
    try {
      await run();
      console.log('[acceptance] PASS ' + label);
    } catch (error) {
      failures.push(label);
      console.error('[acceptance] FAIL ' + label + ': ' + error.message.slice(0, 1100));
    }
  }
  async function tool(name, args) {
    const result = await mcp.callTool({ name, arguments: args }, undefined, { timeout: 30_000 });
    const text = result.content.find(part => part.type === 'text')?.text ?? '';
    assert.ok(!result.isError, name + ' failed: ' + text.slice(0, 500));
    return JSON.parse(text);
  }
  const search = (query, project = folder) =>
    api('POST', '/api/project/keyword-search', { folder: project, query }, 30_000);
  const agentSearch = (query, project = folder) =>
    tool('search_project', { query, folder: project, mode: 'keyword' });
  async function follow(query, file, coordinates, project = folder) {
    const result = await search(query, project);
    const matches = result.files.find(f => normalize(f.path) === file)?.matches;
    assert.ok(matches?.length, 'Search missed ' + file + ' for ' + query);
    const agent = await agentSearch(query, project);
    const hit = agent.hits.find(h => normalize(h.path) === file);
    assert.ok(hit, 'search_project missed ' + file);
    assert.equal(path.normalize(hit.fileName), path.join(project, file));
    if (coordinates.sheet) assert.equal(hit.sheet, coordinates.sheet);
    if (coordinates.page) assert.equal(hit.pdfPage, coordinates.page);
    if (coordinates.slide) assert.equal(hit.slide, coordinates.slide);
    if (coordinates.line) assert.equal(hit.sheetRow ?? hit.startLine, coordinates.line);
    assert.ok(matches.some(match =>
      (!coordinates.line || match.line === coordinates.line)
      && (!coordinates.sheet || match.sheet === coordinates.sheet)
      && (!coordinates.page || match.pdfPage === coordinates.page)
      && (!coordinates.slide || match.slide === coordinates.slide)), 'Wrong Search destination in ' + file);
    assert.ok(Number.isInteger(hit.startLine) && hit.startLine > 0, 'Missing read offset in ' + file);
    const read = await tool('read_file', { path: hit.fileName, offset: hit.startLine, limit: 2 });
    assert.ok(read.content.split(/\r?\n/u)[0].includes(query), 'Wrong read_file offset in ' + file + ': ' + read.content.slice(0, 240));
    return read.content;
  }

  await check('Dutch CSV export', async () => {
    const table = await api('GET', '/api/file-table/' + csv + '?start=0&count=10');
    assert.equal(table.delimiter, ';');
    assert.equal(table.rows[0][0], 'datum');
    assert.equal(table.columnCount, 4);
    assert.deepEqual(table.rows[1], ['30-09-2026', 'MS-2609-A', 'Maple Studio; september', '1.200,00']);
    assert.match(await follow(receipt, csv, { line: 3 }), /200,00/u);
    const source = fs.readFileSync(path.join(folder, csv), 'utf8');
    assert.ok(source.startsWith('\uFEFFdatum;'));
    assert.equal(source.split('\r\n').length, 4);
  });
  await check('Excel fees and hidden worksheet', async () => {
    const rows = await follow(receipt, xlsx, { sheet: 'Fees', line: 3 });
    assert.match(rows, /\| 4 \| Subtotal before VAT \|\s*\|\s*\| €1,400\.00 \|/u);
    const preview = await api('GET', '/api/file-preview/' + xlsx);
    assert.equal(preview.kind, 'spreadsheet', preview.message);
    assert.deepEqual(preview.workbook.sheets.map(s => s.name), ['Metrics', 'Roadmap', 'Fees']);
    assert.equal(preview.workbook.sheets[2].rows[3][3], '€1,400.00');
    assert.ok(!JSON.stringify(preview).includes(hidden));
    assert.equal((await search(hidden)).files.length, 0);
    assert.equal((await agentSearch(hidden)).hits.length, 0);
    const full = await tool('read_file', { path: path.join(folder, xlsx) });
    assert.ok(full.content.includes(receipt) && !full.content.includes(hidden));
  });
  await check('Late worksheet cells in XLSX and ODS', async () => {
    const hours = 'sources/annual-hours.xlsx';
    for (const [file, sheet, query, line, column, range] of [
      [hours, 'Time log', 'NL-SEP-FINAL', 1001, 2, 'B1001'],
      [hours, 'Time log', 'OK-SEP-742', 1001, 65, 'BM1001'],
      [hours, '2026-09', 'CLOSE-0926', 2, 4, 'D2'],
      [ods, 'Archive', 'Utrecht to Leiden', 1001, 2, 'B1001'],
      [ods, 'Archive', 'LEI-8842', 1001, 65, 'BM1001'],
    ]) {
      const result = (await search(query)).files.find(f => normalize(f.path) === file);
      assert.ok(result?.matches.some(m => m.sheet === sheet && m.line === line && m.column === column), query);
      const hit = (await agentSearch(query)).hits.find(h => normalize(h.path) === file);
      assert.deepEqual([hit?.sheet, hit?.sheetRow, hit?.range], [sheet, line, range]);
      const read = await tool('read_file', { path: hit.fileName, sheet: hit.sheet, range: hit.range });
      assert.ok(read.partial && read.content.includes(query), query);
    }
    const payment = await tool('read_file', { path: path.join(folder, hours), sheet: 'Time log', range: 'B1001:G1001' });
    assert.match(payment.content, /NL-SEP-FINAL.*€280\.00/u);
    assert.equal((await search('VOID-SEP-729')).files.length, 0);
    assert.equal((await agentSearch('VOID-SEP-729')).hits.length, 0);
  });
  await check('ODS rail reimbursement', async () => {
    const preview = await api('GET', '/api/file-preview/' + ods);
    assert.equal(preview.kind, 'spreadsheet', preview.message);
    assert.equal(preview.workbook.sheets[0].rows[1][1], 'Utrecht to Amsterdam');
    assert.match(await follow('NS-UT-2609', ods, { sheet: 'Rail expenses', line: 2 }), /Utrecht to Amsterdam.*€19\.80/u);
  });
  await check('local dictation with recorded audio', () => dictate(api, folder));
  for (const [fixtureName, relPath] of [
    ['jfk.wav', 'sources/jfk.wav'],
    ['jfk.m4a', 'sources/jfk.m4a'],
  ]) {
    await check('on-demand local transcription for ' + fixtureName, async () => {
      const dest = path.join(folder, relPath);
      fs.copyFileSync(path.resolve(samples, '../../speech', fixtureName), dest);
      const before = await api('GET', '/api/files/transcript?folder=' + encodeURIComponent(folder) + '&path=' + encodeURIComponent(relPath));
      assert.equal(before.status, 'none', JSON.stringify(before));
      await api('POST', '/api/files/transcribe', { folder, path: relPath });
      const deadline = Date.now() + 180_000;
      let state = before;
      while (Date.now() < deadline) {
        state = await api('GET', '/api/files/transcript?folder=' + encodeURIComponent(folder) + '&path=' + encodeURIComponent(relPath));
        if (state.status === 'ready' || state.status === 'failed' || state.status === 'unsupported') break;
        await sleep(300);
      }
      assert.equal(state.status, 'ready', JSON.stringify(state));
      assert.ok(Array.isArray(state.segments) && state.segments.length > 0, JSON.stringify(state));
      const read = await tool('read_file', { path: dest });
      assert.match(read.content, /country can do for you/iu);
      const agent = await agentSearch('country can do for you');
      const hit = agent.hits.find(h => normalize(h.path) === relPath);
      assert.ok(hit, 'search_project missed transcribed ' + relPath);
      assert.equal(typeof hit.timestampMs, 'number', JSON.stringify(hit));
    });
  }
  await check('Word comments and revisions', async () => {
    await checkAsset(docx);
    await follow('Aurora operations team', docx, {});
    await follow('Board circulation only', docx, {});
    const read = await tool('read_file', { path: path.join(folder, docx) });
    assert.match(read.content, /account-level activity log/u);
    assert.match(read.content, /\b420\b/u);
    assert.match(read.content, /## Headers and footers[\s\S]*Board circulation only/u);
    assert.match(read.content, /## Review notice[\s\S]*pending tracked changes/u);
    assert.doesNotMatch(read.content, /\b402\b/u);
    assert.ok(!(await search('402')).files.some(f => normalize(f.path) === docx));
  });
  for (const [file, query, page] of [
    ['sources/report.pdf', 'pdf-searchable-token', 2],
    ['sources/scanned.pdf', 'ocr-scanned-token', 1],
  ]) {
    await check(file + ' page ' + page, async () => {
      await checkAsset(file);
      await api('POST', '/api/files/prepare', { path: file });
      const deadline = Date.now() + 180_000;
      while (!(await search(query)).files.some(f => normalize(f.path) === file)) {
        if (Date.now() > deadline) throw new Error('No prepared hit for ' + query);
        await sleep(500);
      }
      await follow(query, file, { page });
    });
  }

  await check('HTML cross-tag search and BOM/CRLF', async () => {
    const htmlFile = 'notes.html';
    const src = path.join(samples, 'project-a', htmlFile);
    const dest = path.join(folder, htmlFile);
    fs.copyFileSync(src, dest);
    const raw = fs.readFileSync(dest);
    assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'notes.html fixture must keep UTF-8 BOM');
    assert.ok(raw.toString('utf8').includes('\r\n'), 'notes.html fixture must keep CRLF');
    await follow('beta-html-keyword', htmlFile, {});
    const crossTagUi = await search('quarterly business review');
    assert.ok(crossTagUi.files.some(f => normalize(f.path) === htmlFile), 'UI search missed cross-tag HTML phrase');
    const crossTagAgent = await agentSearch('quarterly business review');
    assert.ok(crossTagAgent.hits.some(h => normalize(h.path) === htmlFile), 'search_project missed cross-tag HTML phrase');
  });

  await check('Cascade rename rewrites Markdown and HTML links', async () => {
    for (const rel of ['draft.md', 'references.md', 'workflows/weekly-review.md', 'archive/draft.md']) {
      const dest = path.join(folder, rel);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.copyFileSync(path.join(samples, 'project-a', rel), dest);
    }
    const archiveBefore = fs.readFileSync(path.join(folder, 'archive/draft.md'));
    await api('PATCH', '/api/files/draft.md', { new_name: 'q3-draft.md', cascade: true });
    assert.ok(fs.existsSync(path.join(folder, 'q3-draft.md')));
    assert.ok(!fs.existsSync(path.join(folder, 'draft.md')));

    const references = fs.readFileSync(path.join(folder, 'references.md'), 'utf8');
    assert.match(references, /\[Working copy for Bram\]\((?:\.\/)?q3-draft\.md\)/u);
    assert.match(references, /\[Copy for my final proofread\]\((?:\.\/)?q3-draft\.md\)/u);
    assert.match(references, /\(\.\/archive\/draft\.md\)/u);

    const workflow = fs.readFileSync(path.join(folder, 'workflows/weekly-review.md'), 'utf8');
    assert.match(workflow, /\(\.\.\/q3-draft\.md\)/u);

    const htmlRaw = fs.readFileSync(path.join(folder, 'notes.html'));
    assert.deepEqual([...htmlRaw.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'Cascade rename dropped UTF-8 BOM in notes.html');
    const htmlText = htmlRaw.toString('utf8');
    assert.ok(htmlText.includes('\r\n'), 'Cascade rename dropped CRLF in notes.html');
    assert.match(htmlText, /href="(?:\.\/)?q3-draft\.md"/u, 'Cascade rename missed HTML link in notes.html');
    assert.deepEqual(fs.readFileSync(path.join(folder, 'archive/draft.md')), archiveBefore, 'archive/draft.md must stay untouched');
  });

  await check('Original image preview without background OCR', async () => {
    const imgFile = 'assets/chart.png';
    const dest = path.join(folder, imgFile);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(samples, 'project-a', imgFile), dest);
    await checkAsset(imgFile);
    if (rawApi) {
      const reprocess = await rawApi('POST', '/api/files/reprocess', { path: imgFile });
      assert.equal(reprocess.statusCode, 415, `Expected 415 for non-convertible image reprocess, got ${reprocess.statusCode}`);
    }
  });

  await check('PowerPoint slides and speaker notes', async () => {
    const file = 'board-opening.pptx';
    fs.copyFileSync(path.join(samples, 'drop-files', file), path.join(folder, file));
    const preview = await api('GET', '/api/file-pptx/' + file);
    assert.equal(preview.kind, 'pptx', preview.message);
    const slide = preview.presentation.slides.find(item => item.number === 2);
    assert.ok(slide);
    assert.match(JSON.stringify(slide.blocks), /retention split by account/u);
    assert.match(slide.notes, /October bridge worksheet/u);
    await follow('retention split by account', file, { slide: 2 });
    await follow('October bridge worksheet', file, { slide: 2 });
  });

  if (fetchAsset) {
    await check('HEIC photo preview and bounded error handling', async () => {
      const file = 'whiteboard-photo.heic';
      const source = path.join(samples, 'drop-files', file);
      const target = path.join(folder, file);
      const original = fs.readFileSync(source);
      fs.copyFileSync(source, target);

      const response = await fetchAsset(file);
      if (process.platform === 'darwin') {
        assert.equal(response.statusCode, 200, `Expected decoded HEIC on macOS, got ${response.statusCode}`);
      } else {
        assert.ok(
          response.statusCode === 200 || response.statusCode === 501,
          `Expected 200 or 501 on ${process.platform}, got ${response.statusCode}`,
        );
      }
      if (response.statusCode === 200) {
        const contentType = String(response.headers['content-type'] ?? '');
        assert.match(contentType, /^image\/(?:jpeg|png)\b/u);
        assert.equal(response.headers['x-content-type-options'], 'nosniff');
        const dims = contentType.startsWith('image/png')
          ? { width: response.body.readUInt32BE(16), height: response.body.readUInt32BE(20) }
          : jpegDimensions(response.body);
        assert.deepEqual(dims, { width: 32, height: 64 }, 'Oriented HEIC must render upright');
      } else {
        const body = JSON.parse(response.body.toString('utf8'));
        assert.equal(body.code, 'HEIC_CODEC_MISSING');
      }
      assert.deepEqual(fs.readFileSync(target), original, 'Original HEIC must remain untouched');

      const corrupt = 'corrupt-photo.heic';
      fs.writeFileSync(path.join(folder, corrupt), 'not a valid heic');
      const bad = await fetchAsset(corrupt);
      assert.equal(bad.statusCode, 422);
      assert.equal(JSON.parse(bad.body.toString('utf8')).code, 'HEIC_CORRUPT');
    });
  }

  await check('legacy export and case-only rename', async () => {
    // The leaf fits. A temporary suffix or a synthesized _files directory would not.
    const original = 'Export-' + 'x'.repeat(244) + '.htm';
    const renamed = original.toLowerCase();
    const bytes = Buffer.from('<meta charset="windows-1252"><p>Utrecht \x96 \x8012, caf\xe9</p>', 'latin1');
    fs.writeFileSync(path.join(folder, original), bytes);
    const read = await tool('read_file', { path: path.join(folder, original) });
    assert.ok(read.readOnly && !read.version);
    assert.match(read.content, /Utrecht – €12, café/u);
    await api('PATCH', '/api/files/' + original, { new_name: renamed, cascade: false });
    assert.deepEqual(fs.readdirSync(folder).filter(f => f.toLowerCase() === renamed), [renamed]);
    assert.deepEqual(fs.readFileSync(path.join(folder, renamed)), bytes);
  });

  // Keep each component short even when the complete Windows path exceeds MAX_PATH.
  const nested = process.platform === 'win32' ? 'September client visits/'.repeat(10) : '';
  const name = '项目 A/' + nested + 'Noor – résumé #1.md';
  const target = path.join(folder, name);
  const draft = '# Board pack\r\n\r\nCheck the September fee.\r\n';
  const saved = draft.replace('Check the September fee.', 'September subtotal confirmed at €1,400.');
  await check('Agent writes, finds and edits Markdown', async () => {
    await tool('write_file', { path: target, content: draft });
    const hit = (await agentSearch('Check the September fee')).hits.find(h => normalize(h.path) === name);
    assert.ok(hit, 'New draft missing from search_project');
    const read = await tool('read_file', { path: hit.fileName });
    assert.equal(read.content, draft);
    assert.ok(read.version);
    await tool('edit_file', { path: hit.fileName, baseVersion: read.version,
      old_text: 'Check the September fee.', new_text: 'September subtotal confirmed at €1,400.' });
    assert.equal(fs.readFileSync(target, 'utf8'), saved);
  });
  await check('SRT and VTT in a second project', async () => {
    const other = path.join(path.dirname(folder), 'Cedar Labs');
    copySources(other, 'project-b');
    await api('POST', '/api/projects/open', { path: other });
    const query = 'Zoë shares her screen';
    for (const [file, line, timestamp] of [
      ['sources/walkthrough-rough.srt', 7, '00:00:08,000'],
      ['sources/walkthrough-final.vtt', 8, '00:00:05.250'],
    ]) {
      await follow(query, file, { line }, other);
      const time = await tool('read_file', { path: path.join(other, file), offset: line - 1, limit: 1 });
      assert.ok(time.content.startsWith(timestamp));
    }
    assert.equal((await agentSearch(receipt, other)).hits.length, 0);
  });
  // Still verify persistence when an unrelated format fails.
  return { folder, name, saved, failures };
}

function jpegDimensions(bytes) {
  for (let offset = 2; offset + 8 < bytes.length; ) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    if (marker === 0xd9 || marker === 0xda) break;
    const segmentLength = bytes.readUInt16BE(offset + 2);
    if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) };
    }
    offset += 2 + segmentLength;
  }
  throw new Error('Decoded HEIC JPEG did not contain SOF dimensions');
}
