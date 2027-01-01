import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { filesystemPath } from "../filesystem-path.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { logger } from "../log.ts";
import { syncAccountEpoch } from "../app-config.ts";
import {
  discover,
  readStableSnapshot,
  ScanDirectoryNames,
  verifiedSpelling,
  type DiscoveryEntry,
} from "./discovery.ts";
import { subscribeLocalSync, type LocalSyncChange } from "./events.ts";
import { withinIoBudget } from "../cloud-upload/root-identity.ts";
import { SyncFileUnavailableError } from "./discovery.ts";
import {
  InactiveSyncBindingError,
  LocalSyncStore,
  type Binding,
  type BindingScope,
} from "./store.ts";

const log = logger("local-sync");
const PERIOD_MS = 30_000;
const IDLE_MS = 180_000;
const MAX_SLICE_ENTRIES = 64;
const MAX_SLICE_MS = 100;
interface Scan {
  scope: Binding;
  id: string;
  counter: number;
  iterator: AsyncGenerator<DiscoveryEntry>;
  directories: ScanDirectoryNames;
  incomplete: boolean;
  fingerprint: string;
  discoveryEpoch: number;
}
interface Options {
  subject: string | undefined;
  configuredRoots: () => readonly string[];
  openRoots?: () => readonly string[];
  now?: () => number;
  automatic?: boolean;
  periodMs?: number;
  listenEvents?: boolean;
  sync?: (binding: Binding) => Promise<boolean>;
  retryAt?: (binding: Binding) => number | undefined;
  retire?: (id?: string) => void;
}

/** One installation-wide owner. There is no network transport or public route. */
export class LocalSyncCoordinator {
  private subject: string | undefined;
  private readonly scans = new Map<string, Scan>();
  private readonly running = new Map<string, Promise<boolean>>();
  private readonly unsubscribe: () => void;
  private readonly now: () => number;
  private readonly period: number;
  private readonly holds = new Map<string, number>();
  private readonly discoveryEpochs = new Map<string, number>();
  private accountEpoch: string;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private scheduledAt = 0;
  private readonly lastScanAt = new Map<string, number>();
  private readonly activity = new Map<string, number>();
  private readonly requested = new Set<string>();
  private readonly retryWake = new Map<string, number>();
  private ticking = false;
  private closed = false;
  private closing = false;
  private closeTask?: Promise<void>;
  private reported = false;
  private accountFenceFailed = false;
  constructor(
    readonly store: LocalSyncStore,
    private readonly options: Options,
  ) {
    this.subject = options.subject;
    this.now = options.now ?? Date.now;
    this.period = options.periodMs ?? PERIOD_MS;
    this.accountEpoch = syncAccountEpoch();
    this.store.setConfiguredRoots(this.options.configuredRoots);
    this.store.restart(this.subject, this.accountEpoch);
    this.unsubscribe =
      options.listenEvents === false
        ? () => {}
        : subscribeLocalSync({
            begin: (root) => this.begin(root),
            hold: (root) => this.hold(root),
            accountChanged: (subject, epoch) => this.accountChanged(subject, epoch),
            removed: (root) => this.removed(root),
            wake: (root) => this.wake(root),
          });
    this.schedule(0);
  }
  private report(): void {
    if (!this.reported)
      log.warn("Local Sync storage or staging unavailable; source files remain locally editable.");
    this.reported = true;
  }
  private guarded(work: () => void): void {
    try {
      work();
    } catch (error) {
      if (!(error instanceof InactiveSyncBindingError)) this.report();
    }
  }
  private current(scope: BindingScope): Binding {
    if (this.closed || this.accountFenceFailed || scope.account !== this.subject)
      throw new InactiveSyncBindingError("Inactive Sync binding");
    const binding = this.store.binding(scope);
    if (binding.mode !== "active") throw new InactiveSyncBindingError("Inactive Sync binding");
    return binding;
  }
  private matching(root: string): Binding | undefined {
    const absolute = filesystemPath.absolute(root);
    const bindings = this.store.bindings();
    const direct = bindings.find((binding) => binding.root === absolute);
    if (direct || !bindings.length) return direct;
    try {
      const canonical = filesystemPath.identity(fs.realpathSync.native(root));
      return bindings.find((binding) => binding.canonical === canonical);
    } catch {
      return undefined;
    }
  }
  private begin(root: string) {
    let binding: Binding | undefined;
    try {
      binding = this.matching(root);
      if (!binding) return undefined;
      this.current(binding);
    } catch (error) {
      if (!(error instanceof InactiveSyncBindingError)) this.report();
      return undefined;
    }
    if (this.closing) return undefined;
    const captured = binding;
    return (change: LocalSyncChange) => {
      if (this.closing || this.closed) return;
      this.guarded(() => {
        this.current(captured);
        this.store.dirty(captured);
        this.advanceDiscoveryEpoch(captured.id);
      });
      this.activity.set(captured.id, this.now());
      this.requested.add(captured.id);
      this.schedule(change.kind === "rescan" ? 0 : 3_000);
    };
  }
  private discoveryEpoch(id: string): number {
    return this.discoveryEpochs.get(id) ?? 0;
  }
  private advanceDiscoveryEpoch(id: string): void {
    this.discoveryEpochs.set(id, this.discoveryEpoch(id) + 1);
  }
  private hold(root: string): (() => void) | undefined {
    const binding = this.matching(root);
    if (!binding || this.closed) return undefined;
    this.holds.set(binding.id, (this.holds.get(binding.id) ?? 0) + 1);
    this.advanceDiscoveryEpoch(binding.id);
    this.guarded(() => this.store.dirty(binding));
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const count = (this.holds.get(binding.id) ?? 1) - 1;
      if (count > 0) this.holds.set(binding.id, count);
      else this.holds.delete(binding.id);
      this.advanceDiscoveryEpoch(binding.id);
      this.requested.add(binding.id);
      this.schedule(0);
    };
  }
  accountChanged(subject: string | undefined, epoch = this.accountEpoch): void {
    if (this.subject === subject && this.accountEpoch === epoch) return;
    this.subject = subject;
    this.accountEpoch = epoch;
    try {
      this.store.accountChanged(subject, epoch);
    } catch {
      this.accountFenceFailed = true;
      this.report();
    }
    this.options.retire?.();
    this.retireScans();
  }
  removed(root: string): void {
    this.guarded(() => {
      const binding = this.matching(root);
      if (binding?.mode === "active") {
        this.store.pause(binding);
        this.options.retire?.(binding.id);
      }
    });
    this.retireScans();
  }
  private retireScans(): void {
    for (const [id, scan] of this.scans) {
      this.scans.delete(id);
      void scan.iterator.return(undefined).catch(() => undefined);
    }
  }
  private schedule(delay: number): void {
    if (this.closed || this.closing || this.options.automatic === false) return;
    const at = Date.now() + delay;
    if (this.timer && this.scheduledAt <= at) return;
    if (this.timer) clearTimeout(this.timer);
    this.scheduledAt = at;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick();
    }, delay);
    this.timer.unref();
  }
  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    let unfinished = false;
    let nextDelay = IDLE_MS;
    try {
      const openRoots = this.options.openRoots?.();
      const open =
        openRoots === undefined
          ? undefined
          : new Set(openRoots.map((root) => filesystemPath.identity(root)));
      const bindings = this.store.bindings();
      const present = new Set(bindings.map((row) => row.id));
      for (const id of this.requested) if (!present.has(id)) this.requested.delete(id);
      for (const id of this.retryWake.keys()) if (!present.has(id)) this.retryWake.delete(id);
      for (const binding of bindings) {
        if (binding.mode !== "active" || binding.account !== this.subject) {
          this.requested.delete(binding.id);
          this.retryWake.delete(binding.id);
          continue;
        }
        const isOpen =
          open === undefined ||
          [binding.root, binding.canonical, ...binding.membershipPaths].some((root) =>
            open.has(filesystemPath.identity(root)),
          );
        const interval =
          this.options.periodMs ??
          (this.now() - (this.activity.get(binding.id) ?? -Infinity) < IDLE_MS
            ? this.period
            : IDLE_MS);
        const elapsed = this.now() - (this.lastScanAt.get(binding.id) ?? -Infinity);
        const requested = this.requested.delete(binding.id);
        const retryAt = this.retryWake.get(binding.id);
        if (
          requested ||
          (retryAt !== undefined && retryAt <= this.now()) ||
          this.scans.has(binding.id) ||
          !this.lastScanAt.has(binding.id) ||
          (isOpen && elapsed >= interval)
        ) {
          this.retryWake.delete(binding.id);
          if (!(await (this.options.sync?.(binding) ?? this.scanSlice(binding)))) {
            unfinished = true;
            this.requested.add(binding.id);
          } else {
            this.lastScanAt.set(binding.id, this.now());
            const deferred = this.options.retryAt
              ? this.options.retryAt(binding)
              : this.store.retryWindow(binding.account)?.retryAt;
            if (deferred !== undefined && deferred > this.now()) {
              this.retryWake.set(binding.id, deferred);
            }
          }
        }
        const deferred = this.retryWake.get(binding.id);
        if (deferred !== undefined) nextDelay = Math.min(nextDelay, Math.max(50, deferred - this.now()));
        if (isOpen)
          nextDelay = Math.min(
            nextDelay,
            Math.max(50, interval - (this.now() - (this.lastScanAt.get(binding.id) ?? this.now()))),
          );
      }
    } catch {
      this.report();
    } finally {
      this.ticking = false;
    }
    this.schedule(unfinished ? 50 : this.requested.size ? 3_000 : nextDelay);
  }
  wake(root?: string): void {
    if (root) {
      const binding = this.matching(root);
      if (!binding) return;
      this.activity.set(binding.id, this.now());
      this.requested.add(binding.id);
    } else {
      this.lastScanAt.clear();
    }
    this.schedule(0);
  }
  /** A finite slice shares one worker across every trigger and window. */
  scanSlice(scope: BindingScope): Promise<boolean> {
    const existing = this.running.get(scope.id);
    if (existing) return existing;
    const running = this.runSlice(scope).finally(() => this.running.delete(scope.id));
    this.running.set(scope.id, running);
    return running;
  }
  private async runSlice(scope: BindingScope): Promise<boolean> {
    if (this.holds.has(scope.id)) return true;
    let scan = this.scans.get(scope.id);
    try {
      const binding = this.current(scope);
      if (!scan) this.store.beginInventory(scope);
      const first = await this.store.inspectAsync(scope);
      this.current(scope);
      const view = this.store.refreshScope(scope, first);
      if (!view.registered || !view.available) {
        if (view.available && !view.registered) this.store.pause(scope);
        if (scan) void scan.iterator.return(undefined).catch(() => undefined);
        this.scans.delete(scope.id);
        return true;
      }
      if (
        !scan ||
        scan.scope.generation !== scope.generation ||
        scan.fingerprint !== view.fingerprint ||
        scan.discoveryEpoch !== this.discoveryEpoch(scope.id) ||
        scan.counter !== binding.changeCounter
      ) {
        if (scan) void scan.iterator.return(undefined).catch(() => undefined);
        scan = {
          scope: binding,
          id: randomUUID(),
          counter: binding.changeCounter,
          iterator: discover(binding, view.nested, (relative) =>
            this.store.permitsScope(scope, relative, view),
          ),
          incomplete: false,
          directories: new ScanDirectoryNames(),
          fingerprint: view.fingerprint,
          discoveryEpoch: this.discoveryEpoch(scope.id),
        };
        this.store.beginInventory(scope);
        this.scans.set(scope.id, scan);
      }
      const activeScan = scan;
      const valid = (fingerprint: string) =>
        !this.holds.has(scope.id) &&
        activeScan.discoveryEpoch === this.discoveryEpoch(scope.id) &&
        activeScan.fingerprint === fingerprint &&
        activeScan.counter === this.current(scope).changeCounter;
      const start = performance.now();
      for (
        let count = 0;
        count < MAX_SLICE_ENTRIES && performance.now() - start < MAX_SLICE_MS;
        count++
      ) {
        const next = await withinIoBudget(activeScan.iterator.next());
        this.current(scope);
        const currentView = await this.store.inspectAsync(scope);
        if (!valid(currentView.fingerprint)) {
          void activeScan.iterator.return(undefined).catch(() => undefined);
          this.scans.delete(scope.id);
          return this.holds.has(scope.id);
        }
        if (next.done) {
          this.store.finishScan(
            scope,
            activeScan.id,
            activeScan.counter,
            !activeScan.incomplete,
            currentView,
          );
          this.scans.delete(scope.id);
          return true;
        }
        const entry = next.value;
        if (entry.kind === "directory") {
          this.store.observeDirectory(scope, entry.relative, entry.identity!, activeScan.id);
          continue;
        }
        if (entry.kind === "skipped") {
          this.store.markSkipped(
            scope,
            entry.relative,
            entry.reason ?? "excluded",
            activeScan.id,
            currentView,
          );
          continue;
        }
        if (entry.kind === "unavailable") {
          activeScan.incomplete = true;
          this.store.markSkipped(scope, entry.relative, "unavailable", activeScan.id, currentView);
          this.store.health(scope, "review");
          continue;
        }
        await withProjectPathLock(
          [
            {
              path: filesystemPath.join(binding.root, entry.relative),
              kind: "entry",
            },
          ],
          async () => {
            this.current(scope);
            const currentRoots = await this.store.inspectAsync(scope);
            if (
              !valid(currentRoots.fingerprint) ||
              !currentRoots.available ||
              !currentRoots.registered ||
              !this.store.permitsScope(scope, entry.relative, currentRoots)
            ) {
              activeScan.incomplete = true;
              return;
            }
            try {
              const stable = await withinIoBudget(readStableSnapshot(binding, entry.relative));
              if (!stable) {
                activeScan.incomplete = true;
                return;
              }
              const nativePath = await withinIoBudget(
                verifiedSpelling(binding, entry.relative, stable.identity, activeScan.directories),
              );
              this.current(scope);
              const finalRoots = await this.store.inspectAsync(scope);
              if (
                !valid(finalRoots.fingerprint) ||
                !finalRoots.available ||
                !finalRoots.registered ||
                !this.store.permits(scope, nativePath, finalRoots)
              ) {
                activeScan.incomplete = true;
                return;
              }
              this.store.observe(scope, nativePath, stable, activeScan.id, finalRoots);
            } catch (error) {
              this.current(scope);
              if (error instanceof SyncFileUnavailableError) {
                this.store.markSkipped(
                  scope,
                  entry.relative,
                  error.reason,
                  activeScan.id,
                  currentRoots,
                );
              } else {
                activeScan.incomplete = true;
                this.store.markSkipped(
                  scope,
                  entry.relative,
                  "unavailable",
                  activeScan.id,
                  currentRoots,
                );
                this.store.health(scope, "staging");
                this.report();
              }
            }
          },
        );
      }
      return false;
    } catch (error) {
      if (!this.closed && !(error instanceof InactiveSyncBindingError)) this.report();
      if (scan) void scan.iterator.return(undefined).catch(() => undefined);
      this.scans.delete(scope.id);
      return true;
    }
  }
  close(): Promise<void> {
    if (this.closeTask) return this.closeTask;
    this.closing = true;
    this.unsubscribe();
    if (this.timer) clearTimeout(this.timer);
    this.closeTask = (async () => {
      this.closed = true;
      this.retireScans();
      await withinIoBudget(Promise.allSettled(this.running.values())).catch(() => undefined);
      this.store.close();
    })();
    return this.closeTask;
  }
}

/** Disabled by default. Only a pre-existing registry from an explicit reviewed
 * internal binding can activate the local owner on normal desktop startup. */
export function openExistingLocalSync(
  directory: string,
  options: Options,
): LocalSyncCoordinator | undefined {
  if (
    !fs.existsSync(path.join(directory, "registry-initialized")) &&
    !fs.existsSync(path.join(directory, "sync.sqlite"))
  )
    return undefined;
  let store: LocalSyncStore | undefined;
  try {
    store = new LocalSyncStore(directory);
    return new LocalSyncCoordinator(store, options);
  } catch {
    try {
      store?.close();
    } catch {
      /* unavailable database */
    }
    log.warn("Local Sync registry unavailable; reviewed recovery is required.");
    return undefined;
  }
}
