import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { appStateDbPath } from './local-data.ts';
import { checkPreparationStorage, closeStateDb, getConversionStatus, setConversionStatus } from './state-db.ts';

function fixture(t: TestContext): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-storage-check-'));
  const previous = process.env.STASHBASE_LOCAL_DATA_ROOT;
  closeStateDb();
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'app-data');
  t.after(() => {
    closeStateDb();
    if (previous === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  return process.env.STASHBASE_LOCAL_DATA_ROOT;
}

test('startup verifies real JSON persistence, cleans scratch files and preserves cancellation', (t) => {
  const root = fixture(t);
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  const source = path.join(root, 'draft.pdf');
  setConversionStatus(source, 'cancelled');
  closeStateDb();
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  assert.equal(getConversionStatus(source)?.status, 'cancelled');
  assert.deepEqual(fs.readdirSync(root), ['state']);
});

test('unwritable or full app data fails the actual write probe and recovers on the next check', (t) => {
  const root = fixture(t);
  const mkdtemp = fs.mkdtempSync;
  for (const code of ['EACCES', 'ENOSPC']) {
    const failure = t.mock.method(fs, 'mkdtempSync', (...args: Parameters<typeof mkdtemp>) => {
      if (String(args[0]).startsWith(root)) throw Object.assign(new Error('write refused'), { code });
      return mkdtemp(...args);
    });
    const result = checkPreparationStorage();
    assert.equal(result.ok, false);
    if (result.ok) assert.fail('storage fault must not pass');
    assert.equal(result.code, 'PREPARATION_STORAGE_UNAVAILABLE');
    assert.match(result.message, /disk space and write permissions/);
    failure.mock.restore();
  }
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  assert.deepEqual(fs.readdirSync(root), ['state']);
});

test('a healthy scratch database does not hide a corrupt state database or replace its bytes', (t) => {
  const root = fixture(t);
  const database = appStateDbPath();
  fs.mkdirSync(path.dirname(database), { recursive: true });
  fs.writeFileSync(database, 'keep this damaged database for recovery');
  const result = checkPreparationStorage();
  assert.equal(result.ok, false);
  if (result.ok) assert.fail('corrupt state must not pass');
  assert.equal(result.code, 'PREPARATION_STORAGE_UNAVAILABLE');
  assert.equal(fs.readFileSync(database, 'utf8'), 'keep this damaged database for recovery');
  assert.deepEqual(fs.readdirSync(root), ['state']);
  // Simulate an explicit repair of this disposable fixture only.
  fs.rmSync(database);
  assert.deepEqual(checkPreparationStorage(), { ok: true });
});


test('a read-only existing state file fails while the application data directory stays writable', (t) => {
  if (process.platform === 'win32' || process.getuid?.() === 0) {
    t.skip('POSIX permissions require a non-root process');
    return;
  }
  const root = fixture(t);
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  const source = path.join(root, 'draft.pdf');
  setConversionStatus(source, 'cancelled');
  closeStateDb();
  const database = appStateDbPath();
  fs.chmodSync(database, 0o400);
  try {
    const result = checkPreparationStorage();
    assert.equal(result.ok, false);
    if (result.ok) assert.fail('read-only state must not pass');
    assert.equal(result.code, 'PREPARATION_STORAGE_UNAVAILABLE');
  } finally {
    closeStateDb();
    // SQLite sidecars inherit the database mode, so repair their permissions
    // as well. Production checks never chmod or delete user state.
    for (const name of fs.readdirSync(path.dirname(database))) {
      fs.chmodSync(path.join(path.dirname(database), name), 0o600);
    }
  }
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  assert.equal(getConversionStatus(source)?.status, 'cancelled');
});

test('a scratch directory that cannot be removed does not fail a passed check', (t) => {
  const root = fixture(t);
  const rm = fs.rmSync;
  t.mock.method(fs, 'rmSync', (...args: Parameters<typeof rm>) => {
    if (path.basename(String(args[0])).startsWith('.storage-check-')) {
      throw Object.assign(new Error('resource busy or locked'), { code: 'EBUSY' });
    }
    return rm(...args);
  });
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  setConversionStatus(path.join(root, 'draft.pdf'), 'done');
  assert.equal(getConversionStatus(path.join(root, 'draft.pdf'))?.status, 'done', 'the state store stays usable after the check');
});

test('unrecognized future status entries are skipped without wedging preparation storage', (t) => {
  const root = fixture(t);
  const database = appStateDbPath();
  const kept = path.join(root, 'kept.pdf');
  setConversionStatus(kept, 'done');
  const existing = JSON.parse(fs.readFileSync(database, 'utf8')) as Record<string, unknown>;
  const future = path.join(root, 'future.pdf');
  existing[future.toLowerCase()] = { path: future, status: 'future-status', attempts: 1, lastAttemptAt: '2026-12-01T00:00:00.000Z' };
  fs.writeFileSync(database, JSON.stringify(existing));
  closeStateDb();
  assert.deepEqual(checkPreparationStorage(), { ok: true });
  assert.equal(getConversionStatus(kept)?.status, 'done');
  assert.equal(getConversionStatus(future), undefined);
});
