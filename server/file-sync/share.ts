import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import {
  sharePendingSchema, shareScopeAllowed, type ShareAction, type ShareCloudReview, type ShareFile,
  type ShareOwnerState, type SharePending, type ShareStatus,
} from "../../shared/protocols/http/file-sync-share.ts";
import { writeFileAtomicAsync } from "../atomic-write.ts";
import { withProjectPathLock } from "../project-path-lock.ts";
import { RemoteSyncError } from "./protocol.ts";
import type { HostedSyncTransport } from "./transport.ts";
import { wirePath } from "./policy.ts";

interface Context {
  account: string;
  email: string;
  epoch: string;
  project: string;
  selection: string;
  check(): void;
}
interface Review {
  selection: string;
  key: string;
  pin: ShareCloudReview;
  files: Map<string, ShareFile>;
  nextCursor?: string;
  requestedScope?: number;
  expires: number;
}
const reviewTtl = 10 * 60_000;
const maxReviews = 64;
const changed = () => new RemoteSyncError("share_precondition_failed");
const newer = (a: string, b: string) => BigInt(a) > BigInt(b);
function sameReview(a: ShareCloudReview, b: ShareCloudReview) {
  return a.generation === b.generation && a.syncEpoch === b.syncEpoch && a.headSeq === b.headSeq &&
    a.scopeVersion === b.scopeVersion && a.name === b.name && a.includedCount === b.includedCount &&
    a.folderCount === b.folderCount && a.excludedCount === b.excludedCount;
}
function definiteRejection(error: unknown) {
  return error instanceof RemoteSyncError && error.httpStatus !== undefined &&
    error.httpStatus >= 400 && error.httpStatus < 500 && error.code !== "invalid-response";
}

/** Owner decisions are independent of the local-file Sync registry and its
 * offline worker. Persist only action/generation before a potentially uncertain
 * request, even for published projects that have no local folder. */
export class ProjectShareService {
  private readonly cache = new Map<string, ShareOwnerState>();
  private readonly revisions = new Map<string, number>();
  private readonly statusRequests = new Map<string, number>();
  private readonly completedStatusRequests = new Map<string, number>();
  private readonly reviews = new Map<string, Review>();
  private lastObservation = 0;
  constructor(
    private readonly directory: string,
    private readonly transport: HostedSyncTransport,
    private readonly linksEnabled = true,
  ) {}

  private ownerActions(status: ShareStatus): ShareStatus {
    if (this.linksEnabled && status.availability !== "paused" && status.availability !== "suspended") return status;
    return { ...status, actions: { ...status.actions, enable: false, replace: false, copy: false },
      ...(status.grant === "private" && !status.enableBlockedBy ? { enableBlockedBy: "service" } : {}) };
  }

  private observed(state: ShareOwnerState): ShareOwnerState {
    this.lastObservation = Math.max(Date.now(), this.lastObservation + 1);
    return { ...state, observedAt: new Date(this.lastObservation).toISOString() };
  }
  private key(context: Pick<Context, "account" | "epoch" | "project">) {
    return JSON.stringify([context.account, context.epoch, context.project]);
  }
  private journal(context: Pick<Context, "account" | "project">) {
    const key = createHash("sha256").update(JSON.stringify([context.account, context.project])).digest("hex");
    return path.join(this.directory, key + ".json");
  }
  private pending(file: string): SharePending | undefined {
    try { return sharePendingSchema.nullable().parse(JSON.parse(fs.readFileSync(file, "utf8"))) ?? undefined; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw new RemoteSyncError("share-pending-unavailable");
    }
  }
  private writePending(file: string, pending: SharePending | undefined) {
    return writeFileAtomicAsync(file, JSON.stringify(pending ?? null), { mode: 0o600, durable: true });
  }
  cached(account: string, epoch: string, project: string) {
    const state = this.cache.get(this.key({ account, epoch, project }));
    return state?.checkedAt && Date.now() - Date.parse(state.checkedAt) > 180_000
      ? { ...state, stale: true } : state;
  }
  invalidate(account: string, epoch: string, project: string) {
    const key = this.key({ account, epoch, project });
    this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
    this.cache.delete(key);
    for (const [id, review] of this.reviews) if (review.key === key) this.reviews.delete(id);
  }
  async retired(account: string, epoch: string, project: string) {
    this.invalidate(account, epoch, project);
    const file = this.journal({ account, project });
    if (!fs.existsSync(file)) return;
    await withProjectPathLock([{ path: file, kind: "entry" }], () => this.writePending(file, undefined));
  }
  private revision(context: Context) { return this.revisions.get(this.key(context)) ?? 0; }
  private checkRevision(context: Context, revision: number) {
    context.check();
    if (this.revision(context) !== revision) throw changed();
  }
  private async confirmed(context: Context, status: ShareStatus, revision: number, request?: number) {
    const file = this.journal(context);
    return withProjectPathLock([{ path: file, kind: "entry" }], async () => {
      this.checkRevision(context, revision);
      const key = this.key(context);
      const supersedingState = () => {
        const prior = this.cache.get(key);
        if (prior?.status && newer(prior.status.generation, status.generation)) return prior;
        if (request !== undefined && (this.completedStatusRequests.get(key) ?? 0) > request &&
          prior && (prior.stale || !prior.status || !newer(status.generation, prior.status.generation)))
          return prior;
      };
      // A successful higher cloud generation supersedes a lower generation
      // even if its request started earlier. A later failed check stays unknown.
      const superseding = supersedingState();
      if (request !== undefined) {
        this.completedStatusRequests.set(key, Math.max(request, this.completedStatusRequests.get(key) ?? 0));
      }
      if (superseding) return superseding;
      let pending = this.pending(file);
      if (pending && newer(status.generation, pending.generation)) {
        await this.writePending(file, undefined);
        this.checkRevision(context, revision);
        pending = undefined;
      }
      const latest = supersedingState();
      if (latest) return latest;
      const state = this.observed({ available: true, account: context.email, status: this.ownerActions(status), checkedAt: new Date().toISOString(), ...(pending ? { pending } : {}) });
      this.cache.set(key, state);
      return state;
    });
  }
  private async status(context: Context) {
    const revision = this.revision(context);
    const check = () => this.checkRevision(context, revision);
    const key = this.key(context);
    const request = (this.statusRequests.get(key) ?? 0) + 1;
    this.statusRequests.set(key, request);
    try {
      const status = await this.transport.shareStatus(context.account, context.project, AbortSignal.timeout(12_000), check);
      check();
      return await this.confirmed(context, status, revision, request);
    } catch (error) {
      check();
      const prior = this.cache.get(key);
      if ((this.completedStatusRequests.get(key) ?? 0) > request && prior) return prior;
      this.completedStatusRequests.set(key, request);
      const pending = this.pending(this.journal(context));
      // A missing route differs from a project-specific denial and an outage.
      const absent = error instanceof RemoteSyncError && error.httpStatus === 404 &&
        (error.code === "not_found" || error.code === "invalid-response");
      const state = this.observed(absent && !prior?.status && !pending
        ? { available: false, account: context.email }
        : { available: true, account: context.email, stale: true, ...(prior?.status ? { status: prior.status, checkedAt: prior.checkedAt } : {}), ...(pending ? { pending } : {}) });
      this.cache.set(key, state);
      return state;
    }
  }
  private requireReview(context: Context, reviewId: string) {
    const review = this.reviews.get(reviewId);
    if (!review || review.key !== this.key(context) || review.selection !== context.selection || review.expires < Date.now()) throw changed();
    return review;
  }
  private async review(context: Context, input: Extract<ShareAction, { action: "review" }>) {
    if (Boolean(input.cursor) !== Boolean(input.reviewId)) throw changed();
    const revision = this.revision(context);
    const check = () => this.checkRevision(context, revision);
    const prior = input.reviewId ? this.requireReview(context, input.reviewId) : undefined;
    if (prior && (prior.nextCursor !== input.cursor || (input.scopeVersion !== undefined && input.scopeVersion !== prior.requestedScope))) throw changed();
    const requestedScope = prior?.requestedScope ?? input.scopeVersion;
    if (requestedScope !== undefined) {
      const latest = await this.status(context);
      check();
      if (latest.stale || latest.pending || !latest.status?.allowedScopes || !shareScopeAllowed(latest.status, requestedScope))
        throw new RemoteSyncError("share_scope_unsupported");
    }
    const page = await this.transport.shareReview(context.account, context.project, input.cursor, AbortSignal.timeout(30_000), check, requestedScope);
    check();
    if ((prior && !sameReview(prior.pin, page)) || (requestedScope !== undefined && page.scopeVersion !== requestedScope)) throw changed();
    if (page.included.some((file) => (file.kind === "image" && page.scopeVersion < 2) || (file.kind === "pdf" && page.scopeVersion < 3))) throw new RemoteSyncError("invalid-response");
    if (page.included.length + page.excluded.length > 200 || page.included.some((file) => wirePath(file.path) !== file.path))
      throw new RemoteSyncError("invalid-response");
    const reviewId = input.reviewId ?? randomUUID();
    if (!prior) {
      for (const [id, review] of this.reviews)
        if (review.expires < Date.now()) this.reviews.delete(id);
      while (this.reviews.size >= maxReviews) this.reviews.delete(this.reviews.keys().next().value!);
      this.reviews.set(reviewId, { key: this.key(context), selection: context.selection, pin: page, files: new Map(), requestedScope, expires: Date.now() + reviewTtl });
    }
    const owned = this.requireReview(context, reviewId);
    if (prior && owned.nextCursor !== input.cursor) throw changed();
    owned.files.clear();
    for (const file of page.included) owned.files.set(file.path, file);
    owned.nextCursor = page.nextCursor;
    return { ...page, reviewId, account: context.email };
  }
  private async original(context: Context, input: Extract<ShareAction, { action: "read" }>) {
    const review = this.requireReview(context, input.reviewId);
    const file = review.files.get(input.path);
    if (!file || file.version !== input.version) throw changed();
    if (file.kind === "image" || file.kind === "pdf") throw new RemoteSyncError("share_media_preview_unavailable");
    const revision = this.revision(context);
    const check = () => { this.checkRevision(context, revision); this.requireReview(context, input.reviewId); };
    const signal = AbortSignal.timeout(30_000);
    const result = await this.transport.shareOriginal(context.account, context.project, file, signal, check);
    check();
    const [projects, status] = await Promise.all([
      this.transport.listProjects(context.account, signal),
      this.transport.shareStatus(context.account, context.project, signal, check),
    ]);
    check();
    const live = projects.projects.find((project) => project.id === context.project);
    if (!live || live.syncEpoch !== review.pin.syncEpoch || live.headSeq !== review.pin.headSeq || live.name !== review.pin.name || status.generation !== review.pin.generation) throw changed();
    return result;
  }
  private async mutate(context: Context, input: Extract<ShareAction, { action: "enable" | "replace" | "stop" }>) {
    const key = this.key(context);
    const review = "reviewId" in input ? this.requireReview(context, input.reviewId) : undefined;
    const generation = input.action === "stop" ? input.generation : review!.pin.generation;
    const action = input.action;
    if (action !== "stop") {
      const latest = await this.status(context);
      context.check();
      if (latest.pending) throw new RemoteSyncError("share-pending");
      if (latest.stale || latest.status?.generation !== generation) throw changed();
      const reviewedScope = review!.pin.scopeVersion;
      const defaultScope = latest.status.scopeVersion ?? 1;
      if (!shareScopeAllowed(latest.status, reviewedScope) ||
        (review!.requestedScope === undefined && reviewedScope !== defaultScope) ||
        (action === "replace" && !shareScopeAllowed(latest.status, latest.status.scopeVersion)))
        throw new RemoteSyncError("share_scope_unsupported");
      if (!latest.status.actions[action]) throw new RemoteSyncError("share-disabled");
      this.requireReview(context, input.reviewId);
    }
    const file = this.journal(context);
    const intent: SharePending = { action, generation };
    const { prior, revision } = await withProjectPathLock([{ path: file, kind: "entry" }], async () => {
      context.check();
      if ("reviewId" in input) this.requireReview(context, input.reviewId);
      const prior = this.pending(file);
      if (action !== "stop" && prior) throw new RemoteSyncError("share-pending");
      if (prior && newer(prior.generation, generation)) throw changed();
      const revision = this.revision(context) + 1;
      this.revisions.set(key, revision);
      await this.writePending(file, intent);
      const previous = this.cache.get(key);
      this.cache.set(key, this.observed({ ...previous, available: true, account: context.email, stale: true, pending: intent }));
      return { prior, revision };
    });
    const check = () => {
      this.checkRevision(context, revision);
      if ("reviewId" in input) this.requireReview(context, input.reviewId);
    };
    let mutationConfirmed = false;
    try {
      check();
      const signal = AbortSignal.timeout(30_000);
      const result = action === "stop"
        ? await this.transport.shareStop(context.account, context.project, generation, signal, check)
        : await this.transport.shareGrant(context.account, context.project, action, {
            generation, syncEpoch: review!.pin.syncEpoch, headSeq: review!.pin.headSeq, scopeVersion: review!.pin.scopeVersion,
          }, signal, check);
      mutationConfirmed = true;
      check();
      if (!newer(result.generation, generation)) throw new RemoteSyncError("invalid-response");
      const status = await this.transport.shareStatus(context.account, context.project, signal, check);
      const confirmed = await this.confirmed(context, status, revision);
      check();
      if (confirmed.stale || confirmed.pending || confirmed.status?.generation !== result.generation ||
        confirmed.status.grant !== (action === "stop" ? "private" : "active") ||
        (action !== "stop" && confirmed.status.scopeVersion !== review!.pin.scopeVersion)) throw changed();
      if ("reviewId" in input) this.reviews.delete(input.reviewId);
      return result;
    } catch (error) {
      // Only a response to the mutation itself is definitive. The subsequent
      // status check can fail despite a successfully committed link decision.
      if (!mutationConfirmed && definiteRejection(error)) {
        await withProjectPathLock([{ path: file, kind: "entry" }], async () => {
          if (this.revision(context) !== revision) return;
          context.check();
          const pending = this.pending(file);
          if (pending?.generation === generation && pending.action === action) await this.writePending(file, prior);
        });
      }
      throw error;
    }
  }
  async execute(context: Context, input: ShareAction) {
    context.check();
    if (!this.linksEnabled && input.action !== "status" && input.action !== "stop")
      throw new RemoteSyncError("share-disabled");
    switch (input.action) {
      case "status": return this.status(context);
      case "review": return this.review(context, input);
      case "read": return this.original(context, input);
      case "enable": case "replace": case "stop": return this.mutate(context, input);
      case "copy": {
        const revision = this.revision(context);
        const check = () => this.checkRevision(context, revision);
        const signal = AbortSignal.timeout(30_000);
        const before = await this.transport.shareStatus(context.account, context.project, signal, check);
        if (!shareScopeAllowed(before, before.scopeVersion) || before.generation !== input.generation || before.grant !== "active")
          throw new RemoteSyncError("share_scope_unsupported");
        if (!this.ownerActions(before).actions.copy) throw new RemoteSyncError("share-disabled");
        const result = await this.transport.shareCopy(context.account, context.project, input.generation, signal, check);
        const status = await this.transport.shareStatus(context.account, context.project, signal, check);
        const state = await this.confirmed(context, status, revision);
        check();
        if (state.stale || state.pending || result.generation !== input.generation ||
          state.status?.generation !== input.generation || state.status.grant !== "active" ||
          state.status.scopeVersion !== before.scopeVersion || !shareScopeAllowed(state.status, state.status.scopeVersion) || !state.status.actions.copy) throw changed();
        return result;
      }
    }
  }
}
