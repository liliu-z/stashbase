// Real /api/sync and MFS, with isolated settings and precomputed test projections.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { parseArguments, profilingDirectory, sourceRevision } from './harness.mjs';

assert.ok(process.execArgv.some((arg) => arg.replaceAll('\\', '/').endsWith('/isolated-home.ts')), 'Use the isolated-home preload.');
// Benchmark the daemon in this checkout, even when a frozen local build exists.
process.env.STASHBASE_DEV_RUNTIME = '1';
delete process.env.STASHBASE_DAEMON_BIN;
delete process.env.STASHBASE_RESOURCES_PATH;
delete process.env.STASHBASE_APP_ROOT;
const [
  { setDerivedNoteIndexer },
  { derivedHtmlFor, derivedNoteFor, registerDerivedSource },
  { registerProjectFolderAsync },
  { mount },
  { indexer, resolveEmbedderRuntime },
  { closeStateDb },
  { noteTreeChanged },
] = await Promise.all([
  import('../../server/conversion.ts'),
  import('../../server/derived-store.ts'),
  import('../../server/folder.ts'),
  import('../../server/routes/indexing.ts'),
  import('../../server/state.ts'),
  import('../../server/state-db.ts'),
  import('../../server/watcher.ts'),
]);
assert.equal(resolveEmbedderRuntime(), null, 'No embedding provider should be configured.');
const options = parseArguments(process.argv.slice(2), { label: 'after', runs: 2, files: 1200, requests: 4 });
for (const [name, minimum] of [['runs', 0], ['files', 6], ['requests', 2]]) {
  assert.ok(Number.isSafeInteger(options[name]) && options[name] >= minimum, `Invalid --${name}`);
}
const revision = sourceRevision();
const output = profilingDirectory('project-sync');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-sync-')));
const root = path.join(scratch, 'Mixed Project');
const filesPerSection = 40;
const formats = ['md', 'txt', 'html', 'pdf', 'docx', 'png'];
const formatCounts = Object.fromEntries(formats.map((format) => [format, 0]));
const markers = {
  pdf: '<!-- stashbase-pdf-conversion: complete -->',
  docx: '<!-- stashbase-docx-conversion: complete -->',
  png: '<!-- stashbase-ocr-conversion: complete -->',
};

function createFixture() {
  for (let file = 0; file < options.files; file++) {
    const format = formats[file % formats.length];
    formatCounts[format]++;
    const dir = path.join(root, `section-${Math.floor(file / filesPerSection)}`);
    if (file % filesPerSection === 0) fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, `record-${file}.${format}`);
    const body = `Fixture record ${file}\n${'Notes from the project archive for local indexing. '.repeat(16)}`;
    if (!markers[format]) {
      fs.writeFileSync(source, format === 'html' ? `<h1>Record ${file}</h1><p>${body}</p>` : body);
      continue;
    }
    // These files model warm, already-prepared sources. The scanner sees the
    // original extensions and prepared AppData, without starting extractors.
    fs.writeFileSync(source, `Source fixture ${file}\n`);
    registerDerivedSource(source);
    const derived = format === 'docx' ? derivedHtmlFor(source) : derivedNoteFor(source);
    const prepared = format === 'docx' ? `<p>${body}</p>` : body;
    fs.writeFileSync(derived, `${prepared}\n${markers[format]}\n`);
  }
}

let active;
function measureIndexer(method, measure) {
  const original = indexer[method].bind(indexer);
  indexer[method] = async (...args) => {
    const metrics = active;
    if (!metrics) return original(...args);
    const started = performance.now();
    try { return await original(...args); }
    finally { measure(metrics, started, performance.now()); }
  };
}
measureIndexer('bindFolder', (metrics, start, end) => {
  metrics.bindMs += end - start;
  metrics.lastBindAt = end;
});
measureIndexer('listDocuments', (metrics, start, end) => {
  metrics.reconciles++;
  metrics.inventoryMs += start - metrics.lastBindAt;
  metrics.listMs += end - start;
});
for (const method of ['upsertFile', 'upsertConvertedFile', 'deleteFile']) {
  measureIndexer(method, (metrics, start, end) => {
    metrics.projections++;
    metrics.projectionMs += end - start;
  });
}

// Same prepared-text sink as the production server bootstrap. Requests use
// the real route and state owner, but the harness can count each reconcile.
setDerivedNoteIndexer(async (source, derived) => {
  const result = await indexer.upsertConvertedFile(source, fs.readFileSync(derived, 'utf8'), path.extname(derived));
  noteTreeChanged();
  return result;
});

let server;
try {
  createFixture();
  await registerProjectFolderAsync(root);
  const app = express();
  mount(app);
  server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/sync?${new URLSearchParams({ folder: root })}`;

  function recordResult(scenario, fields) {
    const record = { scenario: 'project-sync', case: scenario, label: options.label, revision, formatCounts, files: options.files, ...fields };
    fs.appendFileSync(path.join(output, 'results.jsonl'), JSON.stringify(record) + '\n');
    console.log(JSON.stringify(record));
    return record;
  }

  async function measure(run, scenario, requestCount) {
    const started = performance.now();
    active = { reconciles: 0, projections: 0, bindMs: 0, inventoryMs: 0, listMs: 0, projectionMs: 0, lastBindAt: started };
    const responses = await Promise.all(Array.from({ length: requestCount }, async () => {
      const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(240_000) });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.deepEqual(result.failed, []);
      assert.equal(result.cancelled, undefined);
      return { result, ms: performance.now() - started };
    }));
    const { lastBindAt, ...metrics } = active;
    active = null;
    const elapsed = responses.map(({ ms }) => ms);
    return recordResult(scenario, {
      run, requests: requestCount,
      firstResponseMs: Math.round(Math.min(...elapsed)), lastResponseMs: Math.round(Math.max(...elapsed)),
      ...Object.fromEntries(Object.entries(metrics).map(([key, value]) => [key, Math.round(value)])),
      changesPerResponse: responses.map(({ result }) => result.added.length + result.modified.length + result.removed.length),
    });
  }

  const prime = await measure(0, 'empty-index', 1);
  assert.deepEqual(prime.changesPerResponse, [options.files], 'every source must reach the index');
  if (options.runs === 0) {
    const searchStarted = performance.now();
    let searchable = 0;
    // One search per section stays below the production grep match budget.
    for (let start = 0; start < options.files; start += filesPerSection) {
      const section = `section-${Math.floor(start / filesPerSection)}`;
      const pathPrefix = path.join(root, section);
      const result = await indexer.grep('Fixture record', root, { pathPrefix, caseStrict: true, wholeWord: false });
      const expected = Array.from({ length: Math.min(filesPerSection, options.files - start) }, (_, offset) => {
        const file = start + offset;
        return `${section}/record-${file}.${formats[file % formats.length]}`;
      });
      assert.equal(result.truncated, false);
      assert.deepEqual(result.files.map((file) => file.path).sort(), expected.sort());
      searchable += result.files.length;
    }
    const searchMs = Math.round(performance.now() - searchStarted);
    recordResult('cold-keyword-verification', {
      searchable, searchMs, syncAndSearchMs: prime.lastResponseMs + searchMs,
    });
  }
  const edited = path.join(root, 'section-0', 'record-0.md');
  for (let run = 1; run <= options.runs; run++) {
    fs.writeFileSync(edited, `Single request, run ${run}.`);
    assert.deepEqual((await measure(run, 'single', 1)).changesPerResponse, [1]);
    fs.writeFileSync(edited, `Overlapping requests, run ${run}.`);
    const burst = await measure(run, 'burst', options.requests);
    assert.ok(burst.changesPerResponse.includes(1), 'the concurrent requests must index the edit');
  }
} finally {
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  await indexer.close();
  closeStateDb();
  fs.rmSync(scratch, { recursive: true, force: true });
}
