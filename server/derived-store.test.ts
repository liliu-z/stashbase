import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  deleteDerivedForSource,
  derivedBundleFor,
  derivedDir,
  derivedNoteFor,
  enforceDerivedStoreBudget,
  hasRegisteredDerivedSource,
  noteDerivedAccess,
  registerDerivedSource,
} from './derived-store.ts';

function writeSizedFile(filePath: string, bytes: number, mtimeSec: number): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
  fs.utimesSync(filePath, mtimeSec, mtimeSec);
}

test('derived store budget reclaims legacy _files bundles before evicting searchable text', (t) => {
  const dir = derivedDir();
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const pdfA = path.join(os.tmpdir(), 'derived-budget-a.pdf');
  const pdfB = path.join(os.tmpdir(), 'derived-budget-b.pdf');
  registerDerivedSource(pdfA);
  registerDerivedSource(pdfB);

  writeSizedFile(derivedNoteFor(pdfA), 1_000, 1_700_000_000);
  writeSizedFile(path.join(derivedBundleFor(pdfA), 'fig-1.png'), 8_000, 1_700_000_000);
  writeSizedFile(derivedNoteFor(pdfB), 1_000, 1_700_000_100);

  const result = enforceDerivedStoreBudget({ maxBytes: 5_000, targetBytes: 4_000 });
  assert.equal(result.evictedLegacyBundles, 1);
  assert.equal(result.evictedSources, 0);
  assert.equal(fs.existsSync(derivedBundleFor(pdfA)), false);
  assert.equal(fs.existsSync(derivedNoteFor(pdfA)), true);
  assert.equal(fs.existsSync(derivedNoteFor(pdfB)), true);
  assert.equal(hasRegisteredDerivedSource(pdfA), true);
  assert.equal(result.totalBytesAfter, 2_000);
});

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
