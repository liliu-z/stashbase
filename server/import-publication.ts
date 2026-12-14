/**
 * Atomic publication for one disk-staged import.
 *
 * The interface hides cross-device copying, cancellation cleanup, and
 * writable path policy from HTTP routes.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { resolveWritableUnderAsync } from './file-paths.ts';
import { withProjectPathLock } from './project-path-lock.ts';

const PUBLICATION_RECOVERY_SUFFIX = '.publication.json';
const PUBLICATION_TEMPORARY_PREFIX = '.sb-import-';
const PUBLICATION_TEMPORARY_NONCE_PATTERN = /^[0-9a-f]{16}$/u;

interface FileIdentity {
  device: string;
  inode: string;
}

interface PublicationRecoveryRecord {
  schemaVersion: 1;
  pid: number;
  createdAt: number;
  stagedPath: string;
  targetPath: string;
  temporaryPath: string;
  reservation?: FileIdentity;
  committed?: true;
}

export interface PublishedImport {
  path: string;
}

export async function publishStagedImport(input: {
  folderRoot: string;
  relativePath: string;
  stagedPath: string;
  signal: AbortSignal;
}): Promise<PublishedImport> {
  const target = await resolveWritableUnderAsync(input.folderRoot, input.relativePath, 'upload path');
  return withProjectPathLock([{ path: target, kind: 'entry' }], async () => {
    await fs.promises.mkdir(path.dirname(target), { recursive: true });
    await resolveWritableUnderAsync(input.folderRoot, input.relativePath, 'upload path');
    const tmp = path.join(
      path.dirname(target),
      `${PUBLICATION_TEMPORARY_PREFIX}${process.pid}-${randomBytes(8).toString('hex')}.tmp`,
    );
    try {
      // The OS staging root can be on another device, so first finish the write
      // in a same-directory temporary file rather than relying on a cross-device
      // rename. Publication below never replaces a destination created meanwhile.
      await pipeline(
        fs.createReadStream(input.stagedPath),
        fs.createWriteStream(tmp, { flags: 'wx' }),
        { signal: input.signal },
      );
      if (input.signal.aborted) throw input.signal.reason ?? new Error('upload request closed');
      // `rename` replaces an existing destination on POSIX. Collision planning
      // happens before this potentially long copy, so another window/process can
      // create the target in the meantime. A same-filesystem hard link is the
      // preferred no-clobber primitive: it atomically exposes the completed inode
      // and fails with EEXIST instead of destroying user bytes.
      await publishNoClobber(tmp, target, input.stagedPath, input.signal);
      try { await fs.promises.rm(tmp, { force: true }); } catch { /* hidden duplicate; target is safely published */ }
    } catch (err) {
      try { await fs.promises.rm(tmp, { force: true }); } catch { /* best-effort partial cleanup */ }
      throw err;
    }
    return { path: target };
  });
}

const LINK_UNSUPPORTED_CODES = new Set([
  'EACCES',
  'EPERM',
  'EXDEV',
  'ENOSYS',
  'ENOTSUP',
  'EOPNOTSUPP',
]);

async function publishNoClobber(
  tmp: string,
  target: string,
  stagedPath: string,
  signal: AbortSignal,
): Promise<void> {
  try {
    await fs.promises.link(tmp, target);
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (!code || !LINK_UNSUPPORTED_CODES.has(code)) throw err;
    await publishWithoutHardLinks(tmp, target, stagedPath, signal);
  }
}

/** exFAT/FAT and some network filesystems cannot create hard links. Reserve
 * the target with `wx`, record its identity, and stream the already-complete
 * same-directory temporary through that owned handle. This is the portable
 * no-clobber primitive: Node's Windows rename replaces an existing target,
 * so it cannot safely commit the temporary. The durable record distinguishes
 * an abandoned partial reservation from a synced committed target. */
async function publishWithoutHardLinks(
  tmp: string,
  target: string,
  stagedPath: string,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) throw signal.reason ?? new Error('upload request closed');
  const recordPath = `${stagedPath}${PUBLICATION_RECOVERY_SUFFIX}`;
  const record: PublicationRecoveryRecord = {
    schemaVersion: 1,
    pid: process.pid,
    createdAt: Date.now(),
    stagedPath,
    targetPath: target,
    temporaryPath: tmp,
  };
  await appendRecoveryRecord(recordPath, record, 'wx');

  let reservation: FileIdentity | undefined;
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(target, 'wx');
    reservation = identityForStat(await handle.stat());
    await appendRecoveryRecord(recordPath, { ...record, reservation }, 'a');
    if (signal.aborted) throw signal.reason ?? new Error('upload request closed');
    await pipeline(
      fs.createReadStream(tmp),
      handle.createWriteStream({ autoClose: true, flush: true }),
      { signal },
    );
    handle = undefined;
    if (signal.aborted) throw signal.reason ?? new Error('upload request closed');

    const publishedIdentity = identityForStat(await fs.promises.stat(target));
    if (!sameIdentity(publishedIdentity, reservation)) {
      const collision = new Error(`upload target changed during publication: ${target}`) as NodeJS.ErrnoException;
      collision.code = 'EEXIST';
      throw collision;
    }
    await appendRecoveryRecord(recordPath, { ...record, reservation, committed: true }, 'a');
  } catch (err: unknown) {
    try { await handle?.close(); } catch { /* continue identity-safe cleanup */ }
    let cleanupComplete = true;
    if (reservation) {
      try { await removeIfIdentityMatches(target, reservation); }
      catch { cleanupComplete = false; }
    }
    if (cleanupComplete) {
      try { await fs.promises.rm(recordPath, { force: true }); } catch { /* startup recovery will retry */ }
    }
    throw err;
  }

  try { await fs.promises.rm(recordPath, { force: true }); } catch { /* committed stream is recovery-safe */ }
}

async function appendRecoveryRecord(
  recordPath: string,
  record: PublicationRecoveryRecord,
  flag: 'wx' | 'a',
): Promise<void> {
  const handle = await fs.promises.open(recordPath, flag, 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(record)}\n`, 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function removeIfIdentityMatches(target: string, identity: FileIdentity): Promise<void> {
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(target); }
  catch (err: unknown) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return;
    throw err;
  }
  if (sameIdentity(identityForStat(stat), identity)) {
    await fs.promises.rm(target, { force: true });
  }
}

/** Startup recovery for one dead upload owner's fallback publication. A
 * matching recorded reservation is incomplete and removed. A committed
 * stream, different identity, or target whose identity was never durably
 * recorded is preserved because recovery cannot prove that it owns the path. */
export function recoverInterruptedPublication(recordPath: string): void {
  const record = readRecoveryRecord(recordPath);
  validateRecoveryRecord(recordPath, record);
  if (record.committed) {
    // The owned target was fully written and synced before this marker.
  } else if (record.reservation) {
    try {
      const targetIdentity = identityForStat(fs.statSync(record.targetPath));
      if (sameIdentity(targetIdentity, record.reservation)) {
        fs.rmSync(record.targetPath, { force: true });
      }
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
  }
  fs.rmSync(record.temporaryPath, { force: true });
  fs.rmSync(recordPath, { force: true });
}

function readRecoveryRecord(recordPath: string): PublicationRecoveryRecord {
  let latest: PublicationRecoveryRecord | null = null;
  for (const line of fs.readFileSync(recordPath, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const candidate = JSON.parse(line) as unknown;
      if (isRecoveryRecord(candidate)) latest = candidate;
    } catch {
      // Records are append-only JSON lines. A process crash can truncate only
      // the final line; the previous complete line remains authoritative.
    }
  }
  if (!latest) throw new Error(`invalid import publication recovery record: ${recordPath}`);
  return latest;
}

function isRecoveryRecord(value: unknown): value is PublicationRecoveryRecord {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<PublicationRecoveryRecord>;
  return record.schemaVersion === 1
    && Number.isSafeInteger(record.pid) && (record.pid ?? 0) > 0
    && typeof record.createdAt === 'number' && Number.isFinite(record.createdAt)
    && typeof record.stagedPath === 'string'
    && typeof record.targetPath === 'string'
    && typeof record.temporaryPath === 'string'
    && (record.committed === undefined || (record.committed === true && record.reservation !== undefined))
    && (record.reservation === undefined || (
      typeof record.reservation?.device === 'string'
      && typeof record.reservation?.inode === 'string'
    ));
}

function validateRecoveryRecord(recordPath: string, record: PublicationRecoveryRecord): void {
  if (path.resolve(recordPath) !== path.resolve(`${record.stagedPath}${PUBLICATION_RECOVERY_SUFFIX}`)) {
    throw new Error('import publication recovery path mismatch');
  }
  if (!path.isAbsolute(record.targetPath) || !path.isAbsolute(record.temporaryPath)) {
    throw new Error('import publication recovery paths must be absolute');
  }
  if (path.dirname(record.targetPath) !== path.dirname(record.temporaryPath)) {
    throw new Error('import publication temporary must share the target directory');
  }
  const temporaryName = path.basename(record.temporaryPath);
  const expectedPrefix = `${PUBLICATION_TEMPORARY_PREFIX}${record.pid}-`;
  if (
    !temporaryName.startsWith(expectedPrefix)
    || !temporaryName.endsWith('.tmp')
    || !PUBLICATION_TEMPORARY_NONCE_PATTERN.test(
      temporaryName.slice(expectedPrefix.length, -'.tmp'.length),
    )
  ) {
    throw new Error('import publication temporary identity mismatch');
  }
}

function identityForStat(stat: fs.Stats): FileIdentity {
  return { device: String(stat.dev), inode: String(stat.ino) };
}

function sameIdentity(left: FileIdentity, right: FileIdentity): boolean {
  return left.device === right.device && left.inode === right.inode;
}

/** One entry created by a directory publication, tracked for safe rollback. */
export interface PublishedEntry {
  path: string;
  stat: fs.BigIntStats;
  /** SHA-256 of regular-file bytes we published, when recorded. */
  sha256?: string;
  children: PublishedEntry[];
}

function samePublishedIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return a.ino !== 0n && a.dev === b.dev && a.ino === b.ino
    && a.birthtimeNs === b.birthtimeNs;
}

export async function publishedPathExists(target: string): Promise<boolean> {
  try {
    await fs.promises.lstat(target);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
    return true;
  }
}

async function sha256File(filePath: string): Promise<string> {
  const bytes = await fs.promises.readFile(filePath);
  return createHash('sha256').update(bytes).digest('hex');
}

async function assertPublishedAncestors(
  ancestors: readonly PublishedEntry[],
  onReplaced: () => Error,
): Promise<void> {
  for (const ancestor of ancestors) {
    let current: fs.BigIntStats;
    try {
      current = await fs.promises.lstat(ancestor.path, { bigint: true });
    } catch {
      throw onReplaced();
    }
    if (!current.isDirectory() || !samePublishedIdentity(ancestor.stat, current)) {
      throw onReplaced();
    }
  }
}

export async function createPublishedDirectory(
  dirPath: string,
  parent: PublishedEntry | undefined,
  ancestors: readonly PublishedEntry[],
  onReplaced: () => Error,
): Promise<PublishedEntry> {
  await assertPublishedAncestors(ancestors, onReplaced);
  await fs.promises.mkdir(dirPath);
  const stat = await fs.promises.lstat(dirPath, { bigint: true });
  const entry: PublishedEntry = { path: dirPath, stat, children: [] };
  parent?.children.push(entry);
  return entry;
}

export async function ensurePublishedDirectoryPath(
  root: PublishedEntry,
  relativeDir: string,
  dirMap: Map<string, PublishedEntry>,
  ancestors: PublishedEntry[],
  onReplaced: () => Error,
): Promise<PublishedEntry> {
  const parts = relativeDir.split('/').filter(Boolean);
  let current = root;
  let rel = '';
  for (const part of parts) {
    rel = rel ? `${rel}/${part}` : part;
    const existing = dirMap.get(rel);
    if (existing) {
      current = existing;
      continue;
    }
    const chain = ancestorChainFor(root, rel, dirMap);
    const created = await createPublishedDirectory(
      path.join(current.path, part),
      current,
      chain,
      onReplaced,
    );
    dirMap.set(rel, created);
    current = created;
  }
  void ancestors;
  return current;
}

function ancestorChainFor(
  root: PublishedEntry,
  rel: string,
  dirMap: Map<string, PublishedEntry>,
): PublishedEntry[] {
  const chain: PublishedEntry[] = [root];
  const parts = rel.split('/').filter(Boolean);
  let prefix = '';
  for (let i = 0; i < parts.length - 1; i += 1) {
    prefix = prefix ? `${prefix}/${parts[i]}` : parts[i]!;
    const entry = dirMap.get(prefix);
    if (entry) chain.push(entry);
  }
  return chain;
}

export async function writePublishedFile(
  filePath: string,
  content: string,
  parent: PublishedEntry,
  ancestors: readonly PublishedEntry[],
  onReplaced: () => Error,
): Promise<PublishedEntry> {
  await assertPublishedAncestors(ancestors, onReplaced);
  const bytes = Buffer.from(content, 'utf8');
  await fs.promises.writeFile(filePath, bytes, { flag: 'wx' });
  const stat = await fs.promises.lstat(filePath, { bigint: true });
  const entry: PublishedEntry = {
    path: filePath,
    stat,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    children: [],
  };
  parent.children.push(entry);
  return entry;
}

export async function copyPublishedFile(
  sourcePath: string,
  destinationPath: string,
  parent: PublishedEntry,
  ancestors: readonly PublishedEntry[],
  onReplaced: () => Error,
): Promise<PublishedEntry> {
  await assertPublishedAncestors(ancestors, onReplaced);
  const sha256 = await sha256File(sourcePath);
  await fs.promises.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
  const stat = await fs.promises.lstat(destinationPath, { bigint: true });
  const entry: PublishedEntry = { path: destinationPath, stat, sha256, children: [] };
  parent.children.push(entry);
  return entry;
}

/**
 * Rolls back only entries whose filesystem identity (and, for regular files,
 * metadata and recorded content digest) still match what this publication
 * created. Directories are removed non-recursively so any externally added,
 * edited, or replaced content is preserved intact.
 */
export async function rollbackPublishedEntry(entry: PublishedEntry): Promise<void> {
  try {
    const current = await fs.promises.lstat(entry.path, { bigint: true });
    if (!samePublishedIdentity(entry.stat, current)) return;
    if (entry.stat.isDirectory()) {
      for (let i = entry.children.length - 1; i >= 0; i -= 1) {
        await rollbackPublishedEntry(entry.children[i]!);
      }
      await fs.promises.rmdir(entry.path);
    } else if (entry.stat.isSymbolicLink()) {
      if (current.isSymbolicLink()) await fs.promises.unlink(entry.path);
    } else if (
      current.isFile() &&
      current.size === entry.stat.size &&
      current.mtimeNs === entry.stat.mtimeNs &&
      current.mode === entry.stat.mode
    ) {
      if (entry.sha256 && (await sha256File(entry.path)) !== entry.sha256) return;
      await fs.promises.unlink(entry.path);
    }
  } catch {
    /* Preserve ambiguous or changed paths; the creation/import failure is authoritative. */
  }
}
