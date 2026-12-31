import fs from "node:fs";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { filesystemPath } from "../filesystem-path.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { noteTreeChanged } from "../watcher.ts";
import { readStableSnapshot, verifiedSpelling, type StableFile } from "./discovery.ts";
import { wirePath, copyPath } from "./policy.ts";
import {
  probeEntryIdentity,
  hasNativeSpelling,
  fileObservationVersion,
  withinIoBudget,
} from "../cloud-upload/root-identity.ts";
import {
  contentDigest,
  InactiveSyncBindingError,
  type ApplyRecord,
  type Binding,
  type BindingScope,
  type LocalSyncStore,
  type Submission,
} from "./store.ts";
import type { RemoteChange, SyncLocalCapabilities } from "./protocol.ts";

export class SyncBlocked extends Error {
  constructor(
    readonly reason: string,
    readonly blockingPath?: string,
    readonly targetPath?: string,
  ) {
    super("Sync path requires attention");
  }
}
interface Landing {
  nativePath: string;
  file: StableFile | null;
  absentUnder?: string;
}
export interface ApplyOptions {
  deferTrash?: boolean;
  beforeTrash?: () => Promise<void>;
  onConflict?: () => void;
  onDeleted?: () => void;
}
const same = (file: StableFile | null, digest: string | null) => (file?.digest ?? null) === digest;
function conflictName(nativePath: string, device: string, date: Date, number: number): string {
  const label = device.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32) || "Device";
  const suffix =
    " (conflict " +
    date.toISOString().slice(0, 10) +
    " " +
    label +
    (number ? " " + number : "") +
    ")";
  return copyPath(nativePath, suffix);
}
export class SyncApply {
  constructor(
    private readonly store: LocalSyncStore,
    private readonly capabilities: SyncLocalCapabilities,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async current(scope: BindingScope, nativePath?: string): Promise<Binding> {
    const proof = await this.store.inspectAsync(scope);
    const binding = this.store.binding(scope);
    if (!proof.available || !proof.registered || binding.mode !== "active")
      throw new InactiveSyncBindingError("Sync project unavailable");
    if (nativePath && this.store.deferredPath(scope, nativePath))
      throw new SyncBlocked("placeholder");
    if (nativePath && !this.store.permits(scope, nativePath, proof))
      throw new SyncBlocked("excluded-path");
    return binding;
  }
  /** Resolve the wire key through real directory entries. Equivalent Unicode
   * spellings use the actual native entry. Case aliases of another wire key
   * and file/directory collisions require user review. */
  private async landing(
    scope: BindingScope,
    key: string,
    missingOnDistinctEntry = false,
  ): Promise<Landing> {
    if (wirePath(key) !== key) throw new SyncBlocked("nonportable-path");
    const binding = await this.current(scope);
    const parts = key.split("/");
    const actual: string[] = [];
    let parent = binding.root;
    for (let index = 0; index < parts.length; index++) {
      const name = parts[index]!;
      const directory = await withinIoBudget(fs.promises.readdir(parent)).catch(
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") return [] as string[];
          throw new SyncBlocked("path-unavailable");
        },
      );
      const matches = directory.filter((item) => item.normalize("NFC") === name);
      if (matches.length > 1) throw new SyncBlocked("unicode-collision");
      if (!matches.length) {
        const remaining = [...actual, ...parts.slice(index)].join("/");
        const candidate = [...actual, name].join("/");
        const probe = probeEntryIdentity(binding, candidate);
        if (!probe.absent) {
          let blocker: string | undefined;
          if (probe.identity) {
            const exact = await verifiedSpelling(binding, candidate, probe.identity);
            if ((await fs.promises.lstat(filesystemPath.join(binding.root, exact))).isFile())
              blocker = exact;
          }
          if (missingOnDistinctEntry && blocker && index < parts.length - 1)
            return this.absentBelowFile(scope, remaining, blocker);
          if (!(missingOnDistinctEntry && probe.identity))
            throw new SyncBlocked("case-collision", blocker, remaining);
        }
        await this.current(scope, remaining);
        return { nativePath: remaining, file: null };
      }
      actual.push(matches[0]!);
      const relative = actual.join("/");
      await this.current(scope, relative);
      parent = filesystemPath.join(binding.root, relative);
      const info = await withinIoBudget(fs.promises.lstat(parent, { bigint: true }));
      if (index < parts.length - 1) {
        if (!info.isDirectory() || info.isSymbolicLink()) {
          const blocker = info.isFile() && !info.isSymbolicLink() ? relative : undefined;
          if (missingOnDistinctEntry && blocker) {
            const remaining = [...actual, ...parts.slice(index + 1)].join("/");
            return this.absentBelowFile(scope, remaining, blocker);
          }
          throw new SyncBlocked(
            "path-collision",
            blocker,
            [...actual, ...parts.slice(index + 1)].join("/"),
          );
        }
      } else if (!info.isFile() || info.isSymbolicLink()) {
        if (missingOnDistinctEntry && info.isDirectory() && !info.isSymbolicLink())
          return { nativePath: relative, file: null };
        throw new SyncBlocked("path-collision");
      }
    }
    const nativePath = actual.join("/");
    const file = await withinIoBudget(readStableSnapshot(binding, nativePath));
    if (!file || (await verifiedSpelling(binding, nativePath, file.identity)) !== nativePath)
      throw new SyncBlocked("file-changed");
    await this.current(scope, nativePath);
    return { nativePath, file };
  }
  private absentBelowFile(scope: BindingScope, path: string, blocker: string): Landing {
    if (!this.store.permitsBlockedPath(scope, path, blocker))
      throw new SyncBlocked("excluded-path");
    return { nativePath: path, file: null, absentUnder: blocker };
  }
  private async editable(scope: BindingScope, relative: string, absentUnder?: string) {
    const binding = await this.current(scope, absentUnder ? undefined : relative);
    if (absentUnder && !this.store.permitsBlockedPath(scope, relative, absentUnder))
      throw new SyncBlocked("excluded-path");
    if (await this.capabilities.isDirty(binding, relative)) throw new SyncBlocked("dirty-editor");
    await this.current(scope, absentUnder ? undefined : relative);
    if (absentUnder && !this.store.permitsBlockedPath(scope, relative, absentUnder))
      throw new SyncBlocked("excluded-path");
  }

  /** Verify the actual ordinary-file obstacle and destination editor before
   * native Trash. An existing directory is never an eligible blocker. */
  async checkBlockedDestination(
    scope: BindingScope,
    relative: string,
    blocker: string,
    target: string,
  ): Promise<void> {
    try {
      await this.landing(scope, relative);
    } catch (error) {
      if (
        error instanceof SyncBlocked &&
        error.blockingPath === blocker &&
        error.targetPath === target
      ) {
        if (this.store.deferredPath(scope, target)) throw new SyncBlocked("placeholder");
        await this.editable(scope, target, blocker);
        return;
      }
      throw error;
    }
    throw new SyncBlocked("file-changed");
  }
  /** Reuse the ordinary apply journal for an expected-absent destination
   * blocked by a known old file. Reserving the bytes before Trash makes
   * both staging pressure and crash recovery safe. */
  async prepareBlockedDestination(
    scope: BindingScope,
    row: RemoteChange,
    blocker: string,
    target: string,
    incoming?: Uint8Array,
  ): Promise<"ready" | "download"> {
    const binding = await this.current(scope);
    return withProjectPathLock([{ path: binding.root, kind: "subtree" }], async () => {
      const current = await this.current(scope);
      await this.checkBlockedDestination(scope, row.path, blocker, target);
      const existing = this.store.pendingApplies(scope).find((intent) => intent.path === row.path);
      if (existing) {
        if (
          existing.epoch !== current.syncEpoch ||
          existing.comparisonId !== current.comparisonId ||
          existing.expectedDigest !== null ||
          existing.conflictPath !== null ||
          existing.nativePath !== target
        )
          throw new SyncBlocked("interrupted-publication");
        if (existing.version === row.version && existing.resultDigest === row.sha256) {
          const data =
            existing.stagedSnapshot && this.store.snapshot(scope, existing.stagedSnapshot);
          if (!data || data.byteLength !== row.size) throw new SyncBlocked("recovery-bytes");
          return "ready";
        }
      }
      if (!incoming) return "download";
      await this.checkBlockedDestination(scope, row.path, blocker, target);
      this.store.prepareApply(
        scope,
        {
          path: row.path,
          nativePath: target,
          version: row.version,
          digest: row.sha256,
          size: row.size,
        },
        current.syncEpoch!,
        null,
        incoming,
        null,
        await this.store.inspectAsync(scope),
        existing,
        blocker,
      );
      return "ready";
    });
  }
  /** Final synchronous fence after the last renderer or filesystem await. */
  private physical(scope: BindingScope, nativePath: string, expected: StableFile | null): Binding {
    const binding = this.store.binding(scope),
      proof = this.store.inspect(scope);
    if (
      !proof.available ||
      !proof.registered ||
      !this.store.permits(scope, nativePath, proof) ||
      this.store.deferredPath(scope, nativePath)
    )
      throw new SyncBlocked("path-changed");
    const actual = probeEntryIdentity(binding, nativePath);
    if (expected === null) {
      if (!actual.absent) throw new SyncBlocked("file-changed");
      return binding;
    }
    if (
      actual.identity !== expected.identity ||
      !hasNativeSpelling(binding, nativePath) ||
      fileObservationVersion(
        fs.lstatSync(filesystemPath.join(binding.root, nativePath), {
          bigint: true,
        }),
      ) !== expected.version
    )
      throw new SyncBlocked("file-changed");
    return binding;
  }
  private async checked(scope: BindingScope, nativePath: string, expected: StableFile | null) {
    await this.editable(scope, nativePath);
    const landing = await this.landing(scope, wirePath(nativePath));
    if (
      landing.nativePath !== nativePath ||
      !same(landing.file, expected?.digest ?? null) ||
      landing.file?.identity !== expected?.identity ||
      landing.file?.version !== expected?.version
    )
      throw new SyncBlocked("file-changed");
    await this.editable(scope, nativePath);
    this.physical(scope, nativePath, expected);
  }
  private async publish(
    scope: BindingScope,
    nativePath: string,
    bytes: Uint8Array,
    previous: StableFile | null,
    conflict?: { path: string; file: StableFile },
  ) {
    const binding = await this.current(scope, nativePath);
    const absolute = filesystemPath.join(binding.root, nativePath);
    const recheck = async () => {
      await this.checked(scope, nativePath, previous);
      if (conflict) this.physical(scope, conflict.path, conflict.file);
      this.physical(scope, nativePath, previous);
    };
    await recheck();
    const mode = previous ? (await fs.promises.stat(absolute)).mode & 0o777 : 0o600;
    await writeFileAtomicAsync(absolute, bytes, {
      mode,
      exclusive: previous === null,
      durable: true,
      beforeStage: recheck,
      beforeRename: recheck,
      beforeRetry: recheck,
    });
    const final = await this.landing(scope, wirePath(nativePath));
    if (final.nativePath !== nativePath || final.file?.digest !== contentDigest(bytes))
      throw new SyncBlocked("file-changed");
    this.store.dirty(scope);
    noteTreeChanged();
    return final.file;
  }
  private async allocateConflict(
    scope: BindingScope,
    nativePath: string,
    device: string,
    reusableDigest?: string,
  ): Promise<string> {
    for (let number = 0; number < 1000; number++) {
      const candidate = conflictName(nativePath, device, this.now(), number);
      const binding = await this.current(scope, candidate);
      if (probeEntryIdentity(binding, candidate).absent) return candidate;
      if (reusableDigest) {
        try {
          const existing = await this.landing(scope, wirePath(candidate));
          if (existing.nativePath === candidate && existing.file?.digest === reusableDigest)
            return candidate;
        } catch (error) {
          if (!(error instanceof SyncBlocked)) throw error;
        }
      }
    }
    throw new SyncBlocked("conflict-name");
  }
  private async copy(
    scope: BindingScope,
    nativePath: string,
    digest: string,
    from: Uint8Array,
  ): Promise<StableFile> {
    const landing = await this.landing(scope, wirePath(nativePath));
    if (landing.nativePath !== nativePath) throw new SyncBlocked("conflict-name");
    if (landing.file) {
      if (landing.file.digest !== digest) throw new SyncBlocked("conflict-copy-changed");
      return landing.file;
    }
    return this.publish(scope, nativePath, from, null);
  }
  /** Preserve journal bytes without replacing a newer observation. */
  private async preserveEvidence(
    scope: BindingScope,
    nativePath: string,
    digest: string | null,
    device: string,
  ): Promise<string | null> {
    if (digest === null) return null;
    const data = this.store.snapshot(scope, digest);
    if (!data) throw new SyncBlocked("recovery-bytes");
    let recoveryPath = nativePath;
    try {
      const existing = await this.landing(scope, wirePath(nativePath));
      if (existing.file?.digest === digest) return existing.nativePath;
    } catch (error) {
      if (!(error instanceof SyncBlocked)) throw error;
      const blocker = error.blockingPath;
      if (
        blocker &&
        nativePath.split("/").length > blocker.split("/").length &&
        this.store.permitsBlockedPath(scope, nativePath, blocker)
      ) {
        // A staged child cannot land beneath an existing ordinary file.
        // Preserve it beside that verified ancestor, within the same scope.
        const parent = blocker.split("/").slice(0, -1);
        recoveryPath = [...parent, nativePath.split("/").at(-1)!].join("/");
      }
    }
    const copy = await this.allocateConflict(scope, recoveryPath, device, digest);
    await this.copy(scope, copy, digest, data);
    return copy;
  }
  private async finishIntent(
    scope: BindingScope,
    intent: ApplyRecord,
    signal?: AbortSignal,
    beforeTrash?: () => Promise<void>,
  ): Promise<"applied" | "initial"> {
    const landing = await this.landing(scope, intent.path, intent.resultDigest === null);
    if (
      landing.nativePath !== intent.nativePath &&
      (intent.resultDigest !== null || landing.file !== null)
    )
      throw new SyncBlocked("file-changed");
    const previous =
      intent.expectedDigest === null ? null : this.store.snapshot(scope, intent.expectedDigest);
    const incoming =
      intent.resultDigest === null ? null : this.store.snapshot(scope, intent.resultDigest);
    if (
      (intent.expectedDigest !== null && !previous) ||
      (intent.resultDigest !== null && !incoming)
    )
      throw new SyncBlocked("recovery-bytes");
    let copy: StableFile | undefined;
    if (intent.conflictPath) {
      const observed = await this.landing(scope, wirePath(intent.conflictPath));
      if (
        observed.nativePath !== intent.conflictPath ||
        (observed.file && observed.file.digest !== intent.expectedDigest)
      )
        throw new SyncBlocked("conflict-copy-changed");
      if (observed.file) copy = observed.file;
      else if (!same(landing.file, intent.expectedDigest))
        throw new SyncBlocked("conflict-copy-missing");
    }
    if (same(landing.file, intent.resultDigest) && (!intent.conflictPath || copy)) {
      const proof = await this.store.inspectAsync(scope);
      this.store.confirmApply(scope, intent.epoch, intent, proof, {
        result: landing.file,
        ...(landing.absentUnder ? { absentUnder: landing.absentUnder } : {}),
        ...(copy ? { copy } : {}),
      });
      this.store.dirty(scope);
      return "applied";
    }
    if (!same(landing.file, intent.expectedDigest))
      throw new SyncBlocked("interrupted-publication");
    await this.editable(scope, intent.nativePath);
    if (intent.conflictPath && !copy)
      copy = await this.copy(scope, intent.conflictPath, intent.expectedDigest!, previous!);
    if (intent.conflictPath && copy?.digest !== intent.expectedDigest)
      throw new SyncBlocked("conflict-copy-changed");
    let result: StableFile | null;
    if (incoming !== null)
      result = await this.publish(
        scope,
        intent.nativePath,
        incoming!,
        landing.file,
        intent.conflictPath && copy ? { path: intent.conflictPath, file: copy } : undefined,
      );
    else {
      if (landing.file) {
        await this.checked(scope, intent.nativePath, landing.file);
        await beforeTrash?.();
        const binding = this.physical(scope, intent.nativePath, landing.file);
        signal?.throwIfAborted();
        await this.capabilities.trash(
          binding,
          intent.nativePath,
          {
            identity: landing.file.identity,
            version: landing.file.version,
            digest: landing.file.digest,
          },
          signal,
        );
        const after = await this.landing(scope, intent.path);
        if (after.file) throw new SyncBlocked("trash-failed");
        this.store.dirty(scope);
        noteTreeChanged();
      }
      result = null;
    }
    const checkedCopy = intent.conflictPath
      ? (await this.landing(scope, wirePath(intent.conflictPath))).file
      : undefined;
    const proof = await this.store.inspectAsync(scope);
    this.store.confirmApply(scope, intent.epoch, intent, proof, {
      result,
      ...(checkedCopy ? { copy: checkedCopy } : {}),
    });
    return "applied";
  }
  /** Apply one current row or request a verified download outside the lock.
   * Existing journals reconcile independently before newer versions. */
  async apply(
    scope: BindingScope,
    row: Pick<RemoteChange, "path" | "version" | "sha256" | "size">,
    incoming?: Uint8Array,
    signal?: AbortSignal,
    options: ApplyOptions = {},
  ): Promise<"applied" | "download" | "deferred"> {
    const binding = await this.current(scope);
    return withProjectPathLock([{ path: binding.root, kind: "subtree" }], async () => {
      const current = await this.current(scope);
      const base = this.store.baseline(scope, row.path);
      if (base && BigInt(base.version) >= BigInt(row.version)) return "applied";
      let retainedConflict: string | null = null;
      let supersedes: ApplyRecord | undefined;
      const pending = this.store.pendingApplies(scope).find((item) => item.path === row.path);
      if (pending) {
        if (pending.epoch !== current.syncEpoch || pending.comparisonId !== current.comparisonId)
          throw new SyncBlocked("old-apply");
        const disk = await this.landing(scope, row.path, row.sha256 === null);
        const sameExpected = same(disk.file, pending.expectedDigest);
        const sameResult = same(disk.file, pending.resultDigest);
        const copy = pending.conflictPath
          ? await this.landing(scope, wirePath(pending.conflictPath))
          : null;
        const copyIntact =
          !copy ||
          (copy.nativePath === pending.conflictPath &&
            (!copy.file || copy.file.digest === pending.expectedDigest));
        if (copyIntact && (sameExpected || (sameResult && (!copy || copy.file)))) {
          if (pending.version === row.version || sameResult) {
            if (options.deferTrash && pending.resultDigest === null && !sameResult) {
              await this.editable(scope, disk.nativePath);
              this.physical(scope, disk.nativePath, disk.file);
              this.store.releaseApply(scope, pending);
              return "deferred";
            }
            await this.finishIntent(scope, pending, signal, options.beforeTrash);
            if (pending.version === row.version) return "applied";
          } else {
            if (copy?.file) retainedConflict = pending.conflictPath;
            supersedes = pending;
          }
        } else {
          // A previous publication was interrupted and its original or copy
          // changed independently. Preserve the journal's previously observed
          // user bytes before replacing the intent. A changed copy is itself
          // user content and is never overwritten.
          if (pending.expectedDigest !== null && pending.expectedDigest !== disk.file?.digest) {
            await this.preserveEvidence(
              scope,
              pending.conflictPath ?? pending.nativePath,
              pending.expectedDigest,
              current.device,
            );
          } else if (pending.conflictPath && !copyIntact && pending.expectedDigest) {
            const replacement = await this.allocateConflict(
              scope,
              pending.nativePath,
              current.device,
              pending.expectedDigest,
            );
            // Retain the already durable expected snapshot in the replacement
            // intent; finishIntent publishes it before touching the original.
            retainedConflict = replacement;
          }
          if (pending.resultDigest !== row.sha256 && pending.resultDigest !== disk.file?.digest)
            await this.preserveEvidence(
              scope,
              pending.nativePath,
              pending.resultDigest,
              current.device,
            );
          supersedes = pending;
        }
      }
      const landing = await this.landing(scope, row.path, row.sha256 === null);
      const baseline = this.store.baseline(scope, row.path);
      const wanted = {
        path: row.path,
        nativePath: landing.nativePath,
        version: row.version,
        digest: row.sha256,
        size: row.size,
      };
      const record = async () =>
        this.store.recordBaseline(
          scope,
          current.syncEpoch!,
          wanted,
          await this.store.inspectAsync(scope),
          landing.absentUnder,
        );
      if (row.sha256 === null) await this.editable(scope, landing.nativePath, landing.absentUnder);
      if (same(landing.file, row.sha256)) {
        if (supersedes) this.store.releaseApply(scope, supersedes);
        await record();
        return "applied";
      }
      if (row.sha256 === null && (!baseline || landing.file?.digest !== baseline.digest)) {
        // The local edit remains at its original path and will recreate against the tombstone.
        if (supersedes) this.store.releaseApply(scope, supersedes);
        await record();
        return "applied";
      }
      if (row.sha256 === null && options.deferTrash) {
        if (supersedes && same(landing.file, supersedes.expectedDigest)) {
          // The superseded publication did not replace this source. Its
          // remote bytes are no longer the authoritative version.
          this.physical(scope, landing.nativePath, landing.file);
          this.store.releaseApply(scope, supersedes);
        }
        return "deferred";
      }
      await this.editable(scope, landing.nativePath);
      if (row.sha256 !== null && !incoming) return "download";
      if (
        row.sha256 !== null &&
        (!incoming || incoming.byteLength !== row.size || contentDigest(incoming) !== row.sha256)
      )
        throw new SyncBlocked("download-checksum");
      const conflict =
        landing.file && row.sha256 !== null && landing.file.digest !== baseline?.digest
          ? (retainedConflict ??
            (await this.allocateConflict(scope, landing.nativePath, current.device)))
          : null;
      const intent = this.store.prepareApply(
        scope,
        wanted,
        current.syncEpoch!,
        landing.file?.bytes ?? null,
        incoming ?? null,
        conflict,
        await this.store.inspectAsync(scope),
        supersedes,
      );
      await this.finishIntent(scope, intent, signal, options.beforeTrash);
      if (conflict) options.onConflict?.();
      if (row.sha256 === null) options.onDeleted?.();
      return "applied";
    });
  }
  /** Retain user bytes before releasing an uncertain submission. */
  async preserveSubmission(scope: BindingScope, submission: Submission): Promise<void> {
    const binding = await this.current(scope);
    await withProjectPathLock([{ path: binding.root, kind: "subtree" }], async () => {
      const current = await this.current(scope);
      await this.preserveEvidence(scope, submission.nativePath, submission.digest, current.device);
      this.store.releaseSubmission(scope, submission.id);
    });
  }
  /** A restore/reset cannot reuse an older intent. Copy any otherwise lost
   * durable bytes to ordinary files before retiring that evidence. */
  async preserveStale(scope: BindingScope): Promise<void> {
    const binding = await this.current(scope);
    await withProjectPathLock([{ path: binding.root, kind: "subtree" }], async () => {
      const current = await this.current(scope);
      const preserve = (nativePath: string, digest: string | null) =>
        this.preserveEvidence(scope, nativePath, digest, current.device);
      for (const submission of this.store.submissions(scope))
        if (
          submission.epoch !== current.syncEpoch ||
          submission.comparisonId !== current.comparisonId
        ) {
          await preserve(submission.nativePath, submission.digest);
          this.store.releaseSubmission(scope, submission.id);
        }
      for (const intent of this.store.pendingApplies(scope))
        if (intent.epoch !== current.syncEpoch || intent.comparisonId !== current.comparisonId) {
          if (intent.conflictPath) await preserve(intent.conflictPath, intent.previousSnapshot);
          else await preserve(intent.nativePath, intent.previousSnapshot);
          await preserve(intent.nativePath, intent.stagedSnapshot);
          this.store.releaseApply(scope, intent);
        }
    });
  }
}
