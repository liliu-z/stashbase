import type { QuotaProjection } from "../../shared/protocols/http/file-sync.ts";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { isSensitiveAgentReadPath } from "../sensitive-path.ts";
import {
  readAppConfigStrict,
  syncAccountEpoch,
  syncProjectRemovals,
  type SyncProjectRemoval,
} from "../app-config.ts";
import { filesystemPath } from "../filesystem-path.ts";
import { contentDigest } from "../cloud-upload/digest.ts";
import {
  identifyRoot,
  overlaps,
  verifyRoot,
  probeEntryIdentity,
  placeholderFor,
  hasNativeSpelling,
  fileObservationVersion,
  comparisonRules,
  comparisonKey,
  type PathRules,
  type RootIdentity,
} from "../cloud-upload/root-identity.ts";
import {
  eligiblePath,
  inspectProjectScope,
  inspectProjectScopeAsync,
  scopeInputs,
  permitsPath,
  permitsScopePath,
  relativeContains,
  type ProjectScope,
} from "./scope.ts";
import { MAX_SYNC_FILE_BYTES, wirePath, placeholderTarget, addPotentialShareCandidate } from "./policy.ts";
import type { ShareCandidates } from "../../shared/protocols/http/file-sync-share.ts";
import type { RemoteChange } from "./protocol.ts";

/** A remote tombstone waiting for a completed pull frontier. */
export interface PendingRemoteDelete {
  path: string;
  version: string;
}

export interface BindingScope {
  id: string;
  account: string;
  device: string;
  project: string;
  generation: number;
}
// The existing SQLite recovery gate is binding-scoped. 0 is normal, 1 is
// recoverable after review, and retrieval is held until explicit disconnect.
export const RETRIEVE_ONLY = 2;
export interface Binding extends BindingScope, RootIdentity {
  mode: "active" | "paused";
  policy: string[];
  pathRules: PathRules | null;
  removalFence: string;
  membershipPaths: string[];
  syncEpoch: string | null;
  comparisonId: string;
  lastSeq: string;
  bootstrapThrough: string | null;
  bootstrapPending: number;
  catchupPending: number;
  recovering: number;
  dirty: number;
  changeCounter: number;
  health: "ready" | "unavailable" | "review" | "staging";
}
/** Filesystem spelling and the portable wire key have distinct roles. */
export interface LocalEntry {
  nativePath: string;
  path: string;
  digest: string;
  size: number;
  identity: string;
  observation: string;
  state: "live" | "missing" | "held";
  seen: string;
}
export interface Baseline {
  path: string;
  nativePath: string;
  version: string;
  digest: string | null;
  size: number;
}
export type LocalMutation =
  | {
      kind: "upsert";
      path: string;
      nativePath: string;
      expectedVersion: string;
      digest: string;
      size: number;
    }
  | {
      kind: "delete";
      path: string;
      nativePath: string;
      expectedVersion: string;
    };
export interface Submission {
  id: string;
  epoch: string;
  comparisonId: string;
  path: string;
  nativePath: string;
  expectedVersion: string;
  attempted: number;
  digest: string | null;
  size: number;
}
export interface DeleteReview {
  paths: { path: string; expectedVersion: string }[];
  baselineCount: number;
}
export interface SyncRetryWindow {
  retryAt: number;
  failures: number;
}
export interface QuotaBlock {
  projectedUsage?: QuotaProjection;
  work: string;
  usage: string;
  exceeded: ("projects" | "files" | "bytes")[];
}
export interface MoveGuard {
  source: string;
  destination: string;
  expectedVersion: string;
}
export class SyncStagingLimitError extends Error {}
export interface ApplyRecord {
  path: string;
  nativePath: string;
  epoch: string;
  comparisonId: string;
  version: string;
  expectedDigest: string | null;
  resultDigest: string | null;
  size: number;
  conflictPath: string | null;
  previousSnapshot: string | null;
  stagedSnapshot: string | null;
}

export { contentDigest };
function validateRelative(relative: string): void {
  if (
    !relative ||
    relative.includes("\\") ||
    path.posix.isAbsolute(relative) ||
    relative.split("/").some((part) => !part || part === "." || part === "..")
  )
    throw new Error("Invalid Sync relative path");
}
const validCounter = /^(0|[1-9][0-9]{0,18})$/;
export function assertCounter(counter: string, positive = false): void {
  if (
    !validCounter.test(counter) ||
    BigInt(counter) > 9223372036854775807n ||
    (positive && counter === "0")
  )
    throw new Error("Invalid Sync counter");
}
const digestPattern = /^[0-9a-f]{64}$/;
function validateBaseline(row: Baseline): void {
  assertCounter(row.version, true);
  if (
    wirePath(row.nativePath) !== row.path ||
    !Number.isSafeInteger(row.size) ||
    row.size < 0 ||
    row.size > MAX_SYNC_FILE_BYTES ||
    (row.digest === null ? row.size !== 0 : !digestPattern.test(row.digest))
  )
    throw new Error("Invalid Sync baseline");
}
function conflictingPaths(paths: readonly string[]): Set<string> {
  const seen = new Set<string>(),
    collisions = new Set<string>();
  for (const key of paths) {
    if (seen.has(key)) collisions.add(key);
    seen.add(key);
  }
  for (const key of seen) {
    let slash = key.indexOf("/");
    while (slash !== -1) {
      const parent = key.slice(0, slash);
      if (seen.has(parent)) {
        collisions.add(parent);
        collisions.add(key);
      }
      slash = key.indexOf("/", slash + 1);
    }
  }
  return collisions;
}
const SCHEMA = `
CREATE TABLE sync_bindings (id TEXT PRIMARY KEY, account TEXT NOT NULL, device TEXT NOT NULL, project TEXT NOT NULL,
 root TEXT NOT NULL, canonical TEXT NOT NULL, physical TEXT NOT NULL, ancestors TEXT NOT NULL,
 generation INTEGER NOT NULL, mode TEXT NOT NULL, policy TEXT NOT NULL,
 syncEpoch TEXT, comparisonId TEXT NOT NULL DEFAULT '', lastSeq TEXT NOT NULL DEFAULT '0', bootstrapThrough TEXT,
 bootstrapPending INTEGER NOT NULL DEFAULT 1, catchupPending INTEGER NOT NULL DEFAULT 1, recovering INTEGER NOT NULL DEFAULT 0,
 dirty INTEGER NOT NULL DEFAULT 1, changeCounter INTEGER NOT NULL DEFAULT 0,
 health TEXT NOT NULL DEFAULT 'ready', pathRules TEXT, removalFence TEXT NOT NULL, membershipPaths TEXT NOT NULL, UNIQUE(account, project));
CREATE TABLE sync_baseline (binding TEXT NOT NULL REFERENCES sync_bindings(id), path TEXT NOT NULL,
 nativePath TEXT NOT NULL, version TEXT NOT NULL, digest TEXT, size INTEGER NOT NULL, PRIMARY KEY(binding,path));
CREATE TABLE local_files (binding TEXT NOT NULL REFERENCES sync_bindings(id), nativePath TEXT NOT NULL,
 path TEXT NOT NULL, digest TEXT NOT NULL, size INTEGER NOT NULL, identity TEXT NOT NULL, observation TEXT NOT NULL,
 state TEXT NOT NULL, seen TEXT NOT NULL, PRIMARY KEY(binding,nativePath));
CREATE INDEX local_files_wire_path ON local_files(binding,path);
CREATE INDEX local_files_identity ON local_files(binding,identity,state);
CREATE TABLE scan_skip (binding TEXT NOT NULL REFERENCES sync_bindings(id), nativePath TEXT NOT NULL, reason TEXT NOT NULL,
 seen TEXT NOT NULL, PRIMARY KEY(binding,nativePath));
CREATE TABLE snapshot (binding TEXT NOT NULL REFERENCES sync_bindings(id), digest TEXT NOT NULL, bytes BLOB NOT NULL, PRIMARY KEY(binding,digest));
CREATE TABLE submission (binding TEXT NOT NULL REFERENCES sync_bindings(id), id TEXT NOT NULL, epoch TEXT NOT NULL, comparisonId TEXT NOT NULL,
 path TEXT NOT NULL, nativePath TEXT NOT NULL, expectedVersion TEXT NOT NULL, digest TEXT, size INTEGER NOT NULL, attempted INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(binding,path), FOREIGN KEY(binding,digest) REFERENCES snapshot(binding,digest));
CREATE TABLE apply_recovery (binding TEXT NOT NULL REFERENCES sync_bindings(id), path TEXT NOT NULL, intent TEXT NOT NULL,
 PRIMARY KEY(binding,path));
CREATE TABLE scope_hold (binding TEXT NOT NULL REFERENCES sync_bindings(id), path TEXT NOT NULL, PRIMARY KEY(binding,path));
CREATE TABLE session_fence (singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch TEXT NOT NULL);
PRAGMA user_version=4;`;

function readBinding(row: Record<string, unknown>): Binding {
  return {
    ...row,
    ancestors: JSON.parse(String(row.ancestors)),
    policy: JSON.parse(String(row.policy)),
    pathRules: row.pathRules === null ? null : JSON.parse(String(row.pathRules)),
    membershipPaths: JSON.parse(String(row.membershipPaths)),
  } as unknown as Binding;
}
export interface PublicationIntent {
  account: string;
  root: string;
  physical: string;
  name: string;
  review: string;
  operationId: string;
  createdAt: number;
  replaySupported: number;
  project: string | null;
}
export class InactiveSyncBindingError extends Error {}
export class LocalSyncStore {
  private readonly db: DatabaseSync;
  private readonly filename: string;
  private readonly marker: string;
  private readonly databaseIdentity: string;
  private closed = false;
  private configuredRoots?: () => readonly string[];
  private readonly accountEpoch = syncAccountEpoch;
  private readonly scopeFingerprints = new Map<string, string>();
  constructor(
    readonly directory: string,
    private readonly maxSnapshotBytes = 512 * 1024 * 1024,
  ) {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = path.join(directory, "sync.sqlite");
    this.filename = filename;
    const marker = path.join(directory, "registry-initialized");
    this.marker = marker;
    const existing = fs.existsSync(filename);
    if (!existing) {
      // An initialized registry must never silently recreate after metadata loss.
      fs.writeFileSync(marker, "path-v1\n", {
        flag: "wx",
        mode: 0o600,
        flush: true,
      });
    } else {
      if (!fs.existsSync(marker) || fs.readFileSync(marker, "utf8") !== "path-v1\n")
        throw new Error("Sync registry requires reviewed re-link or export");
    }
    this.db = new DatabaseSync(filename);
    try {
      const stat = fs.statSync(filename, { bigint: true });
      this.databaseIdentity = `${stat.dev}:${stat.ino}`;
      this.db.exec(
        "PRAGMA foreign_keys=ON; PRAGMA busy_timeout=25; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;",
      );
      if (!existing) this.transaction(() => this.db.exec(SCHEMA));
      const version = this.db.prepare("PRAGMA user_version").get()?.user_version;
      const check = this.db.prepare("PRAGMA quick_check(1)").get()?.quick_check;
      if (version !== 4 || check !== "ok" || this.db.prepare("PRAGMA foreign_key_check").get())
        throw new Error("Sync registry requires reviewed recovery");
      this.db.exec(`CREATE TABLE IF NOT EXISTS publication_intent (
        account TEXT NOT NULL, root TEXT NOT NULL, physical TEXT NOT NULL, name TEXT NOT NULL,
        review TEXT NOT NULL, operationId TEXT NOT NULL, createdAt INTEGER NOT NULL,
        replaySupported INTEGER NOT NULL, project TEXT, PRIMARY KEY(account,root));
        CREATE TABLE IF NOT EXISTS detached_recovery (
        account TEXT NOT NULL, root TEXT NOT NULL, physical TEXT NOT NULL,
        digest TEXT NOT NULL, nativePath TEXT NOT NULL, bytes BLOB NOT NULL,
        PRIMARY KEY(account,root,physical,digest));
        CREATE TABLE IF NOT EXISTS delete_review (binding TEXT PRIMARY KEY REFERENCES sync_bindings(id),review TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS deferred_hold (binding TEXT NOT NULL REFERENCES sync_bindings(id),path TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(binding,path));
        CREATE TABLE IF NOT EXISTS local_directories (binding TEXT NOT NULL REFERENCES sync_bindings(id),nativePath TEXT NOT NULL,identity TEXT NOT NULL,seen TEXT NOT NULL,PRIMARY KEY(binding,nativePath,identity));
        CREATE INDEX IF NOT EXISTS local_directory_identity ON local_directories(binding,identity);
        CREATE TABLE IF NOT EXISTS remote_pending (binding TEXT NOT NULL REFERENCES sync_bindings(id),path TEXT NOT NULL,version TEXT NOT NULL,live TEXT,PRIMARY KEY(binding,path))`);
      this.db.exec(`CREATE TABLE IF NOT EXISTS transfer_retry (
        account TEXT PRIMARY KEY, retryAt INTEGER NOT NULL, failures INTEGER NOT NULL);
        CREATE TABLE IF NOT EXISTS quota_block (
        binding TEXT NOT NULL REFERENCES sync_bindings(id) ON DELETE CASCADE,
        category TEXT NOT NULL, evidence TEXT NOT NULL, PRIMARY KEY(binding,category));
        CREATE TABLE IF NOT EXISTS move_guard (
        binding TEXT NOT NULL REFERENCES sync_bindings(id) ON DELETE CASCADE,
        source TEXT NOT NULL, destination TEXT NOT NULL, expectedVersion TEXT NOT NULL,
        PRIMARY KEY(binding,source))`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
  private verifyRegistry(): void {
    if (this.closed || !fs.existsSync(this.marker))
      throw new Error("Sync registry requires reviewed recovery");
    const stat = fs.statSync(this.filename, { bigint: true });
    if (`${stat.dev}:${stat.ino}` !== this.databaseIdentity)
      throw new Error("Sync registry requires reviewed recovery");
  }
  private transaction<T>(work: () => T): T {
    this.verifyRegistry();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }
  publication(account: string, root: string): PublicationIntent | undefined {
    this.verifyRegistry();
    return this.db.prepare("SELECT * FROM publication_intent WHERE account=? AND root=?")
      .get(account, root) as unknown as PublicationIntent | undefined;
  }
  publications(account: string): PublicationIntent[] {
    this.verifyRegistry();
    return this.db.prepare("SELECT * FROM publication_intent WHERE account=?")
      .all(account) as unknown as PublicationIntent[];
  }
  clearRetiredPublication(account: string, project: string): void {
    this.transaction(() => {
      this.db.prepare("DELETE FROM publication_intent WHERE account=? AND project=?").run(account, project);
    });
  }
  savePublication(intent: PublicationIntent): void {
    this.transaction(() => {
      this.db.prepare(`INSERT INTO publication_intent
        (account,root,physical,name,review,operationId,createdAt,replaySupported,project)
        VALUES (?,?,?,?,?,?,?,?,?)`).run(intent.account, intent.root, intent.physical, intent.name,
          intent.review, intent.operationId, intent.createdAt, intent.replaySupported, intent.project);
    });
  }
  publicationCreated(intent: PublicationIntent, project: string): void {
    this.transaction(() => {
      const result = this.db.prepare(`UPDATE publication_intent SET project=?
        WHERE account=? AND root=? AND operationId=?`).run(project, intent.account, intent.root, intent.operationId);
      if (result.changes !== 1) throw new Error("Publication intent changed");
    });
  }
  disablePublicationReplay(intent: PublicationIntent): void {
    this.transaction(() => {
      this.db.prepare(`UPDATE publication_intent SET replaySupported=0
        WHERE account=? AND root=? AND operationId=?`).run(intent.account, intent.root, intent.operationId);
    });
  }
  clearPublication(intent: PublicationIntent): void {
    this.transaction(() => this.deletePublication(intent));
  }
  private deletePublication(intent: PublicationIntent): void {
    this.db.prepare("DELETE FROM publication_intent WHERE account=? AND root=? AND operationId=?")
      .run(intent.account, intent.root, intent.operationId);
  }
  bindings(): Binding[] {
    this.verifyRegistry();
    return this.db.prepare("SELECT * FROM sync_bindings ORDER BY id").all().map(readBinding);
  }
  retryWindow(account: string): SyncRetryWindow | undefined {
    this.verifyRegistry();
    return this.db
      .prepare("SELECT retryAt,failures FROM transfer_retry WHERE account=?")
      .get(account) as unknown as SyncRetryWindow | undefined;
  }
  throttle(scope: BindingScope, now: number, retryAfterMs?: number): SyncRetryWindow {
    return this.transaction(() => {
      this.active(scope);
      const previous = this.retryWindow(scope.account);
      const recent = previous && now - previous.retryAt < 300_000;
      const failures = Math.min(12, (recent ? previous.failures : 0) + 1);
      const backoff = Math.min(300_000, 5_000 * 2 ** (failures - 1));
      const delay =
        retryAfterMs !== undefined && Number.isFinite(retryAfterMs)
          ? Math.max(1_000, retryAfterMs)
          : backoff;
      const retryAt = Math.max(previous?.retryAt ?? 0, Math.min(8.64e15, now + delay));
      this.db
        .prepare("INSERT INTO transfer_retry VALUES (?,?,?) ON CONFLICT(account) DO UPDATE SET retryAt=excluded.retryAt,failures=excluded.failures")
        .run(scope.account, retryAt, failures);
      return { retryAt, failures };
    });
  }
  clearExpiredThrottle(scope: BindingScope, now: number): void {
    this.transaction(() => {
      this.active(scope);
      this.db
        .prepare("DELETE FROM transfer_retry WHERE account=? AND retryAt<=?")
        .run(scope.account, now);
    });
  }
  quotaBlock(scope: BindingScope, category: string): QuotaBlock | undefined {
    this.binding(scope);
    const row = this.db
      .prepare("SELECT evidence FROM quota_block WHERE binding=? AND category=?")
      .get(scope.id, category);
    return row ? (JSON.parse(String(row.evidence)) as QuotaBlock) : undefined;
  }
  blockQuota(scope: BindingScope, category: string, evidence: QuotaBlock): void {
    this.transaction(() => {
      this.active(scope);
      this.db
        .prepare("INSERT INTO quota_block VALUES (?,?,?) ON CONFLICT(binding,category) DO UPDATE SET evidence=excluded.evidence")
        .run(scope.id, category, JSON.stringify(evidence));
    });
  }
  clearQuota(scope: BindingScope, category?: string): void {
    this.transaction(() => {
      this.active(scope);
      if (category === undefined)
        this.db.prepare("DELETE FROM quota_block WHERE binding=?").run(scope.id);
      else
        this.db
          .prepare("DELETE FROM quota_block WHERE binding=? AND category=?")
          .run(scope.id, category);
    });
  }
  moveGuards(scope: BindingScope): MoveGuard[] {
    this.binding(scope);
    return this.db.prepare(`SELECT source,destination,expectedVersion FROM move_guard
      WHERE binding=?`).all(scope.id) as unknown as MoveGuard[];
  }
  saveMoveGuards(scope: BindingScope, remember: MoveGuard[], forget: string[]): void {
    if (!remember.length && !forget.length) return;
    this.transaction(() => {
      this.active(scope);
      const remove = this.db.prepare("DELETE FROM move_guard WHERE binding=? AND source=?");
      const upsert = this.db.prepare(`INSERT INTO move_guard VALUES (?,?,?,?) ON CONFLICT(binding,source)
        DO UPDATE SET destination=excluded.destination,expectedVersion=excluded.expectedVersion`);
      for (const source of forget)
        remove.run(scope.id, source);
      for (const guard of remember)
        upsert.run(scope.id, guard.source, guard.destination, guard.expectedVersion);
    });
  }
  binding(scope: BindingScope): Binding {
    this.verifyRegistry();
    const row = this.db
      .prepare(
        "SELECT * FROM sync_bindings WHERE id=? AND account=? AND device=? AND project=? AND generation=?",
      )
      .get(scope.id, scope.account, scope.device, scope.project, scope.generation);
    if (!row) throw new InactiveSyncBindingError("Stale Sync binding");
    return readBinding(row);
  }
  private verifyAccountEpoch(): void {
    if (
      this.db.prepare("SELECT epoch FROM session_fence WHERE singleton=1").get()?.epoch !==
      this.accountEpoch()
    )
      throw new InactiveSyncBindingError("Sync account epoch changed");
  }
  setConfiguredRoots(roots: () => readonly string[]): void {
    this.configuredRoots = roots;
  }
  private roots(binding: Binding): readonly string[] {
    return [...(this.configuredRoots?.() ?? [binding.root])];
  }
  inspect(scope: BindingScope, proof?: ProjectScope): ProjectScope {
    const binding = this.active(scope),
      reservations = this.bindings(),
      roots = this.roots(binding);
    if (proof) {
      if (proof.inputs !== scopeInputs(binding, reservations, roots))
        throw new InactiveSyncBindingError("Sync scope changed");
      return proof;
    }
    return inspectProjectScope(binding, reservations, roots);
  }
  async inspectAsync(scope: BindingScope): Promise<ProjectScope> {
    const binding = this.active(scope),
      reservations = this.bindings(),
      roots = this.roots(binding);
    return this.inspect(scope, await inspectProjectScopeAsync(binding, reservations, roots));
  }
  private holds(scope: BindingScope): string[] {
    return this.db
      .prepare("SELECT path FROM scope_hold WHERE binding=?")
      .all(scope.id)
      .map((row) => String(row.path));
  }

  heldPaths(scope: BindingScope): string[] {
    this.binding(scope);
    return this.holds(scope);
  }

  private pathHeld(scope: BindingScope, relative: string): boolean {
    const binding = this.binding(scope);
    return this.holds(scope).some((held) => relativeContains(binding, held, relative));
  }
  retirementPathVerified(scope: BindingScope, relative: string, view: ProjectScope): boolean {
    const binding = this.binding(scope);
    if (view.inputs !== scopeInputs(binding, this.bindings(), this.roots(binding)))
      throw new InactiveSyncBindingError("Sync scope changed");
    return !this.pathHeld(scope, relative) &&
      !this.deferredHolds(scope).some((row) => this.placeholderContains(row.path, relative)) &&
      permitsPath(binding, view, relative);
  }
  private holdPath(scope: BindingScope, relative: string): void {
    if (relative)
      this.db.prepare("INSERT OR IGNORE INTO scope_hold VALUES (?,?)").run(scope.id, relative);
  }
  private isolate(scope: BindingScope, binding: Binding, view: ProjectScope): void {
    const relative = (root: string) => filesystemPath.relative(binding.root, root);
    for (const excluded of [...binding.policy, ...view.nested.map(relative)]) {
      if (excluded) this.holdPath(scope, excluded);
    }
    if (!view.available || !view.registered) return;
    const paths = new Set([
      ...this.entries(scope).map((row) => row.nativePath),
      ...this.bases(scope).map((row) => row.nativePath),
      ...this.submissions(scope).map((row) => row.nativePath),
      ...this.pendingApplies(scope).map((row) => row.nativePath),
    ]);
    for (const candidate of paths)
      if (!permitsScopePath(binding, view, candidate)) this.holdPath(scope, candidate);
  }
  refreshScope(scope: BindingScope, proof?: ProjectScope): ProjectScope {
    const view = this.transaction(() => {
      const binding = this.active(scope),
        view = this.inspect(scope, proof);
      if (view.available && view.registered) {
        const membershipPaths = [
          ...new Set([...binding.membershipPaths, ...view.registeredPaths]),
        ].sort();
        if (membershipPaths.length !== binding.membershipPaths.length) {
          this.db
            .prepare("UPDATE sync_bindings SET membershipPaths=? WHERE id=?")
            .run(JSON.stringify(membershipPaths), scope.id);
          if (binding.removalFence !== this.removalFence({ ...binding, membershipPaths })) {
            this.db
              .prepare(
                "UPDATE sync_bindings SET generation=generation+1,mode='paused',dirty=1 WHERE id=?",
              )
              .run(scope.id);
            return { ...view, registered: false };
          }
        }
      }
      if (view.fingerprint !== this.scopeFingerprints.get(scope.id))
        this.isolate(scope, binding, view);
      if (!view.available)
        this.db
          .prepare("UPDATE sync_bindings SET health='unavailable',dirty=1 WHERE id=?")
          .run(scope.id);
      return view;
    });
    this.scopeFingerprints.set(scope.id, view.fingerprint);
    return view;
  }

  private deferredHolds(scope: BindingScope): { path: string; reason: string }[] {
    return this.db
      .prepare("SELECT path,reason FROM deferred_hold WHERE binding=?")
      .all(scope.id) as { path: string; reason: string }[];
  }
  private defer(scope: BindingScope, relative: string, reason: string) {
    this.db
      .prepare("INSERT OR IGNORE INTO deferred_hold VALUES (?,?,?)")
      .run(scope.id, relative, reason);
  }
  private placeholderContains(parent: string, child: string) {
    const a = comparisonKey(parent, null),
      b = comparisonKey(child, null);
    return a === b || b.startsWith(a + "/");
  }
  hasDeferred(scope: BindingScope): boolean {
    this.binding(scope);
    return this.deferredHolds(scope).length > 0;
  }
  deferredPath(scope: BindingScope, relative: string): boolean {
    const binding = this.active(scope);
    if (this.deferredHolds(scope).some((row) => this.placeholderContains(row.path, relative)))
      return true;
    if (placeholderFor(binding, relative)) {
      this.defer(scope, relative, "placeholder");
      return true;
    }
    return false;
  }
  permitsScope(scope: BindingScope, relative: string, view?: ProjectScope): boolean {
    const binding = this.active(scope);
    return (
      !this.pathHeld(scope, relative) &&
      permitsScopePath(binding, this.inspect(scope, view), relative)
    );
  }
  permits(scope: BindingScope, relative: string, view?: ProjectScope): boolean {
    const binding = this.active(scope);
    return (
      !this.pathHeld(scope, relative) && permitsPath(binding, this.inspect(scope, view), relative)
    );
  }
  /** Check a target that is physically obstructed by one verified file.
   * The blocker itself must remain inside the same writable project scope. */
  permitsBlockedPath(
    scope: BindingScope,
    relative: string,
    blocker: string,
    proof?: ProjectScope,
  ): boolean {
    const binding = this.active(scope),
      view = this.inspect(scope, proof);
    const key = (value: string) => comparisonKey(value, binding.pathRules);
    const target = key(relative),
      source = key(blocker);
    if (
      !view.available ||
      !view.registered ||
      !eligiblePath(binding, relative, view.nested) ||
      this.pathHeld(scope, relative) ||
      this.deferredHolds(scope).some((row) => this.placeholderContains(row.path, relative)) ||
      !(target === source || target.startsWith(source + "/")) ||
      !this.permits(scope, blocker, view)
    )
      return false;
    try {
      const stat = fs.lstatSync(filesystemPath.join(binding.root, blocker), { bigint: true });
      return stat.isFile() && stat.nlink === 1n && !!probeEntryIdentity(binding, blocker).identity;
    } catch {
      return false;
    }
  }
  setPolicy(scope: BindingScope, policy: string[]): Binding {
    for (const relative of policy) validateRelative(relative);
    return this.transaction(() => {
      const previous = this.active(scope);
      for (const relative of previous.policy) this.holdPath(scope, relative);
      this.db
        .prepare(
          "UPDATE sync_bindings SET policy=?,generation=generation+1,dirty=1,changeCounter=changeCounter+1 WHERE id=?",
        )
        .run(JSON.stringify(policy), scope.id);
      const binding = this.binding({
        ...scope,
        generation: scope.generation + 1,
      });
      this.isolate(binding, binding, this.inspect(binding));
      return binding;
    });
  }
  private removalFence(
    binding: RootIdentity & {
      pathRules?: PathRules | null;
      membershipPaths?: readonly string[];
    },
    records: readonly SyncProjectRemoval[] = syncProjectRemovals(),
  ): string {
    const rules = binding.pathRules ?? null;
    return JSON.stringify(
      records
        .filter(
          (record) =>
            record.root === binding.root ||
            record.root === binding.canonical ||
            record.canonical === binding.canonical ||
            record.physical === binding.physical ||
            [binding.root, ...(binding.membershipPaths ?? [])].some(
              (root) => comparisonKey(record.root, rules) === comparisonKey(root, rules),
            ),
        )
        .map((record) => record.epoch)
        .sort(),
    );
  }
  private active(scope: BindingScope): Binding {
    this.verifyAccountEpoch();
    const binding = this.binding(scope);
    if (binding.mode !== "active" || binding.removalFence !== this.removalFence(binding))
      throw new InactiveSyncBindingError("Inactive Sync binding or project removal fence");
    return binding;
  }
  /** Reviewed local selection only. Reserve before reading project contents. */
  reserve(input: {
    account: string;
    device: string;
    project: string;
    root: string;
    policy?: string[];
    recovery?: boolean | "retrieve";
    publication?: PublicationIntent;
  }): Binding {
    if (!input.account || !input.device || !input.project)
      throw new Error("Sync identity is required");
    for (const excluded of input.policy ?? []) validateRelative(excluded);
    const root = identifyRoot(input.root);
    if (
      [root.root, root.canonical].some(
        (value) =>
          isSensitiveAgentReadPath(value) ||
          value.split("/").some((segment) => /^(?:\.git|\.hg|\.stashbase)$/i.test(segment)),
      )
    )
      throw new Error("Sync root requires reviewed linking");
    const storage = identifyRoot(this.directory);
    if (overlaps(root, storage)) throw new Error("Sync storage must be outside the project");
    return this.transaction(() => {
      const epoch = this.accountEpoch();
      const previous = this.db
        .prepare("SELECT epoch FROM session_fence WHERE singleton=1")
        .get()?.epoch;
      if (previous !== undefined && previous !== epoch)
        this.db
          .prepare(
            "UPDATE sync_bindings SET generation=generation+1,mode='paused',dirty=1 WHERE mode='active'",
          )
          .run();
      this.db
        .prepare(
          "INSERT INTO session_fence VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch",
        )
        .run(epoch);
      if (!verifyRoot(root)) throw new Error("Unverified Sync root");
      if (this.bindings().some((binding) => overlaps(binding, root)))
        throw new Error("Directory is already reserved");
      const id = randomUUID();
      const pathRules = comparisonRules(root.root);
      const configured =
        this.configuredRoots?.() ??
        (readAppConfigStrict().recentFolders ?? []).map((member) => member.path);
      const membershipPaths = [root.root];
      for (const candidate of configured) {
        try {
          if (identifyRoot(candidate).physical === root.physical)
            membershipPaths.push(filesystemPath.absolute(candidate));
        } catch {
          /* An unavailable alias is not evidence of membership. */
        }
      }
      const remembered = [...new Set(membershipPaths)].sort();
      this.db
        .prepare(
          `INSERT INTO sync_bindings (id,account,device,project,root,canonical,physical,ancestors,generation,mode,policy,pathRules,removalFence,membershipPaths)
        VALUES (?,?,?,?,?,?,?,?,1,'active',?,?,?,?)`,
        )
        .run(
          id,
          input.account,
          input.device,
          input.project,
          root.root,
          root.canonical,
          root.physical,
          JSON.stringify(root.ancestors),
          JSON.stringify(input.policy ?? []),
          JSON.stringify(pathRules),
          this.removalFence({
            ...root,
            pathRules,
            membershipPaths: remembered,
          }),
          JSON.stringify(remembered),
        );
      const scope = {
        id,
        account: input.account,
        device: input.device,
        project: input.project,
        generation: 1,
      };
      for (const relative of input.policy ?? []) this.holdPath(scope, relative);
      if (input.recovery)
        this.db.prepare("UPDATE sync_bindings SET recovering=? WHERE id=?")
          .run(input.recovery === "retrieve" ? RETRIEVE_ONLY : 1, id);
      const binding = this.binding(scope);
      this.isolate(scope, binding, this.inspect(scope));
      if (input.publication) {
        if (input.publication.account !== input.account || (input.publication.root !== root.root && input.publication.physical !== root.physical))
          throw new Error("Publication scope changed");
        this.deletePublication(input.publication);
      }
      return binding;
    });
  }
  /** The account config epoch survives a rollback or outage of this registry. */
  restart(subject: string | undefined, epoch = this.accountEpoch()): void {
    this.transaction(() => {
      const prior = this.db
        .prepare("SELECT epoch FROM session_fence WHERE singleton=1")
        .get()?.epoch;
      this.db
        .prepare(
          `UPDATE sync_bindings SET generation=generation+1,dirty=1,
        mode=CASE WHEN account=? AND ? THEN mode ELSE 'paused' END`,
        )
        .run(subject ?? null, prior === undefined || prior === epoch ? 1 : 0);
      this.db
        .prepare(
          "INSERT INTO session_fence VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch",
        )
        .run(epoch);
      const removals = syncProjectRemovals();
      for (const binding of this.bindings())
        if (
          binding.mode === "active" &&
          binding.removalFence !== this.removalFence(binding, removals)
        )
          this.db
            .prepare("UPDATE sync_bindings SET mode='paused',dirty=1 WHERE id=?")
            .run(binding.id);
    });
  }
  accountChanged(subject: string | undefined, epoch: string): void {
    this.transaction(() => {
      const previous = this.db
        .prepare("SELECT epoch FROM session_fence WHERE singleton=1")
        .get()?.epoch;
      this.db
        .prepare(
          "UPDATE sync_bindings SET generation=generation+1,mode='paused',dirty=1 WHERE mode='active' AND (account IS NOT ? OR ?)",
        )
        .run(subject ?? null, previous !== undefined && previous !== epoch ? 1 : 0);
      this.db
        .prepare(
          "INSERT INTO session_fence VALUES (1,?) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch",
        )
        .run(epoch);
    });
  }
  pause(scope: BindingScope): void {
    this.transaction(() => {
      this.binding(scope);
      this.db
        .prepare(
          "UPDATE sync_bindings SET generation=generation+1,mode='paused',dirty=1 WHERE id=? AND generation=?",
        )
        .run(scope.id, scope.generation);
    });
  }
  disconnect(scope: BindingScope): void {
    this.transaction(() => {
      const binding = this.binding(scope);
      if (binding.mode !== "paused") throw new Error("Pause Sync before disconnect");
      const names = new Map<string, string>();
      for (const row of this.submissions(scope))
        if (row.digest) names.set(row.digest, row.nativePath);
      for (const row of this.pendingApplies(scope)) {
        if (row.previousSnapshot) names.set(row.previousSnapshot, row.nativePath);
        if (row.stagedSnapshot) names.set(row.stagedSnapshot, row.nativePath);
      }
      for (const [digest, nativePath] of names) {
        const bytes = this.snapshot(scope, digest);
        if (!bytes) throw new Error("Pending recovery bytes unavailable");
        this.db
          .prepare("INSERT OR IGNORE INTO detached_recovery VALUES (?,?,?,?,?,?)")
          .run(binding.account, binding.root, binding.physical, digest, nativePath, bytes);
      }
      this.db.prepare("DELETE FROM submission WHERE binding=?").run(scope.id);
      this.db.prepare("DELETE FROM apply_recovery WHERE binding=?").run(scope.id);
      for (const table of [
        "scope_hold",
        "scan_skip",
        "local_files",
        "sync_baseline",
        "snapshot",
        "delete_review",
        "deferred_hold",
        "local_directories",
        "remote_pending",
      ])
        this.db.prepare(`DELETE FROM ${table} WHERE binding=?`).run(scope.id);
      this.db.prepare("DELETE FROM sync_bindings WHERE id=?").run(scope.id);
    });
  }
  detached(
    account: string,
    root: string,
  ): { digest: string; nativePath: string; physical: string }[] {
    this.verifyRegistry();
    return this.db
      .prepare(
        "SELECT digest,nativePath,physical FROM detached_recovery WHERE account=? AND root=? ORDER BY digest",
      )
      .all(account, root) as { digest: string; nativePath: string; physical: string }[];
  }
  detachedBytes(account: string, root: string, physical: string, digest: string): Uint8Array {
    this.verifyRegistry();
    const data = this.db
      .prepare(
        "SELECT bytes FROM detached_recovery WHERE account=? AND root=? AND physical=? AND digest=?",
      )
      .get(account, root, physical, digest)?.bytes;
    if (!(data instanceof Uint8Array) || contentDigest(data) !== digest)
      throw new Error("Detached recovery unavailable");
    return data;
  }
  confirmDetached(account: string, root: string, physical: string, digest: string) {
    this.transaction(() => {
      this.db
        .prepare(
          "DELETE FROM detached_recovery WHERE account=? AND root=? AND physical=? AND digest=?",
        )
        .run(account, root, physical, digest);
    });
  }
  resume(scope: BindingScope, subject: string): Binding {
    return this.transaction(() => {
      this.verifyAccountEpoch();
      const binding = this.binding(scope);
      const view = inspectProjectScope(binding, this.bindings(), this.roots(binding));
      if (binding.account !== subject || !view.available || !view.registered)
        throw new Error("Sync root requires reviewed linking");
      const pathRules = comparisonRules(binding.root);
      const membershipPaths = [
        ...new Set([...binding.membershipPaths, ...view.registeredPaths]),
      ].sort();
      this.db
        .prepare(
          "UPDATE sync_bindings SET generation=generation+1,mode='active',dirty=1,health='ready',removalFence=?,pathRules=?,membershipPaths=? WHERE id=? AND generation=?",
        )
        .run(
          this.removalFence({ ...binding, pathRules, membershipPaths }),
          JSON.stringify(pathRules),
          JSON.stringify(membershipPaths),
          scope.id,
          scope.generation,
        );
      return this.binding({ ...scope, generation: scope.generation + 1 });
    });
  }
  dirty(scope: BindingScope): void {
    this.active(scope);
    this.db
      .prepare(
        "UPDATE sync_bindings SET dirty=1,changeCounter=changeCounter+1 WHERE id=? AND generation=?",
      )
      .run(scope.id, scope.generation);
  }
  health(scope: BindingScope, health: Binding["health"]): void {
    this.active(scope);
    this.db
      .prepare("UPDATE sync_bindings SET health=?,dirty=1 WHERE id=? AND generation=?")
      .run(health, scope.id, scope.generation);
  }
  entries(scope: BindingScope): LocalEntry[] {
    this.binding(scope);
    return this.db
      .prepare(
        "SELECT nativePath,path,digest,size,identity,observation,state,seen FROM local_files WHERE binding=? ORDER BY nativePath",
      )
      .all(scope.id) as unknown as LocalEntry[];
  }
  bases(scope: BindingScope): Baseline[] {
    this.binding(scope);
    return this.db
      .prepare(
        "SELECT path,nativePath,version,digest,size FROM sync_baseline WHERE binding=? ORDER BY path",
      )
      .all(scope.id) as unknown as Baseline[];
  }
  /** Metadata-only estimate for a reviewed Resume or recovery. Frozen uploads
   * may hold an older eligible version even when the observed file changed. */
  shareCandidates(scope: BindingScope): ShareCandidates {
    const binding = this.binding(scope);
    const excluded = [...binding.policy, ...this.holds(scope)];
    for (const root of [...this.roots(binding), ...this.bindings().map((row) => row.root)]) {
      const nested = filesystemPath.relative(binding.root, root);
      if (nested) excluded.push(nested);
    }
    const rows = this.db.prepare(`
      SELECT f.path, f.nativePath, f.size FROM local_files f
      LEFT JOIN sync_baseline b ON b.binding=f.binding AND b.path=f.path
      WHERE f.binding=? AND f.state='live' AND (b.digest IS NULL OR f.digest!=b.digest)
      UNION ALL
      SELECT path,nativePath,size FROM submission WHERE binding=? AND digest IS NOT NULL
      ORDER BY path
    `).iterate(scope.id, scope.id) as Iterable<{path: string; nativePath: string; size: number}>;
    const result: ShareCandidates = { count: 0, paths: [] };
    let includedPath: string | undefined;
    for (const row of rows) {
      if (row.path === includedPath || excluded.some((prefix) => relativeContains(binding, prefix, row.nativePath, false))) continue;
      if (addPotentialShareCandidate(result, row.path, row.size)) includedPath = row.path;
    }
    return result;
  }
  baseline(scope: BindingScope, path: string): Baseline | undefined {
    this.binding(scope);
    return this.base(scope, path);
  }
  /** Authoritative absence after tombstone retention may admit a new creation. */
  forgetExpiredTombstone(scope: BindingScope, path: string, version: string): boolean {
    return this.transaction(() => {
      this.active(scope);
      const base = this.base(scope, path);
      if (!base || base.digest !== null || base.version !== version) return false;
      this.db.prepare("DELETE FROM sync_baseline WHERE binding=? AND path=?").run(scope.id, path);
      return true;
    });
  }
  private base(scope: BindingScope, path: string): Baseline | undefined {
    return this.db
      .prepare(
        "SELECT path,nativePath,version,digest,size FROM sync_baseline WHERE binding=? AND path=?",
      )
      .get(scope.id, path) as unknown as Baseline | undefined;
  }
  skips(scope: BindingScope): { nativePath: string; reason: string }[] {
    this.binding(scope);
    const actual = this.db
      .prepare("SELECT nativePath,reason FROM scan_skip WHERE binding=? ORDER BY nativePath")
      .all(scope.id) as { nativePath: string; reason: string }[];
    const names = new Set(actual.map((row) => row.nativePath));
    return [
      ...actual,
      ...this.deferredHolds(scope)
        .filter((row) => !names.has(row.path))
        .map((row) => ({ nativePath: row.path, reason: row.reason })),
    ];
  }
  submissions(scope: BindingScope): Submission[] {
    this.binding(scope);
    return this.db
      .prepare(
        "SELECT id,epoch,comparisonId,path,nativePath,expectedVersion,digest,size,attempted FROM submission WHERE binding=? ORDER BY path",
      )
      .all(scope.id) as unknown as Submission[];
  }
  pendingApplies(scope: BindingScope): ApplyRecord[] {
    this.binding(scope);
    return this.db
      .prepare("SELECT intent FROM apply_recovery WHERE binding=? ORDER BY path")
      .all(scope.id)
      .map((row) => JSON.parse(String(row.intent)) as ApplyRecord);
  }
  snapshot(scope: BindingScope, digest: string): Uint8Array | undefined {
    this.binding(scope);
    const row = this.db
      .prepare("SELECT bytes FROM snapshot WHERE binding=? AND digest=?")
      .get(scope.id, digest);
    const bytes = row?.bytes as Uint8Array | undefined;
    if (bytes && contentDigest(bytes) !== digest) throw new Error("Sync snapshot digest mismatch");
    return bytes;
  }
  snapshotBudget(scope: BindingScope): { available: number; existing: Set<string> } {
    this.active(scope);
    const size = Number(
      this.db
        .prepare(
          "SELECT (SELECT COALESCE(SUM(length(bytes)),0) FROM snapshot)+(SELECT COALESCE(SUM(length(bytes)),0) FROM detached_recovery) AS size",
        )
        .get()?.size,
    );
    const free = fs.statfsSync(this.directory, { bigint: true });
    const disk = free.bavail * free.bsize - 64n * 1024n * 1024n;
    const available = Math.max(0, Math.min(this.maxSnapshotBytes - size, Number(disk)));
    const existing = new Set(
      this.db
        .prepare("SELECT digest FROM snapshot WHERE binding=?")
        .all(scope.id)
        .map((row) => String(row.digest)),
    );
    return { available, existing };
  }
  private stage(scope: BindingScope, bytes: Uint8Array): string {
    if (bytes.byteLength > MAX_SYNC_FILE_BYTES) throw new Error("Sync file too large");
    const digest = contentDigest(bytes);
    if (this.snapshot(scope, digest)) return digest;
    const size = Number(
      this.db
        .prepare(
          "SELECT (SELECT COALESCE(SUM(length(bytes)),0) FROM snapshot)+(SELECT COALESCE(SUM(length(bytes)),0) FROM detached_recovery) AS size",
        )
        .get()?.size,
    );
    const free = fs.statfsSync(this.directory, { bigint: true });
    if (
      size + bytes.byteLength > this.maxSnapshotBytes ||
      free.bavail * free.bsize < BigInt(bytes.byteLength) + 64n * 1024n * 1024n
    )
      throw new SyncStagingLimitError("Sync staging limit reached");
    this.db.prepare("INSERT INTO snapshot VALUES (?,?,?)").run(scope.id, digest, bytes);
    return digest;
  }
  private collectSnapshots(scope: BindingScope): void {
    const referenced = new Set(this.submissions(scope).map((row) => row.digest));
    for (const intent of this.pendingApplies(scope)) {
      referenced.add(intent.previousSnapshot);
      referenced.add(intent.stagedSnapshot);
    }
    for (const { digest } of this.db
      .prepare("SELECT digest FROM snapshot WHERE binding=?")
      .all(scope.id))
      if (!referenced.has(String(digest)))
        this.db.prepare("DELETE FROM snapshot WHERE binding=? AND digest=?").run(scope.id, digest!);
  }
  /** A replacement cannot authorize sending older bytes that moved into
   * an excluded tree while their commit was uncertain. */
  private differentFrozenUpload(scope: BindingScope, relative: string, digest: string): boolean {
    return !!this.db.prepare(
      "SELECT 1 FROM submission WHERE binding=? AND path=? AND digest<>?",
    ).get(scope.id, wirePath(relative), digest);
  }
  /** Discovery stores observed metadata. Only submitted or recovery bytes use the snapshot budget. */
  observe(
    scope: BindingScope,
    nativePath: string,
    file: {
      digest: string;
      bytes: Uint8Array;
      identity: string;
      version: string;
    },
    seen: string,
    proof?: ProjectScope,
  ): void {
    const key = wirePath(nativePath);
    if (!digestPattern.test(file.digest) || file.bytes.byteLength > MAX_SYNC_FILE_BYTES)
      throw new Error("Invalid observed Sync file");
    this.transaction(() => {
      const binding = this.active(scope);
      if (!this.permits(scope, nativePath, proof)) throw new Error("Sync path excluded");
      const location = filesystemPath.join(binding.root, nativePath);
      const stat = fs.lstatSync(location, { bigint: true });
      if (
        fileObservationVersion(stat) !== file.version ||
        probeEntryIdentity(binding, nativePath).identity !== file.identity
      )
        throw new Error("Sync source changed");
      const holds = this.deferredHolds(scope);
      if (holds.length && !placeholderFor(binding, nativePath)) {
        for (const hold of holds) {
          const same =
            this.placeholderContains(hold.path, nativePath) &&
            this.placeholderContains(nativePath, hold.path);
          const previous = this.db
            .prepare("SELECT identity FROM local_files WHERE binding=? AND nativePath=?")
            .get(scope.id, hold.path);
          const moved = hold.reason === "moved-skipped" && previous?.identity === file.identity;
          let revivedDirectory = false;
          if (
            hold.reason === "placeholder" &&
            this.placeholderContains(hold.path, nativePath) &&
            !same &&
            !this.base(scope, wirePath(hold.path))
          ) {
            try {
              revivedDirectory = fs
                .lstatSync(filesystemPath.join(binding.root, hold.path))
                .isDirectory();
            } catch {}
          }
          if (same || moved || revivedDirectory) {
            if (hold.reason === "moved-skipped" && this.differentFrozenUpload(scope, hold.path, file.digest))
              continue;
            this.db
              .prepare("DELETE FROM deferred_hold WHERE binding=? AND path=?")
              .run(scope.id, hold.path);
          }
        }
      }
      this.db
        .prepare(
          `INSERT INTO local_files VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(binding,nativePath) DO UPDATE SET path=excluded.path,digest=excluded.digest,size=excluded.size,
        identity=excluded.identity,observation=excluded.observation,state='live',seen=excluded.seen`,
        )
        .run(
          scope.id,
          nativePath,
          key,
          file.digest,
          file.bytes.byteLength,
          file.identity,
          file.version,
          "live",
          seen,
        );
      this.db
        .prepare("DELETE FROM scan_skip WHERE binding=? AND nativePath=?")
        .run(scope.id, nativePath);
    });
  }
  observeDirectory(scope: BindingScope, relative: string, identity: string, seen: string): void {
    this.active(scope);
    this.db
      .prepare(
        "INSERT INTO local_directories VALUES(?,?,?,?) ON CONFLICT(binding,nativePath,identity) DO UPDATE SET seen=excluded.seen",
      )
      .run(scope.id, relative, identity, seen);
  }
  markSkipped(
    scope: BindingScope,
    nativePath: string,
    reason: string,
    seen: string,
    proof?: ProjectScope,
  ): void {
    this.transaction(() => {
      const binding = this.active(scope);
      const view = this.inspect(scope, proof);
      const target = reason === "placeholder" ? placeholderTarget(nativePath) : null;
      if (target) {
        this.defer(scope, target, "placeholder");
        for (const row of [...this.entries(scope), ...this.bases(scope)]) {
          if (this.placeholderContains(target, row.nativePath))
            this.defer(scope, row.nativePath, "placeholder");
        }
      }
      if (nativePath) {
        const identity = probeEntryIdentity(binding, nativePath).identity;
        if (identity) {
          for (const directory of this.db
            .prepare("SELECT nativePath FROM local_directories WHERE binding=? AND identity=?")
            .all(scope.id, identity)) {
            const prior = String(directory.nativePath);
            if (prior !== nativePath) {
              // The replacement directory may be enumerated before the
              // excluded one. Apply the same release rule as observe() would
              // in the reverse order, without losing absent historical paths.
              const entries = this.entries(scope);
              const live = new Map(entries
                .filter((row) => row.seen === seen && row.state === "live")
                .map((row) => [row.nativePath, row.digest]));
              const history = new Set([...entries, ...this.bases(scope), ...this.submissions(scope)]
                .map((row) => row.nativePath));
              for (const relative of history) {
                if (!this.placeholderContains(prior, relative)) continue;
                const digest = live.get(relative);
                if (!digest || this.differentFrozenUpload(scope, relative, digest))
                  this.defer(scope, relative, "moved-skipped");
              }
            }
          }
          for (const row of this.db
            .prepare("SELECT nativePath FROM local_files WHERE binding=? AND identity=?")
            .all(scope.id, identity)) {
            const prior = String(row.nativePath);
            if (prior !== nativePath) this.defer(scope, prior, "moved-skipped");
          }
        }
      }
      const intersects = (candidate: string) =>
        relativeContains(binding, nativePath, candidate, view.available) ||
        relativeContains(binding, candidate, nativePath, view.available);
      const tracked = [...this.entries(scope), ...this.bases(scope)].filter((row) =>
        intersects(row.nativePath),
      );
      if (reason === "excluded" && tracked.length && nativePath) this.holdPath(scope, nativePath);
      for (const row of this.entries(scope))
        if (relativeContains(binding, nativePath, row.nativePath, view.available))
          this.db
            .prepare("UPDATE local_files SET state='held',seen=? WHERE binding=? AND nativePath=?")
            .run(seen, scope.id, row.nativePath);
      this.db
        .prepare(
          `INSERT INTO scan_skip VALUES (?,?,?,?)
        ON CONFLICT(binding,nativePath) DO UPDATE SET reason=excluded.reason,seen=excluded.seen`,
        )
        .run(scope.id, nativePath, reason, seen);
    });
  }
  /** A partial inventory invalidates prior absence evidence, even on periodic scans. */
  beginInventory(scope: BindingScope): void {
    this.active(scope);
    this.db
      .prepare("UPDATE sync_bindings SET dirty=1 WHERE id=? AND generation=?")
      .run(scope.id, scope.generation);
  }
  /** A snapshot of missing paths is valid only after a complete inventory of the verified root. */
  finishScan(
    scope: BindingScope,
    seen: string,
    counter: number,
    complete: boolean,
    proof?: ProjectScope,
  ): void {
    this.transaction(() => {
      const binding = this.active(scope),
        view = this.inspect(scope, proof);
      if (!complete || counter !== binding.changeCounter || !view.available || !view.registered) {
        this.db.prepare("UPDATE sync_bindings SET dirty=1 WHERE id=?").run(scope.id);
        return;
      }
      // Keep historical directory identities until a complete scan has
      // checked skipped entries. Marked source holds then stand independently.
      this.db
        .prepare("DELETE FROM local_directories WHERE binding=? AND seen<>?")
        .run(scope.id, seen);
      const entries = this.entries(scope);
      const observed = entries.filter((row) => row.seen === seen && row.state === "live");
      for (const row of entries) {
        if (row.seen === seen) continue;
        if (
          this.base(scope, row.path)?.digest === null &&
          this.retiredFileAbsent(scope, binding, row.nativePath, view)
        ) {
          this.db
            .prepare("DELETE FROM local_files WHERE binding=? AND nativePath=?")
            .run(scope.id, row.nativePath);
          continue;
        }
        let state: LocalEntry["state"] = "held";
        if (
          this.permits(scope, row.nativePath, view) &&
          !this.deferredPath(scope, row.nativePath)
        ) {
          const actual = probeEntryIdentity(binding, row.nativePath);
          const renamed =
            actual.identity &&
            observed.some(
              (current) =>
                current.nativePath !== row.nativePath && current.identity === actual.identity,
            );
          if (actual.absent || renamed) state = "missing";
        }
        this.db
          .prepare("UPDATE local_files SET state=? WHERE binding=? AND nativePath=?")
          .run(state, scope.id, row.nativePath);
      }
      // A confirmed baseline can predate the current inventory (e.g. loss of a local
      // metadata transaction). A missing observation alone is never delete authority.
      this.db.prepare("DELETE FROM scan_skip WHERE binding=? AND seen!=?").run(scope.id, seen);
      const live = this.entries(scope).filter((row) => row.state === "live");
      const collision = conflictingPaths(live.map((row) => row.path)).size > 0;
      const review =
        collision ||
        this.entries(scope).some((row) => row.state === "held") ||
        this.skips(scope).some((row) => row.reason !== "excluded") ||
        this.holds(scope).some((row) => permitsScopePath(binding, view, row));
      this.db
        .prepare("UPDATE sync_bindings SET dirty=0,health=? WHERE id=?")
        .run(review ? "review" : "ready", scope.id);
    });
  }
  /** Start a new bootstrap before applying rows. Retain outstanding recovery
   * snapshots on reset for explicit review, including those from an older epoch. */
  beginBootstrap(scope: BindingScope, epoch: string, through: string, recovery = false): Binding {
    assertCounter(through);
    if (!epoch) throw new Error("Invalid Sync epoch");
    return this.transaction(() => {
      const binding = this.active(scope);
      if (
        !recovery &&
        binding.bootstrapPending &&
        binding.syncEpoch === epoch &&
        binding.bootstrapThrough === through
      )
        return binding;
      const reset = recovery || binding.syncEpoch !== null;
      this.db.prepare("DELETE FROM sync_baseline WHERE binding=?").run(scope.id);
      this.db.prepare("DELETE FROM delete_review WHERE binding=?").run(scope.id);
      this.db.prepare("DELETE FROM remote_pending WHERE binding=?").run(scope.id);
      this.db.prepare("DELETE FROM quota_block WHERE binding=?").run(scope.id);
      this.db.prepare("DELETE FROM move_guard WHERE binding=?").run(scope.id);
      this.db
        .prepare(
          `UPDATE sync_bindings SET syncEpoch=?,comparisonId=?,bootstrapThrough=?,lastSeq='0',
        bootstrapPending=1,catchupPending=1,recovering=?,dirty=1,generation=generation+? WHERE id=?`,
        )
        .run(
          epoch,
          randomUUID(),
          through,
          binding.recovering || Number(reset),
          reset ? 1 : 0,
          scope.id,
        );
      return this.binding({
        ...scope,
        generation: scope.generation + (reset ? 1 : 0),
      });
    });
  }
  /** End recovery only against the exact local-only files the user reviewed.
   * The same scope and complete scan are required when approving the preview. */
  finishRecovery(scope: BindingScope, reviewed: readonly { path: string; digest: string }[]): void {
    this.transaction(() => {
      const binding = this.active(scope);
      if (
        binding.recovering !== 1 ||
        binding.bootstrapPending ||
        binding.catchupPending ||
        binding.dirty ||
        binding.health !== "ready" ||
        this.pendingApplies(scope).length ||
        this.submissions(scope).length
      )
        throw new Error("Sync recovery is incomplete");
      const bases = new Set(
        this.bases(scope)
          .filter((row) => row.digest !== null)
          .map((row) => row.path),
      );
      const entries = this.entries(scope).filter(
        (row) => row.state === "live" && !bases.has(row.path),
      );
      const actual = entries.map(({ path, digest }) => path + "\0" + digest).sort();
      const accepted = reviewed.map(({ path, digest }) => path + "\0" + digest).sort();
      if (
        JSON.stringify(actual) !== JSON.stringify(accepted) ||
        conflictingPaths(entries.map((row) => row.path)).size
      )
        throw new Error("Sync recovery preview changed");
      const proof = this.inspect(scope);
      if (
        !proof.available ||
        !proof.registered ||
        entries.some(
          (row) =>
            !this.permits(scope, row.nativePath, proof) ||
            fileObservationVersion(
              fs.lstatSync(filesystemPath.join(binding.root, row.nativePath), {
                bigint: true,
              }),
            ) !== row.observation,
        )
      )
        throw new Error("Sync recovery preview changed");
      this.db.prepare("UPDATE sync_bindings SET recovering=0 WHERE id=?").run(scope.id);
    });
  }
  beginPull(scope: BindingScope): void {
    this.active(scope);
    this.db
      .prepare("UPDATE sync_bindings SET catchupPending=1 WHERE id=? AND generation=?")
      .run(scope.id, scope.generation);
  }
  pendingRemoteDeletes(scope: BindingScope, limit = -1): PendingRemoteDelete[] {
    this.binding(scope);
    return this.db
      .prepare(
        "SELECT path,version FROM remote_pending WHERE binding=? AND live IS NULL ORDER BY path LIMIT ?",
      )
      .all(scope.id, limit) as unknown as PendingRemoteDelete[];
  }
  pendingRemoteDelete(scope: BindingScope, path: string): PendingRemoteDelete | undefined {
    this.binding(scope);
    return this.db
      .prepare(
        "SELECT path,version FROM remote_pending WHERE binding=? AND path=? AND live IS NULL",
      )
      .get(scope.id, path) as unknown as PendingRemoteDelete | undefined;
  }
  pendingRemoteLive(scope: BindingScope, limit: number): RemoteChange[] {
    this.binding(scope);
    return this.db
      .prepare(
        `SELECT pending.live FROM remote_pending pending
        LEFT JOIN apply_recovery recovery ON recovery.binding=pending.binding AND recovery.path=pending.path
        WHERE pending.binding=? AND pending.live IS NOT NULL
        ORDER BY recovery.path IS NULL,pending.path LIMIT ?`,
      )
      .all(scope.id, limit)
      .map((row) => JSON.parse(String(row.live)) as RemoteChange);
  }
  private hasPendingRemote(scope: BindingScope): boolean {
    return !!this.db.prepare("SELECT 1 FROM remote_pending WHERE binding=? LIMIT 1").get(scope.id);
  }
  private putPendingRemote(scope: BindingScope, row: PendingRemoteDelete | RemoteChange): void {
    assertCounter(row.version, true);
    if (wirePath(row.path) !== row.path) throw new Error("Invalid pending Sync path");
    const base = this.base(scope, row.path);
    if (base && BigInt(base.version) >= BigInt(row.version)) return;
    const previous = this.db
      .prepare("SELECT version FROM remote_pending WHERE binding=? AND path=?")
      .get(scope.id, row.path);
    if (previous && BigInt(String(previous.version)) >= BigInt(row.version)) return;
    const live = "sha256" in row && row.sha256 !== null ? JSON.stringify(row) : null;
    this.db
      .prepare(
        "INSERT INTO remote_pending VALUES(?,?,?,?) ON CONFLICT(binding,path) DO UPDATE SET version=excluded.version,live=excluded.live",
      )
      .run(scope.id, row.path, row.version, live);
  }
  /** A conflict response can report current rows before the feed reaches them. */
  deferRemoteChange(
    scope: BindingScope,
    epoch: string,
    row: PendingRemoteDelete | RemoteChange,
  ): void {
    this.transaction(() => {
      if (this.active(scope).syncEpoch !== epoch)
        throw new InactiveSyncBindingError("Sync epoch changed");
      this.putPendingRemote(scope, row);
      this.db.prepare("UPDATE sync_bindings SET catchupPending=1 WHERE id=?").run(scope.id);
    });
  }
  /** The caller advances only after durable reconciliation of the entire page. */
  advancePull(
    scope: BindingScope,
    epoch: string,
    through: string,
    nextSeq: string,
    hasMore: boolean,
    remote?: {
      headSeq: string;
      deletes: readonly PendingRemoteDelete[];
      blocked?: readonly RemoteChange[];
    },
  ): void {
    assertCounter(through);
    assertCounter(nextSeq);
    const head = remote?.headSeq ?? through;
    assertCounter(head);
    this.transaction(() => {
      const binding = this.active(scope);
      if (
        binding.syncEpoch !== epoch ||
        (binding.bootstrapPending && binding.bootstrapThrough !== through) ||
        BigInt(nextSeq) < BigInt(binding.lastSeq) ||
        BigInt(nextSeq) > BigInt(through) ||
        BigInt(through) > BigInt(head) ||
        (hasMore ? nextSeq === through || nextSeq === binding.lastSeq : nextSeq !== through)
      )
        throw new Error("Invalid Sync cursor advancement");
      for (const row of remote?.deletes ?? []) {
        if (
          binding.bootstrapPending ||
          BigInt(row.version) <= BigInt(binding.lastSeq) ||
          BigInt(row.version) > BigInt(nextSeq)
        )
          throw new Error("Invalid Sync page tombstone");
        this.putPendingRemote(scope, row);
      }
      for (const row of remote?.blocked ?? []) {
        if (
          row.sha256 === null ||
          BigInt(row.version) <= BigInt(binding.lastSeq) ||
          BigInt(row.version) > BigInt(nextSeq)
        )
          throw new Error("Invalid blocked Sync page row");
        this.putPendingRemote(scope, row);
      }
      const pending = this.hasPendingRemote(scope);
      this.db
        .prepare(
          `UPDATE sync_bindings SET lastSeq=?,bootstrapPending=?,bootstrapThrough=?,catchupPending=? WHERE id=?`,
        )
        .run(
          nextSeq,
          binding.bootstrapPending && hasMore ? 1 : 0,
          binding.bootstrapPending && hasMore ? through : null,
          binding.bootstrapPending || hasMore || pending || head !== through ? 1 : 0,
          scope.id,
        );
    });
  }
  /** The queue and the fully caught-up cursor jointly authorize pushes. */
  finishPull(scope: BindingScope, epoch: string, through: string): boolean {
    return this.transaction(() => {
      const binding = this.active(scope);
      if (binding.syncEpoch !== epoch || binding.bootstrapPending || binding.lastSeq !== through)
        throw new Error("Sync pull frontier changed");
      if (this.hasPendingRemote(scope)) return false;
      this.db.prepare("UPDATE sync_bindings SET catchupPending=0 WHERE id=?").run(scope.id);
      return true;
    });
  }
  private putBase(scope: BindingScope, row: Baseline): void {
    validateBaseline(row);
    const previous = this.base(scope, row.path);
    if (previous && BigInt(previous.version) > BigInt(row.version)) return;
    if (
      previous &&
      previous.version === row.version &&
      (previous.digest !== row.digest || previous.size !== row.size)
    )
      throw new Error("Inconsistent Sync version");
    this.db
      .prepare(
        `INSERT INTO sync_baseline VALUES (?,?,?,?,?,?)
      ON CONFLICT(binding,path) DO UPDATE SET nativePath=excluded.nativePath,
      version=excluded.version,digest=excluded.digest,size=excluded.size`,
      )
      .run(scope.id, row.path, row.nativePath, row.version, row.digest, row.size);
    this.db.prepare("DELETE FROM move_guard WHERE binding=? AND source=? AND expectedVersion<>?")
      .run(scope.id, row.path, row.version);
    const queued = this.db
      .prepare("SELECT version FROM remote_pending WHERE binding=? AND path=?")
      .get(scope.id, row.path);
    if (queued && BigInt(String(queued.version)) <= BigInt(row.version))
      this.db
        .prepare("DELETE FROM remote_pending WHERE binding=? AND path=?")
        .run(scope.id, row.path);
  }
  /** A tombstone concerns one file. A verified directory or distinct native
   * spelling also establishes that the old ordinary file is gone. */
  private knownMissingFile(binding: Binding, relative: string): boolean {
    const actual = probeEntryIdentity(binding, relative);
    if (actual.absent) return true;
    if (!actual.identity) return false;
    try {
      let native = binding.root;
      for (const part of relative.split("/")) {
        if (!fs.readdirSync(native).includes(part)) return true;
        native = filesystemPath.join(native, part);
      }
      return fs.lstatSync(native).isDirectory();
    } catch {
      return false;
    }
  }
  /** Confirmed tombstones and physical absence retire old discovery metadata.
   * An ordinary ancestor file establishes absence only within the permitted,
   * unheld project scope. */
  private retiredFileAbsent(
    scope: BindingScope,
    binding: Binding,
    relative: string,
    view: ProjectScope,
  ): boolean {
    if (
      !eligiblePath(binding, relative, view.nested) ||
      this.pathHeld(scope, relative) ||
      this.deferredPath(scope, relative)
    )
      return false;
    if (this.permits(scope, relative, view) && this.knownMissingFile(binding, relative))
      return true;
    const parts = relative.split("/");
    return parts
      .slice(0, -1)
      .some((_, index) =>
        this.permitsBlockedPath(scope, relative, parts.slice(0, index + 1).join("/"), view),
      );
  }
  recordBaseline(
    scope: BindingScope,
    epoch: string,
    row: Baseline,
    proof?: ProjectScope,
    absentUnder?: string,
  ): void {
    this.transaction(() => {
      const binding = this.active(scope);
      const logicalAbsence =
        absentUnder !== undefined &&
        row.digest === null &&
        row.nativePath.split("/").length > absentUnder.split("/").length &&
        this.permitsBlockedPath(scope, row.nativePath, absentUnder, proof);
      if (
        binding.syncEpoch !== epoch ||
        !(logicalAbsence || this.permits(scope, row.nativePath, proof))
      )
        throw new InactiveSyncBindingError("Sync baseline scope changed");
      this.putBase(scope, row);
      if (row.digest === null && (logicalAbsence || this.knownMissingFile(binding, row.nativePath)))
        this.db
          .prepare("DELETE FROM local_files WHERE binding=? AND path=? AND nativePath=?")
          .run(scope.id, row.path, row.nativePath);
    });
  }
  private renamedAway(binding: Binding, nativePath: string, identity: string): boolean {
    if (hasNativeSpelling(binding, nativePath)) return false;
    const successors = this.db
      .prepare(
        "SELECT nativePath FROM local_files WHERE binding=? AND identity=? AND state='live' AND nativePath!=?",
      )
      .all(binding.id, identity, nativePath);
    return successors.some(
      ({ nativePath: candidate }) =>
        hasNativeSpelling(binding, String(candidate)) &&
        probeEntryIdentity(binding, String(candidate)).identity === identity &&
        probeEntryIdentity(binding, nativePath).identity === identity,
    );
  }
  /** Only a complete catch-up admits pushes. A skipped, held or uncertain path
   * is omitted, and only a confirmed live baseline can authorize a delete. */
  mutations(scope: BindingScope, proof?: ProjectScope, onlyPath?: string): LocalMutation[] {
    const binding = this.active(scope),
      view = this.inspect(scope, proof);
    if (binding.recovering === RETRIEVE_ONLY || !view.available || !view.registered || binding.bootstrapPending || binding.catchupPending)
      return [];
    // Stage a selected mutation without repeating the inventory's filesystem
    // checks. Include lexical ancestors/descendants to catch NFC collisions.
    const entries =
      onlyPath === undefined
        ? this.entries(scope)
        : (this.db
            .prepare(
              `SELECT nativePath,path,digest,size,identity,observation,state,seen FROM local_files
        WHERE binding=? AND (path=? OR instr(?,path||'/')=1 OR substr(path,1,length(?)+1)=?||'/')`,
            )
            .all(scope.id, onlyPath, onlyPath, onlyPath, onlyPath) as unknown as LocalEntry[]);
    const selectedBase = onlyPath === undefined ? undefined : this.base(scope, onlyPath);
    const bases = onlyPath === undefined ? this.bases(scope) : selectedBase ? [selectedBase] : [];
    const byBase = new Map(bases.map((row) => [row.path, row]));
    const busyPaths = new Set(
      [...this.submissions(scope), ...this.pendingApplies(scope)].map((row) => row.path),
    );
    const byKey = new Map<string, LocalEntry[]>();
    for (const row of entries)
      if (row.state !== "missing") {
        const group = byKey.get(row.path) ?? [];
        group.push(row);
        byKey.set(row.path, group);
      }
    const collisions = conflictingPaths(
      entries.filter((row) => row.state !== "missing").map((row) => row.path),
    );
    const blocked = (key: string) => busyPaths.has(key) || collisions.has(key);
    const held = this.holds(scope);
    const permitted = (relative: string) =>
      !held.some((ancestor) => relativeContains(binding, ancestor, relative)) &&
      permitsPath(binding, view, relative);
    const missing = new Map(
      entries.filter((row) => row.state === "missing").map((row) => [row.path, row]),
    );
    const result: LocalMutation[] = [];
    for (const [key, rows] of byKey) {
      const row = rows[0]!,
        previous = byBase.get(key);
      if (
        (onlyPath !== undefined && onlyPath !== key) ||
        rows.length !== 1 ||
        row.state !== "live" ||
        blocked(key) ||
        previous?.digest === row.digest ||
        (binding.recovering && !previous?.digest) ||
        !permitted(row.nativePath) ||
        this.deferredPath(scope, row.nativePath)
      )
        continue;
      result.push({
        kind: "upsert",
        path: key,
        nativePath: row.nativePath,
        expectedVersion: previous?.version ?? "0",
        digest: row.digest,
        size: row.size,
      });
    }
    if (!binding.dirty && !binding.recovering) {
      const skipped = this.skips(scope);
      for (const previous of bases) {
        if (previous.digest === null || byKey.has(previous.path) || busyPaths.has(previous.path))
          continue;
        const observed = missing.get(previous.path);
        const nativePath = observed?.nativePath ?? previous.nativePath;
        if (
          skipped.some((skip) => relativeContains(binding, skip.nativePath, nativePath)) ||
          !permitted(nativePath) ||
          this.deferredPath(scope, nativePath)
        )
          continue;
        const actual = probeEntryIdentity(binding, nativePath);
        const renamed =
          observed && actual.identity && this.renamedAway(binding, nativePath, actual.identity);
        if (actual.absent || renamed)
          result.push({
            kind: "delete",
            path: previous.path,
            nativePath,
            expectedVersion: previous.version,
          });
      }
    }
    return result;
  }
  reviewDeletes(
    scope: BindingScope,
    review: DeleteReview,
    requiresReview: boolean,
  ): DeleteReview | undefined {
    return this.transaction(() => {
      const binding = this.active(scope);
      const prior = this.db
        .prepare("SELECT review FROM delete_review WHERE binding=?")
        .get(scope.id);
      const previous = prior ? (JSON.parse(String(prior.review)) as DeleteReview) : undefined;
      if (!previous && !requiresReview) return undefined;
      if (!review.paths.length) {
        if (!binding.dirty && binding.health === "ready") {
          this.db.prepare("DELETE FROM delete_review WHERE binding=?").run(scope.id);
        }
        return undefined;
      }
      const next = {
        paths: review.paths,
        baselineCount: previous?.baselineCount ?? review.baselineCount,
      };
      this.db
        .prepare(
          "INSERT INTO delete_review(binding,review) VALUES (?,?) ON CONFLICT(binding) DO UPDATE SET review=excluded.review",
        )
        .run(scope.id, JSON.stringify(next));
      return next;
    });
  }
  /** Freeze only bytes that are about to be submitted, independent of newer local saves. */
  stageSubmission(
    scope: BindingScope,
    mutation: LocalMutation,
    bytes?: Uint8Array,
    proof?: ProjectScope,
  ): Submission {
    return this.transaction(() => {
      const binding = this.active(scope);
      const candidate = this.mutations(scope, proof, mutation.path)[0];
      if (
        !binding.syncEpoch ||
        !candidate ||
        candidate.kind !== mutation.kind ||
        candidate.nativePath !== mutation.nativePath ||
        candidate.expectedVersion !== mutation.expectedVersion
      )
        throw new Error("Sync mutation no longer current");
      let digest: string | null = null,
        size = 0;
      if (mutation.kind === "upsert") {
        if (
          !bytes ||
          candidate.kind !== "upsert" ||
          candidate.digest !== mutation.digest ||
          candidate.size !== mutation.size ||
          contentDigest(bytes) !== mutation.digest ||
          bytes.byteLength !== mutation.size
        )
          throw new Error("Sync submission bytes changed");
        const observed = this.db
          .prepare(
            "SELECT observation FROM local_files WHERE binding=? AND nativePath=? AND state='live'",
          )
          .get(scope.id, mutation.nativePath);
        if (
          !observed ||
          fileObservationVersion(
            fs.lstatSync(filesystemPath.join(binding.root, mutation.nativePath), { bigint: true }),
          ) !== observed.observation
        )
          throw new Error("Sync source changed");
        digest = this.stage(scope, bytes);
        size = bytes.byteLength;
      } else if (bytes) throw new Error("Unexpected Sync delete bytes");
      const submission: Submission = {
        id: randomUUID(),
        epoch: binding.syncEpoch,
        comparisonId: binding.comparisonId,
        path: mutation.path,
        nativePath: mutation.nativePath,
        expectedVersion: mutation.expectedVersion,
        attempted: 0,
        digest,
        size,
      };
      this.db
        .prepare(
          "INSERT INTO submission(binding,id,epoch,comparisonId,path,nativePath,expectedVersion,digest,size) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          scope.id,
          submission.id,
          submission.epoch,
          submission.comparisonId,
          submission.path,
          submission.nativePath,
          submission.expectedVersion,
          digest,
          size,
        );
      return submission;
    });
  }
  /** Check immutable pending work against the current binding before transport.
   * For deletes, require fresh scan absence or a verified case-only rename. */
  canSubmit(scope: BindingScope, submission: Submission, proof?: ProjectScope): boolean {
    const binding = this.active(scope);
    if (
      binding.syncEpoch !== submission.epoch ||
      binding.comparisonId !== submission.comparisonId ||
      binding.bootstrapPending ||
      binding.catchupPending ||
      !this.permits(scope, submission.nativePath, proof) ||
      this.deferredPath(scope, submission.nativePath) ||
      !this.submissions(scope).some(
        (row) => row.id === submission.id && row.path === submission.path,
      ) ||
      (this.base(scope, submission.path)?.version ?? "0") !== submission.expectedVersion
    )
      return false;
    if (submission.digest !== null) return true;
    if (
      binding.dirty ||
      binding.recovering ||
      this.skips(scope).some((skip) =>
        relativeContains(binding, skip.nativePath, submission.nativePath),
      )
    )
      return false;
    const actual = probeEntryIdentity(binding, submission.nativePath);
    return (
      actual.absent ||
      (!!actual.identity && this.renamedAway(binding, submission.nativePath, actual.identity))
    );
  }
  markAttempted(scope: BindingScope, submissions: readonly Submission[]): void {
    this.transaction(() => {
      this.active(scope);
      for (const item of submissions) {
        const result = this.db
          .prepare("UPDATE submission SET attempted=1 WHERE binding=? AND id=? AND comparisonId=?")
          .run(scope.id, item.id, item.comparisonId);
        if (result.changes !== 1) throw new Error("Sync submission changed");
      }
    });
  }
  confirmSubmissions(
    scope: BindingScope,
    epoch: string,
    results: readonly { id: string; path: string; version: string }[],
  ): void {
    this.transaction(() => {
      const binding = this.active(scope),
        pending = this.submissions(scope);
      if (binding.syncEpoch !== epoch) throw new InactiveSyncBindingError("Sync epoch changed");
      for (const result of results) {
        const submission = pending.find(
          (row) =>
            row.path === result.path &&
            row.id === result.id &&
            row.epoch === epoch &&
            row.comparisonId === binding.comparisonId,
        );
        if (!submission || BigInt(result.version) <= BigInt(submission.expectedVersion))
          throw new Error("Unknown Sync submission");
        this.putBase(scope, {
          path: submission.path,
          nativePath: submission.nativePath,
          version: result.version,
          digest: submission.digest,
          size: submission.size,
        });
        if (submission.digest === null && this.base(scope, submission.path)?.digest === null)
          this.db
            .prepare("DELETE FROM local_files WHERE binding=? AND path=? AND state='missing'")
            .run(scope.id, submission.path);
        this.db
          .prepare("DELETE FROM submission WHERE binding=? AND path=?")
          .run(scope.id, result.path);
      }
      this.collectSnapshots(scope);
    });
  }
  /** Release only after the caller definitively reconciled the failed submission. */
  releaseSubmission(scope: BindingScope, id: string): void {
    this.transaction(() => {
      this.active(scope);
      this.db.prepare("DELETE FROM submission WHERE binding=? AND id=?").run(scope.id, id);
      this.collectSnapshots(scope);
    });
  }
  /** Persist recovery evidence before publishing remote bytes. Source changes
   * and conflict publication remain the caller's versioned filesystem transaction. */
  prepareApply(
    scope: BindingScope,
    row: Baseline,
    epoch: string,
    expected: Uint8Array | null,
    incoming: Uint8Array | null,
    conflictPath: string | null,
    proof?: ProjectScope,
    supersedes?: ApplyRecord,
    blockedBy?: string,
  ): ApplyRecord {
    validateBaseline(row);
    return this.transaction(() => {
      const binding = this.active(scope);
      if (
        binding.syncEpoch !== epoch ||
        !(blockedBy !== undefined && expected === null && conflictPath === null && incoming !== null
          ? this.permitsBlockedPath(scope, row.nativePath, blockedBy, proof)
          : this.permits(scope, row.nativePath, proof)) ||
        (conflictPath !== null && !this.permits(scope, conflictPath, proof))
      )
        throw new Error("Sync apply scope changed");
      if (supersedes) {
        const current = this.pendingApplies(scope).find((item) => item.path === row.path);
        if (!current || JSON.stringify(current) !== JSON.stringify(supersedes))
          throw new Error("Sync apply recovery changed");
        this.db
          .prepare("DELETE FROM apply_recovery WHERE binding=? AND path=?")
          .run(scope.id, row.path);
        this.collectSnapshots(scope);
      }
      const previousSnapshot = expected === null ? null : this.stage(scope, expected);
      const stagedSnapshot = incoming === null ? null : this.stage(scope, incoming);
      if (stagedSnapshot !== row.digest || (incoming?.byteLength ?? 0) !== row.size)
        throw new Error("Sync apply bytes changed");
      const intent: ApplyRecord = {
        path: row.path,
        nativePath: row.nativePath,
        epoch,
        comparisonId: binding.comparisonId,
        version: row.version,
        expectedDigest: previousSnapshot,
        resultDigest: row.digest,
        size: row.size,
        conflictPath,
        previousSnapshot,
        stagedSnapshot,
      };
      const existing = this.pendingApplies(scope).find((item) => item.path === row.path);
      if (existing && JSON.stringify(existing) !== JSON.stringify(intent))
        throw new Error("Sync apply requires recovery");
      if (!existing)
        this.db
          .prepare("INSERT INTO apply_recovery VALUES (?,?,?)")
          .run(scope.id, row.path, JSON.stringify(intent));
      return intent;
    });
  }
  /** The caller has preserved both staged and prior bytes for reviewed recovery. */
  releaseApply(scope: BindingScope, intent: ApplyRecord): void {
    this.transaction(() => {
      this.active(scope);
      if (!this.pendingApplies(scope).some((row) => JSON.stringify(row) === JSON.stringify(intent)))
        throw new Error("Sync apply recovery changed");
      this.db
        .prepare("DELETE FROM apply_recovery WHERE binding=? AND path=?")
        .run(scope.id, intent.path);
      this.collectSnapshots(scope);
    });
  }
  /** Call only after verifying physical final state (and conflict copy) under the source lock. */
  confirmApply(
    scope: BindingScope,
    epoch: string,
    intent: ApplyRecord,
    proof?: ProjectScope,
    evidence?: {
      result: { digest: string; identity: string; version: string } | null;
      copy?: { digest: string; identity: string; version: string };
      absentUnder?: string;
    },
  ): void {
    this.transaction(() => {
      const binding = this.active(scope);
      const logicalAbsence =
        intent.resultDigest === null &&
        evidence?.absentUnder !== undefined &&
        intent.nativePath.split("/").length > evidence.absentUnder.split("/").length &&
        this.permitsBlockedPath(scope, intent.nativePath, evidence.absentUnder, proof);
      if (
        binding.syncEpoch !== epoch ||
        intent.epoch !== epoch ||
        intent.comparisonId !== this.binding(scope).comparisonId ||
        !(logicalAbsence || this.permits(scope, intent.nativePath, proof)) ||
        !this.pendingApplies(scope).some((row) => JSON.stringify(row) === JSON.stringify(intent))
      )
        throw new Error("Sync apply requires recovery");
      const matches = (
        relative: string,
        expected: string | null,
        observed: { digest: string; identity: string; version: string } | null | undefined,
      ) => {
        if (expected === null)
          return observed === null && (logicalAbsence || this.knownMissingFile(binding, relative));
        if (!observed || observed.digest !== expected || !hasNativeSpelling(binding, relative))
          return false;
        try {
          return (
            probeEntryIdentity(binding, relative).identity === observed.identity &&
            fileObservationVersion(
              fs.lstatSync(filesystemPath.join(binding.root, relative), {
                bigint: true,
              }),
            ) === observed.version
          );
        } catch {
          return false;
        }
      };
      if (
        !evidence ||
        !matches(intent.nativePath, intent.resultDigest, evidence.result) ||
        (intent.conflictPath !== null &&
          !matches(intent.conflictPath, intent.expectedDigest, evidence.copy))
      )
        throw new Error("Sync apply evidence changed");
      this.putBase(scope, {
        path: intent.path,
        nativePath: intent.nativePath,
        version: intent.version,
        digest: intent.resultDigest,
        size: intent.size,
      });
      if (intent.resultDigest === null)
        this.db
          .prepare("DELETE FROM local_files WHERE binding=? AND path=? AND nativePath=?")
          .run(scope.id, intent.path, intent.nativePath);
      this.db
        .prepare("DELETE FROM apply_recovery WHERE binding=? AND path=?")
        .run(scope.id, intent.path);
      this.collectSnapshots(scope);
    });
  }
}
