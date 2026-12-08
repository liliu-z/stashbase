// PDF preparation, keyword search and prepared reads over a fixed library of
// open-licence research papers. Starts the real host headless (no Electron),
// so it also runs on Windows. No provider, account or embedding key.
//
//   pnpm profile:pdf-search --label before --download
//   pnpm profile:pdf-search --diff before,after
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArguments, profilingDirectory, repositoryRoot, sourceRevision } from './harness.mjs';
import { isolatedEnvironment } from '../testing/environment.ts';

const options = parseArguments(process.argv.slice(2), {
  label: '', runs: 2, repeats: 10, download: false, corpus: '', notes: 300, port: 8191, keep: false, reuse: false, diff: '',
});
const scenarioDirectory = profilingDirectory('pdf-search');
const manifest = readJson(path.join(import.meta.dirname, 'pdf-papers.json'));
const expected = readJson(path.join(import.meta.dirname, 'pdf-search-expected.json'));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const paperFile = (paper) => `${paper.id}${paper.version}.pdf`;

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
  throw new Error(`${url} kept returning 429/503; run again later to resume.`);
}

async function ensureCorpus() {
  const directory = options.corpus ? path.resolve(options.corpus) : path.join(scenarioDirectory, 'corpus');
  fs.mkdirSync(directory, { recursive: true });
  const missing = manifest.papers.filter((paper) => {
    const file = path.join(directory, paperFile(paper));
    return !fs.existsSync(file) || sha256(fs.readFileSync(file)) !== paper.sha256;
  });
  if (missing.length && !options.download) {
    throw new Error(`${missing.length} of ${manifest.papers.length} papers are missing or changed in ${directory}. `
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

function createProject(project, corpus) {
  fs.mkdirSync(path.join(project, 'papers'), { recursive: true });
  for (const paper of manifest.papers) {
    fs.copyFileSync(path.join(corpus, paperFile(paper)), path.join(project, 'papers', paperFile(paper)));
  }
  writeNotes(project);
  // One fixed modification time, so restarts see an unchanged project.
  const fixed = new Date('2026-01-01T00:00:00Z');
  const touch = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) touch(file);
      fs.utimesSync(file, fixed, fixed);
    }
  };
  touch(project);
}

// ---------- host ----------

async function portIsFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

async function startHost(profile, logFile) {
  if (!(await portIsFree(options.port))) {
    throw new Error(`Port ${options.port} is in use. Stop the other run or pass --port.`);
  }
  const token = crypto.randomBytes(16).toString('hex');
  const env = { ...isolatedEnvironment(profile), STASHBASE_SHUTDOWN_TOKEN: token };
  delete env.ELECTRON_RUN_AS_NODE;
  const output = fs.openSync(logFile, 'a');
  const started = performance.now();
  const child = spawn(process.execPath, ['--import', 'tsx', 'server/index.ts', `--port=${options.port}`], {
    cwd: repositoryRoot, env, stdio: ['ignore', output, output], windowsHide: true,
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
        throw new Error(`The host exited (${child.signalCode ? `signal ${child.signalCode}` : `code ${child.exitCode}`}). Log: ${logFile}`);
      }
      if (performance.now() - started > 120_000) throw new Error(`The host did not start. Log: ${logFile}`);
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
  return { origin, startupMs, stop };
}

async function call(origin, method, route, body) {
  const response = await fetch(`${origin}${route}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(120_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${route} returned HTTP ${response.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

/** The prepared-text read an agent's read_file performs. */
async function readPrepared(origin, project, paper) {
  return call(origin, 'GET', `/api/project/file?${new URLSearchParams({ path: path.join(project, 'papers', paperFile(paper)) })}`);
}

/** Waits until no extraction is queued or running and every paper has
 * either prepared text or a recorded failure, then reconciles once so the
 * search index matches the files on disk. */
async function waitForPreparation(origin, project, onFirstPrepared) {
  const prepared = new Set();
  const deadline = performance.now() + 60 * 60_000;
  for (;;) {
    assert.ok(performance.now() < deadline, 'Preparation did not settle within an hour.');
    const status = await call(origin, 'GET', `/api/index-status?${new URLSearchParams({ folder: project })}`);
    const failed = new Set(status.preparationFailures.map((failure) => failure.path.replaceAll('\\', '/')));
    for (const paper of manifest.papers) {
      if (prepared.has(paper.id) || failed.has(`papers/${paperFile(paper)}`)) continue;
      const read = await readPrepared(origin, project, paper).catch(() => null);
      if (read?.derived) {
        prepared.add(paper.id);
        if (prepared.size === 1) onFirstPrepared?.();
      }
    }
    const idle = status.pendingConversions.length === 0 && Object.keys(status.conversionProgress).length === 0;
    if (idle && prepared.size + failed.size >= manifest.papers.length) {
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
    const files = result.files.map((file) => (typeof file === 'string' ? file : file.path));
    const fail = (message) => failures.push(`${query.name} (${JSON.stringify(query.query)}): ${message}`);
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

function environmentSummary() {
  return {
    platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0]?.model.trim(),
    cpus: os.cpus().length,
    memoryGb: Math.round(os.totalmem() / 1e9),
    node: process.version,
  };
}

function record(fields) {
  const result = { scenario: 'pdf-search', label: options.label, revision: sourceRevision(), at: new Date().toISOString(), ...fields };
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
  // --reuse skips preparation and searches the project an earlier --keep run prepared.
  const reuse = options.reuse && fs.existsSync(preparedMarker);
  if (options.reuse && !reuse) console.log('No finished preparation to reuse; preparing from scratch.');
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
        const openedAt = performance.now();
        await call(host.origin, 'POST', '/api/projects/open', { path: project });
        let firstPreparedMs = null;
        const outcome = await waitForPreparation(host.origin, project, () => { firstPreparedMs = performance.now() - openedAt; });
        const allPreparedMs = performance.now() - openedAt;
        if (outcome.failed.length === 0) {
          fs.writeFileSync(preparedMarker, `${JSON.stringify({ revision: sourceRevision(), ...outcome })}\n`);
        }
        const empty = [];
        for (const paper of manifest.papers) {
          const read = await readPrepared(host.origin, project, paper).catch(() => null);
          const text = read?.content?.replace(/<!--[^]*?-->|^#.*$/gm, '').trim() ?? '';
          if (read?.derived && text.length < 500) empty.push(paperFile(paper));
        }
        record({
          case: 'preparation', environment, papers: manifest.papers.length, notes: options.notes,
          startupMs: Math.round(host.startupMs), firstPreparedMs: firstPreparedMs === null ? null : Math.round(firstPreparedMs),
          allPreparedMs: Math.round(allPreparedMs), prepared: outcome.prepared, failed: outcome.failed.length,
          empty: empty.length, failedFiles: outcome.failed, emptyFiles: empty,
        });
        if (outcome.failed.length) {
          console.error(`Preparation failed for: ${outcome.failed.join(', ')}`);
          failed = true;
        }
      } finally {
        await host.stop();
      }
    }

    // Search and reads: each run restarts the host on the prepared profile.
    const readPapers = manifest.papers.slice(0, 10);
    let firstSnapshot = null;
    for (let runNumber = 1; runNumber <= options.runs; runNumber++) {
      host = await startHost(profile, logFile);
      try {
        const openedAt = performance.now();
        await call(host.origin, 'POST', '/api/projects/open', { path: project });
        await waitForPreparation(host.origin, project);
        const openMs = performance.now() - openedAt;

        const results = {};
        const searchMetrics = {};
        // First search: each query once, straight after the restart.
        for (const query of expected.queries) {
          const started = performance.now();
          results[query.name] = await search(host.origin, project, query);
          searchMetrics[query.name] = { firstMs: round(performance.now() - started) };
        }
        // Repeat search: the steady state after that.
        for (const query of expected.queries) {
          const times = [];
          for (let repeat = 0; repeat < options.repeats; repeat++) {
            const started = performance.now();
            await search(host.origin, project, query);
            times.push(performance.now() - started);
          }
          Object.assign(searchMetrics[query.name], { medianMs: round(quantile(times, 0.5)), p95Ms: round(quantile(times, 0.95)) });
        }
        const reads = {};
        const readTimes = [];
        for (const paper of readPapers) {
          const started = performance.now();
          const read = await readPrepared(host.origin, project, paper);
          readTimes.push(performance.now() - started);
          reads[paperFile(paper)] = read.derived ? sha256(read.content) : null;
        }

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
          case: 'search', run: runNumber, environment, startupMs: Math.round(host.startupMs), openMs: Math.round(openMs),
          search: searchMetrics,
          read: { medianMs: round(quantile(readTimes, 0.5)), p95Ms: round(quantile(readTimes, 0.95)) },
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

// ---------- snapshot diff ----------

function diffSnapshots(before, after) {
  assert.ok(before && after, 'Pass --diff <before>,<after>.');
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
    if (a.reads[file] !== b.reads[file]) differences.push(`read ${file}: prepared text changed`);
  }
  console.log(differences.length ? differences.join('\n') : `No differences between ${before} and ${after}.`);
  return differences.length ? 1 : 0;
}

// ---------- entry ----------

if (options.diff) {
  process.exitCode = diffSnapshots(...options.diff.split(','));
} else {
  assert.ok(options.label, 'Pass --label <name>.');
  for (const [name, minimum] of [['runs', 1], ['repeats', 1], ['notes', 0]]) {
    assert.ok(Number.isSafeInteger(options[name]) && options[name] >= minimum, `Invalid --${name}`);
  }
  await run();
}
