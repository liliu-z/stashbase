import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { writeFileAtomic, writeFileAtomicAsync } from './atomic-write.ts';

function modeOf(file: string): number {
  return fs.statSync(file).mode & 0o777;
}

test('atomic replacement keeps the existing file permissions', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX modes do not apply on Windows');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-atomic-mode-'));
  try {
    const target = path.join(root, 'config.json');
    fs.writeFileSync(target, '{}', { mode: 0o600 });
    assert.equal(modeOf(target), 0o600);

    writeFileAtomic(target, '{"sync":true}');
    assert.equal(modeOf(target), 0o600, 'sync replace must not widen a 0600 file');

    await writeFileAtomicAsync(target, '{"async":true}');
    assert.equal(modeOf(target), 0o600, 'async replace must not widen a 0600 file');
    assert.equal(fs.readFileSync(target, 'utf8'), '{"async":true}');
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test('atomic write applies an explicit mode despite the umask', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX modes do not apply on Windows');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-atomic-mode-'));
  const previousUmask = process.umask(0o077);
  try {
    const target = path.join(root, 'wrapper.sh');
    writeFileAtomic(target, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(modeOf(target), 0o755);

    const asyncTarget = path.join(root, 'wrapper-async.sh');
    await writeFileAtomicAsync(asyncTarget, '#!/bin/sh\n', { mode: 0o755 });
    assert.equal(modeOf(asyncTarget), 0o755);
  } finally {
    process.umask(previousUmask);
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test('atomic replacement creates temp file restricted even if chmod is unsupported', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX modes do not apply on Windows');
    return;
  }
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-atomic-mode-'));
  try {
    const target = path.join(root, 'secret.json');
    fs.writeFileSync(target, '{}', { mode: 0o600 });
    t.mock.method(fs.promises, 'chmod', async () => {
      throw Object.assign(new Error('not supported'), { code: 'ENOTSUP' });
    });
    await writeFileAtomicAsync(target, '{"secret":true}');
    assert.equal(modeOf(target), 0o600);
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
});

test('durable exclusive writes recheck scope before falling back to wx on virtual drives', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-atomic-retry-'));
  t.after(() => fs.rmSync(root, { force: true, recursive: true }));
  const target = path.join(root, 'recovered.md');
  const steps: string[] = [];
  t.mock.method(fs.promises, 'link', async () => {
    steps.push('link');
    throw Object.assign(new Error('unsupported'), { code: 'EISDIR' });
  });
  await assert.rejects(writeFileAtomicAsync(target, 'private', {
    durable: true,
    mode: 0o600,
    exclusive: true,
    beforeStage: async () => {
      assert.deepEqual(fs.readdirSync(root), []);
      steps.push('stage');
    },
    beforeRename: async () => {
      const [temp] = fs.readdirSync(root);
      assert.ok(temp?.startsWith('.sb-'));
      if (process.platform !== 'win32') assert.equal(modeOf(path.join(root, temp)), 0o600);
      steps.push('rename');
    },
    beforeRetry: async () => {
      steps.push('retry');
      throw new Error('project changed');
    },
  }), /project changed/);
  assert.deepEqual(steps, ['stage', 'rename', 'link', 'retry']);
  assert.deepEqual(fs.readdirSync(root), []);
});
