import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import {
  buildIndexStatus,
  conversionProgressForFolder,
  conversionVersionsForFolder,
} from './index-status.ts';
import { clearRecord, markCancelled, markFailed, readAll } from './conversion-status.ts';

test('status polling preserves preparation records through unreadable ancestry until absence is confirmed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-status-permission-'));
  const child = path.join(root, 'Library');
  const cancelled = path.join(child, 'cancelled.pdf');
  const failed = path.join(child, 'failed.pdf');
  fs.mkdirSync(child);
  fs.writeFileSync(cancelled, 'source fixture');
  fs.writeFileSync(failed, 'source fixture');
  t.after(() => {
    clearRecord(cancelled);
    clearRecord(failed);
    fs.rmSync(root, { recursive: true, force: true });
  });
  markCancelled(cancelled);
  markFailed(failed, 'Preparation failed before access was lost');
  const saved = readAll();
  const stat = fs.statSync;
  const exists = fs.existsSync;
  let denied: string | null = 'EACCES';
  const isDenied = (candidate: unknown) => denied && String(candidate).startsWith(`${child}${path.sep}`);
  t.mock.method(fs, 'statSync', ((candidate: fs.PathLike, ...args: unknown[]) => {
    if (isDenied(candidate)) throw Object.assign(new Error('unreadable ancestor'), { code: denied });
    return Reflect.apply(stat, fs, [candidate, ...args]);
  }) as typeof fs.statSync);
  // existsSync collapses these same filesystem failures to false. This keeps
  // the regression faithful to both the old probe and the explicit stat probe.
  t.mock.method(fs, 'existsSync', (candidate: fs.PathLike) => isDenied(candidate) ? false : exists(candidate));

  for (const code of ['EACCES', 'EPERM', 'EIO']) {
    denied = code;
    const status = buildIndexStatus(root);
    assert.deepEqual(status.preparationFailures.map((entry) => [entry.path, entry.status]), [
      ['Library/cancelled.pdf', 'cancelled'], ['Library/failed.pdf', 'failed'],
    ], code);
    assert.deepEqual(readAll()[cancelled], saved[cancelled], code);
    assert.deepEqual(readAll()[failed], saved[failed], code);
  }
  denied = null;
  assert.equal((buildIndexStatus(root)).preparationFailures.length, 2);
  assert.deepEqual(readAll()[cancelled], saved[cancelled]);
  assert.deepEqual(readAll()[failed], saved[failed]);

  fs.unlinkSync(cancelled);
  assert.deepEqual((buildIndexStatus(root)).preparationFailures.map((entry) => entry.path), ['Library/failed.pdf']);
  assert.equal(readAll()[cancelled], undefined, 'ENOENT confirms the source is gone');
  fs.rmSync(child, { recursive: true });
  fs.writeFileSync(child, 'the former directory is now a file');
  assert.deepEqual((buildIndexStatus(root)).preparationFailures, []);
  assert.equal(readAll()[failed], undefined, 'ENOTDIR confirms the former child cannot exist');
});

test('index status conversion maps are scoped and folder-relative', () => {
  const root = path.resolve('/tmp/stashbase-index-status');
  const inside = path.join(root, 'docs', 'paper.pdf');
  const outside = path.resolve('/tmp/other/paper.pdf');
  const snapshot = {
    revision: 7,
    tasks: [
      { key: inside, state: 'queued', lane: 'heavy', tasksAhead: 2 },
      { key: path.join(root, 'docs', 'scan.pdf'), state: 'yielded', lane: 'heavy', tasksAhead: 1 },
      { key: outside, state: 'queued', lane: 'heavy', tasksAhead: 0 },
    ],
    versions: {
      [inside]: 11,
      [outside]: 99,
    },
  };

  assert.deepEqual(conversionProgressForFolder(root, snapshot as any), {
    'docs/paper.pdf': { phase: 'queued', lane: 'heavy', tasksAhead: 2 },
    'docs/scan.pdf': { phase: 'yielded', lane: 'heavy', tasksAhead: 1 },
  });
  assert.deepEqual(conversionVersionsForFolder(root, snapshot as any), {
    'docs/paper.pdf': 11,
  });
});

test('on-demand audio failures and cancellations never surface in global folder preparation status', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-audio-status-'));
  const wavFailed = path.join(root, 'failed.wav');
  const wavCancelled = path.join(root, 'cancelled.wav');
  const pdfFailed = path.join(root, 'paper.pdf');
  fs.writeFileSync(wavFailed, 'RIFF');
  fs.writeFileSync(wavCancelled, 'RIFF');
  fs.writeFileSync(pdfFailed, '%PDF-1.4');
  t.after(() => {
    clearRecord(wavFailed);
    clearRecord(wavCancelled);
    clearRecord(pdfFailed);
    fs.rmSync(root, { recursive: true, force: true });
  });
  markFailed(wavFailed, 'Missing speech model');
  markCancelled(wavCancelled);
  markFailed(pdfFailed, 'Corrupt PDF');

  const status = buildIndexStatus(root);
  assert.deepEqual(
    status.preparationFailures.map((entry) => entry.path),
    ['paper.pdf'],
  );
  assert.deepEqual(status.pendingConversions, []);

  // Queued/yielded on-demand audio tasks must also stay out of conversionProgress and conversionVersions.
  const syntheticSnapshot = {
    revision: 3,
    tasks: [
      {
        key: path.join(root, 'paper.pdf'),
        lane: 'heavy' as const,
        state: 'queued' as const,
        urgency: 'active-folder' as const,
        cost: 10,
        queuedAt: 1,
        tasksAhead: 0,
      },
      {
        key: wavFailed,
        lane: 'heavy' as const,
        state: 'yielded' as const,
        urgency: 'interactive' as const,
        cost: 1,
        queuedAt: 2,
        tasksAhead: 1,
      },
    ],
    versions: {
      [path.join(root, 'paper.pdf')]: 2,
      [wavFailed]: 5,
    },
  };
  assert.deepEqual(conversionProgressForFolder(root, syntheticSnapshot), {
    'paper.pdf': { phase: 'queued', lane: 'heavy', tasksAhead: 0 },
  });
  assert.deepEqual(conversionVersionsForFolder(root, syntheticSnapshot), {
    'paper.pdf': 2,
  });
});
