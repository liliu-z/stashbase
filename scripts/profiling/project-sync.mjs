// Real /api/sync and keyword search, with isolated settings and precomputed
// prepared text.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import express from 'express';
import { parseArguments, profilingDirectory, sourceRevision } from './harness.mjs';

assert.ok(process.execArgv.some((arg) => arg.replaceAll('\\', '/').endsWith('/isolated-home.ts')), 'Use the isolated-home preload.');
const [
  { DOCX_COMPLETE_MARKER },
  { derivedHtmlFor, derivedNoteFor, registerDerivedSource },
  { registerProjectFolderAsync },
  { mount },
  { getFolderSourceCount },
  { closeStateDb },
] = await Promise.all([
  import('../../server/docx.ts'),
  import('../../server/derived-store.ts'),
  import('../../server/folder.ts'),
  import('../../server/routes/indexing.ts'),
  import('../../server/state.ts'),
  import('../../server/state-db.ts'),
]);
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
  docx: DOCX_COMPLETE_MARKER,
  png: '<!-- stashbase-ocr-conversion: complete -->',
};

function createFixture() {
  for (let file = 0; file < options.files; file++) {
    const format = formats[file % formats.length];
    formatCounts[format]++;
    const dir = path.join(root, `section-${Math.floor(file / filesPerSection)}`);
    if (file % filesPerSection === 0) fs.mkdirSync(dir, { recursive: true });
    const source = path.join(dir, `record-${file}.${format}`);
    const body = `Fixture record ${file}\n${'Notes from the project archive for local search. '.repeat(16)}`;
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

// Count each reconcile by its read of the project root.
let active;
const readdir = fs.promises.readdir.bind(fs.promises);
fs.promises.readdir = async (candidate, ...args) => {
  if (active && path.resolve(String(candidate)) === root) active.reconciles++;
  return readdir(candidate, ...args);
};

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
  const origin = `http://127.0.0.1:${address.port}`;
  const url = `${origin}/api/sync?${new URLSearchParams({ folder: root })}`;

  function recordResult(scenario, fields) {
    const record = { scenario: 'project-sync', case: scenario, label: options.label, revision, formatCounts, files: options.files, ...fields };
    fs.appendFileSync(path.join(output, 'results.jsonl'), JSON.stringify(record) + '\n');
    console.log(JSON.stringify(record));
    return record;
  }

  async function measure(run, scenario, requestCount) {
    const started = performance.now();
    active = { reconciles: 0 };
    const responses = await Promise.all(Array.from({ length: requestCount }, async () => {
      const response = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(240_000) });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
      assert.deepEqual(result.failed, []);
      assert.equal(result.cancelled, undefined);
      return performance.now() - started;
    }));
    const { reconciles } = active;
    active = null;
    return recordResult(scenario, {
      run, requests: requestCount, reconciles, sources: getFolderSourceCount(root),
      firstResponseMs: Math.round(Math.min(...responses)), lastResponseMs: Math.round(Math.max(...responses)),
    });
  }

  const prime = await measure(0, 'first-scan', 1);
  assert.equal(prime.sources, options.files, 'every source must be found');
  if (options.runs === 0) {
    const searchStarted = performance.now();
    let searchable = 0;
    // One search per section stays below the production grep match budget.
    for (let start = 0; start < options.files; start += filesPerSection) {
      const section = `section-${Math.floor(start / filesPerSection)}`;
      const response = await fetch(`${origin}/api/project/keyword-search`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query: 'Fixture record', folder: root, path_prefix: section, case_strict: true }),
      });
      const result = await response.json();
      assert.equal(response.status, 200, JSON.stringify(result));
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
    await measure(run, 'single', 1);
    fs.writeFileSync(edited, `Overlapping requests, run ${run}.`);
    const burst = await measure(run, 'burst', options.requests);
    assert.ok(burst.reconciles >= 1 && burst.reconciles <= options.requests, 'overlapping requests must share scans');
  }
} finally {
  fs.promises.readdir = readdir;
  if (server?.listening) await new Promise((resolve) => server.close(resolve));
  closeStateDb();
  fs.rmSync(scratch, { recursive: true, force: true });
}
