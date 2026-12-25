import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const scriptDir = import.meta.dirname;
const resetScript = path.join(scriptDir, 'reset.mjs');

function runReset(target: string) {
  return spawnSync(process.execPath, [resetScript, target], {
    cwd: path.resolve(scriptDir, '../../..'),
    encoding: 'utf8',
  });
}

function tempDir(t: test.TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-manual-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('prepares a clean workspace and replaces a previous manual-test copy', (t) => {
  const target = tempDir(t);
  fs.writeFileSync(path.join(target, 'stale.txt'), 'old run');
  fs.writeFileSync(path.join(target, '.stashbase-manual-test-workspace'), 'stashbase-manual-test-workspace\n');

  const result = runReset(target);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Prepared clean manual test workspace/);
  assert.equal(fs.existsSync(path.join(target, 'stale.txt')), false);
  assert.equal(fs.readFileSync(path.join(target, '.stashbase-manual-test-workspace'), 'utf8'), 'stashbase-manual-test-workspace\n');
  assert.equal(fs.existsSync(path.join(target, 'PLAYBOOK.md')), true);
  assert.equal(fs.existsSync(path.join(target, 'SCENARIOS.md')), true);
  assert.equal(fs.existsSync(path.join(target, 'project-a', 'draft.md')), true);
  assert.equal(fs.existsSync(path.join(target, 'drop-files', 'draft.md')), true);
});

test('refuses to clear a non-empty directory that it did not create', (t) => {
  const target = tempDir(t);
  const keep = path.join(target, 'keep.txt');
  fs.writeFileSync(keep, 'keep me');

  const result = runReset(target);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to reset non-empty directory without \.stashbase-manual-test-workspace/);
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep me');
});

test('refuses to overwrite a non-directory target', (t) => {
  const dir = tempDir(t);
  const target = path.join(dir, 'not-a-directory');
  fs.writeFileSync(target, 'file content');

  const result = runReset(target);

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Refusing to overwrite non-directory path/);
  assert.equal(fs.readFileSync(target, 'utf8'), 'file content');
});
