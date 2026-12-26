import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { getHostedAccountSession, syncAccountEpoch } from "../app-config.ts";
import { filesystemPath } from "../filesystem-path.ts";
import { syncNativeRequest } from "../hosted-auth-transport.ts";
import { LocalSyncStore, contentDigest, type Binding } from "./store.ts";
import { LocalSyncCoordinator } from "./coordinator.ts";
import { SyncLoop, type DeleteReview, type SyncOutcome } from "./loop.ts";
import { HostedSyncTransport, type HistoryVersion } from "./transport.ts";
import {
  identifyRootAsync,
  comparisonRules,
  withinIoBudget,
  verifyRoot,
  overlaps,
} from "./root.ts";
import { inspectProjectScopeAsync } from "./scope.ts";
import { discover, readStableSnapshot } from "./discovery.ts";
import { wirePath, copyPath } from "./policy.ts";
import { RemoteSyncError } from "./protocol.ts";
import { createCloudAgentReference } from "./agent-reference.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { noteTreeChanged } from "../watcher.ts";

type Session = { userId: string; email: string };
type Options = {
  enabled: boolean;
  directory: string;
  configuredRoots: () => readonly string[];
  openRoots?: () => readonly string[];
  session?: () => Session | undefined;
  transport?: HostedSyncTransport;
  native?: (input: unknown, signal?: AbortSignal) => Promise<boolean>;
  automatic?: boolean;
  listenEvents?: boolean;
};
export class FileSyncService {
  private store?: LocalSyncStore;
  private coordinator?: LocalSyncCoordinator;
  private loop?: SyncLoop;
  private readonly session: () => Session | undefined;
  private readonly transport: HostedSyncTransport;
  private readonly native: (input: unknown, signal?: AbortSignal) => Promise<boolean>;
  private readonly states = new Map<
    string,
    SyncOutcome & { generation: number; checkedAt?: string }
  >();
  private readonly approvals = new Map<
    string,
    { generation: number; account: string; review: string }
  >();
  private readonly previews = new Map<
    string,
    { account: string; epoch: string; root: string; physical: string; expires: number }
  >();
  private readonly activePreviews = new Set<string>();
  private unavailable = false;
  private closing = false;
  constructor(private readonly options: Options) {
    this.session = options.session ?? getHostedAccountSession;
    this.transport = options.transport ?? new HostedSyncTransport();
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
        retire: (id) => {
          this.loop?.cancel(id);
          this.approvals.clear();
          this.previews.clear();
        },
      });
      const check = async (binding: Binding, relative: string | null) =>
        !(await this.native({ kind: "check", root: binding.root, path: relative }));
      this.loop = new SyncLoop(store, coordinator, this.transport, {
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
    this.states.set(binding.id, {
      status: "syncing",
      generation: binding.generation,
      ...(prior?.checkedAt ? { checkedAt: prior.checkedAt } : {}),
    });
    const result = await this.loop!.run(binding);
    const fresh = this.store!.bindings().find((row) => row.id === binding.id);
    if (fresh && fresh.account === this.session()?.userId && fresh.mode === "active") {
      this.states.set(binding.id, {
        ...result,
        generation: fresh.generation,
        ...(result.status === "synced"
          ? { checkedAt: new Date().toISOString() }
          : prior?.checkedAt
            ? { checkedAt: prior.checkedAt }
            : {}),
      });
      if (result.status !== "needs-attention" || result.reason !== "bulk-delete")
        this.approvals.delete(binding.id);
    }
    return result;
  }
  private scopeFor(root: string, epoch: string, binding?: Binding) {
    const project = createHash("sha256").update(filesystemPath.absolute(root)).digest("hex");
    return epoch + ":" + project + ":" + (binding ? binding.id + ":" + binding.generation : "none");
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
    if (!this.options.enabled || this.unavailable) return { available: false, projects: [] };
    const account = this.session();
    const epoch = syncAccountEpoch();
    const rows = this.store?.bindings() ?? [];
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
      projects: this.options.configuredRoots().map((root) => {
        const local = bindings.get(filesystemPath.absolute(root)) ??
          aliases.get(aliasKey(root))?.find((row) =>
            filesystemPath.identity(row.root) === filesystemPath.identity(root),
          );
        const scope = this.scopeFor(root, epoch, local);
        if (!local) return { root, scope, binding: null };
        if (local.account !== account?.userId) {
          return { root, scope, binding: { status: "paused", reason: "account-changed", foreign: true } };
        }
        const state = this.bindingState(local);
        return { root, scope, binding: { status: state.status, reason: state.reason, checkedAt: state.checkedAt } };
      }),
    };
  }
  status(root: string) {
    if (!this.options.enabled || this.unavailable) return { available: false };
    const account = this.session();
    root = this.root(root);
    const local = this.binding(root);
    const scope = this.scopeFor(root, syncAccountEpoch(), local);
    if (!local)
      return {
        available: true,
        scope,
        account: account?.email,
        binding: null,
        detached: account ? (this.store?.detached(account.userId, root).length ?? 0) : 0,
      };
    if (local.account !== account?.userId)
      return {
        available: true,
        scope,
        account: account?.email,
        binding: { status: "paused", reason: "account-changed", foreign: true },
      };
    const state = this.bindingState(local);
    const pending =
      this.store!.submissions(local).length + this.store!.pendingApplies(local).length;
    const localOnly =
      local.recovering &&
      local.mode === "active" &&
      local.health === "ready" &&
      !local.dirty &&
      !local.bootstrapPending &&
      !local.catchupPending &&
      pending === 0
        ? this.recovery(local)
        : [];

    return {
      available: true,
      scope,
      account: account?.email,
      binding: {
        project: local.project,
        ...state,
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
  async preview(root: string) {
    const owner = this.owner(),
      epoch = syncAccountEpoch();
    root = this.root(root);
    if (this.activePreviews.has(root)) throw new Error("Preview already in progress");
    this.activePreviews.add(root);
    const exactMember = this.registeredRoot(root);
    try {
      const identity = await identifyRootAsync(root);
      if (this.store?.bindings().some((binding) => overlaps(binding, identity)))
        throw new Error("Project already reserved");
      if (this.store?.detached(owner, root).length)
        throw new Error("Recover detached snapshots first");
      const previewBinding: Binding = {
        ...identity,
        id: "preview",
        account: owner,
        project: "preview",
        device: "preview",
        generation: 0,
        mode: "paused",
        pathRules: comparisonRules(root),
        policy: [],
        removalFence: "",
        membershipPaths: [],
        syncEpoch: null,
        comparisonId: "",
        lastSeq: "0",
        bootstrapThrough: null,
        bootstrapPending: 1,
        catchupPending: 1,
        recovering: 0,
        dirty: 1,
        changeCounter: 0,
        health: "ready",
      };
      const scope = await inspectProjectScopeAsync(
        previewBinding,
        this.store?.bindings() ?? [],
        this.options.configuredRoots(),
      );
      if (!scope.available || !scope.registered) throw new Error("Project unavailable");
      let count = 0,
        bytes = 0,
        skippedCount = 0;
      const skips: { path: string; reason: string }[] = [];
      const skip = (relative: string, reason: string) => {
        skippedCount++;
        if (skips.length < 200) skips.push({ path: relative, reason });
      };
      for await (const entry of discover(previewBinding, scope.nested)) {
        if (entry.kind !== "file") {
          skip(entry.relative, entry.reason ?? "unavailable");
          continue;
        }
        try {
          const stable = await withinIoBudget(readStableSnapshot(previewBinding, entry.relative));
          if (!stable) {
            skip(entry.relative, "unavailable");
            continue;
          }
          count++;
          bytes += stable.bytes.byteLength;
        } catch (error) {
          skip(
            entry.relative,
            error instanceof Error && "reason" in error ? String(error.reason) : "unavailable",
          );
        }
      }
      const signal = AbortSignal.timeout(30_000);
      const check = () => {
        this.root(root);
        if (
          (exactMember && !this.registeredRoot(root)) ||
          owner !== this.owner() || epoch !== syncAccountEpoch() || !verifyRoot(identity) ||
          this.store?.bindings().some((binding) => overlaps(binding, identity))
        ) throw new Error("Preview expired");
      };
      check();
      const [usage, projects] = await Promise.all([
        this.transport.usage(owner, signal),
        this.transport.listProjects(owner, signal),
      ]);
      check();
      for (const [id, preview] of this.previews)
        if (preview.expires < Date.now() || preview.root === root) this.previews.delete(id);
      const previewId = randomUUID();
      this.previews.set(previewId, {
        account: owner,
        epoch,
        root,
        physical: identity.physical,
        expires: Date.now() + 10 * 60_000,
      });
      return {
        previewId,
        account: this.session()?.email,
        count,
        bytes,
        skips,
        skippedCount,
        usage,
        projects: projects.projects,
      };
    } finally {
      this.activePreviews.delete(root);
    }
  }
  async enable(root: string, previewId: string, selection: { name: string } | { project: string }) {
    const owner = this.owner();
    root = this.root(root);
    const preview = this.previews.get(previewId);
    if (
      !preview ||
      preview.account !== owner ||
      preview.epoch !== syncAccountEpoch() ||
      preview.root !== root ||
      preview.expires < Date.now()
    )
      throw new Error("Preview expired");
    this.previews.delete(previewId);
    const identity = await identifyRootAsync(root);
    const check = () => {
      if (
        owner !== this.owner() ||
        preview.epoch !== syncAccountEpoch() ||
        identity.physical !== preview.physical ||
        !verifyRoot(identity) ||
        this.store?.bindings().some((binding) => overlaps(binding, identity))
      )
        throw new Error("Preview expired");
      this.root(root);
    };
    check();
    const store = this.open();
    const signal = AbortSignal.timeout(30_000);
    let project: string;
    if ("name" in selection)
      project = (await this.transport.createProject(owner, selection.name, signal)).project.id;
    else {
      project = selection.project;
      if (
        !(await this.transport.listProjects(owner, signal)).projects.some(
          (row) => row.id === project,
        )
      )
        throw new Error("Cloud project unavailable");
    }
    check();
    const binding = store.reserve({
      root,
      account: owner,
      project,
      recovery: "project" in selection,
      device: os
        .hostname()
        .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
        .slice(0, 200),
    });
    this.coordinator!.wake(root);
    return { project: binding.project };
  }
  async command(root: string, action: "pause" | "resume" | "disconnect" | "refresh") {
    this.requireEnabled();
    root = this.root(root);
    const binding = this.binding(root);
    if (!binding || !this.store) throw new Error("Project is not linked");
    if (action !== "disconnect" && binding.account !== this.owner())
      throw new Error("Account changed");
    if (action === "pause" || action === "disconnect") {
      if (binding.mode === "active") this.store.pause(binding);
      this.loop!.cancel(binding.id);
      this.approvals.delete(binding.id);
      if (action === "disconnect") {
        const fresh = this.binding(root)!;
        this.store.disconnect(fresh);
        this.states.delete(binding.id);
      }
    } else if (action === "resume") {
      this.store.resume(binding, this.owner());
      this.coordinator!.wake(root);
    } else {
      if (binding.mode === "active") this.coordinator!.wake(root);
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
  finishRecovery(root: string, reviewed: { path: string; digest: string }[]) {
    const binding = this.current(root);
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
  usage() {
    return this.transport.usage(this.owner(), AbortSignal.timeout(30_000));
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
  ) {
    const binding = this.current(root),
      signal = AbortSignal.timeout(120_000);
    if (binding.mode !== "active" || !binding.syncEpoch)
      throw new Error("Resume Sync before restoring");
    let version: HistoryVersion | undefined,
      cursor: string | null = null;
    for (let page = 0; page < 100; page++) {
      const response = await this.transport.versions(binding, relative, cursor, signal);
      version = response.versions.find((row) => row.versionId === versionId);
      if (version || !response.nextCursor) break;
      cursor = response.nextCursor;
    }
    if (!version) throw new Error("Version expired");
    const retained = version;
    const active = () => {
      const current = this.current(root);
      if (
        current.id !== binding.id ||
        current.generation !== binding.generation ||
        current.mode !== "active"
      )
        throw new Error("Binding changed");
    };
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
  async deleteCloud(root: string, project: string) {
    const binding = this.current(root);
    if (binding.project !== project || binding.mode !== "paused")
      throw new Error("Pause Sync before cloud deletion");
    await this.transport.deleteProject(binding.account, project, AbortSignal.timeout(30_000));
    return { ok: true };
  }
  async close() {
    this.closing = true;
    await this.loop?.close();
    await this.coordinator?.close();
  }
}
