// Measure the link planning phase shared by Files and Agent moves.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWithFolderRoot } from '../../server/folder.ts';
import { planRenameLinksAsync } from '../../server/links.ts';
import { parseArguments, profilingDirectory, sourceRevision } from './harness.mjs';

assert.ok(process.execArgv.some((arg) => arg.endsWith('/isolated-home.ts')), 'Use the isolated-home preload.');
const { label, runs, files } = parseArguments(process.argv.slice(2), { label: 'after', runs: 3, files: 2400 });
assert.ok(Number.isSafeInteger(runs) && runs > 0);
assert.ok(Number.isSafeInteger(files) && files > 0);
const revision = sourceRevision();
const output = profilingDirectory('project-move');
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-project-move-')));
try {
  fs.writeFileSync(path.join(root, 'source.md'), '# Source');
  for (let index = 0; index < files; index++) {
    const parent = path.join(root, `section-${Math.floor(index / 40)}`);
    fs.mkdirSync(parent, { recursive: true });
    const html = index % 2 === 0;
    const href = index % 80 < 2 ? '../source.md#heading' : 'unrelated.md';
    const body = html ? `<p><a href="${href}">reference</a></p>` : `[reference](${href})`;
    fs.writeFileSync(path.join(parent, `note-${index}.${html ? 'html' : 'md'}`), body);
  }
  const rename = { kind: 'file', old: 'source.md', new: 'renamed.md' };
  const expected = Math.floor(files / 80) * 2 + Math.min(files % 80, 2);
  for (let run = 1; run <= runs; run++) {
    const start = performance.now();
    const plan = await runWithFolderRoot(root, () => planRenameLinksAsync([rename], [], rename.old));
    const planningMs = performance.now() - start;
    assert.equal(plan.length, expected);
    assert.ok(plan.every((entry) => entry.changes === 1 && entry.newContent.includes('../renamed.md#heading')));
    const row = JSON.stringify({ label, revision, run, files, links: plan.length, planningMs });
    fs.appendFileSync(path.join(output, 'results.jsonl'), `${row}\n`);
    console.log(row);
  }
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
