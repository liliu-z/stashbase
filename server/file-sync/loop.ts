import type { QuotaProjection } from "../../shared/protocols/http/file-sync.ts";
import { filesystemPath } from "../filesystem-path.ts";
import { createHash } from "node:crypto";
import { withProjectPathLock } from "../project-path-lock.ts";
import { readStableSnapshot } from "./discovery.ts";
import {
  assertCounter,
  RETRIEVE_ONLY,
  contentDigest,
  InactiveSyncBindingError,
  SyncStagingLimitError,
  type DeleteReview,
  type Binding,
  type BindingScope,
  type LocalMutation,
  type LocalSyncStore,
  type MoveGuard,
  type PendingRemoteDelete,
  type Submission,
} from "./store.ts";
import type { LocalSyncCoordinator } from "./coordinator.ts";
import { SyncApply, SyncBlocked, type ApplyOptions } from "./apply.ts";
import {
  RemoteSyncError,
  type ChangesPage,
  type ChangesQuery,
  type CommitMutation,
  type RemoteChange,
  type RemoteCurrent,
  type QuotaDimension,
  type SyncLocalCapabilities,
  type SyncTransport,
} from "./protocol.ts";
import { wirePath } from "./policy.ts";

type SyncStatus = "synced" | "syncing" | "offline" | "paused" | "needs-attention";
export type { DeleteReview } from "./store.ts";
export interface SyncCycleMetrics {
  phase: "initial" | "delta" | "reset_bootstrap";
  uploadedFiles: number;
  downloadedFiles: number;
  deletedFiles: number;
  uploadedBytes: number;
  downloadedBytes: number;
  conflictCopies: number;
  skippedFiles: number;
  passes: number;
}
export interface SyncOutcome {
  status: SyncStatus;
  reason?: string;
  deletes?: DeleteReview;
  exceeded?: QuotaDimension[];
  projectedUsage?: QuotaProjection;
  retryAt?: string;
}
export interface SyncLoopOptions extends SyncLocalCapabilities {
  hasDirtyEditors?: (binding: Binding) => Promise<boolean>;
  approveDeletes?: (binding: Binding, review: DeleteReview) => Promise<boolean>;
  now?: () => Date;
  committed?: (binding: Binding, rows: readonly Submission[]) => void;
  inventoried?: (binding: Binding) => void;
  onCycleMetrics?: (scope: BindingScope, outcome: SyncOutcome, metrics: SyncCycleMetrics) => void;
}
type Work = {
  path: string;
  nativePath: string;
  digest: string | null;
  expectedVersion: string;
  submission?: Submission;
  mutation?: LocalMutation;
};
type Batch = { category: string; rows: Work[] };
type QuotaUsage = {
  usedBytes: string;
  limitBytes?: string;
  fileCount?: number;
  fileLimit?: number;
};
const blockedByConflictCopy = (path: string) =>
  / \(conflict \d{4}-\d{2}-\d{2} [A-Za-z0-9_-]+(?: \d+)?\)(?:\.[^/]+)?$/.test(path);
const needsReview = (deletes: number, baseline: number) =>
  deletes >= 20 || (deletes >= 5 && 10n * BigInt(deletes) > 3n * BigInt(baseline));
const compare = (a: string, b: string) =>
  BigInt(a) < BigInt(b) ? -1 : BigInt(a) > BigInt(b) ? 1 : 0;
type TombstoneApply = PendingRemoteDelete & { sha256: null; size: 0 };
const tombstone = (row: PendingRemoteDelete): TombstoneApply => ({ ...row, sha256: null, size: 0 });
const MAX_DELETES_PER_PULL = 500;

export class SyncLoop {
  private readonly apply: SyncApply;
  private readonly cycleMetrics = new Map<string, SyncCycleMetrics>();
  private readonly running = new Map<
    string,
    {
      generation: number;
      controller: AbortController;
      task: Promise<SyncOutcome>;
    }
  >();
  constructor(
    private readonly store: LocalSyncStore,
    private readonly coordinator: LocalSyncCoordinator,
    private readonly transport: SyncTransport,
    private readonly options: SyncLoopOptions,
  ) {
    this.apply = new SyncApply(store, options, options.now);
  }
  cancel(id?: string) {
    for (const [key, job] of this.running)
      if (id === undefined || key === id) job.controller.abort();
  }
  async close() {
    this.cancel();
    await Promise.allSettled([...this.running.values()].map((job) => job.task));
  }
  run(scope: BindingScope): Promise<SyncOutcome> {
    const existing = this.running.get(scope.id);
    if (existing?.generation === scope.generation) return existing.task;
    if (existing) existing.controller.abort();
    const controller = new AbortController();
    const task = Promise.resolve(existing?.task)
      .catch(() => undefined)
      .then(() => this.cycle(scope, controller.signal))
      .finally(() => {
        if (this.running.get(scope.id)?.task === task) this.running.delete(scope.id);
      });
    this.running.set(scope.id, {
      generation: scope.generation,
      controller,
      task,
    });
    return task;
  }
  private async current(scope: BindingScope, signal: AbortSignal) {
    if (signal.aborted) throw new InactiveSyncBindingError("Sync cancelled");
    const binding = await this.apply.current(scope);
    if (signal.aborted) throw new InactiveSyncBindingError("Sync cancelled");
    return binding;
  }
  private validatePage(page: ChangesPage, query: ChangesQuery) {
    for (const counter of [page.headSeq, page.through, page.nextSeq]) assertCounter(counter);
    if (
      !page.syncEpoch ||
      (query.syncEpoch && page.syncEpoch !== query.syncEpoch) ||
      (query.through && page.through !== query.through) ||
      compare(page.through, page.headSeq) > 0 ||
      compare(page.nextSeq, page.through) > 0 ||
      compare(page.nextSeq, query.after) < 0 ||
      (page.hasMore
        ? page.nextSeq === query.after || page.nextSeq === page.through
        : page.nextSeq !== page.through)
    )
      throw new SyncBlocked("invalid-page");
    const paths = new Set<string>();
    let previous: string | null = null;
    for (const row of page.rows) {
      assertCounter(row.version, true);
      if (
        wirePath(row.path) !== row.path ||
        compare(row.version, query.after) <= 0 ||
        compare(row.version, page.nextSeq) > 0 ||
        (previous !== null && compare(previous, row.version) > 0) ||
        paths.has(row.path) ||
        (row.deletedAt === null
          ? row.sha256 === null ||
            !/^[a-f0-9]{64}$/.test(row.sha256) ||
            !Number.isSafeInteger(row.size) ||
            row.size < 0 ||
            row.size > 50_000_000
          : row.sha256 !== null || row.size !== 0 || query.mode === "bootstrap")
      )
        throw new SyncBlocked("invalid-page");
      previous = row.version;
      paths.add(row.path);
    }
    if (page.rows.length > 500 || (page.hasMore && page.rows.at(-1)?.version !== page.nextSeq))
      throw new SyncBlocked("invalid-page");
  }
  private pending(scope: BindingScope, path: string) {
    const binding = this.store.binding(scope);
    return this.store
      .submissions(scope)
      .find(
        (row) =>
          row.path === path &&
          row.epoch === binding.syncEpoch &&
          row.comparisonId === binding.comparisonId,
      );
  }
  private async applyRow(
    scope: BindingScope,
    row: RemoteChange | TombstoneApply,
    signal: AbortSignal,
    options?: ApplyOptions,
  ): Promise<boolean> {
    const binding = await this.current(scope, signal);
    let pending = this.pending(scope, row.path);
    if (
      pending &&
      compare(row.version, pending.expectedVersion) > 0 &&
      row.sha256 === pending.digest
    ) {
      this.store.confirmSubmissions(scope, binding.syncEpoch!, [
        { id: pending.id, path: pending.path, version: row.version },
      ]);
      return true;
    }
    // The newer authoritative version has superseded this submission. Keep
    // submitted user bytes that the current disk no longer represents before
    // either reconciling the remote row or freeing its immutable snapshot.
    if (pending?.digest != null && compare(row.version, pending.expectedVersion) > 0) {
      await this.apply.preserveSubmission(scope, pending);
      pending = undefined;
    }
    const metrics = this.cycleMetrics.get(scope.id);
    const applyOptions: ApplyOptions = {
      ...options,
      onConflict: () => {
        if (metrics) metrics.conflictCopies += 1;
        options?.onConflict?.();
      },
      onDeleted: () => {
        if (metrics) metrics.deletedFiles += 1;
        options?.onDeleted?.();
      },
    };
    const result = await this.apply.apply(scope, row, undefined, signal, applyOptions);
    if (result === "deferred") return false;
    if (result === "download") {
      if (row.sha256 === null) throw new SyncBlocked("invalid-tombstone");
      const data = await this.transport.download(binding, row, signal);
      await this.current(scope, signal);
      if (data.byteLength !== row.size || contentDigest(data) !== row.sha256)
        throw new SyncBlocked("download-checksum");
      await this.apply.apply(scope, row, data, signal, applyOptions);
      if (metrics) {
        metrics.downloadedFiles += 1;
        metrics.downloadedBytes += data.byteLength;
      }
    }
    if (pending && compare(row.version, pending.expectedVersion) > 0)
      this.store.releaseSubmission(scope, pending.id);
    return true;
  }

  /** Reconcile a frozen submission against a newer tombstone without removing
   * the old readable path. A submitted version no longer on disk is preserved
   * as a separate file before releasing its staging bytes. */
  private async reconcilePendingDelete(
    scope: Binding,
    row: PendingRemoteDelete,
    signal: AbortSignal,
  ): Promise<void> {
    const pending = this.pending(scope, row.path);
    const applying = this.store
      .pendingApplies(scope)
      .some(
        (intent) =>
          intent.path === row.path &&
          compare(intent.version, row.version) <= 0 &&
          (intent.resultDigest === null || compare(intent.version, row.version) < 0) &&
          intent.epoch === scope.syncEpoch &&
          intent.comparisonId === scope.comparisonId,
      );
    if (!applying && (!pending || compare(row.version, pending.expectedVersion) <= 0)) return;
    await this.applyRow(scope, tombstone(row), signal, { deferTrash: true });
  }

  /** An ordinary live row is applied immediately. Only a path
   * collision or temporarily exhausted staging budget is journaled, so the feed can reach a later source tombstone. */
  private async applyLiveRows(
    scope: Binding,
    rows: readonly RemoteChange[],
    signal: AbortSignal,
  ): Promise<RemoteChange[]> {
    const blocked: RemoteChange[] = [];
    for (const row of rows) {
      try {
        await this.applyRow(scope, row, signal);
      } catch (error) {
        if (
          !(error instanceof SyncStagingLimitError) &&
          (!(error instanceof SyncBlocked) ||
            !["case-collision", "path-collision"].includes(error.reason))
        )
          throw error;
        blocked.push(row);
      }
    }
    return blocked;
  }

  /** Complete a colliding live row only when its actual blocking regular file
   * has a known tombstone. The destination is verified before native Trash.
   * Directory collisions remain for explicit local resolution. */
  private async applyBlockedLive(
    scope: Binding,
    row: RemoteChange,
    through: string,
    signal: AbortSignal,
  ): Promise<void> {
    try {
      await this.applyRow(scope, row, signal);
    } catch (error) {
      if (!(error instanceof SyncBlocked) || !error.blockingPath || !error.targetPath) throw error;
      const blocker = error.blockingPath,
        target = error.targetPath;
      const deletion = this.store.pendingRemoteDelete(scope, wirePath(blocker));
      if (!deletion || compare(deletion.version, through) > 0) throw error;
      if (
        (await this.apply.prepareBlockedDestination(scope, row, blocker, target)) === "download"
      ) {
        const data = await this.transport.download(await this.current(scope, signal), row, signal);
        if (data.byteLength !== row.size || contentDigest(data) !== row.sha256)
          throw new SyncBlocked("download-checksum");
        await this.current(scope, signal);
        await this.apply.prepareBlockedDestination(scope, row, blocker, target, data);
        const metrics = this.cycleMetrics.get(scope.id);
        if (metrics) {
          metrics.downloadedFiles += 1;
          metrics.downloadedBytes += data.byteLength;
        }
      }
      const beforeTrash = () =>
        this.apply.checkBlockedDestination(scope, row.path, blocker, target);
      await beforeTrash();
      await this.applyRow(scope, tombstone(deletion), signal, { beforeTrash });
      await this.applyRow(scope, row, signal);
    }
  }
  private async pull(
    start: BindingScope,
    signal: AbortSignal,
  ): Promise<{ scope: Binding; complete: boolean }> {
    let scope = await this.current(start, signal);
    if (
      this.store
        .submissions(scope)
        .some((row) => row.comparisonId !== scope.comparisonId || row.epoch !== scope.syncEpoch) ||
      this.store
        .pendingApplies(scope)
        .some((row) => row.comparisonId !== scope.comparisonId || row.epoch !== scope.syncEpoch)
    )
      await this.apply.preserveStale(scope);
    this.store.beginPull(scope);
    let retries = 0,
      reset = false;
    let through: string | undefined = scope.bootstrapPending
      ? (scope.bootstrapThrough ?? undefined)
      : undefined;
    for (let pages = 0; pages < 40; pages++) {
      scope = await this.current(scope, signal);
      const initial = reset || scope.syncEpoch === null;
      const query: ChangesQuery = initial
        ? { mode: "bootstrap", after: "0" }
        : {
            mode: scope.bootstrapPending ? "bootstrap" : "delta",
            after: scope.lastSeq,
            syncEpoch: scope.syncEpoch!,
            ...(through !== undefined ? { through } : {}),
          };
      let page: ChangesPage;
      try {
        page = await this.transport.changes(scope, query, signal);
      } catch (error) {
        if (
          error instanceof RemoteSyncError &&
          error.code === "sync_reset_required" &&
          retries++ < 2
        ) {
          reset = true;
          through = undefined;
          continue;
        }
        throw error;
      }
      await this.current(scope, signal);
      this.validatePage(page, query);
      if (initial) {
        scope = this.store.beginBootstrap(scope, page.syncEpoch, page.through, reset);
        through = page.through;
        if (reset) {
          const metrics = this.cycleMetrics.get(scope.id);
          if (metrics) metrics.phase = "reset_bootstrap";
          await this.apply.preserveStale(scope);
        }
        reset = false;
      } else through = page.through;
      const deletes = page.rows.filter((row) => row.deletedAt !== null);
      let blocked: RemoteChange[];
      try {
        for (const row of deletes) await this.reconcilePendingDelete(scope, row, signal);
        blocked = await this.applyLiveRows(
          scope,
          page.rows.filter((row) => row.deletedAt === null),
          signal,
        );
      } catch (error) {
        if (
          error instanceof RemoteSyncError &&
          error.code === "sync_reset_required" &&
          retries++ < 2
        ) {
          reset = true;
          through = undefined;
          continue;
        }
        if (error instanceof RemoteSyncError && error.code === "sync_conflict" && retries++ < 4) {
          if (!scope.bootstrapPending) through = undefined;
          continue;
        }
        throw error;
      }
      await this.current(scope, signal);
      this.store.advancePull(scope, page.syncEpoch, page.through, page.nextSeq, page.hasMore, {
        headSeq: page.headSeq,
        deletes,
        blocked,
      });
      scope = this.store.binding(scope);
      retries = 0;
      if (!page.hasMore) {
        through = undefined;
        if (query.mode === "delta" && page.headSeq === page.through) {
          // Restart and each bounded drain batch always begin with a newly
          // read delta frontier, so a newer restoration cancels an old delete.
          const uncertain = new Set([
            ...this.store.submissions(scope).map((row) => row.path),
            ...this.store.pendingApplies(scope).map((row) => row.path),
          ]);
          for (const path of uncertain) {
            const deletion = this.store.pendingRemoteDelete(scope, path);
            if (deletion && compare(deletion.version, page.through) <= 0)
              await this.reconcilePendingDelete(scope, deletion, signal);
          }
          const live = this.store.pendingRemoteLive(scope, MAX_DELETES_PER_PULL);
          let madeProgress = false;
          for (const row of live) {
            if (compare(row.version, page.through) > 0) return { scope, complete: false };
            try {
              await this.applyBlockedLive(scope, row, page.through, signal);
              madeProgress = true;
            } catch (error) {
              if (!(error instanceof SyncStagingLimitError)) throw error;
            }
          }
          if (live.length && !madeProgress) {
            const frozen = this.store
              .submissions(scope)
              .filter(
                (row) =>
                  row.digest !== null &&
                  row.epoch === scope.syncEpoch &&
                  row.comparisonId === scope.comparisonId,
              );
            if (!frozen.length) throw new SyncStagingLimitError("Sync staging capacity exhausted");
            // The complete feed did not acknowledge these submissions. Make
            // their bytes independently recoverable before giving the pull
            // room to stage, then read a fresh frontier before further work.
            for (const row of frozen) {
              await this.current(scope, signal);
              await this.apply.preserveSubmission(scope, row);
            }
            return { scope: this.store.binding(scope), complete: false };
          }
          if (this.store.pendingRemoteLive(scope, 1).length) return { scope, complete: false };
          const pending = this.store.pendingRemoteDeletes(scope, MAX_DELETES_PER_PULL);
          for (const row of pending) {
            if (compare(row.version, page.through) > 0) return { scope, complete: false };
            await this.applyRow(scope, tombstone(row), signal);
          }
          await this.current(scope, signal);
          const complete = this.store.finishPull(scope, page.syncEpoch, page.through);
          return { scope: this.store.binding(scope), complete };
        }
      }
    }
    return { scope, complete: false };
  }
  private async scan(scope: Binding, signal: AbortSignal) {
    for (let i = 0; i < 500; i++) {
      await this.current(scope, signal);
      if (await this.coordinator.scanSlice(scope)) return;
    }
    throw new SyncBlocked("scan-incomplete");
  }
  private now() {
    return (this.options.now?.() ?? new Date()).getTime();
  }
  private async quotaUsage(scope: Binding, signal: AbortSignal): Promise<QuotaUsage> {
    try {
      const usage = await this.transport.usage?.(scope.account, signal);
      if (usage) {
        await this.current(scope, signal);
        return {
          usedBytes: usage.usedBytes,
          limitBytes: usage.limitBytes,
          fileCount: usage.fileCount,
          fileLimit: usage.fileLimit,
        };
      }
    } catch (error) {
      if (
        error instanceof InactiveSyncBindingError ||
        (error instanceof RemoteSyncError && error.code === "rate_limited")
      )
        throw error;
    }
    await this.current(scope, signal);
    const live = this.store.bases(scope).filter((row) => row.digest !== null);
    return {
      usedBytes: live.reduce((sum, row) => sum + BigInt(row.size), 0n).toString(),
      fileCount: live.length,
    };
  }
  private workFingerprint(batches: Batch[], category: string) {
    const rows = batches
      .filter((batch) => batch.category === category)
      .flatMap((batch) => batch.rows)
      .sort((a, b) => a.path.localeCompare(b.path));
    const fingerprint = createHash("sha256");
    for (const row of rows)
      fingerprint.update(JSON.stringify([row.path, row.digest, row.expectedVersion]));
    return fingerprint.digest("hex");
  }
  private usageFingerprint(usage: QuotaUsage, exceeded: QuotaDimension[]) {
    return JSON.stringify([
      ...(exceeded.length === 0 || exceeded.includes("bytes")
        ? [usage.usedBytes, usage.limitBytes]
        : []),
      ...(exceeded.length === 0 || exceeded.includes("files")
        ? [usage.fileCount, usage.fileLimit]
        : []),
    ]);
  }
  private exceededQuota(scope: Binding, rows: Work[], usage: QuotaUsage): QuotaDimension[] {
    const bases = new Map(this.store.bases(scope).map((row) => [row.path, row]));
    let byteDelta = 0,
      fileDelta = 0;
    for (const row of rows) {
      const base = bases.get(row.path);
      if (base?.digest != null) {
        byteDelta -= base.size;
        fileDelta--;
      }
      if (row.digest !== null) {
        byteDelta += row.submission?.size ?? (row.mutation?.kind === "upsert" ? row.mutation.size : 0);
        fileDelta++;
      }
    }
    const exceeded: QuotaDimension[] = [];
    if (
      byteDelta > 0 &&
      usage.limitBytes !== undefined &&
      BigInt(usage.usedBytes) + BigInt(byteDelta) > BigInt(usage.limitBytes)
    )
      exceeded.push("bytes");
    if (
      fileDelta > 0 &&
      usage.fileCount !== undefined &&
      usage.fileLimit !== undefined &&
      usage.fileCount + fileDelta > usage.fileLimit
    )
      exceeded.push("files");
    return exceeded;
  }
  private work(scope: Binding): Work[] {
    const pending: Work[] = this.store
      .submissions(scope)
      .filter((row) => row.epoch === scope.syncEpoch && row.comparisonId === scope.comparisonId)
      .map((row) => ({
        path: row.path,
        nativePath: row.nativePath,
        digest: row.digest,
        expectedVersion: row.expectedVersion,
        submission: row,
      }));
    return [
      ...pending,
      ...this.store.mutations(scope).map((row) => ({
        path: row.path,
        nativePath: row.nativePath,
        digest: row.kind === "upsert" ? row.digest : null,
        expectedVersion: row.expectedVersion,
        mutation: row,
      })),
    ];
  }
  /** Pair known moves before releasing independent work.
   * A destination that has not converged cannot authorize removal of its source. */
  private batches(scope: Binding, work: Work[]): { batches: Batch[]; abandonedMove: boolean } {
    const upserts = work.filter((row) => row.digest !== null),
      deletes = work.filter((row) => row.digest === null);
    const entries = this.store.entries(scope),
      bases = new Map(this.store.bases(scope).map((row) => [row.path, row]));
    const live = new Map(
      entries.filter((row) => row.state === "live").map((row) => [row.nativePath, row]),
    );
    const missing = new Map(
      entries.filter((row) => row.state === "missing").map((row) => [row.nativePath, row]),
    );
    const guards = new Map(this.store.moveGuards(scope).map((row) => [row.source, row]));
    const guardedPaths = new Set(
      [...guards.values()].flatMap((row) => [row.source, row.destination]),
    );
    const byPath = new Map(
      upserts.filter((row) => guardedPaths.has(row.path)).map((row) => [row.path, row]),
    );
    const entriesByPath = new Map<string, typeof entries>();
    for (const entry of entries) {
      if (!guardedPaths.has(entry.path)) continue;
      const group = entriesByPath.get(entry.path) ?? [];
      group.push(entry);
      entriesByPath.set(entry.path, group);
    }
    const byIdentity = new Map<string, Work[]>(),
      byDigest = new Map<string, Work[]>();
    for (const upsert of upserts) {
      const identity = live.get(upsert.nativePath)?.identity;
      if (identity) {
        const list = byIdentity.get(identity) ?? [];
        list.push(upsert);
        byIdentity.set(identity, list);
      }
      const list = byDigest.get(upsert.digest!) ?? [];
      list.push(upsert);
      byDigest.set(upsert.digest!, list);
    }
    const paired = new Set<Work>(),
      pairs: Work[][] = [],
      standalone: Work[] = [];
    const remember: MoveGuard[] = [],
      forget: string[] = [];
    let abandonedMove = false;
    for (const [source, guard] of guards) {
      if (
        bases.get(source)?.version !== guard.expectedVersion ||
        (!scope.dirty && entriesByPath.get(source)?.some((row) => row.state === "live"))
      ) {
        guards.delete(source);
        forget.push(source);
      }
    }
    for (const deletion of deletes) {
      const absent = missing.get(deletion.nativePath);
      const guard = guards.get(deletion.path);
      const destination = guard ? entriesByPath.get(guard.destination) ?? [] : [];
      const direct = guard && byPath.get(guard.destination);
      let candidates: Work[];
      if (direct) candidates = [direct];
      else if (guard) {
        candidates = destination.every((row) => row.state === "missing")
          ? [...new Set(destination.flatMap((row) => [
              ...(byIdentity.get(row.identity) ?? []),
              ...(byDigest.get(row.digest) ?? []),
            ]))]
          : [];
      } else {
        candidates = [...new Set([
          ...(absent ? (byIdentity.get(absent.identity) ?? []) : []),
          ...(bases.get(deletion.path)?.digest
            ? (byDigest.get(bases.get(deletion.path)!.digest!) ?? [])
            : []),
        ])];
      }
      if (candidates.length === 1 && !paired.has(candidates[0]!)) {
        paired.add(candidates[0]!);
        const destination = candidates[0]!.path;
        if (guard?.destination !== destination)
          remember.push({
            source: deletion.path,
            destination,
            expectedVersion: deletion.expectedVersion,
          });
        pairs.push([candidates[0]!, deletion]);
      } else if (!candidates.length) {
        if (guard) {
          const present = destination.filter((row) => row.state !== "missing");
          const applied = present.length === 1 &&
            present[0]!.state === "live" &&
            bases.get(guard.destination)?.digest === present[0]!.digest;
          // If the destination was saved atomically, it may no longer share
          // its inode or digest with the source. A held destination remains
          // protected. If the destination vanished, the user must review
          // removal of the last cloud copy, even for a single file.
          if (scope.dirty || !destination.length || (present.length && !applied)) continue;
          if (applied) forget.push(deletion.path);
          else abandonedMove = true;
        }
        standalone.push(deletion);
      }
    }
    this.store.saveMoveGuards(scope, remember, forget);
    const budget = this.store.snapshotBudget(scope);
    const sizeOf = (row: Work) =>
      row.submission?.size ?? (row.mutation?.kind === "upsert" ? row.mutation.size : 0);
    const pack = (category: string, groups: Work[][]) => {
      const batches: Batch[] = [];
      let batch: Work[] = [],
        digests = new Set<string>(),
        bytes = 0;
      const extra = (group: Work[]) => {
        const seen = new Set(digests);
        let size = 0;
        for (const row of group) {
          if (row.digest && !budget.existing.has(row.digest) && !seen.has(row.digest)) {
            size += sizeOf(row);
            seen.add(row.digest);
          }
        }
        return { size, seen };
      };
      for (const group of groups) {
        // Preserve frozen bytes and their paired source deletion together.
        // They still count as pending work, but cannot block unrelated uploads.
        if (group.some((row) => row.submission?.digest && this.store.deferredPath(scope, row.nativePath)))
          continue;
        let addition = extra(group);
        if (
          batch.length &&
          (batch.length + group.length > 50 || bytes + addition.size > budget.available)
        ) {
          batches.push({ category, rows: batch });
          batch = [];
          digests = new Set();
          bytes = 0;
          addition = extra(group);
        }
        batch.push(...group);
        bytes += addition.size;
        digests = addition.seen;
      }
      if (batch.length) batches.push({ category, rows: batch });
      return batches;
    };
    const unpaired = upserts.filter((row) => !paired.has(row));
    const existing = unpaired.filter((row) => bases.get(row.path)?.digest != null);
    const creates = unpaired.filter((row) => bases.get(row.path)?.digest == null);
    const growth = (group: Work[]) =>
      group.reduce((sum, row) => sum + sizeOf(row) - (bases.get(row.path)?.size ?? 0), 0);
    // Send capacity-releasing work first. Keep every move indivisible and
    // distinguish byte growth of replacements from new live paths.
    return {
      abandonedMove,
      batches: [
        ...pack("deletes", standalone.map((row) => [row])),
        ...pack("safe-moves", pairs.filter((group) => growth(group) <= 0)),
        ...pack(
          "safe-replacements",
          existing.filter((row) => growth([row]) <= 0).map((row) => [row]),
        ),
        ...pack("growing-moves", pairs.filter((group) => growth(group) > 0)),
        ...pack(
          "growing-replacements",
          existing.filter((row) => growth([row]) > 0).map((row) => [row]),
        ),
        ...pack("creates", creates.map((row) => [row])),
      ],
    };
  }
  private async freeze(scope: Binding, work: Work, signal: AbortSignal): Promise<Submission> {
    if (work.submission) return work.submission;
    const mutation = work.mutation!;
    return withProjectPathLock(
      [
        {
          path: filesystemPath.join(scope.root, mutation.nativePath),
          kind: "entry",
        },
      ],
      async () => {
        const binding = await this.current(scope, signal);
        const file =
          mutation.kind === "upsert"
            ? await readStableSnapshot(binding, mutation.nativePath)
            : null;
        await this.current(scope, signal);
        if (mutation.kind === "upsert" && (!file || file.digest !== mutation.digest))
          throw new SyncBlocked("file-changed");
        return this.store.stageSubmission(
          scope,
          mutation,
          file?.bytes,
          await this.store.inspectAsync(scope),
        );
      },
    );
  }
  private async reconcileCurrent(scope: Binding, rows: RemoteCurrent[], signal: AbortSignal) {
    const live: RemoteChange[] = [];
    for (const row of rows) {
      if ("absent" in row) {
        const pending = this.pending(scope, row.path);
        if (pending && this.store.forgetExpiredTombstone(scope, row.path, pending.expectedVersion))
          this.store.releaseSubmission(scope, pending.id);
        else throw new RemoteSyncError("sync_reset_required");
      } else if (row.deletedAt !== null) {
        this.store.deferRemoteChange(scope, scope.syncEpoch!, row);
        await this.reconcilePendingDelete(scope, row, signal);
      } else live.push(row);
    }
    const blocked = await this.applyLiveRows(scope, live, signal);
    for (const row of blocked) this.store.deferRemoteChange(scope, scope.syncEpoch!, row);
  }
  private deletionReview(scope: Binding): DeleteReview {
    const proof = this.store.inspect(scope);
    return {
      paths: this.work(scope)
        .filter(
          (row) =>
            row.digest === null &&
            (!row.submission || this.store.canSubmit(scope, row.submission, proof)),
        )
        .map(({ path, expectedVersion }) => ({ path, expectedVersion }))
        .sort((a, b) => a.path.localeCompare(b.path)),
      baselineCount: this.store.bases(scope).filter((row) => row.digest !== null).length,
    };
  }
  private async send(
    scope: Binding,
    work: Work[],
    signal: AbortSignal,
    approvedRemaining?: DeleteReview["paths"],
  ): Promise<"ok" | "changed" | "staging"> {
    const submissions: Submission[] = [];
    for (const item of work) {
      try {
        submissions.push(await this.freeze(scope, item, signal));
      } catch (error) {
        if (error instanceof InactiveSyncBindingError) throw error;
        for (const submission of submissions)
          if (!submission.attempted) this.store.releaseSubmission(scope, submission.id);
        return error instanceof SyncStagingLimitError ? "staging" : "changed";
      }
    }
    const rejectQuota = async () => {
      for (const submission of submissions)
        if (!submission.attempted) this.store.releaseSubmission(scope, submission.id);
      const uncertain = submissions.filter((row) => row.attempted);
      if (uncertain.length) {
        // An earlier lost reply may have committed. Re-read all available
        // current state before releasing the snapshot on a definite refusal.
        const pulled = await this.pull(scope, signal);
        if (pulled.complete && pulled.scope.generation === scope.generation) {
          const remaining = new Set(this.store.submissions(scope).map((row) => row.id));
          for (const submission of uncertain)
            if (remaining.has(submission.id)) this.store.releaseSubmission(scope, submission.id);
        }
      }
    };
    const outgoing: CommitMutation[] = [];
    for (const submission of submissions) {
      const current = await this.current(scope, signal);
      if (!this.store.canSubmit(scope, submission, await this.store.inspectAsync(scope))) {
        if (submission.digest === null) this.store.releaseSubmission(scope, submission.id);
        return "changed";
      }
      if (
        submission.digest === null &&
        (await this.options.isDirty(current, submission.nativePath))
      )
        throw new SyncBlocked("dirty-editor");
      if (submission.digest === null)
        outgoing.push({
          kind: "delete",
          path: submission.path,
          expectedVersion: submission.expectedVersion,
        });
      else {
        const bytes = this.store.snapshot(scope, submission.digest);
        if (!bytes) throw new SyncBlocked("recovery-bytes");
        try {
          const uploadId = await this.transport.upload(
            current,
            submission.path,
            submission.digest,
            bytes,
            signal,
          );
          outgoing.push({
            kind: "upsert",
            path: submission.path,
            expectedVersion: submission.expectedVersion,
            uploadId,
          });
        } catch (error) {
          if (error instanceof RemoteSyncError && error.code === "sync_quota_exceeded") {
            await rejectQuota();
          }
          throw error;
        }
      }
    }
    // Uploads can take a long time. Recheck exact absence and current scope
    // once more under the shared source lock before sending the commit.
    const checked = await withProjectPathLock(
      submissions.map((row) => ({
        path: filesystemPath.join(scope.root, row.nativePath),
        kind: "entry",
      })),
      async () => {
        const current = await this.current(scope, signal);
        if (submissions.some((row) => row.digest === null)) {
          for (const row of submissions)
            if (row.digest === null && (await this.options.isDirty(current, row.nativePath)))
              throw new SyncBlocked("dirty-editor");
          await this.current(scope, signal);
        }
        const proof = await this.store.inspectAsync(scope);
        if (submissions.some((row) => row.digest === null)) {
          const actual = this.deletionReview(this.store.binding(scope));
          const required = this.store.reviewDeletes(
            scope,
            actual,
            needsReview(actual.paths.length, actual.baselineCount),
          );
          if (
            required &&
            (!approvedRemaining ||
              JSON.stringify(required.paths) !== JSON.stringify(approvedRemaining))
          )
            return null;
          if (
            approvedRemaining &&
            JSON.stringify(actual.paths) !== JSON.stringify(approvedRemaining)
          )
            return null;
        }
        if (!submissions.every((submission) => this.store.canSubmit(scope, submission, proof)))
          return null;
        this.store.markAttempted(scope, submissions);
        return current;
      },
    );
    if (!checked) return "changed";
    const current = checked;
    if (signal.aborted) throw new InactiveSyncBindingError("Sync cancelled");
    try {
      const result = await this.transport.commit(
        current,
        {
          syncEpoch: current.syncEpoch!,
          lastSeq: current.lastSeq,
          deviceName: current.device,
          mutations: outgoing,
        },
        signal,
      );
      await this.current(scope, signal);
      assertCounter(result.headSeq, true);
      if (
        result.results.length !== submissions.length ||
        result.results.some(
          (row, index) => row.path !== submissions[index]?.path || row.version !== result.headSeq,
        )
      )
        throw new SyncBlocked("commit-response");
      this.store.confirmSubmissions(
        scope,
        current.syncEpoch!,
        result.results.map((row, index) => ({
          ...row,
          id: submissions[index]!.id,
        })),
      );
      const metrics = this.cycleMetrics.get(scope.id);
      if (metrics) {
        for (const submission of submissions) {
          if (submission.digest === null) metrics.deletedFiles += 1;
          else {
            metrics.uploadedFiles += 1;
            metrics.uploadedBytes += submission.size;
          }
        }
      }
      if (submissions.some((row) => row.digest !== null))
        this.store.clearExpiredThrottle(scope, this.now());
      this.options.committed?.(scope, submissions);
      return "ok";
    } catch (error) {
      if (error instanceof RemoteSyncError && error.code === "sync_quota_exceeded") {
        await rejectQuota();
        throw error;
      }
      if (error instanceof RemoteSyncError && error.code === "sync_conflict") {
        await this.reconcileCurrent(scope, error.current, signal);
        return "changed";
      }
      throw error;
    }
  }
  private async cycle(start: BindingScope, signal: AbortSignal): Promise<SyncOutcome> {
    let initialPhase: SyncCycleMetrics["phase"] = "delta";
    try {
      const initialBinding = this.store.binding(start);
      if (initialBinding.syncEpoch === null || initialBinding.bootstrapPending)
        initialPhase = "initial";
    } catch {
      // Inactive binding will settle cleanly inside cycleBody.
    }
    const metrics: SyncCycleMetrics = {
      phase: initialPhase,
      uploadedFiles: 0,
      downloadedFiles: 0,
      deletedFiles: 0,
      uploadedBytes: 0,
      downloadedBytes: 0,
      conflictCopies: 0,
      skippedFiles: 0,
      passes: 0,
    };
    this.cycleMetrics.set(start.id, metrics);
    try {
      const outcome = await this.cycleBody(start, signal, metrics);
      try {
        metrics.skippedFiles = this.store.skips(start).length;
      } catch {
        // Inactive/removed bindings have no live skip list.
      }
      const snapshot: SyncCycleMetrics = { ...metrics, passes: Math.max(1, metrics.passes) };
      this.options.onCycleMetrics?.(start, outcome, snapshot);
      return outcome;
    } finally {
      if (this.cycleMetrics.get(start.id) === metrics) this.cycleMetrics.delete(start.id);
    }
  }
  private async cycleBody(
    start: BindingScope,
    signal: AbortSignal,
    metrics: SyncCycleMetrics,
  ): Promise<SyncOutcome> {
    let scope = start;
    try {
      for (let pass = 0; pass < 3; pass++) {
        metrics.passes += 1;
        if (this.store.hasDeferred(scope))
          await this.scan(await this.current(scope, signal), signal);
        let pulled: { scope: Binding; complete: boolean };
        try {
          pulled = await this.pull(scope, signal);
        } catch (error) {
          if (error instanceof RemoteSyncError && error.code === "sync_reset_required") {
            const binding = await this.current(scope, signal);
            const first = await this.transport.changes(
              binding,
              { mode: "bootstrap", after: "0" },
              signal,
            );
            await this.current(scope, signal);
            this.validatePage(first, { mode: "bootstrap", after: "0" });
            metrics.phase = "reset_bootstrap";
            scope = this.store.beginBootstrap(binding, first.syncEpoch, first.through, true);
            await this.apply.preserveStale(scope);
            continue;
          }
          throw error;
        }
        scope = pulled.scope;
        if (!pulled.complete) return { status: "syncing" };
        await this.scan(pulled.scope, signal);
        let current = await this.current(scope, signal);
        this.options.inventoried?.(current);
        // A retrieval decision authorizes pulls only, even after later account
        // upgrades, successful empty scans or epoch resets.
        if (current.recovering === RETRIEVE_ONLY)
          return { status: "needs-attention", reason: "retrieve-only" };
        const proof = await this.store.inspectAsync(scope);
        for (const submission of this.store.submissions(current))
          if (
            submission.epoch === current.syncEpoch &&
            submission.comparisonId === current.comparisonId &&
            (!submission.attempted ||
              (submission.digest === null && !this.store.canSubmit(scope, submission, proof)))
          )
            this.store.releaseSubmission(current, submission.id);
        if (
          current.recovering &&
          !current.dirty &&
          current.health === "ready" &&
          !this.store.submissions(current).length &&
          !this.store.pendingApplies(current).length
        ) {
          const liveBases = new Set(
            this.store
              .bases(current)
              .filter((row) => row.digest !== null)
              .map((row) => row.path),
          );
          if (
            !this.store
              .entries(current)
              .some((row) => row.state === "live" && !liveBases.has(row.path))
          ) {
            this.store.finishRecovery(current, []);
            current = this.store.binding(scope);
          }
        }
        const work = this.work(current);
        const planned = work.length
          ? this.batches(current, work)
          : { batches: [], abandonedMove: false };
        const candidate = this.deletionReview(current);
        const brake = this.store.reviewDeletes(
          scope,
          candidate,
          planned.abandonedMove || needsReview(candidate.paths.length, candidate.baselineCount),
        );
        const allowed = !brake || (await this.options.approveDeletes?.(current, brake)) === true;
        let approvedRemaining = brake && allowed ? [...brake.paths] : undefined;
        if (!work.length) {
          const conflict = this.store
            .entries(scope)
            .some((row) => row.state === "live" && blockedByConflictCopy(row.path));
          const openDirty = this.options.hasDirtyEditors
            ? await this.options.hasDirtyEditors(current)
            : (
                await Promise.all(
                  this.store
                    .entries(scope)
                    .map((row) => this.options.isDirty(current, row.nativePath)),
                )
              ).some(Boolean);
          const latest = await this.current(scope, signal);
          const fresh = this.store.binding(scope);
          if (
            latest.changeCounter !== current.changeCounter ||
            fresh.dirty ||
            fresh.changeCounter !== current.changeCounter
          )
            return { status: "syncing" };
          if (
            openDirty ||
            fresh.recovering ||
            current.health !== "ready" ||
            current.dirty ||
            this.store.pendingApplies(scope).length ||
            conflict
          )
            return {
              status: "needs-attention",
              reason: openDirty
                ? "dirty-editor"
                : fresh.health !== "ready"
                  ? "local-review"
                  : fresh.recovering
                    ? "recovery"
                    : conflict
                      ? "conflict-copy"
                      : "local-review",
            };
          this.store.clearQuota(scope);
          return { status: "synced" };
        }
        const quota = new Set<QuotaDimension>();
        let projectedUsage: QuotaProjection | undefined;
        let quotaBlocked = false,
          quotaChanged = false,
          staging = false,
          changed = false,
          needsReset = false;
        const batches = allowed
          ? planned.batches
          : planned.batches.filter((batch) => batch.rows.every((row) => row.digest !== null));
        if (!batches.length && allowed) return { status: "needs-attention", reason: "local-review" };
        const blockedCategories = new Set<string>();
        const checkedCategories = new Set<string>();
        let dispatched = 0,
          more = false;
        for (const [index, { category, rows: batch }] of batches.entries()) {
          const retry = this.store.retryWindow(scope.account);
          if (retry && retry.retryAt > this.now() && batch.some((row) => row.digest !== null))
            return {
              status: "needs-attention",
              reason: "throttled",
              retryAt: new Date(retry.retryAt).toISOString(),
            };
          if (blockedCategories.has(category)) continue;
          if (!checkedCategories.has(category)) {
            checkedCategories.add(category);
            const blocked = this.store.quotaBlock(scope, category);
            if (blocked) {
              const usage = await this.quotaUsage(current, signal);
              if (
                blocked.work === this.workFingerprint(batches, category) &&
                blocked.usage === this.usageFingerprint(usage, blocked.exceeded)
              ) {
                // Distinct denied batches have no single aggregate projection.
                projectedUsage = quotaBlocked ? undefined : blocked.projectedUsage;
                quotaBlocked = true;
                for (const dimension of blocked.exceeded) quota.add(dimension);
                blockedCategories.add(category);
                continue;
              }
              this.store.clearQuota(scope, category);
            }
          }
          if (dispatched >= 20) {
            more = true;
            break;
          }
          dispatched++;
          try {
            const result = await this.send(current, batch, signal, approvedRemaining);
            if (result === "staging") staging = true;
            if (result === "ok" && approvedRemaining) {
              const removed = new Set(
                batch.filter((row) => row.digest === null).map((row) => row.path),
              );
              approvedRemaining = approvedRemaining.filter((row) => !removed.has(row.path));
            }
            if (result === "changed") {
              changed = true;
              break;
            }
          } catch (error) {
            if (error instanceof RemoteSyncError && error.code === "sync_quota_exceeded") {
              const usage = await this.quotaUsage(current, signal);
              const projected = this.exceededQuota(current, batch, usage);
              const exceeded = error.exceeded?.length ? error.exceeded : projected;
              const capacityChanged =
                !!error.exceeded?.length &&
                error.exceeded.every(
                  (dimension) =>
                    (dimension === "bytes" &&
                      usage.limitBytes !== undefined &&
                      !projected.includes("bytes")) ||
                    (dimension === "files" &&
                      usage.fileCount !== undefined &&
                      usage.fileLimit !== undefined &&
                      !projected.includes("files")),
                );
              if (capacityChanged) quotaChanged = true;
              else
                this.store.blockQuota(scope, category, {
                  work: this.workFingerprint(batches.slice(index), category),
                  usage: this.usageFingerprint(usage, exceeded),
                  ...(error.projectedUsage && { projectedUsage: error.projectedUsage }),
                  exceeded,
                });
              projectedUsage = quotaBlocked ? undefined : error.projectedUsage;
              for (const dimension of exceeded) quota.add(dimension);
              quotaBlocked = true;
              blockedCategories.add(category);
              continue;
            }
            if (error instanceof RemoteSyncError && error.code === "sync_reset_required") {
              needsReset = true;
              break;
            }
            throw error;
          }
        }
        if (needsReset) {
          const latest = await this.current(scope, signal);
          const page = await this.transport.changes(
            latest,
            { mode: "bootstrap", after: "0" },
            signal,
          );
          await this.current(scope, signal);
          this.validatePage(page, { mode: "bootstrap", after: "0" });
          metrics.phase = "reset_bootstrap";
          scope = this.store.beginBootstrap(latest, page.syncEpoch, page.through, true);
          await this.apply.preserveStale(scope);
          continue;
        }
        if (more && !staging && !changed) return { status: "syncing" };
        if (brake && !allowed)
          return {
            status: "needs-attention",
            reason: "bulk-delete",
            deletes: brake,
          };
        if (staging) return { status: "needs-attention", reason: "staging" };
        if (quotaChanged && pass === 0) continue;
        if (quotaBlocked)
          return {
            status: "needs-attention",
            reason: "quota",
            ...(quota.size ? { exceeded: [...quota] } : {}),
            ...(projectedUsage && { projectedUsage }),
          };
        if (changed && pass === 2) return { status: "needs-attention", reason: "changing" };
      }
      return { status: "syncing" };
    } catch (error) {
      if (error instanceof InactiveSyncBindingError || signal.aborted) return { status: "paused" };
      if (error instanceof SyncBlocked) return { status: "needs-attention", reason: error.reason };
      if (error instanceof SyncStagingLimitError)
        return { status: "needs-attention", reason: "staging" };
      if (error instanceof RemoteSyncError) {
        if (error.code === "rate_limited") {
          try {
            const retry = this.store.throttle(scope, this.now(), error.retryAfterMs);
            return {
              status: "needs-attention", reason: "throttled",
              retryAt: new Date(retry.retryAt).toISOString(),
            };
          } catch (failure) {
            if (failure instanceof InactiveSyncBindingError) return { status: "paused" };
            return { status: "needs-attention", reason: "local-error" };
          }
        }
        if (error.code === "sync_project_not_found")
          return { status: "paused", reason: "project-unavailable" };
        if (error.code === "sync_quota_exceeded")
          return { status: "needs-attention", reason: "quota", exceeded: error.exceeded, projectedUsage: error.projectedUsage };
        if (error.code === "auth_required" || error.code === "auth")
          return { status: "needs-attention", reason: "auth" };
        if (error.code === "offline" || error.code === "service_unavailable")
          return { status: "offline" };
        if (error.code === "sync_reset_required")
          return { status: "needs-attention", reason: "reset" };
        return { status: "needs-attention", reason: error.code };
      }
      return { status: "needs-attention", reason: "local-error" };
    }
  }
}
