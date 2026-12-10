// PDF preparation, keyword search and prepared reads over a fixed library of
// open-licence research papers. Starts the real host headless (no Electron),
// so it also runs on Windows. No provider, account or embedding key.
//
//   pnpm profile:pdf-search --label before --download
//   pnpm profile:pdf-search --diff before,after
//   pnpm profile:pdf-search --label before --without-mfs
//   pnpm profile:pdf-search --label before --variant large
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';
import {
  hostProbeArguments, parseArguments, processTreeMemory, profilingDirectory, readHostProbe, repositoryRoot, sourceRevision,
} from './harness.mjs';
import { isolatedEnvironment } from '../testing/environment.ts';
import { pythonBin } from '../../server/python-host.ts';

const options = parseArguments(process.argv.slice(2), {
  label: '', runs: 2, repeats: 10, download: false, corpus: '', notes: '', port: 8191, keep: false, reuse: false, diff: '',
  'without-mfs': false, variant: 'ordinary',
});
/** Project sizes. `large` measures scan cost over many direct-text files. */
const variantNotes = { ordinary: 300, large: 10_000 };
options.notes = options.notes === '' ? (variantNotes[options.variant] ?? 0) : Number(options.notes);
// Each variant keeps its own results, snapshots and work folder, so
// `profile:compare` never mixes the two sizes. Both share the corpus.
const scenarioDirectory = profilingDirectory(options.variant === 'large' ? 'pdf-search-large' : 'pdf-search');
const manifest = readJson(path.join(import.meta.dirname, 'pdf-papers.json'));
const expected = readJson(path.join(import.meta.dirname, 'pdf-search-expected.json'));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const paperFile = (paper) => `${paper.id}${paper.version}.pdf`;
const findPaper = (file) => manifest.papers.find((paper) => paperFile(paper) === file);

/** A problem the person running the scenario can fix; printed without a stack trace. */
class UsageError extends Error {}

/** Pages of three short papers rendered as images: no text layer, so
 * preparation must use OCR. Born-digital pages, not real historical scans. */
const scannedSources = ['2501.04292v3.pdf', '2112.07367v1.pdf', '2409.17096v2.pdf'];
const scannedPages = 2;
const scannedFile = (source) => `fixtures/scanned-${source}`;
const docxFile = 'fixtures/tide-ledger.docx';
const htmlFile = 'fixtures/wetland-survey.html';

/** Every source that needs preparation, as project-relative paths. */
const convertibles = [
  ...manifest.papers.map((paper) => `papers/${paperFile(paper)}`),
  ...scannedSources.map(scannedFile),
  docxFile,
];

// ---------- corpus ----------

/** arXiv asks automated clients for at most one request every 3 seconds. */
async function downloadPaper(paper, target) {
  const url = `https://arxiv.org/pdf/${paper.id}${paper.version}`;
  for (let attempt = 1; attempt <= 6; attempt++) {
    const response = await fetch(url, { headers: { 'User-Agent': 'stashbase-profiling' } });
    if (response.status === 429 || response.status === 503) {
      const retryAfterMs = (Number(response.headers.get('retry-after')) || 0) * 1000;
      const waitMs = Math.max(retryAfterMs, 5000 * 2 ** (attempt - 1));
      console.log(`  arXiv returned ${response.status}; retrying in ${Math.round(waitMs / 1000)} s`);
      await delay(waitMs);
      continue;
    }
    if (!response.ok) throw new Error(`${url} returned HTTP ${response.status}`);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (sha256(bytes) !== paper.sha256) throw new Error(`${url} does not match the pinned SHA-256`);
    fs.writeFileSync(`${target}.partial`, bytes);
    fs.renameSync(`${target}.partial`, target);
    return;
  }
  throw new UsageError(`${url} kept returning 429/503; run again later to resume.`);
}

async function ensureCorpus(papers = manifest.papers) {
  const directory = options.corpus ? path.resolve(options.corpus) : path.join(profilingDirectory('pdf-search'), 'corpus');
  fs.mkdirSync(directory, { recursive: true });
  const missing = papers.filter((paper) => {
    const file = path.join(directory, paperFile(paper));
    return !fs.existsSync(file) || sha256(fs.readFileSync(file)) !== paper.sha256;
  });
  if (missing.length && !options.download) {
    throw new UsageError(`${missing.length} of ${papers.length} papers are missing or changed in ${directory}. `
      + 'Pass --download to fetch them from arXiv, or --corpus <path> to use an existing copy.');
  }
  for (const [index, paper] of missing.entries()) {
    console.log(`Downloading ${paperFile(paper)} (${index + 1}/${missing.length})`);
    if (index > 0) await delay(3500);
    await downloadPaper(paper, path.join(directory, paperFile(paper)));
  }
  return directory;
}

// ---------- project ----------

/** Deterministic notes, so every run searches the same direct text. */
function writeNotes(project) {
  let seed = 0x5eed;
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
  const words = ['draft', 'chapter', 'method', 'result', 'network', 'sample', 'model', 'review', 'figure',
    'outline', 'argument', 'source', 'summary', 'question', 'evidence', 'section', 'reader', 'theory'];
  const sentence = () => {
    const picked = Array.from({ length: 8 + Math.floor(random() * 8) }, () => words[Math.floor(random() * words.length)]);
    return `${picked.join(' ').replace(/^./, (letter) => letter.toUpperCase())}.`;
  };
  for (let note = 0; note < options.notes; note++) {
    const directory = path.join(project, 'notes', `topic-${String(Math.floor(note / 30)).padStart(2, '0')}`);
    fs.mkdirSync(directory, { recursive: true });
    const lines = Array.from({ length: 6 + Math.floor(random() * 10) }, sentence);
    fs.writeFileSync(path.join(directory, `note-${String(note).padStart(3, '0')}.md`), `# Note ${note}\n\n${lines.join('\n')}\n`);
  }
}

/** Renders the first pages of a paper into an image-only PDF with PyMuPDF,
 * which the extractor runtime installed by `pnpm setup:python` includes. */
function writeScannedPdf(source, target) {
  const script = [
    'import sys, pymupdf',
    'source, target, pages = sys.argv[1], sys.argv[2], int(sys.argv[3])',
    'with pymupdf.open(source) as paper, pymupdf.open() as scan:',
    '    for number in range(pages):',
    '        image = paper[number].get_pixmap(dpi=200, colorspace=pymupdf.csGRAY)',
    '        page = scan.new_page(width=paper[number].rect.width, height=paper[number].rect.height)',
    '        page.insert_image(page.rect, pixmap=image)',
    '    scan.save(target, garbage=4, deflate=True, no_new_id=True)',
  ].join('\n');
  try {
    execFileSync(pythonBin(), ['-I', '-c', script, source, target, String(scannedPages)], { stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    const reason = error.stderr?.toString().trim().split('\n').at(-1) || error.message;
    throw new UsageError(`Could not create the image-only PDF fixtures with Python (${reason}). Run \`pnpm setup:python-extract\`.`);
  }
}

/** A minimal Word document: an uncompressed ZIP of the three required parts. */
function docxBytes(paragraphs) {
  const escape = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const xml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n';
  const parts = {
    '[Content_Types].xml': `${xml}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">`
      + '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
      + '<Default Extension="xml" ContentType="application/xml"/>'
      + '<Override PartName="/word/document.xml" '
      + 'ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': `${xml}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">`
      + '<Relationship Id="rId1" '
      + 'Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" '
      + 'Target="word/document.xml"/></Relationships>',
    'word/document.xml': `${xml}<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>`
      + paragraphs.map((text) => `<w:p><w:r><w:t>${escape(text)}</w:t></w:r></w:p>`).join('')
      + '</w:body></w:document>',
  };
  // A fixed timestamp (2026-01-01 00:00), so the bytes never change.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, text] of Object.entries(parts)) {
    const nameBytes = Buffer.from(name);
    const data = Buffer.from(text);
    const fields = (header) => {
      header.writeUInt16LE(0, 6); // no flags
      header.writeUInt16LE(0, 8); // stored, no compression
      header.writeUInt16LE(dosTime, 10);
      header.writeUInt16LE(dosDate, 12);
      header.writeUInt32LE(zlib.crc32(data), 14);
      header.writeUInt32LE(data.length, 18);
      header.writeUInt32LE(data.length, 22);
      header.writeUInt16LE(nameBytes.length, 26);
    };
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    fields(local);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    fields(central.subarray(2));
    central.writeUInt32LE(offset, 42);
    locals.push(local, nameBytes, data);
    centrals.push(central, nameBytes);
    offset += local.length + nameBytes.length + data.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Object.keys(parts).length, 8);
  end.writeUInt16LE(Object.keys(parts).length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

/** Body text must match; markup, styles and scripts must not. The marker
 * words appear nowhere else in the project. */
function writeFormatFixtures(project) {
  fs.writeFileSync(path.join(project, htmlFile), [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8"><title>Wetland survey</title>',
    '<style>.marshwren-panel { border: 1px solid #335; }</style>',
    '<script>const kestrelcount = 3;</script></head>',
    '<body><nav class="marshwren-panel"><a href="#method">Method</a></nav>',
    '<article><h1>Wetland survey</h1>',
    '<p>The quillwort colonies along the northern bank grew back after the spring flood.</p>',
    '<p id="method">Each plot was counted twice, once at dawn and once at dusk.</p></article></body></html>',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(project, docxFile), docxBytes([
    'Tide ledger',
    'The sandpiper ledger records each tide count taken at the estuary mouth.',
    'Counts below twenty birds are marked for a second visit the following week.',
  ]));
}

function createProject(project, corpus) {
  fs.mkdirSync(path.join(project, 'papers'), { recursive: true });
  fs.mkdirSync(path.join(project, 'fixtures'), { recursive: true });
  for (const paper of manifest.papers) {
    fs.copyFileSync(path.join(corpus, paperFile(paper)), path.join(project, 'papers', paperFile(paper)));
  }
  for (const source of scannedSources) writeScannedPdf(path.join(corpus, source), path.join(project, scannedFile(source)));
  writeFormatFixtures(project);
  writeNotes(project);
  touchTree(project);
}

// One fixed modification time, so restarts see an unchanged project.
const fixedTime = new Date('2026-01-01T00:00:00Z');
function touchTree(directory) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) touchTree(file);
    fs.utimesSync(file, fixedTime, fixedTime);
  }
}

// ---------- host ----------

async function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function startHost(profile, logFile, { withoutMfs = false } = {}) {
  if (!(await portIsFree(options.port))) {
    throw new UsageError(`Port ${options.port} is in use. Stop the other run or pass --port.`);
  }
  const token = crypto.randomBytes(16).toString('hex');
  const env = { ...isolatedEnvironment(profile), STASHBASE_SHUTDOWN_TOKEN: token, STASHBASE_DEV_RUNTIME: '1' };
  delete env.ELECTRON_RUN_AS_NODE;
  // A daemon that exits at once: Node rejects the daemon's arguments.
  if (withoutMfs) env.STASHBASE_DAEMON_BIN = process.execPath;
  else delete env.STASHBASE_DAEMON_BIN;
  const output = fs.openSync(logFile, 'a');
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', 'tsx', ...hostProbeArguments, 'server/index.ts', `--port=${options.port}`], {
    cwd: repositoryRoot, env, stdio: ['ignore', output, output, 'ipc'], windowsHide: true,
    // A process group on POSIX, so a forced stop also ends the Python children.
    detached: process.platform !== 'win32',
  });
  fs.closeSync(output);
  const origin = `http://127.0.0.1:${options.port}`;
  const childExited = () => child.exitCode !== null || child.signalCode !== null;
  const stop = async () => {
    if (childExited()) return;
    const exited = new Promise((resolve) => child.once('exit', resolve));
    // The same graceful shutdown Electron uses, so the daemon closes its store.
    await fetch(`${origin}/api/internal/shutdown`, { method: 'POST', headers: { 'x-stashbase-shutdown-token': token } })
      .catch(() => undefined);
    if (await Promise.race([exited.then(() => true), delay(20_000).then(() => false)])) return;
    try {
      if (process.platform === 'win32') execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already exited.
    }
    if (!childExited()) await exited;
  };
  try {
    for (;;) {
      if (childExited()) {
        throw new UsageError(`The host exited (${child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`}). Log: ${logFile}`);
      }
      if (performance.now() - started > 120_000) throw new UsageError(`The host did not start. Log: ${logFile}`);
      try {
        if ((await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) })).ok) break;
      } catch {
        // Not listening yet.
      }
      await delay(100);
    }
  } catch (error) {
    await stop();
    throw error;
  }
  const startupMs = performance.now() - started;
  return {
    origin, startupMs, stop,
    /** Runs `work` and returns its value with the event-loop delay and
     * utilisation while it ran. */
    async measure(work) {
      await readHostProbe(child);
      const value = await work();
      return { value, loop: (await readHostProbe(child)).loop };
    },
    /** Memory of the host and its child processes, with the host's peak. */
    async memory() {
      return { ...processTreeMemory(child.pid), hostPeakRssMb: (await readHostProbe(child)).memory.peakRssMb };
    },
  };
}

/** Only a guard against a hung host: reopening the large variant reconciles
 * every note and takes minutes with MFS. */
const callTimeoutMs = 10 * 60_000;

async function call(origin, method, route, body) {
  let response;
  try {
    response = await fetch(`${origin}${route}`, {
      method,
      headers: body ? { 'content-type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(callTimeoutMs),
    });
  } catch (error) {
    if (error?.name !== 'TimeoutError') throw error;
    throw new Error(`${method} ${route} did not answer within ${callTimeoutMs / 60_000} minutes`);
  }
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** The status and body of a failed call, without the route and its local paths. */
const httpError = (error) => error.message.replace(/^\S+ \S+ returned /u, '').slice(0, 300);

/** The prepared-text read an agent's read_file performs. */
async function readPrepared(origin, project, relative) {
  return call(origin, 'GET', `/api/project/file?${new URLSearchParams({ path: path.join(project, relative) })}`);
}

const indexStatus = (origin, project) => call(origin, 'GET', `/api/index-status?${new URLSearchParams({ folder: project })}`);
const preparationIdle = (status) => status.pendingConversions.length === 0 && Object.keys(status.conversionProgress).length === 0;

/** Waits until no extraction is queued or running and every convertible
 * source has either prepared text or a recorded failure, then reconciles
 * once so the search index matches the files on disk. `onFirstPaper` runs
 * when the first paper is prepared; the small fixtures are ready sooner. */
async function waitForPreparation(origin, project, onFirstPaper) {
  const prepared = new Set();
  let paperPrepared = false;
  const deadline = performance.now() + 60 * 60_000;
  for (;;) {
    assert.ok(performance.now() < deadline, 'Preparation did not settle within an hour.');
    const status = await indexStatus(origin, project);
    const failed = new Set(status.preparationFailures.map((failure) => failure.path.replaceAll('\\', '/')));
    for (const relative of convertibles) {
      if (prepared.has(relative) || failed.has(relative)) continue;
      const read = await readPrepared(origin, project, relative).catch(() => null);
      if (read?.derived) {
        prepared.add(relative);
        if (!paperPrepared && relative.startsWith('papers/')) {
          paperPrepared = true;
          await onFirstPaper?.();
        }
      }
    }
    if (preparationIdle(status) && prepared.size + failed.size >= convertibles.length) {
      await call(origin, 'POST', `/api/sync?${new URLSearchParams({ folder: project, fresh: 'true' })}`);
      return { prepared: prepared.size, failed: [...failed].sort() };
    }
    await delay(500);
  }
}

// ---------- queries ----------

async function search(origin, project, query) {
  if (query.types) {
    // MCP search_project's route; the Search UI has no type filter.
    const result = await call(origin, 'POST', '/api/project/search', {
      // In keyword mode top_k limits matching lines; ask for the whole match budget.
      query: query.query, folder: project, mode: 'keyword', types: query.types, top_k: 500,
    });
    return {
      files: [...new Set(result.hits.map((hit) => hit.path.replaceAll('\\', '/')))].sort(),
      truncated: result.truncated === true,
    };
  }
  // The Search UI's "By keyword" route.
  const result = await call(origin, 'POST', '/api/project/keyword-search', {
    query: query.query, folder: project, whole_word: query.wholeWord === true, case_strict: query.caseStrict === true,
  });
  return {
    totalMatches: result.totalMatches,
    truncated: result.truncated,
    files: result.files.map((file) => ({
      path: file.path.replaceAll('\\', '/'),
      totalMatches: file.totalMatches,
      matches: file.matches.map(({ line, text, ranges, pdfPage }) => ({ line, pdfPage, ranges, text })),
    })),
  };
}

/** Searches for a marker word until `file` is in the result, or the time-out
 * passes. Returns the time from `startedAt`, or null after the time-out. */
async function waitUntilFound(origin, project, word, file, startedAt) {
  while (performance.now() - startedAt < 30_000) {
    // A failed search has not found it yet.
    const result = await search(origin, project, { query: word }).catch(() => ({ files: [] }));
    if (result.files.some((found) => found.path === file)) return round(performance.now() - startedAt);
    await delay(100);
  }
  return null;
}

/** How long new text takes to reach keyword search, without a manual sync:
 * an edit saved through the app's editor route, and a note written straight
 * to disk, as another editor or an agent's shell would. Restores the project
 * afterwards. */
async function measureFreshness(origin, project) {
  const edited = 'notes/topic-00/note-000.md';
  const external = 'notes/topic-00/external-note.md';
  const original = fs.readFileSync(path.join(project, edited), 'utf8');
  const save = (content) => call(origin, 'PUT', `/api/files/${edited}?${new URLSearchParams({ folder: project })}`, {
    content, overwrite: true,
  });
  try {
    let startedAt = performance.now();
    await save(`${original}Freshness marker quillfeather.\n`);
    const appSaveMs = await waitUntilFound(origin, project, 'quillfeather', edited, startedAt);

    startedAt = performance.now();
    fs.writeFileSync(path.join(project, external), '# External note\n\nFreshness marker ravenquartz.\n');
    const externalWriteMs = await waitUntilFound(origin, project, 'ravenquartz', external, startedAt);
    return { appSaveMs, externalWriteMs };
  } finally {
    // Also after a failure, so a kept project stays reusable.
    fs.writeFileSync(path.join(project, edited), original);
    fs.rmSync(path.join(project, external), { force: true });
    fs.utimesSync(path.join(project, edited), fixedTime, fixedTime);
    // Not fatal here: every run reconciles again after opening the project.
    await call(origin, 'POST', `/api/sync?${new URLSearchParams({ folder: project, fresh: 'true' })}`).catch(() => undefined);
  }
}

/** The query set once, while extraction is still running. A failed search
 * is recorded with its error, so preparation still completes and is measured. */
async function searchDuringPreparation(origin, project) {
  const preparedBefore = (await Promise.all(convertibles.map((relative) => readPrepared(origin, project, relative)
    .then((read) => read.derived === true, () => false)))).filter(Boolean).length;
  const queries = {};
  let errors = 0;
  for (const query of expected.queries) {
    const started = performance.now();
    try {
      const result = await search(origin, project, query);
      const files = result.files.map((file) => (typeof file === 'string' ? file : file.path));
      queries[query.name] = { timeMs: round(performance.now() - started), files: files.length };
    } catch (error) {
      errors++;
      queries[query.name] = { timeMs: round(performance.now() - started), error: httpError(error) };
    }
  }
  const stillPreparing = !preparationIdle(await indexStatus(origin, project));
  return { preparedBefore, stillPreparing, errors, search: queries };
}

const quantile = (values, q) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
};
const round = (value) => Math.round(value * 10) / 10;

function checkKnownAnswers(results) {
  const failures = [];
  for (const query of expected.queries) {
    const result = results[query.name];
    const want = query.expect ?? {};
    const fail = (message) => failures.push(`${query.name} (${JSON.stringify(query.query)}): ${message}`);
    if (result.error) {
      fail(result.error);
      continue;
    }
    const files = result.files.map((file) => (typeof file === 'string' ? file : file.path));
    if (want.truncated !== undefined && result.truncated !== want.truncated) fail(`truncated is ${result.truncated}`);
    if (want.files && JSON.stringify(files) !== JSON.stringify(want.files)) fail(`files are ${JSON.stringify(files)}`);
    if (want.minFiles !== undefined && files.length < want.minFiles) fail(`only ${files.length} files`);
    if (want.onlyExtension && files.some((file) => !file.endsWith(want.onlyExtension))) fail(`a file is not ${want.onlyExtension}`);
    if (want.pdfPages) {
      const pages = [...new Set(result.files.flatMap((file) => file.matches.map((match) => match.pdfPage)))].sort((a, b) => a - b);
      if (JSON.stringify(pages) !== JSON.stringify(want.pdfPages)) fail(`PDF pages are ${JSON.stringify(pages)}`);
    }
    if (want.wholeWord) {
      // Every highlighted range must be the word itself, not part of a longer word.
      const word = /[\p{L}\p{N}_]/u;
      for (const match of result.files.flatMap((file) => file.matches)) {
        for (const [start, end] of match.ranges) {
          if (word.test(match.text[start - 1] ?? '') || word.test(match.text[end] ?? '')) {
            fail(`partial-word match in ${JSON.stringify(match.text.slice(Math.max(0, start - 10), end + 10))}`);
          }
        }
      }
    }
    if (want.highlight) {
      for (const match of result.files.flatMap((file) => file.matches)) {
        for (const [start, end] of match.ranges) {
          if (match.text.slice(start, end) !== want.highlight) fail(`highlight is ${JSON.stringify(match.text.slice(start, end))}`);
        }
      }
    }
  }
  return failures;
}

// ---------- scenario ----------

/** What timings depend on. Compare timings only between runs whose
 * environment matches; on battery or with other work running they vary. */
function environmentSummary() {
  const output = (command, args) => {
    try {
      return execFileSync(command, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }).trim();
    } catch {
      return '';
    }
  };
  let onAcPower = null;
  let defenderRealTime = null;
  if (process.platform === 'win32') {
    // BatteryStatus 2 means on AC power; a desktop has no battery.
    const state = output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', [
      '$battery = @(Get-CimInstance Win32_Battery)',
      '$ac = $battery.Count -eq 0 -or @($battery | Where-Object BatteryStatus -eq 2).Count -gt 0',
      'try { $defender = (Get-MpComputerStatus -ErrorAction Stop).RealTimeProtectionEnabled } catch { $defender = $null }',
      '@{ ac = $ac; defender = $defender } | ConvertTo-Json -Compress',
    ].join('; ')]);
    try {
      ({ ac: onAcPower, defender: defenderRealTime } = JSON.parse(state));
    } catch {
      // Not available on this machine.
    }
  } else if (process.platform === 'darwin') {
    const battery = output('pmset', ['-g', 'batt']);
    if (battery) onAcPower = battery.includes("'AC Power'");
  }
  return {
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model.trim(),
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1e9),
    node: process.version,
    python: output(pythonBin(), ['--version']).replace(/^Python /u, '') || null,
    onAcPower,
    defenderRealTime,
  };
}

function record(fields) {
  const result = {
    scenario: 'pdf-search', label: options.label, variant: options.variant, revision: sourceRevision(),
    at: new Date().toISOString(), ...fields,
  };
  fs.appendFileSync(path.join(scenarioDirectory, 'results.jsonl'), `${JSON.stringify(result)}\n`);
  console.log(JSON.stringify(result));
}

async function run() {
  const work = path.join(scenarioDirectory, 'work');
  const profile = path.join(work, 'profile');
  // Not hidden and not under the OS temp directory: hidden projects index no files.
  const project = path.join(work, 'Papers');
  const logFile = path.join(work, 'host.log');
  // Written only when preparation settles, so an interrupted run is never reused.
  const preparedMarker = path.join(work, 'prepared.json');
  // --reuse skips preparation and searches the project an earlier --keep run
  // prepared, if that run built the same sources and note count.
  const reusable = () => {
    try {
      const marker = readJson(preparedMarker);
      return JSON.stringify(marker.sources) === JSON.stringify(convertibles) && marker.notes === options.notes;
    } catch {
      return false; // No marker, or an unreadable one.
    }
  };
  const reuse = options.reuse && reusable();
  if (options.reuse && !reuse) console.log('No finished preparation of this project to reuse; preparing from scratch.');
  if (!reuse) {
    const corpus = await ensureCorpus();
    fs.rmSync(work, { recursive: true, force: true });
    for (const directory of ['home', 'data', 'config']) fs.mkdirSync(path.join(profile, directory), { recursive: true });
    createProject(project, corpus);
  }
  const environment = environmentSummary();
  let failed = false;
  let host;

  try {
    // Preparation: once per invocation, through the real scheduler and extractor.
    if (!reuse) {
      host = await startHost(profile, logFile);
      try {
        const startupMemory = await host.memory();
        let openedAt;
        let firstPreparedMs = null;
        let duringPreparation = null;
        const { value: outcome, loop } = await host.measure(async () => {
          openedAt = performance.now();
          await call(host.origin, 'POST', '/api/projects/open', { path: project });
          return waitForPreparation(host.origin, project, async () => {
            firstPreparedMs = performance.now() - openedAt;
            // Search must answer from the ready sources without waiting for the rest.
            duringPreparation = await searchDuringPreparation(host.origin, project);
          });
        });
        const allPreparedMs = performance.now() - openedAt;
        const preparedMemory = await host.memory();
        if (outcome.failed.length === 0) {
          fs.writeFileSync(preparedMarker, `${JSON.stringify({ revision: sourceRevision(), sources: convertibles, notes: options.notes, ...outcome })}\n`);
        }
        const empty = [];
        for (const relative of convertibles.filter((file) => file.endsWith('.pdf'))) {
          const read = await readPrepared(host.origin, project, relative).catch(() => null);
          const text = read?.content?.replace(/<!--[^]*?-->|^#.*$/gm, '').trim() ?? '';
          if (read?.derived && text.length < 500) empty.push(relative);
        }
        record({
          case: 'preparation', environment, sources: convertibles.length, papers: manifest.papers.length,
          scanned: scannedSources.length, notes: options.notes,
          startupMs: Math.round(host.startupMs), firstPreparedMs: firstPreparedMs === null ? null : Math.round(firstPreparedMs),
          allPreparedMs: Math.round(allPreparedMs), prepared: outcome.prepared, failed: outcome.failed.length,
          empty: empty.length, failedFiles: outcome.failed, emptyFiles: empty, duringPreparation,
          loop: { preparation: loop }, memory: { startup: startupMemory, prepared: preparedMemory },
        });
        if (duringPreparation && !duringPreparation.stillPreparing) {
          console.log('Note: preparation had finished before the search during preparation ended.');
        }
        if (duringPreparation?.errors) {
          console.log(`Note: ${duringPreparation.errors} searches during preparation failed; see duringPreparation.search.`);
        }
        if (outcome.failed.length) {
          console.error(`Preparation failed for: ${outcome.failed.join(', ')}`);
          failed = true;
        }
      } finally {
        await host.stop();
      }
    }

    // Search and reads: each run restarts the host on the prepared profile.
    const readSources = [
      ...manifest.papers.slice(0, 10).map((paper) => `papers/${paperFile(paper)}`),
      ...scannedSources.map(scannedFile),
      docxFile,
    ];
    let firstSnapshot = null;
    for (let runNumber = 1; runNumber <= options.runs; runNumber++) {
      host = await startHost(profile, logFile);
      try {
        const startupMemory = await host.memory();
        const opened = await host.measure(async () => {
          const openedAt = performance.now();
          await call(host.origin, 'POST', '/api/projects/open', { path: project });
          await waitForPreparation(host.origin, project);
          return performance.now() - openedAt;
        });
        const idleMemory = await host.memory();

        const results = {};
        const searchMetrics = {};
        // First search: each query once, straight after the restart. A failed
        // query keeps its error in the snapshot and fails the known answers.
        const firstSearch = await host.measure(async () => {
          for (const query of expected.queries) {
            const started = performance.now();
            results[query.name] = await search(host.origin, project, query).catch((error) => ({ error: httpError(error) }));
            searchMetrics[query.name] = { firstMs: round(performance.now() - started) };
          }
        });
        // Repeat search: the steady state after that, for the queries that answered.
        const repeatSearch = await host.measure(async () => {
          for (const query of expected.queries.filter((entry) => !results[entry.name].error)) {
            const times = [];
            for (let repeat = 0; repeat < options.repeats; repeat++) {
              const started = performance.now();
              await search(host.origin, project, query);
              times.push(performance.now() - started);
            }
            Object.assign(searchMetrics[query.name], { medianMs: round(quantile(times, 0.5)), p95Ms: round(quantile(times, 0.95)) });
          }
        });
        const reads = {};
        const readTimes = [];
        const readPhase = await host.measure(async () => {
          for (const relative of readSources) {
            const started = performance.now();
            const read = await readPrepared(host.origin, project, relative);
            readTimes.push(performance.now() - started);
            reads[path.posix.basename(relative)] = read.derived ? sha256(read.content) : null;
          }
        });
        // After the snapshot's searches, so the markers never touch them.
        const { value: freshness, loop: freshnessLoop } = await host.measure(() => measureFreshness(host.origin, project));
        const searchedMemory = await host.memory();

        const snapshot = { queries: results, reads };
        if (!firstSnapshot) {
          firstSnapshot = snapshot;
          const failures = checkKnownAnswers(results);
          for (const failure of failures) console.error(`Known answer failed: ${failure}`);
          if (failures.length) failed = true;
          fs.writeFileSync(path.join(scenarioDirectory, `snapshot-${options.label}.json`), `${JSON.stringify(snapshot, null, 2)}\n`);
        } else if (JSON.stringify(snapshot) !== JSON.stringify(firstSnapshot)) {
          console.error(`Run ${runNumber} returned different results from run 1: the scenario is not deterministic.`);
          failed = true;
        }
        record({
          case: 'search', run: runNumber, environment, startupMs: Math.round(host.startupMs), openMs: Math.round(opened.value),
          search: searchMetrics,
          read: { medianMs: round(quantile(readTimes, 0.5)), p95Ms: round(quantile(readTimes, 0.95)) },
          freshness,
          loop: {
            open: opened.loop, firstSearch: firstSearch.loop, repeatSearch: repeatSearch.loop, reads: readPhase.loop,
            freshness: freshnessLoop,
          },
          memory: { startup: startupMemory, idle: idleMemory, searched: searchedMemory },
        });
      } finally {
        await host.stop();
      }
    }
  } finally {
    if (!options.keep && !options.reuse) fs.rmSync(work, { recursive: true, force: true });
  }
  console.log(`Snapshot: ${path.join(scenarioDirectory, `snapshot-${options.label}.json`)}`);
  if (failed) process.exitCode = 1;
}

// ---------- without MFS ----------

/** The MFS removal plan's PR 1 and PR 2 checks: with the MFS daemon unable
 * to start, a PDF added after the project opens is still discovered, prepared
 * and readable through read_file (fails before PR 1), and keyword search
 * finds both the prepared paper and an ordinary note (fails before PR 2). */
async function runWithoutMfs() {
  const paper = findPaper('2112.07367v1.pdf');
  assert.ok(paper, 'Without-MFS paper is missing from pdf-papers.json.');
  const corpus = await ensureCorpus([paper]);
  const work = path.join(scenarioDirectory, 'work-without-mfs');
  const profile = path.join(work, 'profile');
  const project = path.join(work, 'Notes');
  const logFile = path.join(work, 'host.log');
  const added = `papers/${paperFile(paper)}`;
  const timeoutMs = 120_000;
  fs.rmSync(work, { recursive: true, force: true });
  for (const directory of ['home', 'data', 'config']) fs.mkdirSync(path.join(profile, directory), { recursive: true });
  // Simulate an upgrading user who still has leftover MFS store files on disk;
  // startup and preparation must ignore them once MFS is gone.
  const leftoverStore = path.join(profile, 'data', 'stashbase', 'vector-store.nosync');
  fs.mkdirSync(leftoverStore, { recursive: true });
  fs.writeFileSync(path.join(leftoverStore, 'LOCK'), 'stale-mfs-lock\n');
  fs.writeFileSync(path.join(leftoverStore, 'legacy.db'), 'corrupt-mfs-residue');
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, 'draft.md'), '# Draft\n\nA writing project before any papers are added.\n');
  touchTree(project);

  const outcome = {
    openError: null, syncError: null, discovered: false, readable: false, readableMs: null, lastReadError: null,
    searchable: false, searchError: null,
  };
  const host = await startHost(profile, logFile, { withoutMfs: true });
  try {
    await call(host.origin, 'POST', '/api/projects/open', { path: project })
      .catch((error) => { outcome.openError = httpError(error); });
    fs.mkdirSync(path.join(project, 'papers'));
    fs.copyFileSync(path.join(corpus, path.posix.basename(added)), path.join(project, added));
    const addedAt = performance.now();
    // What focusing the window or an agent's reindex asks for after an outside change.
    await call(host.origin, 'POST', `/api/sync?${new URLSearchParams({ folder: project, fresh: 'true' })}`)
      .catch((error) => { outcome.syncError = httpError(error); });
    while (performance.now() - addedAt < timeoutMs) {
      const status = await indexStatus(host.origin, project).catch(() => null);
      if (status && [...status.pendingConversions, ...Object.keys(status.conversionProgress)].includes(added)) {
        outcome.discovered = true;
      }
      const read = await readPrepared(host.origin, project, added)
        .catch((error) => { outcome.lastReadError = httpError(error); return null; });
      if (read?.derived) {
        Object.assign(outcome, { discovered: true, readable: true, readableMs: Math.round(performance.now() - addedAt), lastReadError: null });
        break;
      }
      await delay(500);
    }
    if (outcome.readable) {
      try {
        const paperHit = await search(host.origin, project, { query: 'Pillai' });
        const noteHit = await search(host.origin, project, { query: 'writing project' });
        outcome.searchable = paperHit.files.some((file) => file.path === added)
          && noteHit.files.some((file) => file.path === 'draft.md');
        if (!outcome.searchable) outcome.searchError = 'keyword search did not return the paper and the note';
      } catch (error) {
        outcome.searchError = httpError(error);
      }
    }
  } finally {
    await host.stop();
    if (!options.keep) fs.rmSync(work, { recursive: true, force: true });
  }
  record({ case: 'without-mfs', environment: environmentSummary(), startupMs: Math.round(host.startupMs), file: added, ...outcome });
  if (outcome.readable && outcome.searchable) {
    console.log(`Without MFS: ${added} was prepared and readable after ${outcome.readableMs} ms, and keyword search found it.`);
  } else if (outcome.readable) {
    console.error(`Without MFS: ${added} was readable, but keyword search failed: ${outcome.searchError}. `
      + 'Keyword search must not depend on MFS: this is a regression.');
    process.exitCode = 1;
  } else {
    console.error(`Without MFS: ${added} was not prepared and readable within ${timeoutMs / 1000} s. `
      + 'Discovery and preparation must not depend on MFS: this is a regression.');
    process.exitCode = 1;
  }
}

// ---------- snapshot diff ----------

function diffSnapshots(before, after) {
  if (!before || !after) throw new UsageError('Pass --diff <before>,<after>.');
  const snapshotFile = (label) => path.join(scenarioDirectory, `snapshot-${label}.json`);
  const missing = [before, after].filter((label) => !fs.existsSync(snapshotFile(label)));
  if (missing.length) {
    console.error(`No snapshot for ${missing.map((label) => `"${label}"`).join(' or ')} in ${scenarioDirectory}.`);
    return 1;
  }
  const [a, b] = [before, after].map((label) => readJson(snapshotFile(label)));
  const differences = [];
  for (const name of new Set([...Object.keys(a.queries), ...Object.keys(b.queries)])) {
    const [x, y] = [a.queries[name], b.queries[name]];
    if (!x || !y) { differences.push(`${name}: only in ${x ? before : after}`); continue; }
    if (x.error || y.error) {
      const outcome = (result) => (result.error ? `failed (${result.error})` : 'answered');
      if (x.error !== y.error) differences.push(`${name}: ${outcome(x)} → ${outcome(y)}`);
      continue;
    }
    if (x.truncated !== y.truncated) differences.push(`${name}: truncated ${x.truncated} → ${y.truncated}`);
    if (x.totalMatches !== y.totalMatches) differences.push(`${name}: totalMatches ${x.totalMatches} → ${y.totalMatches}`);
    const files = (result) => new Map(result.files.map((file) => (typeof file === 'string' ? [file, file] : [file.path, file])));
    const [fx, fy] = [files(x), files(y)];
    for (const file of fx.keys()) if (!fy.has(file)) differences.push(`${name}: missing ${file}`);
    for (const file of fy.keys()) if (!fx.has(file)) differences.push(`${name}: extra ${file}`);
    for (const [file, left] of fx) {
      const right = fy.get(file);
      if (!right || typeof left === 'string') continue;
      if (left.totalMatches !== right.totalMatches) {
        differences.push(`${name}: ${file} totalMatches ${left.totalMatches} → ${right.totalMatches}`);
      }
      // Count each page:line:ranges key, so duplicated or dropped entries also show.
      const counts = new Map();
      const key = (match) => `${match.pdfPage ?? ''}:${match.line}:${JSON.stringify(match.ranges)}`;
      for (const match of left.matches) counts.set(key(match), (counts.get(key(match)) ?? 0) + 1);
      for (const match of right.matches) counts.set(key(match), (counts.get(key(match)) ?? 0) - 1);
      const changed = [...counts.values()].reduce((sum, count) => sum + Math.abs(count), 0);
      if (changed) differences.push(`${name}: ${file} has ${changed} changed matches (page:line:ranges)`);
    }
  }
  for (const file of new Set([...Object.keys(a.reads), ...Object.keys(b.reads)])) {
    if (!(file in a.reads) || !(file in b.reads)) differences.push(`read ${file}: only in ${file in a.reads ? before : after}`);
    else if (a.reads[file] !== b.reads[file]) differences.push(`read ${file}: prepared text changed`);
  }
  console.log(differences.length ? differences.join('\n') : `No differences between ${before} and ${after}.`);
  return differences.length ? 1 : 0;
}

// ---------- entry ----------

try {
  if (!Object.hasOwn(variantNotes, options.variant)) throw new UsageError('--variant is ordinary or large.');
  if (options.diff) {
    process.exitCode = diffSnapshots(...options.diff.split(','));
  } else {
    if (!options.label) throw new UsageError('Pass --label <name>.');
    if (options['without-mfs'] && options.variant !== 'ordinary') {
      throw new UsageError('--without-mfs uses its own small project; leave out --variant.');
    }
    for (const [name, minimum] of [['runs', 1], ['repeats', 1], ['notes', 1]]) {
      if (!(Number.isSafeInteger(options[name]) && options[name] >= minimum)) throw new UsageError(`Invalid --${name}`);
    }
    if (options['without-mfs']) await runWithoutMfs();
    else await run();
  }
} catch (error) {
  if (!(error instanceof UsageError)) throw error;
  console.error(error.message);
  process.exitCode = 1;
}
