import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  deleteDerivedForSource,
  derivedDir,
  derivedNoteFor,
  enforceDerivedStoreBudget,
  flushDerivedManifestAsync,
  hasRegisteredDerivedSource,
  migrateDerivedForMove,
  noteDerivedAccess,
  publishDerivedBlobAsync,
  registerDerivedSource,
  tryRestoreDerivedFromBlobAsync,
} from './derived-store.ts';

function writeSizedFile(filePath: string, bytes: number, mtimeSec: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
  fs.utimesSync(filePath, mtimeSec, mtimeSec);
}

test('derived store LRU evicts inactive and oldest sources first while protecting in-flight entries', (t) => {
  const dir = derivedDir();
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const inactiveOld = path.join('/inactive', 'old.pdf');
  const inactiveTouched = path.join('/inactive', 'touched.pdf');
  const activeOld = path.join('/active', 'active-old.pdf');
  const inFlight = path.join('/inactive', 'in-flight.pdf');

  for (const src of [inactiveOld, inactiveTouched, activeOld, inFlight]) {
    registerDerivedSource(src);
  }
  writeSizedFile(derivedNoteFor(inactiveOld), 3_000, 1_700_000_010);
  writeSizedFile(derivedNoteFor(inactiveTouched), 3_000, 1_700_000_005);
  writeSizedFile(derivedNoteFor(activeOld), 3_000, 1_700_000_001);
  writeSizedFile(derivedNoteFor(inFlight), 3_000, 1_700_000_000);

  // Accessing inactiveTouched bumps its LRU timestamp past inactiveOld.
  noteDerivedAccess(inactiveTouched, 1_800_000_000_000);

  const result = enforceDerivedStoreBudget({
    maxBytes: 10_000,
    targetBytes: 9_000,
    protectedSources: [inFlight],
    isActiveSource: (sourceAbs) => sourceAbs.includes('/active/'),
  });

  // Total was 12,000 -> evicting inactiveOld (3,000) reaches 9,000 target.
  assert.equal(result.evictedSources, 1);
  assert.equal(result.totalBytesAfter, 9_000);
  assert.equal(fs.existsSync(derivedNoteFor(inactiveOld)), false);
  assert.equal(hasRegisteredDerivedSource(inactiveOld), false);
  assert.equal(fs.existsSync(derivedNoteFor(inactiveTouched)), true);
  assert.equal(fs.existsSync(derivedNoteFor(activeOld)), true);
  assert.equal(fs.existsSync(derivedNoteFor(inFlight)), true);
});

test('deleteDerivedForSource also removes .md.batches resume scratch directories', (t) => {
  const dir = derivedDir();
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pdf = path.join('/project', 'resume.pdf');
  registerDerivedSource(pdf);
  const note = derivedNoteFor(pdf);
  const batches = `${note}.batches`;
  writeSizedFile(note, 500, 1_700_000_000);
  writeSizedFile(path.join(batches, 'batch-0001.md'), 500, 1_700_000_000);

  deleteDerivedForSource(pdf);
  assert.equal(fs.existsSync(note), false);
  assert.equal(fs.existsSync(batches), false);
  assert.equal(hasRegisteredDerivedSource(pdf), false);
});

test('content-addressed blobs restore extracted Markdown across external renames without re-running OCR', async (t) => {
  const dir = derivedDir();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-derived-blob-'));
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(root, { recursive: true, force: true });
  });

  const original = path.join(root, 'report.pdf');
  const renamed = path.join(root, 'renamed-report.pdf');
  fs.writeFileSync(original, '%PDF-1.4\nsame binary content\n');
  registerDerivedSource(original);
  const originalNote = derivedNoteFor(original);
  fs.writeFileSync(originalNote, '# Page 1\nExtracted content\n<!-- stashbase-pdf-conversion: complete -->\n');
  await publishDerivedBlobAsync(original, originalNote);
  await flushDerivedManifestAsync();

  // Simulate moving/renaming the file externally in Finder/Explorer (reconcile keeps backing blob).
  fs.renameSync(original, renamed);
  deleteDerivedForSource(original, { purgeUnreferencedBlob: false });
  const restoredNote = derivedNoteFor(renamed);
  assert.equal(fs.existsSync(restoredNote), false);
  const restored = await tryRestoreDerivedFromBlobAsync(renamed, restoredNote);
  assert.equal(restored, true);
  assert.match(fs.readFileSync(restoredNote, 'utf8'), /Extracted content/);
  assert.equal(hasRegisteredDerivedSource(renamed), true);

  // In-app move migrates the derived note directly.
  const movedAgain = path.join(root, 'archive-report.pdf');
  fs.renameSync(renamed, movedAgain);
  assert.equal(migrateDerivedForMove(renamed, movedAgain), true);
  assert.equal(fs.existsSync(derivedNoteFor(movedAgain)), true);
  assert.equal(fs.existsSync(restoredNote), false);

  // Explicit deletion purges the unreferenced backing blob so deleted data does not linger.
  deleteDerivedForSource(movedAgain);
  const copyAfterDelete = path.join(root, 'copy-after-delete.pdf');
  fs.copyFileSync(movedAgain, copyAfterDelete);
  assert.equal(await tryRestoreDerivedFromBlobAsync(copyAfterDelete, derivedNoteFor(copyAfterDelete)), false);
});
