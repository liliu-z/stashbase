/** Current preparation failures/cancellations persisted as atomic JSON. */
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './atomic-write.ts';
import { appDataRoot, appStateDbPath } from './local-data.ts';
import { logger } from './log.ts';
import { filesystemPath } from './filesystem-path.ts';

export type ConversionStatus = 'in-flight' | 'done' | 'failed' | 'cancelled';

export interface ConversionStatusEntry {
  status: ConversionStatus;
  attempts: number;
  lastError?: string;
  lastAttemptAt: string;
  doneAt?: string;
  extractorVersion?: string;
}

interface StoredRecord extends ConversionStatusEntry {
  path: string;
}

type StoredMap = Record<string, StoredRecord>;

type StatusWrite = {
  pathKey: string;
  status: ConversionStatus;
  opts: { error?: string; incrementAttempts?: boolean; extractorVersion?: string };
};

// Failed terminal writes remain pending in this process. Reads fail closed until
// storage is usable, then replay them before discovery can admit more work.
const pendingWrites = new Map<string, Map<string, StatusWrite>>();

let cachedPath: string | null = null;
let cachedRecords: StoredMap | null = null;

export type PreparationStorageCheck =
  | { ok: true }
  | { ok: false; code: 'PREPARATION_STORAGE_UNAVAILABLE'; message: string };

const STORAGE_FAILURE_MESSAGE =
  'Preparation status could not be saved or read. Check free disk space and write permissions for the StashBase application data directory, then restart StashBase. If this continues, report a bug; keep the existing data for recovery.';

function storageFailure(): Extract<PreparationStorageCheck, { ok: false }> {
  return { ok: false, code: 'PREPARATION_STORAGE_UNAVAILABLE', message: STORAGE_FAILURE_MESSAGE };
}

function isValidStatus(value: unknown): value is ConversionStatus {
  return value === 'in-flight' || value === 'done' || value === 'failed' || value === 'cancelled';
}

function parseStoredMap(raw: string): StoredMap {
  const parsed: unknown = JSON.parse(raw);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Preparation status file must contain a JSON object');
  }
  const out: StoredMap = {};
  let skipped = 0;
  for (const [identity, value] of Object.entries(parsed)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      skipped += 1;
      continue;
    }
    const row = value as Record<string, unknown>;
    if (
      typeof row.path !== 'string'
      || !isValidStatus(row.status)
      || typeof row.attempts !== 'number'
      || typeof row.lastAttemptAt !== 'string'
    ) {
      // Skip unrecognized/future status rows instead of locking the whole
      // preparation store on downgrade or forward-schema drift.
      skipped += 1;
      continue;
    }
    out[identity] = {
      path: row.path,
      status: row.status,
      attempts: row.attempts,
      lastAttemptAt: row.lastAttemptAt,
      ...(typeof row.lastError === 'string' && row.lastError ? { lastError: row.lastError } : {}),
      ...(typeof row.doneAt === 'string' && row.doneAt ? { doneAt: row.doneAt } : {}),
      ...(typeof row.extractorVersion === 'string' && row.extractorVersion ? { extractorVersion: row.extractorVersion } : {}),
    };
  }
  if (skipped > 0) {
    logger('state-db').warn(`Skipped ${skipped} unrecognized preparation status entry(ies).`);
  }
  return out;
}

function loadRecords(target: string): StoredMap {
  if (cachedRecords && cachedPath === target) return cachedRecords;
  let records: StoredMap = {};
  if (fs.existsSync(target)) {
    records = parseStoredMap(fs.readFileSync(target, 'utf8'));
  }
  cachedPath = target;
  cachedRecords = records;
  return records;
}

function saveRecords(target: string, records: StoredMap): void {
  if (fs.existsSync(target)) {
    fs.accessSync(target, fs.constants.W_OK);
  }
  writeFileAtomic(target, JSON.stringify(records, null, 2));
}

function ensureStore(): { target: string; records: StoredMap } {
  const target = appStateDbPath();
  try {
    const records = loadRecords(target);
    const pending = pendingWrites.get(target);
    if (pending && pending.size > 0) {
      for (const write of pending.values()) {
        applyWrite(records, write);
      }
      saveRecords(target, records);
      pending.clear();
      pendingWrites.delete(target);
    }
    return { target, records };
  } catch (cause: unknown) {
    closeStateDb();
    throw new Error(STORAGE_FAILURE_MESSAGE, { cause });
  }
}

/** Verify app data directory writability and existing status file health
 *  without modifying user state. */
export function checkPreparationStorage(): PreparationStorageCheck {
  let temporary: string | undefined;
  try {
    try {
      fs.mkdirSync(appDataRoot(), { recursive: true });
      temporary = fs.mkdtempSync(path.join(appDataRoot(), '.storage-check-'));
      const probeFile = path.join(temporary, 'probe.json');
      fs.writeFileSync(probeFile, '{"ok":true}', 'utf8');
      if (fs.readFileSync(probeFile, 'utf8') !== '{"ok":true}') {
        throw new Error('Local storage round trip failed');
      }
      const target = appStateDbPath();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      if (fs.existsSync(target)) {
        fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK);
        loadRecords(target);
      } else {
        loadRecords(target);
      }
    } finally {
      if (temporary) {
        try { fs.rmSync(temporary, { recursive: true, force: true }); }
        catch (error) { logger('preparation-storage').warn(`Could not remove the storage check scratch directory ${temporary}:`, error); }
      }
    }
    return { ok: true };
  } catch (cause) {
    closeStateDb();
    const failure = storageFailure();
    logger('preparation-storage').warn(failure.message, cause);
    return failure;
  }
}

export function closeStateDb(): void {
  cachedPath = null;
  cachedRecords = null;
}

function toPublicEntry(record: StoredRecord, includeExtractorVersion = false): ConversionStatusEntry {
  return {
    status: record.status,
    attempts: record.attempts,
    lastAttemptAt: record.lastAttemptAt,
    ...(record.lastError ? { lastError: record.lastError } : {}),
    ...(record.doneAt ? { doneAt: record.doneAt } : {}),
    ...(includeExtractorVersion && record.extractorVersion ? { extractorVersion: record.extractorVersion } : {}),
  };
}

function applyWrite(records: StoredMap, { pathKey, status, opts }: StatusWrite): void {
  const sourcePath = filesystemPath.absolute(pathKey);
  const identity = filesystemPath.identity(sourcePath);
  const prev = records[identity];
  const now = new Date().toISOString();
  records[identity] = {
    path: prev?.path ?? sourcePath,
    status,
    attempts: opts.incrementAttempts ? (prev?.attempts ?? 0) + 1 : (prev?.attempts ?? 1),
    lastAttemptAt: now,
    ...(opts.error ? { lastError: opts.error } : {}),
    ...(status === 'done' ? { doneAt: now } : {}),
    ...(opts.extractorVersion ? { extractorVersion: opts.extractorVersion } : {}),
  };
}

export function readConversionStatusMap(): Record<string, ConversionStatusEntry> {
  const { records } = ensureStore();
  const sorted = Object.values(records).sort((a, b) => a.path.localeCompare(b.path));
  const out: Record<string, ConversionStatusEntry> = {};
  for (const record of sorted) {
    out[record.path] = toPublicEntry(record);
  }
  return out;
}

export function getConversionStatus(pathKey: string): ConversionStatusEntry | undefined {
  const { records } = ensureStore();
  const record = records[filesystemPath.identity(pathKey)];
  return record ? toPublicEntry(record, true) : undefined;
}

export function setConversionStatus(pathKey: string, status: ConversionStatus, opts: StatusWrite['opts'] = {}): void {
  const target = appStateDbPath();
  let pending = pendingWrites.get(target);
  if (!pending) { pending = new Map(); pendingWrites.set(target, pending); }
  pending.set(filesystemPath.identity(pathKey), { pathKey, status, opts });
  ensureStore();
}

/** Records the first observed runtime for old failures, or claims one retry on
 *  a different runtime before any native work starts. */
export function recordExtractorVersion(pathKey: string, version: string, previous: string | null): boolean {
  const { target, records } = ensureStore();
  const identity = filesystemPath.identity(pathKey);
  const record = records[identity];
  if (!record || record.status !== 'failed') return false;
  const current = record.extractorVersion ?? null;
  if (current !== previous) return false;
  record.extractorVersion = version;
  try {
    saveRecords(target, records);
  } catch (cause) {
    closeStateDb();
    throw new Error(STORAGE_FAILURE_MESSAGE, { cause });
  }
  return true;
}

export function clearConversionStatus(pathKey: string): void {
  const { target, records } = ensureStore();
  const identity = filesystemPath.identity(pathKey);
  if (!(identity in records)) return;
  delete records[identity];
  try {
    saveRecords(target, records);
  } catch (cause) {
    closeStateDb();
    throw new Error(STORAGE_FAILURE_MESSAGE, { cause });
  }
}

export function clearConversionStatusUnder(pathKey: string, excludedRoots: readonly string[] = []): void {
  const { target, records } = ensureStore();
  let changed = false;
  for (const identity of Object.keys(records)) {
    if (
      filesystemPath.contains(pathKey, identity)
      && !excludedRoots.some((root) => filesystemPath.contains(root, identity))
    ) {
      delete records[identity];
      changed = true;
    }
  }
  if (!changed) return;
  try {
    saveRecords(target, records);
  } catch (cause) {
    closeStateDb();
    throw new Error(STORAGE_FAILURE_MESSAGE, { cause });
  }
}

export function listConversionStatus(status: ConversionStatus): Array<{ path: string; entry: ConversionStatusEntry }> {
  const { records } = ensureStore();
  return Object.values(records)
    .filter((record) => record.status === status)
    .sort((a, b) => a.path.localeCompare(b.path))
    .map((record) => ({ path: record.path, entry: toPublicEntry(record) }));
}
