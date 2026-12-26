// Run after build:services. Copy only the emitted JS, with no source paths or
// development dependencies, so a runtime require('xlsx') cannot pass by accident.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { once } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

const root = path.resolve(import.meta.dirname, '../..');
const output = path.join(root, 'dist/server');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sb-worker-')));
try {
  assert.ok(!scratch.startsWith(fs.realpathSync(root) + path.sep));
  const host = fs.readFileSync(path.join(output, 'index.mjs'), 'utf8');
  // createRequire(...).resolve() references are invisible to esbuild's graph.
  // The two development lookups below have explicit packaged executable paths.
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const lookups = host.matchAll(/createRequire\d*\(import\.meta\.url\)(?:\.resolve)?\("([^"]+)"\)/g);
  for (const [, name] of lookups) {
    if (name === '@vscode/ripgrep') {
      assert.ok(pkg.build.extraResources.some(entry => entry.to === 'agent' && entry.filter.includes('rg.exe')));
    } else {
      assert.ok(Object.hasOwn(pkg.dependencies, name.replace(/\/package\.json$/, '')), 'Undeclared runtime lookup: ' + name);
    }
  }
  const workers = new Set(Array.from(host.matchAll(/["']\.\/([\w-]+-worker\.mjs)["']/g), match => match[1]));
  for (const worker of ['docx-worker.mjs', 'pdf-worker.mjs', 'pptx-worker.mjs', 'speech-worker.mjs', 'spreadsheet-worker.mjs']) {
    assert.ok(workers.has(worker), 'No packaged worker reference for ' + worker);
  }
  for (const worker of workers) fs.copyFileSync(path.join(output, worker), path.join(scratch, worker));
  const bytes = fs.readFileSync(path.join(root, 'scripts/fixtures/manual-test/template/project-a/sources/data.xlsx'));
  const worker = new Worker(path.join(scratch, 'spreadsheet-worker.mjs'), { workerData: { bytes }, env: {} });
  try {
    const [result] = await once(worker, 'message', { signal: AbortSignal.timeout(15_000) });
    assert.equal(result.error, undefined);
    const fees = result.workbook.sheets.find(sheet => sheet.name === 'Fees');
    assert.equal(fees?.rows[2][4], 'MS-2609-B');
  } finally {
    await worker.terminate();
  }
  const pdfFixture = path.join(root, 'scripts/fixtures/manual-test/template/project-a/sources/report.pdf');
  const pdfWorker = new Worker(path.join(scratch, 'pdf-worker.mjs'), { workerData: { pdfPath: pdfFixture }, env: {} });
  try {
    let pdfResult;
    while (!pdfResult) {
      const [message] = await once(pdfWorker, 'message', { signal: AbortSignal.timeout(15_000) });
      if (message?.type === 'result') pdfResult = message;
    }
    assert.equal(pdfResult.ok, true, pdfResult.error);
    assert.equal(pdfResult.hasText, true);
    assert.match(pdfResult.markdown, /<!-- stashbase-pdf-page: 1 -->/);
    console.log('[package-inputs] emitted workers present, isolated workbook and PDF parsed');
  } finally {
    await pdfWorker.terminate();
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true });
}
