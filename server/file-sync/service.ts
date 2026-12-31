import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { getHostedAccountSession, syncAccountEpoch, syncProjectRemovals } from "../app-config.ts";
import { filesystemPath } from "../filesystem-path.ts";
import { syncNativeRequest } from "../hosted-auth-transport.ts";
import { LocalSyncStore, RETRIEVE_ONLY, contentDigest, type Binding, type PublicationIntent } from "./store.ts";
import { LocalSyncCoordinator } from "./coordinator.ts";
import { SyncLoop, type DeleteReview, type SyncCycleMetrics, type SyncOutcome } from "./loop.ts";
import { telemetry } from "../telemetry.ts";
import { cloudSyncHealthReasonSchema, type TelemetryEvent } from "../../shared/protocols/http/telemetry.ts";
import { HostedSyncTransport, type HistoryVersion, type HostedProject, type HostedUsage } from "./transport.ts";
import {
  identifyRootAsync,
  comparisonRules,
  withinIoBudget,
  verifyRoot,
  overlaps,
  type RootIdentity,
  probeEntryIdentity,
  fileObservationVersion,
} from "../cloud-upload/root-identity.ts";
import { inspectProjectScopeAsync, scopeInputs, eligiblePath } from "./scope.ts";
import { discover, readStableSnapshot } from "./discovery.ts";
import { wirePath, copyPath, addPotentialShareCandidate } from "./policy.ts";
import { RemoteSyncError, type QuotaDimension } from "./protocol.ts";
import { createCloudAgentReference } from "./agent-reference.ts";
import { localSyncSetupEpoch } from "./events.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { noteTreeChanged } from "../watcher.ts";
import { ProjectShareService } from "./share.ts";
import { quotaProjectionSchema } from "../../shared/protocols/http/file-sync.ts";
import { SHARE_CANDIDATE_SAMPLE_SIZE, shareEvidenceFingerprint, type ShareAction, type ShareSelection, type ShareCandidates, type ShareOwnerState } from "../../shared/protocols/http/file-sync-share.ts";

const REVIEW_TTL = 10 * 60_000;
const PUBLICATION_REPLAY_TTL = 24 * 60 * 60_000;
const supportsReplay = (usage: HostedUsage) => usage.projectLimit !== undefined &&
  usage.fileLimit !== undefined && usage.fileCount !== undefined;
function projectUsage(usage: HostedUsage, projects: number, files: number, bytes: number): HostedUsage {
  return {
    ...usage,
    ...(usage.syncBytes !== undefined && { syncBytes: String(BigInt(usage.syncBytes) + BigInt(bytes)) }),
    projectCount: usage.projectCount + projects,
    ...(usage.fileCount === undefined ? {} : { fileCount: usage.fileCount + files }),
    usedBytes: String(BigInt(usage.usedBytes) + BigInt(bytes)),
  };
}
// Public reads may accrue transfer bytes between preview and confirmation.
// Compare only the reviewed private capacity and eligibility.
function capacityKey(usage: HostedUsage) {
  return JSON.stringify([usage.usedBytes, usage.limitBytes, usage.fileCount, usage.fileLimit,
    usage.projectCount, usage.projectLimit, usage.access]);
}
function quotaExceeded(usage: HostedUsage, count: number, bytes: number): QuotaDimension[] {
  const projected = projectUsage(usage, 1, count, bytes);
  const result: QuotaDimension[] = [];
  if (usage.projectLimit !== undefined && projected.projectCount > usage.projectLimit) result.push("projects");
  if (count && projected.fileCount !== undefined && usage.fileLimit !== undefined && projected.fileCount > usage.fileLimit) result.push("files");
  if (bytes && BigInt(projected.usedBytes) > BigInt(usage.limitBytes)) result.push("bytes");
  return result;
}
function quotaRefusal(usage: HostedUsage, count: number, bytes: number, exceeded: QuotaDimension[],
  projection?: RemoteSyncError["projectedUsage"]) {
  return new RemoteSyncError("sync_quota_exceeded", [], exceeded, undefined, undefined,
    projection ?? quotaProjectionSchema.parse(projectUsage(usage, 1, count, bytes)));
}
interface PublicationReview {
  setupEpoch: number;
  account: string;
  epoch: string;
  identity: RootIdentity;
  review: string;
  usage: HostedUsage;
  projects: string[];
  pendingId?: string;
  expires: number;
}
interface RetirementReview {
  account: string;
  epoch: string;
  cloud: HostedProject;
  binding?: Binding;
  coverage: { unverifiedCount: number | null; sampleUnverifiedPaths: string[]; fingerprint: string };
  expires: number;
}
type Session = { userId: string; email: string };
type FirstTransfer = {
  generation: number;
  totalFiles: number;
  totalBytes: number;
  files: Map<string, number>;
  bytesTransferred: number;
};
type TransferBurst = {
  generation: number;
  startedAt: number;
  phase: SyncCycleMetrics["phase"];
  uploadedFiles: number;
  downloadedFiles: number;
  deletedFiles: number;
  uploadedBytes: number;
  downloadedBytes: number;
  conflictCopies: number;
  skippedFiles: number;
  passes: number;
  capture: (event: TelemetryEvent) => void;
};
type HealthSnapshot = {
  generation: number;
  status: "synced" | "offline" | "paused" | "needs-attention";
  reason?: string;
  exceededKey?: string;
  degradedSince?: number;
};
const isDegradedSyncHealth = (
  status: HealthSnapshot["status"],
  reason?: string,
): boolean => status === "needs-attention" || status === "offline" || (status === "paused" && Boolean(reason));
type Options = {
  enabled: boolean;
  sharingEnabled?: boolean;
  shareLinksEnabled?: boolean;
  directory: string;
  configuredRoots: () => readonly string[];
  openRoots?: () => readonly string[];
  session?: () => Session | undefined;
  transport?: HostedSyncTransport;
  native?: (input: unknown, signal?: AbortSignal) => Promise<boolean>;
  automatic?: boolean;
  listenEvents?: boolean;
  recordTelemetry?: (event: TelemetryEvent) => void;
};
export class FileSyncService {
  private store?: LocalSyncStore;
  private coordinator?: LocalSyncCoordinator;
  private loop?: SyncLoop;
  private readonly session: () => Session | undefined;
  private readonly transport: HostedSyncTransport;
  private readonly sharing: ProjectShareService;
  private readonly native: (input: unknown, signal?: AbortSignal) => Promise<boolean>;
  private readonly states = new Map<
    string,
    SyncOutcome & { generation: number; checkedAt?: string }
  >();
  private readonly firstTransfers = new Map<string, FirstTransfer>();
  private readonly activeTransfers = new Map<string, TransferBurst>();
  private readonly lastCycleMetrics = new Map<string, { generation: number; metrics: SyncCycleMetrics }>();
  private readonly healthStates = new Map<string, HealthSnapshot>();
  private telemetryCapture(): (event: TelemetryEvent) => void {
    if (this.options.recordTelemetry) return this.options.recordTelemetry;
    const scoped = telemetry.scoped();
    return (event) => { scoped(event); };
  }
  private beginFirstTransfer(binding: Binding, count: number, bytes: number) {
    this.firstTransfers.set(binding.id, {
      generation: binding.generation,
      totalFiles: count,
      totalBytes: bytes,
      files: new Map(),
      bytesTransferred: 0,
    });
  }
  private transferProgress(binding: Binding) {
    const transfer = this.firstTransfers.get(binding.id);
    if (binding.mode !== "active" || transfer?.generation !== binding.generation) return undefined;
    return {
      filesTransferred: transfer.files.size,
      totalFiles: Math.max(transfer.totalFiles, transfer.files.size),
      bytesTransferred: transfer.bytesTransferred,
      totalBytes: Math.max(transfer.totalBytes, transfer.bytesTransferred),
    };
  }
  private readonly approvals = new Map<
    string,
    { generation: number; account: string; review: string }
  >();
  private readonly previews = new Map<
    string,
    PublicationReview
  >();
  private readonly activePreviews = new Set<string>();
  private readonly activePublicationRoots = new Map<string, RootIdentity>();
  private publicationView(pending: PublicationIntent) {
    return { name: pending.name, createdAt: new Date(pending.createdAt).toISOString(),
      ...(pending.project ? { project: pending.project } : {}) };
  }
  private readonly retirementReviews = new Map<string, RetirementReview>();
  private readonly retiring = new Set<string>();
  private unavailable = false;
  private closing = false;
  constructor(private readonly options: Options) {
    this.session = options.session ?? getHostedAccountSession;
    this.transport = options.transport ?? new HostedSyncTransport();
    this.sharing = new ProjectShareService(path.join(options.directory, "share-pending"), this.transport, options.shareLinksEnabled);
    this.native = options.native ?? syncNativeRequest;
    if (
      options.enabled &&
      (fs.existsSync(path.join(options.directory, "sync.sqlite")) ||
        fs.existsSync(path.join(options.directory, "registry-initialized")))
    ) {
      try {
        this.open();
      } catch {
        this.unavailable = true;
      }
    }
  }
  private get sharingAvailable() { return this.options.enabled && this.options.sharingEnabled === true; }
  private shareCache(owner: string, epoch: string, project: string) {
    return this.sharingAvailable ? this.sharing.cached(owner, epoch, project) : undefined;
  }
  async share(selection: ShareSelection, input: ShareAction, assertAccount: () => void = () => {}) {
    if (!this.sharingAvailable) throw new RemoteSyncError("share-disabled");
    const session = this.session(), epoch = syncAccountEpoch();
    if (!session) throw new RemoteSyncError("auth");
    const check = () => {
      assertAccount();
      if (this.closing || this.session()?.userId !== session.userId || syncAccountEpoch() !== epoch || this.retiring.has(selection.project))
        throw new RemoteSyncError("scope-changed");
      if (selection.root) {
        const root = this.registeredRoot(selection.root);
        const binding = root && this.binding(root);
        if (!root || !binding || binding.account !== session.userId || binding.project !== selection.project ||
          this.scopeFor(root, epoch, binding) !== selection.scope || !verifyRoot(binding)) throw new RemoteSyncError("scope-changed");
      }
    };
    check();
    const result = await this.sharing.execute({ account: session.userId, email: session.email, epoch, project: selection.project,
      selection: JSON.stringify([selection.root, selection.scope]), check }, input);
    check();
    return result;
  }
  private requireEnabled() {
    if (!this.options.enabled || this.unavailable) throw new Error("Sync unavailable");
  }
  private owner() {
    this.requireEnabled();
    const account = this.session()?.userId;
    if (!account) throw new RemoteSyncError("auth");
    return account;
  }
  registeredRoot(root: string): string | null {
    // Project chrome submits the exact registry spelling. Never probe an
    // unregistered path, including an alias supplied by the renderer.
    if (!root) return null;
    return this.options.configuredRoots().find((candidate) => candidate === root) ?? null;
  }
  private root(root: string) {
    const absolute = filesystemPath.absolute(root);
    if (
      !this.options
        .configuredRoots()
        .some(
          (candidate) => filesystemPath.identity(candidate) === filesystemPath.identity(absolute),
        )
    )
      throw new Error("Project must be registered");
    return absolute;
  }
  private open() {
    this.requireEnabled();
    if (this.store) return this.store;
    const store = new LocalSyncStore(this.options.directory);
    let coordinator: LocalSyncCoordinator | undefined;
    try {
      coordinator = new LocalSyncCoordinator(store, {
        subject: this.session()?.userId,
        configuredRoots: this.options.configuredRoots,
        ...(this.options.openRoots ? { openRoots: this.options.openRoots } : {}),
        ...(this.options.automatic === undefined ? {} : { automatic: this.options.automatic }),
        ...(this.options.listenEvents === undefined
          ? {}
          : { listenEvents: this.options.listenEvents }),
        sync: async (binding) => this.closing || (await this.run(binding)).status !== "syncing",
        retryAt: (binding) => {
          const state = this.states.get(binding.id);
          if (state?.reason === "throttled" && state.retryAt) return Date.parse(state.retryAt);
        },
        retire: (id) => {
          this.loop?.cancel(id);
          if (id) {
            this.firstTransfers.delete(id);
            this.activeTransfers.delete(id);
            this.lastCycleMetrics.delete(id);
            this.healthStates.delete(id);
          } else {
            this.firstTransfers.clear();
            this.activeTransfers.clear();
            this.lastCycleMetrics.clear();
            this.healthStates.clear();
          }
          this.approvals.clear();
          this.previews.clear();
          this.retirementReviews.clear();
        },
      });
      const check = async (binding: Binding, relative: string | null) =>
        !(await this.native({ kind: "check", root: binding.root, path: relative }));
      this.loop = new SyncLoop(store, coordinator, this.transport, {
        inventoried: (binding) => {
          const transfer = this.firstTransfers.get(binding.id);
          if (transfer?.generation !== binding.generation || binding.dirty) return;
          const live = store.entries(binding).filter((row) => row.state === "live");
          const bases = new Map(store.bases(binding).map((row) => [row.path, row]));
          transfer.totalFiles = live.length;
          transfer.totalBytes = live.reduce((sum, row) => sum + row.size, 0);
          transfer.files.clear();
          transfer.bytesTransferred = 0;
          for (const row of live) {
            if (bases.get(row.path)?.digest !== row.digest) continue;
            transfer.files.set(row.path, row.size);
            transfer.bytesTransferred += row.size;
          }
        },
        committed: (binding, rows) => {
          const transfer = this.firstTransfers.get(binding.id);
          if (transfer?.generation !== binding.generation) return;
          for (const row of rows) {
            transfer.bytesTransferred -= transfer.files.get(row.path) ?? 0;
            if (row.digest === null) transfer.files.delete(row.path);
            else {
              transfer.files.set(row.path, row.size);
              transfer.bytesTransferred += row.size;
            }
          }
        },
        onCycleMetrics: (scope, _outcome, metrics) => {
          this.lastCycleMetrics.set(scope.id, { generation: scope.generation, metrics });
        },
        isDirty: check,
        hasDirtyEditors: (binding) => check(binding, null),
        trash: async (binding, relative, observation, signal) => {
          if (
            !(await this.native(
              {
                kind: "trash",
                root: binding.root,
                physical: binding.physical,
                path: relative,
                identity: observation.identity,
                version: observation.version,
                digest: observation.digest,
              },
              signal,
            ))
          )
            throw new Error("Trash unavailable");
        },
        approveDeletes: async (binding, review) => {
          const approved = this.approvals.get(binding.id);
          return (
            approved?.generation === binding.generation &&
            approved.account === binding.account &&
            approved.review === JSON.stringify(review)
          );
        },
      });
      this.store = store;
      this.coordinator = coordinator;
      return store;
    } catch (error) {
      if (coordinator) void coordinator.close();
      else store.close();
      throw error;
    }
  }
  private binding(root: string) {
    return this.store
      ?.bindings()
      .find((row) => filesystemPath.identity(row.root) === filesystemPath.identity(root));
  }
  private current(root: string): Binding {
    const owner = this.owner();
    const binding = this.binding(this.root(root));
    if (!binding || binding.account !== owner) throw new Error("No active account binding");
    return binding;
  }
  private async run(binding: Binding) {
    const prior = this.states.get(binding.id);
    const existingBurst = this.activeTransfers.get(binding.id);
    const isInitial =
      this.firstTransfers.get(binding.id)?.generation === binding.generation ||
      binding.syncEpoch === null ||
      binding.bootstrapPending;
    const burst: TransferBurst =
      existingBurst && existingBurst.generation === binding.generation
        ? existingBurst
        : {
            generation: binding.generation,
            startedAt: performance.now(),
            phase: isInitial ? "initial" : "delta",
            uploadedFiles: 0,
            downloadedFiles: 0,
            deletedFiles: 0,
            uploadedBytes: 0,
            downloadedBytes: 0,
            conflictCopies: 0,
            skippedFiles: 0,
            passes: 0,
            capture: this.telemetryCapture(),
          };
    this.activeTransfers.set(binding.id, burst);
    this.states.set(binding.id, {
      status: "syncing",
      generation: binding.generation,
      ...(prior?.checkedAt ? { checkedAt: prior.checkedAt } : {}),
    });
    this.lastCycleMetrics.delete(binding.id);
    const outcome = await this.loop!.run(binding);
    const recorded = this.lastCycleMetrics.get(binding.id);
    this.lastCycleMetrics.delete(binding.id);
    const metrics = recorded?.generation === binding.generation ? recorded.metrics : undefined;
    if (metrics) {
      if (metrics.phase === "reset_bootstrap") burst.phase = "reset_bootstrap";
      burst.uploadedFiles += metrics.uploadedFiles;
      burst.downloadedFiles += metrics.downloadedFiles;
      burst.deletedFiles += metrics.deletedFiles;
      burst.uploadedBytes += metrics.uploadedBytes;
      burst.downloadedBytes += metrics.downloadedBytes;
      burst.conflictCopies += metrics.conflictCopies;
      burst.skippedFiles = metrics.skippedFiles;
      burst.passes += metrics.passes;
    }
    const fresh = this.store!.bindings().find((row) => row.id === binding.id);
    const stillActive = Boolean(
      fresh &&
      fresh.account === this.session()?.userId &&
      fresh.mode === "active" &&
      (fresh.generation === binding.generation || outcome.status !== "paused"),
    );
    if (stillActive && fresh) {
      this.states.set(binding.id, {
        ...outcome,
        generation: fresh.generation,
        ...(outcome.status === "synced"
          ? { checkedAt: new Date().toISOString() }
          : prior?.checkedAt
            ? { checkedAt: prior.checkedAt }
            : {}),
      });
      if (outcome.status !== "needs-attention" || outcome.reason !== "bulk-delete")
        this.approvals.delete(binding.id);
      if (
        outcome.status === "synced" ||
        this.firstTransfers.get(binding.id)?.generation !== fresh.generation
      )
        this.firstTransfers.delete(binding.id);
    }
    if (outcome.status !== "syncing") {
      if (this.activeTransfers.get(binding.id) === burst) this.activeTransfers.delete(binding.id);
      if (!this.closing && stillActive && fresh) {
        const hadWork =
          burst.uploadedFiles > 0 ||
          burst.downloadedFiles > 0 ||
          burst.deletedFiles > 0 ||
          burst.conflictCopies > 0;
        const userAbortedPause = outcome.status === "paused" && !outcome.reason;
        if (!userAbortedPause && (burst.phase !== "delta" || hadWork)) {
          burst.capture({
            event: "cloud_sync_transfer",
            phase: burst.phase,
            outcome: outcome.status === "needs-attention" ? "needs_attention" : outcome.status,
            ...(outcome.status !== "synced" && outcome.reason
              ? { reason: cloudSyncHealthReasonSchema.parse(outcome.reason) }
              : {}),
            elapsed_ms: Math.max(0, Math.round(performance.now() - burst.startedAt)),
            uploaded_files: burst.uploadedFiles,
            downloaded_files: burst.downloadedFiles,
            deleted_files: burst.deletedFiles,
            uploaded_bytes: burst.uploadedBytes,
            downloaded_bytes: burst.downloadedBytes,
            conflict_copies: burst.conflictCopies,
            skipped_files: burst.skippedFiles,
            passes: Math.max(1, burst.passes),
          });
        }
        if (!userAbortedPause) {
          this.recordHealthTransition(fresh, outcome, burst.phase === "initial", burst.capture);
        }
      }
    }
    return outcome;
  }
  private recordHealthTransition(
    binding: Binding,
    outcome: Omit<SyncOutcome, "metrics">,
    wasInitial: boolean,
    capture: (event: TelemetryEvent) => void,
  ): void {
    if (outcome.status === "syncing") return;
    const prevRaw = this.healthStates.get(binding.id);
    const prev = prevRaw?.generation === binding.generation ? prevRaw : undefined;
    const prevDegraded = prev ? isDegradedSyncHealth(prev.status, prev.reason) : false;
    const nextDegraded = isDegradedSyncHealth(outcome.status, outcome.reason);
    const nextExceeded = outcome.exceeded?.length ? ([...outcome.exceeded].sort() as QuotaDimension[]) : undefined;
    const nextExceededKey = nextExceeded?.join(",");
    if (!prevDegraded && nextDegraded) {
      capture({
        event: "cloud_sync_health_changed",
        transition: "entered_degraded",
        from_status: prev?.status ?? (wasInitial ? "syncing" : "synced"),
        to_status: outcome.status,
        ...(outcome.reason ? { reason: cloudSyncHealthReasonSchema.parse(outcome.reason) } : {}),
        ...(nextExceeded ? { exceeded: nextExceeded } : {}),
      });
      this.healthStates.set(binding.id, {
        generation: binding.generation,
        status: outcome.status,
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        ...(nextExceededKey ? { exceededKey: nextExceededKey } : {}),
        degradedSince: performance.now(),
      });
      return;
    }
    if (prevDegraded && nextDegraded && prev) {
      if (
        prev.status !== outcome.status ||
        prev.reason !== outcome.reason ||
        prev.exceededKey !== nextExceededKey
      ) {
        capture({
          event: "cloud_sync_health_changed",
          transition: "reason_changed",
          from_status: prev.status,
          to_status: outcome.status,
          ...(outcome.reason ? { reason: cloudSyncHealthReasonSchema.parse(outcome.reason) } : {}),
          ...(nextExceeded ? { exceeded: nextExceeded } : {}),
        });
        this.healthStates.set(binding.id, {
          generation: binding.generation,
          status: outcome.status,
          ...(outcome.reason ? { reason: outcome.reason } : {}),
          ...(nextExceededKey ? { exceededKey: nextExceededKey } : {}),
          degradedSince: prev.degradedSince ?? performance.now(),
        });
      }
      return;
    }
    if (prevDegraded && outcome.status === "synced" && prev) {
      capture({
        event: "cloud_sync_health_changed",
        transition: "recovered",
        from_status: prev.status,
        to_status: "synced",
        ...(prev.reason ? { reason: cloudSyncHealthReasonSchema.parse(prev.reason) } : {}),
        ...(prev.degradedSince !== undefined
          ? { degraded_duration_ms: Math.max(0, Math.round(performance.now() - prev.degradedSince)) }
          : {}),
      });
      this.healthStates.set(binding.id, { generation: binding.generation, status: "synced" });
      return;
    }
    if (outcome.status === "synced") {
      this.healthStates.set(binding.id, { generation: binding.generation, status: "synced" });
    }
  }
  private scopeFor(root: string, epoch: string, binding?: Binding) {
    const project = createHash("sha256").update(filesystemPath.absolute(root)).digest("hex");
    return epoch + ":" + project + ":" + (binding ? binding.id + ":" + binding.generation : "none:" + localSyncSetupEpoch());
  }
  scope(root: string) {
    if (!this.options.enabled || this.unavailable) return undefined;
    root = this.root(root);
    return this.scopeFor(root, syncAccountEpoch(), this.binding(root));
  }
  private bindingState(local: Binding): SyncOutcome & { checkedAt?: string } {
    const stored = this.states.get(local.id);
    return local.mode === "paused"
      ? { status: "paused" }
      : stored?.generation === local.generation
        ? stored.status === "synced" && (local.dirty || local.catchupPending)
          ? { ...stored, status: "syncing" }
          : stored
        : { status: "syncing" };
  }
  /** Project chrome reads the existing registry and outcomes without scans. */
  summaries() {
    if (!this.options.enabled || this.unavailable) return { available: false, projects: [], sharingAvailable: this.sharingAvailable };
    const account = this.session();
    const epoch = syncAccountEpoch();
    const rows = this.store?.bindings() ?? [];
    const publications = new Map((account ? this.store?.publications(account.userId) ?? [] : [])
      .map((pending) => [pending.root, pending]));
    const bindings = new Map(rows.map((row) => [filesystemPath.absolute(row.root), row]));
    const aliases = new Map<string, Binding[]>();
    const aliasKey = (root: string) => filesystemPath.absolute(root).normalize("NFC").toLowerCase();
    for (const row of rows) {
      const key = aliasKey(row.root);
      const group = aliases.get(key) ?? [];
      group.push(row);
      aliases.set(key, group);
    }
    return {
      available: true,
      sharingAvailable: this.sharingAvailable,
      projects: this.options.configuredRoots().map((root) => {
        const local = bindings.get(filesystemPath.absolute(root)) ??
          aliases.get(aliasKey(root))?.find((row) =>
            filesystemPath.identity(row.root) === filesystemPath.identity(root),
          );
        const scope = this.scopeFor(root, epoch, local);
        if (!local) {
          const pending = publications.get(root);
          return { root, scope, binding: null, ...(pending ? { pendingPublication: this.publicationView(pending) } : {}) };
        }
        if (local.account !== account?.userId) {
          return { root, scope, binding: { status: "paused", reason: "account-changed", foreign: true } };
        }
        const state = this.bindingState(local);
        return { root, scope, binding: {
          ...(this.sharingAvailable ? { project: local.project, share: this.shareCache(local.account, epoch, local.project) } : {}),
          status: state.status, reason: state.reason, checkedAt: state.checkedAt,
          exceeded: state.exceeded, retryAt: state.retryAt, progress: this.transferProgress(local),
        } };
      }),
    };
  }
  status(root: string) {
    if (!this.options.enabled || this.unavailable) return { available: false, sharingAvailable: this.sharingAvailable };
    const account = this.session();
    root = this.root(root);
    const local = this.binding(root);
    const epoch = syncAccountEpoch();
    const scope = this.scopeFor(root, epoch, local);
    if (!local) {
      const pending = account && this.store?.publication(account.userId, root);
      return {
        available: true,
        sharingAvailable: this.sharingAvailable,
        scope,
        account: account?.email,
        binding: null,
        detached: account ? (this.store?.detached(account.userId, root).length ?? 0) : 0,
        ...(pending ? { pendingPublication: this.publicationView(pending) } : {}),
      };
    }
    if (local.account !== account?.userId)
      return {
        available: true,
        sharingAvailable: this.sharingAvailable,
        scope,
        account: account?.email,
        binding: { status: "paused", reason: "account-changed", foreign: true },
      };
    const state = this.bindingState(local);
    const pending =
      this.store!.submissions(local).length + this.store!.pendingApplies(local).length;
    const localOnly =
      local.recovering === 1 &&
      local.mode === "active" &&
      local.health === "ready" &&
      !local.dirty &&
      !local.bootstrapPending &&
      !local.catchupPending &&
      pending === 0
        ? this.recovery(local)
        : [];

    const candidateHint = this.sharingAvailable && (state.status !== "synced" || pending !== 0)
      ? this.store!.shareCandidates(local) : undefined;
    return {
      available: true,
      sharingAvailable: this.sharingAvailable,
      scope,
      account: account?.email,
      binding: {
        project: local.project,
        ...(local.recovering === RETRIEVE_ONLY && { retrieveOnly: true }),
        share: this.shareCache(local.account, epoch, local.project),
        ...(candidateHint?.count ? { shareCandidates: candidateHint } : {}),
        ...state,
        progress: this.transferProgress(local),
        skips: this.store!.skips(local),
        recovery: localOnly.length ? localOnly : undefined,
        pending,
      },
    };
  }
  private recovery(binding: Binding) {
    const bases = new Set(
      this.store!.bases(binding)
        .filter((row) => row.digest !== null)
        .map((row) => row.path),
    );
    return this.store!.entries(binding)
      .filter((row) => row.state === "live" && !bases.has(row.path))
      .map(({ path, digest }) => ({ path, digest }));
  }
  private exactRoot(root: string) {
    if (!this.registeredRoot(root)) throw new RemoteSyncError("scope-changed");
    return root;
  }
  private accountCheck(owner: string, epoch: string) {
    if (owner !== this.owner() || epoch !== syncAccountEpoch()) throw new RemoteSyncError("scope-changed");
  }
  private publicationCheck(owner: string, epoch: string, identity: RootIdentity) {
    this.accountCheck(owner, epoch);
    this.exactRoot(identity.root);
    if (!verifyRoot(identity) || this.store?.bindings().some((binding) => overlaps(binding, identity)))
      throw new RemoteSyncError("scope-changed");
    if (this.store?.detached(owner, identity.root).length)
      throw new Error("Recover detached snapshots first");
  }
  private async reviewedObservation(binding: RootIdentity, relative: string) {
    const stat = relative
      ? await withinIoBudget(fs.promises.lstat(filesystemPath.join(binding.root, relative), { bigint: true }))
      : await withinIoBudget(fs.promises.stat(binding.root, { bigint: true }));
    return fileObservationVersion(stat);
  }
  /** Verify the existing discovery observations after the last remote await.
   * Directory versions detect additions and moves, and file versions detect edits.
   * No directory listing or content reads are repeated for this check. */
  private async verifyReviewedObservations(binding: RootIdentity, observations: Map<string, string>, check: () => void) {
    const deadline = AbortSignal.timeout(30_000);
    const entries = [...observations];
    for (let i = 0; i < entries.length; i += 64) {
      check();
      deadline.throwIfAborted();
      try {
        await Promise.all(entries.slice(i, i + 64).map(async ([relative, prior]) => {
          if (await this.reviewedObservation(binding, relative) !== prior)
            throw new RemoteSyncError("transfer_review_changed");
        }));
      } catch { throw new RemoteSyncError("transfer_review_changed"); }
    }
    check();
    deadline.throwIfAborted();
  }
  /** Shared read-only evidence scan for explicit Sync setup and transfer review. */
  private async scanReviewedFiles(binding: Binding, nested: readonly string[], check: () => void, signal?: AbortSignal, requestSignal?: AbortSignal, trackObservations = false) {
    let count = 0, bytes = 0, skippedCount = 0;
    const shareCandidates: ShareCandidates | undefined = this.sharingAvailable ? { count: 0, paths: [] } : undefined;
    const skips: { path: string; reason: string }[] = [];
    const evidence: string[] = [];
    const files = new Map<string, { relative: string; digest: string; size: number }>();
    let complete = true;
    const observations = new Map<string, string>();
    if (trackObservations) observations.set("", await this.reviewedObservation(binding, ""));
    const candidates = new Map<string, { relative: string; digest: string; size: number }[]>();
    const skip = (relative: string, reason: string) => {
      skippedCount++;
      if (!["excluded", "nonportable", "special", "oversized"].includes(reason)) complete = false;
      evidence.push(JSON.stringify([relative, reason]));
      if (skips.length < 200) skips.push({ path: relative, reason });
    };
    let visited = 0;
    for await (const entry of discover(binding, nested)) {
      signal?.throwIfAborted();
      requestSignal?.throwIfAborted();
      if (++visited % 64 === 0) check();
      if (trackObservations && entry.kind !== "unavailable" &&
        entry.reason !== "excluded" && entry.reason !== "nonportable") {
        try { observations.set(entry.relative, await this.reviewedObservation(binding, entry.relative)); }
        catch { skip(entry.relative, "unavailable"); continue; }
      }
      if (entry.kind === "directory") continue;
      if (entry.kind !== "file") {
        skip(entry.relative, entry.reason ?? "unavailable");
        continue;
      }
      try {
        const stable = await withinIoBudget(readStableSnapshot(binding, entry.relative));
        if (!stable) { skip(entry.relative, "unavailable"); continue; }
        if (trackObservations) observations.set(entry.relative, stable.version);
        const key = wirePath(entry.relative);
        const group = candidates.get(key) ?? [];
        group.push({ relative: entry.relative, digest: stable.digest, size: stable.bytes.byteLength });
        candidates.set(key, group);
      } catch (error) {
        skip(entry.relative, error instanceof Error && "reason" in error ? String(error.reason) : "unavailable");
      }
    }
    const collisions = new Set<string>();
    for (const [key, group] of candidates) {
      if (group.length > 1) collisions.add(key);
      for (let slash = key.indexOf("/"); slash !== -1; slash = key.indexOf("/", slash + 1)) {
        const parent = key.slice(0, slash);
        if (candidates.has(parent)) { collisions.add(parent); collisions.add(key); }
      }
    }
    for (const [key, group] of candidates) {
      for (const file of group) {
        if (collisions.has(key)) skip(file.relative, "path-conflict");
        else {
          files.set(key, file);
          count++; bytes += file.size; evidence.push(JSON.stringify([file.relative, file.digest, file.size]));
          if (shareCandidates) addPotentialShareCandidate(shareCandidates, key, file.size);
        }
      }
    }
    check();
    return { count, bytes, skippedCount, skips, shareCandidates, evidence, files, complete, observations };
  }
  private async scanPublication(owner: string, epoch: string, root: string, trackObservations = false) {
    const setupEpoch = localSyncSetupEpoch();
    this.exactRoot(root);
    const identity = await identifyRootAsync(root);
    this.publicationCheck(owner, epoch, identity);
    const previewBinding: Binding = {
      ...identity, id: "preview", account: owner, project: "preview", device: "preview", generation: 0,
      mode: "paused", pathRules: comparisonRules(root), policy: [], removalFence: "", membershipPaths: [],
      syncEpoch: null, comparisonId: "", lastSeq: "0", bootstrapThrough: null, bootstrapPending: 1,
      catchupPending: 1, recovering: 0, dirty: 1, changeCounter: 0, health: "ready",
    };
    const removalFence = () => JSON.stringify(syncProjectRemovals().filter((record) =>
      filesystemPath.identity(record.root) === filesystemPath.identity(root),
    ));
    const removed = removalFence();
    const scope = await inspectProjectScopeAsync(previewBinding, this.store?.bindings() ?? [], this.options.configuredRoots());
    const check = () => {
      this.publicationCheck(owner, epoch, identity);
      if (setupEpoch !== localSyncSetupEpoch() || removed !== removalFence() || scope.inputs !== scopeInputs(previewBinding, this.store?.bindings() ?? [], this.options.configuredRoots()))
        throw new RemoteSyncError("scope-changed");
    };
    check();
    if (!scope.available || !scope.registered) throw new RemoteSyncError("scope-changed");
    const { count, bytes, skippedCount, skips, shareCandidates, evidence, complete, observations } =
      await this.scanReviewedFiles(previewBinding, scope.nested, check, undefined, undefined, trackObservations);
    check();
    const verifyScope = async () => {
      const currentScope = await inspectProjectScopeAsync(previewBinding, this.store?.bindings() ?? [], this.options.configuredRoots());
      check();
      if (scope.fingerprint !== currentScope.fingerprint) throw new RemoteSyncError("scope-changed");
    };
    await verifyScope();
    const review = createHash("sha256").update(JSON.stringify([identity, scope.nested, removed, evidence.sort()])).digest("hex");
    return { setupEpoch, identity, review, count, bytes, skips, skippedCount, shareCandidates: complete ? shareCandidates : undefined, check, verifyScope, observations };
  }
  private publishedRows(owner: string, projects: HostedProject[]) {
    const rows = this.store?.bindings().filter((binding) => binding.account === owner) ?? [];
    return projects.map(({ id, name, createdAt, fileCount, storageBytes }) => {
      const local = rows.find((binding) => binding.project === id);
      return { id, name, createdAt, fileCount, storageBytes, ...(local ? { boundRoot: local.root, bindingPaused: local.mode === "paused" } : {}) };
    });
  }
  async publishedProjects() {
    const owner = this.owner(), epoch = syncAccountEpoch();
    const signal = AbortSignal.timeout(30_000);
    const [usage, projects] = await Promise.all([this.transport.usage(owner, signal), this.transport.listProjects(owner, signal)]);
    this.accountCheck(owner, epoch);
    return { usage, projects: this.publishedRows(owner, projects.projects), sharingAvailable: this.sharingAvailable };
  }
  private publicationAt(owner: string, identity: RootIdentity) {
    return this.store?.publication(owner, identity.root) ??
      this.store?.publications(owner).find((pending) => pending.physical === identity.physical);
  }
  private canReplay(pending: PublicationIntent, review: string, identity: RootIdentity, usage: HostedUsage) {
    return pending.project === null && pending.replaySupported === 1 && supportsReplay(usage) &&
      pending.root === identity.root && pending.physical === identity.physical && pending.review === review &&
      Number.isSafeInteger(pending.createdAt) && Date.now() >= pending.createdAt &&
      Date.now() - pending.createdAt < PUBLICATION_REPLAY_TTL;
  }
  async preview(root: string) {
    const owner = this.owner(), epoch = syncAccountEpoch();
    this.exactRoot(root);
    if (this.activePreviews.has(root)) throw new Error("Preview already in progress");
    this.activePreviews.add(root);
    try {
      const { setupEpoch, identity, review, count, bytes, skippedCount, skips, shareCandidates, verifyScope } = await this.scanPublication(owner, epoch, root);
      const signal = AbortSignal.timeout(30_000);
      const [usage, projects] = await Promise.all([this.transport.usage(owner, signal), this.transport.listProjects(owner, signal)]);
      await verifyScope();
      const pending = this.publicationAt(owner, identity);
      const pendingPublication = pending ? {
        ...this.publicationView(pending),
        canRetry: this.canReplay(pending, review, identity, usage),
      } : undefined;
      const previewId = randomUUID();
      for (const [id, prior] of this.previews)
        if (prior.expires < Date.now() || prior.identity.root === root) this.previews.delete(id);
      this.previews.set(previewId, { setupEpoch, account: owner, epoch, identity, review, usage,
        projects: projects.projects.map((row) => row.id), ...(pending ? { pendingId: pending.operationId } : {}), expires: Date.now() + REVIEW_TTL });
      const connectProjectedUsage = Object.fromEntries(projects.projects.filter((project) => count === 0 || project.fileCount === 0)
        .map((project) => [project.id, projectUsage(usage, 0, count, bytes)]));
      return { previewId, account: this.session()?.email, count, bytes, skips, skippedCount, usage, sharingAvailable: this.sharingAvailable, shareCandidates,
        projects: this.publishedRows(owner, projects.projects), projectedUsage: projectUsage(usage, 1, count, bytes),
        exceeded: quotaExceeded(usage, count, bytes), connectProjectedUsage, pendingPublication };
    } finally { this.activePreviews.delete(root); }
  }
  async enable(root: string, previewId: string, selection: { name: string } | { project: string }, discardPending = false, sharingFingerprint?: string, requestSignal?: AbortSignal) {
    const owner = this.owner(), epoch = syncAccountEpoch();
    this.exactRoot(root);
    const preview = this.previews.get(previewId);
    if (!preview || preview.setupEpoch !== localSyncSetupEpoch() || preview.account !== owner || preview.epoch !== epoch || preview.identity.root !== root ||
      preview.expires < Date.now() || this.activePreviews.has(root)) throw new RemoteSyncError("preview-expired");
    this.activePreviews.add(root);
    this.previews.delete(previewId);
    try {
      let checkedSharing: string | undefined;
      const retrieveOnly = preview.usage.access === "retrieve";
      const checkConnection = !retrieveOnly && this.sharingAvailable && "project" in selection;
      requestSignal?.throwIfAborted();
      const { identity, review, count, bytes, check, verifyScope, observations } =
        await this.scanPublication(owner, epoch, root, checkConnection);
      if (preview.review !== review || identity.physical !== preview.identity.physical) throw new RemoteSyncError("preview-expired");
      if ([...this.activePublicationRoots.values()].some((other) => overlaps(other, identity)))
        throw new RemoteSyncError("scope-changed");
      this.activePublicationRoots.set(root, identity);
      const store = this.open();
      const signal = AbortSignal.timeout(30_000);
      const [usage, projects] = await Promise.all([this.transport.usage(owner, signal), this.transport.listProjects(owner, signal)]);
      await verifyScope();
      if (usage.access !== preview.usage.access) throw new RemoteSyncError("preview-expired");
      if (retrieveOnly && "name" in selection) throw new RemoteSyncError("sync_access_denied");
      let pending = this.publicationAt(owner, identity);
      if (pending?.operationId !== preview.pendingId) throw new RemoteSyncError("preview-expired");
      let project: string;
      let recovering = "project" in selection;
      if ("name" in selection) {
        const replay = pending && pending.name === selection.name && this.canReplay(pending, review, identity, usage);
        const exceeded = quotaExceeded(usage, count, bytes);
        if (replay && usage.projectLimit !== undefined && usage.projectCount < usage.projectLimit &&
          exceeded.some((dimension) => dimension !== "projects"))
          throw quotaRefusal(usage, count, bytes, exceeded);
        if (!replay) {
          if (pending && !discardPending) throw new RemoteSyncError("publication-review-required");
          if (exceeded.length) throw quotaRefusal(usage, count, bytes, exceeded);
          if (capacityKey(usage) !== capacityKey(preview.usage) ||
            JSON.stringify(projects.projects.map((row) => row.id).sort()) !== JSON.stringify([...preview.projects].sort()))
            throw new RemoteSyncError("preview-expired");
          if (pending) store.clearPublication(pending);
          pending = { account: owner, root, physical: identity.physical, name: selection.name, review,
            operationId: randomUUID(), createdAt: Date.now(), replaySupported: supportsReplay(usage) ? 1 : 0, project: null };
          store.savePublication(pending);
        }
        check();
        try {
          const created = await this.transport.createProject(owner, selection.name, signal,
            pending!.replaySupported ? pending!.operationId : undefined);
          project = created.project.id;
          recovering = created.project.headSeq !== "0";
          store.publicationCreated(pending!, project);
          if (replay && this.sharingAvailable) {
            // Replaying creation may recover an ID which is already in use on
            // another device. Persist that ID before requiring an explicit
            // connection review; the original empty response is not evidence.
            const state = await this.share({ project, accountGeneration: "" }, { action: "status" }) as ShareOwnerState;
            requestSignal?.throwIfAborted();
            if (state.available !== false) throw new RemoteSyncError("publication-review-required");
            checkedSharing = shareEvidenceFingerprint(state);
          }
        } catch (error) {
          if (error instanceof RemoteSyncError) {
            if (error.code === "sync_quota_exceeded") {
              if (!replay) store.clearPublication(pending!);
              if (!error.exceeded?.length) {
                const fresh = await this.transport.usage(owner, signal).catch(() => undefined);
                check();
                if (fresh) throw quotaRefusal(fresh, count, bytes, quotaExceeded(fresh, count, bytes), error.projectedUsage);
              }
            } else if (error.code === "idempotency_conflict" || error.httpStatus === 422)
              store.disablePublicationReplay(pending!);
          }
          throw error;
        }
      } else {
        project = selection.project;
        if (!preview.projects.includes(project) || !projects.projects.some((row) => row.id === project) || this.retiring.has(project))
          throw new RemoteSyncError("scope-changed");
        if (pending && pending.project !== project && !discardPending) throw new RemoteSyncError("publication-review-required");
        if (checkConnection) checkedSharing = await this.checkTransferSharing(undefined, undefined, project, sharingFingerprint);
      }
      await verifyScope();
      if (checkConnection) await this.verifyReviewedObservations(identity, observations, () => {
        requestSignal?.throwIfAborted();
        check();
      });
      requestSignal?.throwIfAborted();
      if (this.retiring.has(project)) throw new RemoteSyncError("scope-changed");
      if (checkedSharing !== undefined &&
        shareEvidenceFingerprint(this.shareCache(owner, epoch, project)) !== checkedSharing)
        throw new RemoteSyncError("share_precondition_failed");
      const binding = store.reserve({ root, account: owner, project, recovery: retrieveOnly ? "retrieve" : recovering,
        ...(pending ? { publication: pending } : {}),
        device: os.hostname().replace(/[\x00-\x1f\x7f-\x9f]/g, "").slice(0, 200),
      });
      if ("name" in selection && !recovering) this.beginFirstTransfer(binding, count, bytes);
      this.coordinator!.wake(root);
      return { project: binding.project };
    } finally { this.activePreviews.delete(root); this.activePublicationRoots.delete(root); }
  }
  private readonly transferReviews = new Map<string, {
    root: string; scope: string; fingerprint: string; expires: number;
  }>();
  private async transferEvidence(root: string, scope: string, requestSignal?: AbortSignal, beforeDispatch?: () => Promise<void>) {
    const binding = this.current(root);
    const epoch = syncAccountEpoch();
    const store = this.store!;
    const signal = AbortSignal.timeout(60_000);
    const current = () => {
      requestSignal?.throwIfAborted();
      this.accountCheck(binding.account, epoch);
      this.exactRoot(root);
      const fresh = this.binding(root);
      if (this.closing || this.retiring.has(binding.project) || !fresh ||
        this.scopeFor(root, epoch, fresh) !== scope || !verifyRoot(binding))
        throw new RemoteSyncError("scope-changed");
      return fresh;
    };
    const initial = current();
    const view = await inspectProjectScopeAsync(binding, store.bindings(), this.options.configuredRoots());
    current();
    const pending = () => JSON.stringify([
      store.bases(binding), store.submissions(binding), store.pendingApplies(binding),
      store.skips(binding), store.heldPaths(binding),
    ]);
    const before = pending();
    const checkScope = () => {
      const fresh = current();
      if (scopeInputs(fresh, store.bindings(), this.options.configuredRoots()) !== view.inputs)
        throw new RemoteSyncError("scope-changed");
      if (fresh.changeCounter !== initial.changeCounter) throw new RemoteSyncError("transfer_review_changed");
    };
    const check = () => {
      signal.throwIfAborted();
      checkScope();
    };
    let scanned: Awaited<ReturnType<FileSyncService["scanReviewedFiles"]>> | undefined;
    try {
      if (view.available && view.registered)
        scanned = await this.scanReviewedFiles(binding, view.nested, check, signal, requestSignal, Boolean(beforeDispatch));
    } catch (error) {
      checkScope();
      // Only the explicitly bounded scan deadline yields unknown coverage.
      // Cancellation, scope changes and unexpected failures invalidate the review.
      if (!signal.aborted || error !== signal.reason) throw error;
    }
    if (beforeDispatch) {
      await beforeDispatch();
      checkScope();
    }
    const freshView = await inspectProjectScopeAsync(binding, store.bindings(), this.options.configuredRoots());
    checkScope();
    if (freshView.fingerprint !== view.fingerprint) throw new RemoteSyncError("transfer_review_changed");
    if (beforeDispatch && scanned) await this.verifyReviewedObservations(binding, scanned.observations, checkScope);
    checkScope();
    if (pending() !== before) throw new RemoteSyncError("transfer_review_changed");
    const held = store.heldPaths(binding);
    const complete = Boolean(scanned?.complete && !store.skips(binding).some((skip) => !["excluded", "nonportable", "special", "oversized"].includes(skip.reason)) && !held.length);
    const fingerprint = createHash("sha256").update(JSON.stringify([
      scope, initial.changeCounter, view.fingerprint, scanned?.evidence.sort() ?? null, complete, before,
    ])).digest("hex");
    const result = { fingerprint, changeCounter: initial.changeCounter,
      skippedCount: scanned?.skippedCount ?? 0, complete };
    if (!complete || !scanned) return { ...result, candidates: undefined };
    const candidates = { count: 0, paths: [] as string[] };
    const included = new Set<string>();
    const bases = store.bases(binding);
    const baseByPath = new Map(bases.map((base) => [base.path, base]));
    const consider = (file: string, nativePath: string, size: number) => {
      if (included.has(file) || !eligiblePath(binding, nativePath, view.nested)) return;
      if (addPotentialShareCandidate(candidates, file, size)) included.add(file);
    };
    if (scanned) {
      for (const [file, local] of scanned.files) {
        const base = baseByPath.get(file);
        if (base?.digest !== local.digest) {
          consider(file, local.relative, local.size);
          if (base?.digest) consider(file, local.relative, base.size);
        }
      }
      for (const base of bases)
        if (base.digest && !scanned.files.has(base.path)) consider(base.path, base.nativePath, base.size);
    }
    // Frozen eligible snapshots can still upload even when the disk has newer bytes.
    for (const row of store.submissions(binding)) {
      if (row.digest !== null) consider(row.path, row.nativePath, row.size);
      else {
        const base = baseByPath.get(row.path);
        if (base?.digest) consider(row.path, row.nativePath, base.size);
      }
    }
    candidates.paths = [...included].sort().slice(0, SHARE_CANDIDATE_SAMPLE_SIZE);
    return { ...result, candidates };
  }
  async reviewTransfer(root: string, scope: string, signal?: AbortSignal) {
    if (!this.sharingAvailable) throw new RemoteSyncError("share-disabled");
    const evidence = await this.transferEvidence(root, scope, signal);
    signal?.throwIfAborted();
    if (this.scope(root) !== scope || this.current(root).changeCounter !== evidence.changeCounter)
      throw new RemoteSyncError("transfer_review_changed");
    const reviewId = randomUUID();
    for (const [id, review] of this.transferReviews)
      if (review.expires < Date.now() || this.transferReviews.size >= 64) this.transferReviews.delete(id);
    this.transferReviews.set(reviewId, { root, scope, fingerprint: evidence.fingerprint, expires: Date.now() + REVIEW_TTL });
    return { reviewId, candidates: evidence.candidates, complete: evidence.complete, skippedCount: evidence.skippedCount };
  }
  private async confirmTransfer(root: string, scope: string, reviewId: string, signal: AbortSignal | undefined, beforeDispatch: () => Promise<void>) {
    const review = this.transferReviews.get(reviewId);
    if (!review || review.root !== root || review.scope !== scope || review.expires < Date.now())
      throw new RemoteSyncError("scope-changed");
    this.transferReviews.delete(reviewId);
    const evidence = await this.transferEvidence(root, scope, signal, beforeDispatch);
    if (review.fingerprint !== evidence.fingerprint || this.scope(root) !== scope)
      throw new RemoteSyncError("transfer_review_changed");
    return evidence.changeCounter;
  }
  private async checkTransferSharing(root: string | undefined, scope: string | undefined, project: string, fingerprint?: string) {
    const state = await this.share({ root, scope, project, accountGeneration: "" }, { action: "status" }) as ShareOwnerState;
    const actual = shareEvidenceFingerprint(state);
    if (fingerprint === undefined) {
      if (state.available !== false) throw new RemoteSyncError("transfer_review_required");
    } else if (actual !== fingerprint) throw new RemoteSyncError("share_precondition_failed");
    return actual;
  }
  async command(root: string, action: "pause" | "resume" | "disconnect" | "refresh", scope?: string, transferReviewId?: string, sharingFingerprint?: string, signal?: AbortSignal) {
    this.requireEnabled();
    root = this.root(root);
    const original = this.binding(root);
    if (!original || !this.store) throw new Error("Project is not linked");
    const reviewedTransfer = transferReviewId !== undefined;
    if (reviewedTransfer !== (sharingFingerprint !== undefined) ||
      (reviewedTransfer && (!this.sharingAvailable || (action !== "resume" && action !== "refresh"))))
      throw new RemoteSyncError("transfer_review_required");
    let confirmedCounter: number | undefined;
    let checkedSharing: string | undefined;
    const retry = this.sharingAvailable && action === "refresh" && original.mode === "active" &&
      (["offline", "needs-attention"].includes(this.bindingState(original).status) ||
        this.store.submissions(original).length > 0 || this.store.pendingApplies(original).length > 0 ||
        this.store.shareCandidates(original).count > 0);
    if (original.recovering !== RETRIEVE_ONLY && this.sharingAvailable && (reviewedTransfer || action === "resume" || retry)) {
      if (!scope || scope !== this.scope(root) || !verifyRoot(original))
        throw new RemoteSyncError("scope-changed");
      signal?.throwIfAborted();
      const checkSharing = async () => {
        checkedSharing = await this.checkTransferSharing(root, scope, original.project, sharingFingerprint);
        signal?.throwIfAborted();
      };
      // Check sharing after the content scan, then verify those disk observations
      // and the original binding again before dispatch.
      if (transferReviewId) confirmedCounter = await this.confirmTransfer(root, scope, transferReviewId, signal, checkSharing);
      else await checkSharing();
    }
    signal?.throwIfAborted();
    const binding = this.binding(root);
    if (!binding || !this.store) throw new Error("Project is not linked");
    if (scope && (scope !== this.scope(root) || ((action === "resume" || action === "refresh") && !verifyRoot(binding))))
      throw new RemoteSyncError("scope-changed");
    if (confirmedCounter !== undefined && binding.changeCounter !== confirmedCounter)
      throw new RemoteSyncError("transfer_review_changed");
    if (checkedSharing !== undefined &&
      shareEvidenceFingerprint(this.shareCache(original.account, syncAccountEpoch(), original.project)) !== checkedSharing)
      throw new RemoteSyncError("share_precondition_failed");
    if (this.retiring.has(binding.project)) throw new RemoteSyncError("scope-changed");
    if (action !== "disconnect" && binding.account !== this.owner())
      throw new Error("Account changed");
    if (action === "pause" || action === "disconnect") {
      if (binding.mode === "active") this.store.pause(binding);
      this.loop!.cancel(binding.id);
      this.firstTransfers.delete(binding.id);
      this.activeTransfers.delete(binding.id);
      this.lastCycleMetrics.delete(binding.id);
      this.approvals.delete(binding.id);
      if (action === "disconnect") {
        const fresh = this.binding(root)!;
        this.store.disconnect(fresh);
        this.states.delete(binding.id);
        this.healthStates.delete(binding.id);
      }
    } else if (action === "resume") {
      this.store.resume(binding, this.owner());
      this.coordinator!.wake(root);
    } else {
      if (binding.mode === "active") {
        this.store.clearQuota(binding);
        this.coordinator!.wake(root);
      }
    }
    return this.status(root);
  }
  approve(root: string, review: DeleteReview) {
    const binding = this.current(root);
    const stored = this.states.get(binding.id);
    if (
      stored?.generation !== binding.generation ||
      JSON.stringify(stored.deletes) !== JSON.stringify(review)
    )
      throw new Error("Delete review changed");
    this.approvals.set(binding.id, {
      generation: binding.generation,
      account: binding.account,
      review: JSON.stringify(review),
    });
    this.coordinator!.wake(root);
  }
  async finishRecovery(root: string, reviewed: { path: string; digest: string }[], sharingFingerprint?: string, signal?: AbortSignal) {
    const binding = this.current(root), epoch = syncAccountEpoch();
    const scope = this.scopeFor(root, epoch, binding);
    if (binding.recovering === RETRIEVE_ONLY) throw new RemoteSyncError("retrieve-only");
    signal?.throwIfAborted();
    const checkedSharing = this.sharingAvailable
      ? await this.checkTransferSharing(root, scope, binding.project, sharingFingerprint)
      : undefined;
    signal?.throwIfAborted();
    this.accountCheck(binding.account, epoch);
    this.exactRoot(root);
    if (this.closing || this.retiring.has(binding.project) || this.scope(root) !== scope || !verifyRoot(binding))
      throw new RemoteSyncError("scope-changed");
    if (checkedSharing !== undefined &&
      shareEvidenceFingerprint(this.shareCache(binding.account, epoch, binding.project)) !== checkedSharing)
      throw new RemoteSyncError("share_precondition_failed");
    this.store!.finishRecovery(binding, reviewed);
    this.coordinator!.wake(root);
  }
  async recoverDetached(root: string) {
    const owner = this.owner(),
      epoch = syncAccountEpoch();
    root = this.root(root);
    const identity = await identifyRootAsync(root);
    const store = this.store;
    if (!store) return;
    await withProjectPathLock([{ path: root, kind: "subtree" }], async () => {
      const check = async () => {
        if (
          owner !== this.owner() ||
          epoch !== syncAccountEpoch() ||
          !verifyRoot(identity) ||
          store.bindings().some((binding) => overlaps(binding, identity))
        )
          throw new Error("Recovery root unavailable");
        this.root(root);
      };
      for (const row of store.detached(owner, root)) {
        if (row.physical !== identity.physical) throw new Error("Recovery root changed");
        await check();
        const data = store.detachedBytes(owner, root, row.physical, row.digest);
        const suffix = path.posix.extname(row.nativePath);
        const name =
          "Recovered Sync file " +
          row.digest.slice(0, 32) +
          (suffix.length <= 16 && wirePath("x" + suffix) ? suffix : "");
        const absolute = filesystemPath.join(root, name);
        try {
          await writeFileAtomicAsync(absolute, data, {
            exclusive: true,
            durable: true,
            mode: 0o600,
            beforeStage: check,
            beforeRename: check,
            beforeRetry: check,
          });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
          const info = fs.lstatSync(absolute, { bigint: true });
          if (
            !info.isFile() ||
            info.nlink !== 1n ||
            info.size !== BigInt(data.byteLength) ||
            contentDigest(fs.readFileSync(absolute)) !== row.digest
          )
            throw new Error("Recovery destination already exists");
        }
        await check();
        store.confirmDetached(owner, root, row.physical, row.digest);
        noteTreeChanged();
      }
    });
  }
  async usage() {
    const owner = this.owner(), epoch = syncAccountEpoch();
    const usage = await this.transport.usage(owner, AbortSignal.timeout(30_000));
    this.accountCheck(owner, epoch);
    return usage;
  }
  agentAccess(root: string) {
    return this.transport.agentAccess(this.current(root), AbortSignal.timeout(30_000));
  }
  setAgentAccess(root: string, enabled: boolean) {
    return this.transport.setAgentAccess(this.current(root), enabled, AbortSignal.timeout(30_000));
  }
  async agentReference(root: string, path: string) {
    const binding = this.current(root);
    const baseline = this.store!.baseline(binding, path);
    if (
      binding.mode !== "active" ||
      !binding.syncEpoch ||
      !baseline?.digest ||
      baseline.size > 128 * 1024
    )
      throw new Error("Select a current synced text file");
    const allowed = await this.transport.agentAccess(binding, AbortSignal.timeout(30_000));
    const active = () => {
      const current = this.current(root);
      if (
        current.id !== binding.id ||
        current.generation !== binding.generation ||
        current.syncEpoch !== binding.syncEpoch ||
        current.mode !== "active"
      )
        throw new RemoteSyncError("scope-changed");
    };
    active();
    if (!allowed.available || !allowed.enabled)
      throw new RemoteSyncError("sync_agent_access_denied");
    const reference = createCloudAgentReference(binding.root, async (signal) => {
      active();
      const data = await this.transport.agentContext(
        binding,
        path,
        baseline.version,
        baseline.digest!,
        signal,
      );
      active();
      if (
        data.path !== path ||
        data.version !== baseline.version ||
        data.sha256 !== baseline.digest
      )
        throw new RemoteSyncError("invalid-response");
      return { path: data.path, text: data.text };
    });
    return { reference };
  }
  history(root: string, relative: string | null, cursor: string | null) {
    const binding = this.current(root);
    const signal = AbortSignal.timeout(30_000);
    if (relative === null) return this.transport.deletedPaths(binding, cursor, signal);
    const reviewedVersion = this.store!.baseline(binding, relative)?.version ?? "0";
    return this.transport.versions(binding, relative, cursor, signal).then((history) => {
      this.store!.binding(binding);
      return { ...history, currentVersion: reviewedVersion };
    });
  }
  async restore(
    root: string,
    relative: string,
    versionId: string,
    expectedVersion: string,
    copy: boolean,
    sharingFingerprint?: string,
    requestSignal?: AbortSignal,
  ) {
    const binding = this.current(root), epoch = syncAccountEpoch();
    const scope = this.scopeFor(root, epoch, binding);
    const timeout = AbortSignal.timeout(120_000);
    const signal = requestSignal ? AbortSignal.any([requestSignal, timeout]) : timeout;
    if (binding.recovering === RETRIEVE_ONLY) throw new RemoteSyncError("retrieve-only");
    if (binding.mode !== "active" || !binding.syncEpoch)
      throw new Error("Resume Sync before restoring");
    const active = () => {
      signal.throwIfAborted();
      this.accountCheck(binding.account, epoch);
      this.exactRoot(root);
      const current = this.current(root);
      if (this.closing || this.retiring.has(binding.project) || current.mode !== "active" ||
        this.scopeFor(root, epoch, current) !== scope || !verifyRoot(binding))
        throw new RemoteSyncError("scope-changed");
    };
    active();
    const checkedSharing = this.sharingAvailable && !copy
      ? await this.checkTransferSharing(root, scope, binding.project, sharingFingerprint)
      : undefined;
    active();
    let version: HistoryVersion | undefined,
      cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const response = await this.transport.versions(binding, relative, cursor, signal);
      active();
      version = response.versions.find((row) => row.versionId === versionId);
      if (version || !response.nextCursor) break;
      cursor = response.nextCursor;
    }
    if (!version) throw new Error("Version expired");
    const retained = version;
    const bytes = await this.transport.downloadVersion(binding, retained, signal);
    active();
    const suffix = " (restored " + randomUUID().slice(0, 8) + ")";
    let target = copy ? wirePath(copyPath(relative, suffix)) : relative;
    const submit = async (destination: string) => {
      active();
      const handle = await this.transport.upload(
        binding,
        destination,
        retained.sha256,
        bytes,
        signal,
      );
      active();
      if (checkedSharing !== undefined) {
        // The upload reservation has no public effect until the original
        // path is committed. Check reader access again at that boundary.
        await this.checkTransferSharing(root, scope, binding.project, checkedSharing);
        active();
        if (shareEvidenceFingerprint(this.shareCache(binding.account, epoch, binding.project)) !== checkedSharing)
          throw new RemoteSyncError("share_precondition_failed");
      }
      await this.transport.commit(
        binding,
        {
          syncEpoch: binding.syncEpoch!,
          lastSeq: binding.lastSeq,
          deviceName: binding.device,
          mutations: [
            {
              kind: "upsert",
              path: destination,
              expectedVersion: copy ? "0" : expectedVersion,
              uploadId: handle,
            },
          ],
        },
        signal,
      );
      active();
    };
    try {
      await submit(target);
    } catch (error) {
      if (
        !copy ||
        !target.includes("/") ||
        !(error instanceof RemoteSyncError) ||
        error.code !== "sync_path_conflict"
      )
        throw error;
      // A reviewed separate copy may move to the project root after an
      // authoritative path-conflict rejection. Never replay an unknown result.
      target = wirePath(copyPath(relative.split("/").at(-1)!, suffix));
      await submit(target);
    }
    this.coordinator!.wake(root);
    return { path: target };
  }
  private retirementBinding(owner: string, project: string) {
    return this.store?.bindings().find((row) => row.account === owner && row.project === project);
  }
  private retirementCheck(owner: string, epoch: string, project: string, binding?: Binding) {
    this.accountCheck(owner, epoch);
    const current = this.retirementBinding(owner, project);
    if (current?.id !== binding?.id || current?.generation !== binding?.generation ||
      (current && current.mode !== "paused")) throw new RemoteSyncError("sync_precondition_failed");
  }
  private async retirementCoverage(owner: string, epoch: string, cloud: HostedProject, binding: Binding | undefined, signal: AbortSignal) {
    const unknown = { unverifiedCount: null, sampleUnverifiedPaths: [], fingerprint: "unknown" };
    if (!binding || !this.registeredRoot(binding.root) || !verifyRoot(binding)) return unknown;
    const store = this.store!;
    const check = () => {
      this.retirementCheck(owner, epoch, cloud.id, binding);
      if (!this.registeredRoot(binding.root) || !verifyRoot(binding)) throw new RemoteSyncError("sync_precondition_failed");
    };
    check();
    const view = await inspectProjectScopeAsync(binding, store.bindings(), this.options.configuredRoots());
    check();
    if (!view.available || !view.registered) return unknown;
    const bases = new Map(store.bases(binding).map((row) => [row.path, row]));
    const entries = new Map(store.entries(binding).map((row) => [row.path, row]));
    const pending = new Set([...store.submissions(binding), ...store.pendingApplies(binding),
      ...store.pendingRemoteDeletes(binding), ...store.pendingRemoteLive(binding, -1)].map((row) => row.path));
    const skipped = new Set(store.skips(binding).map((skip) => skip.nativePath));
    const hasSkip = (relative: string) => {
      for (let candidate = relative;;) {
        if (skipped.has(candidate)) return true;
        const parent = candidate.lastIndexOf("/");
        if (parent < 0) return skipped.has("");
        candidate = candidate.slice(0, parent);
      }
    };
    let next = "0", count = 0;
    const unverified = new Set<string>(), paths = new Set<string>();
    const verified = new Map<string, { path: string; relative: string; version: string }>();
    for (;;) {
      if (signal.aborted) return unknown;
      let page;
      try {
        page = await this.transport.changes(binding, { mode: "bootstrap", after: next, syncEpoch: cloud.syncEpoch, through: cloud.headSeq, limit: "500" }, signal);
      } catch (error) {
        check();
        if (signal.aborted || error instanceof RemoteSyncError && error.code === "offline") return unknown;
        throw error;
      }
      check();
      if (page.syncEpoch !== cloud.syncEpoch || page.headSeq !== cloud.headSeq || page.through !== cloud.headSeq ||
        BigInt(page.nextSeq) < BigInt(next) || BigInt(page.nextSeq) > BigInt(cloud.headSeq) ||
        (page.hasMore && (next === page.nextSeq || page.nextSeq === page.through || page.rows.at(-1)?.version !== page.nextSeq)) ||
        (!page.hasMore && page.nextSeq !== page.through)) throw new RemoteSyncError("sync_precondition_failed");
      for (const row of page.rows) {
        if (signal.aborted) return unknown;
        if (paths.has(row.path) || row.deletedAt !== null || BigInt(row.version) <= BigInt(next) || BigInt(row.version) > BigInt(page.nextSeq))
          throw new RemoteSyncError("invalid-response");
        paths.add(row.path);
        count++;
        const base = bases.get(row.path), entry = entries.get(row.path);
        const relative = base?.nativePath;
        let applied = false;
        if (binding.syncEpoch === cloud.syncEpoch && relative && base.version === row.version &&
          base.digest === row.sha256 && base.size === row.size && entry?.state === "live" &&
          entry.nativePath === relative && entry.digest === row.sha256 && entry.size === row.size &&
          !pending.has(row.path) && !hasSkip(relative) && store.retirementPathVerified(binding, relative, view)) {
          try {
            const file = await withinIoBudget(readStableSnapshot(binding, relative));
            if (file && file.digest === row.sha256 && file.bytes.byteLength === row.size && file.identity === entry.identity) {
              const duplicate = verified.get(file.identity);
              if (duplicate) unverified.add(duplicate.path);
              else {
                applied = true;
                verified.set(file.identity, { path: row.path, relative, version: file.version });
              }
            }
          } catch { /* Missing, unapplied or unstable originals remain unverified. */ }
          check();
        }
        if (!applied) unverified.add(row.path);
      }
      if (!page.hasMore) break;
      next = page.nextSeq;
    }
    if (cloud.fileCount !== undefined && count !== cloud.fileCount) throw new RemoteSyncError("sync_precondition_failed");
    const currentView = await inspectProjectScopeAsync(binding, store.bindings(), this.options.configuredRoots());
    check();
    if (currentView.fingerprint !== view.fingerprint) throw new RemoteSyncError("sync_precondition_failed");
    // An account-wide dirty editor check also protects newly opened or renamed tabs.
    if (signal.aborted) return unknown;
    if (!(await this.native({ kind: "check", root: binding.root, path: null }, signal).catch(() => false))) {
      check();
      return { unverifiedCount: count, sampleUnverifiedPaths: [...paths].slice(0, 20), fingerprint: "dirty:" + count };
    }
    check();
    // Recheck previously verified disk observations after the last network page
    // and editor acknowledgement. The path lock is held for local I/O only.
    return withProjectPathLock([{ path: binding.root, kind: "subtree" }], async () => {
      check();
      const deadline = Date.now() + 5_000;
      let checked = 0;
      for (const [identity, file] of verified) {
        if (signal.aborted || Date.now() > deadline) return unknown;
        const actual = probeEntryIdentity(binding, file.relative, true);
        if (actual.version !== file.version || actual.identity !== identity) unverified.add(file.path);
        if (++checked % 50 === 0) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          check();
        }
      }
      check();
      const paths = [...unverified].sort();
      return { unverifiedCount: paths.length, sampleUnverifiedPaths: paths.slice(0, 20),
        fingerprint: createHash("sha256").update(JSON.stringify(paths)).digest("hex") };
    });
  }
  async reviewUnpublish(project: string) {
    const owner = this.owner(), epoch = syncAccountEpoch();
    const binding = this.retirementBinding(owner, project);
    if (binding?.mode === "active") throw new RemoteSyncError("pause-required");
    if (this.retiring.has(project)) throw new RemoteSyncError("sync_precondition_failed");
    const signal = AbortSignal.timeout(120_000);
    const cloud = (await this.transport.listProjects(owner, signal)).projects.find((row) => row.id === project);
    this.retirementCheck(owner, epoch, project, binding);
    if (!cloud) throw new RemoteSyncError("sync_precondition_failed");
    const coverage = await this.retirementCoverage(owner, epoch, cloud, binding, signal);
    this.retirementCheck(owner, epoch, project, binding);
    for (const [id, prior] of this.retirementReviews)
      if (prior.expires < Date.now() || prior.cloud.id === project) this.retirementReviews.delete(id);
    const reviewId = randomUUID();
    this.retirementReviews.set(reviewId, { account: owner, epoch, cloud, ...(binding ? { binding } : {}), coverage, expires: Date.now() + REVIEW_TTL });
    return { reviewId, account: this.session()?.email, project: this.publishedRows(owner, [cloud])[0],
      unverifiedCount: coverage.unverifiedCount, sampleUnverifiedPaths: coverage.sampleUnverifiedPaths };
  }
  async unpublish(project: string, reviewId: string, acknowledgeLoss: boolean) {
    const owner = this.owner(), epoch = syncAccountEpoch();
    const review = this.retirementReviews.get(reviewId);
    if (!review || review.account !== owner || review.epoch !== epoch || review.cloud.id !== project ||
      review.expires < Date.now() || this.retiring.has(project)) throw new RemoteSyncError("sync_precondition_failed");
    if (review.coverage.unverifiedCount !== 0 && !acknowledgeLoss) throw new RemoteSyncError("acknowledgement-required");
    this.retirementReviews.delete(reviewId);
    this.retiring.add(project);
    this.sharing.invalidate(owner, epoch, project);
    try {
      const signal = AbortSignal.timeout(120_000);
      const check = () => {
        this.retirementCheck(owner, epoch, project, review.binding);
        if (review.expires < Date.now()) throw new RemoteSyncError("sync_precondition_failed");
      };
      check();
      const fresh = (await this.transport.listProjects(owner, signal)).projects.find((row) => row.id === project);
      check();
      if (!fresh || fresh.syncEpoch !== review.cloud.syncEpoch || fresh.headSeq !== review.cloud.headSeq || fresh.name !== review.cloud.name)
        throw new RemoteSyncError("sync_precondition_failed");
      const coverage = await this.retirementCoverage(owner, epoch, fresh, review.binding, signal);
      check();
      if (coverage.fingerprint !== review.coverage.fingerprint || coverage.unverifiedCount !== review.coverage.unverifiedCount)
        throw new RemoteSyncError("sync_precondition_failed");
      try {
        await this.transport.unpublish(owner, project, { syncEpoch: fresh.syncEpoch, expectedHeadSeq: fresh.headSeq }, AbortSignal.timeout(30_000));
      } catch (error) {
        if (error instanceof RemoteSyncError && error.code === "sync_precondition_failed") throw error;
        // An interrupted response alone cannot prove retirement. Inspect this
        // exact ID with a fresh request and leave the binding intact on failure.
        check();
        const projects = await this.transport.listProjects(owner, AbortSignal.timeout(30_000));
        check();
        if (projects.projects.some((row) => row.id === project)) throw error;
      }
      check();
      if (review.binding) {
        this.store!.disconnect(review.binding);
        this.states.delete(review.binding.id);
        this.approvals.delete(review.binding.id);
      }
      this.store?.clearRetiredPublication(owner, project);
      await this.sharing.retired(owner, epoch, project).catch(() => undefined);
      return { ok: true };
    } finally { this.retiring.delete(project); }
  }
  async close() {
    this.closing = true;
    await this.loop?.close();
    await this.coordinator?.close();
  }
}
