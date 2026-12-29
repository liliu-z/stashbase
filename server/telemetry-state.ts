import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { telemetryEventSchema, agentTurnStageSchema, diagnosticContextSchema, agentToolSummarySchema, AGENT_TOOL_RESULT_LIMIT, type DiagnosticContext } from '../shared/protocols/http/telemetry.ts';
import type { AppConfigFile } from './app-config.ts';
import { appDataRoot } from './local-data.ts';
import { countDelivery, hostDeliverySchema, rendererDeliverySchema, type HostDelivery } from '../shared/protocols/telemetry-delivery.ts';

/** Runtime admission shared by the host and native diagnostic entry points.
 * Source launches are real usage too; test runners and explicit suppression
 * remain excluded regardless of distribution. */
export function telemetryAvailable(environment: NodeJS.ProcessEnv = process.env): boolean {
  return environment.STASHBASE_TELEMETRY_DISABLED !== '1'
    && !environment.NODE_TEST_CONTEXT
    && environment.NODE_ENV !== 'test'
    && !environment.VITEST
    && !environment.JEST_WORKER_ID;
}

export const QUEUE_LIMIT = 500;
/** Gaps of one to three weeks between uses are normal; undelivered events
 * wait for a later launch instead of expiring before the person returns. */
export const QUEUE_TTL = 30 * 86400_000;
export const usageDistributionSchema = z.enum(['source', 'packaged']);
const id = z.string().uuid();
const userId = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const timestamp = z.string().datetime();
export const usageIdentitySchema = z.object({
  installationId: id,
  anonymousId: id,
  userId: userId.optional(),
  firstSeenAt: timestamp,
});
export type UsageIdentity = z.infer<typeof usageIdentitySchema>;
export const queuedUsageSchema = usageIdentitySchema.extend({
  uuid: id,
  timestamp,
  version: z.string().max(80),
  distribution: usageDistributionSchema,
  os: z.string().max(20),
  sessionId: id.optional(),
  delivery: hostDeliverySchema.optional(),
  rendererDelivery: rendererDeliverySchema.optional(),
  event: z.union([telemetryEventSchema, z.object({ event: z.literal('$identify') }).strict()]),
}).strict();
export type QueuedUsage = z.infer<typeof queuedUsageSchema>;

export function clockSkewWarningTime(operation: string, context?: DiagnosticContext): string | undefined {
  return operation === 'account-clock-skew' && typeof context?.clock_skew_seconds === 'number' ? context.occurred_at : undefined;
}

function queuedClockSkewTime(entry: QueuedUsage): string | undefined {
  const event = entry.event;
  return event.event === 'application_warning' && event.source === 'native'
    ? clockSkewWarningTime(event.operation, event.context) : undefined;
}

/** A clock warning records both the device and the authentication service
 * time. Allow delivery after the user corrects the device clock. */
export function usageAge(timestamp: string, now: number, serverTime?: string): number {
  const age = now - Date.parse(timestamp);
  if (serverTime && (age < -60_000 || age >= QUEUE_TTL)) {
    const correctedAge = now - Date.parse(serverTime);
    if (correctedAge >= -60_000 && correctedAge < QUEUE_TTL) return correctedAge;
  }
  return age;
}

const turnSchema = usageIdentitySchema.extend({
  turnId: id, runtime: z.enum(['stashbase', 'claude', 'codex', 'antigravity']),
  version: z.string().max(80), os: z.string().max(20), sessionId: id.optional(),
  distribution: usageDistributionSchema,
  startedAt: timestamp, observedAt: timestamp, stage: agentTurnStageSchema,
  sequence: z.number().int().nonnegative(),
  context: diagnosticContextSchema.optional(),
  toolSummary: agentToolSummarySchema.optional(),
  toolCallIds: z.array(z.string().min(1).max(512)).max(AGENT_TOOL_RESULT_LIMIT).optional(),
}).strict();
export type PendingTurn = z.infer<typeof turnSchema>;
export const TURN_LIMIT = 100;
export const turnCapacity = (state: TelemetryState) => (state.queue?.length ?? 0) + (state.turns?.length ?? 0);

const installationAttributionSchema = z.union([
  z.object({ downloadId: z.string().regex(/^[a-f0-9]{32}$/), status: z.enum(['pending', 'claimed', 'rejected']) }).strict(),
  z.object({ status: z.literal('ignored') }).strict(),
]);

export interface TelemetryState {
  installationAttribution?: z.infer<typeof installationAttributionSchema>;
  enabled: boolean;
  installationId?: string;
  anonymousId?: string;
  userId?: string;
  firstSeenAt?: string;
  sessionId?: string;
  lastActiveAt?: number;
  /** These are bounded event categories, never source or project identities. */
  markers?: Record<string, number>;
  subscription?: string;
  queue?: QueuedUsage[];
  /** Every admitted turn reserves one slot in the same bounded delivery queue. */
  turns?: PendingTurn[];
  finishedTurns?: Record<string, number>;
  delivery?: HostDelivery;
}

export type TelemetrySpoolState = Pick<
  TelemetryState,
  'sessionId' | 'lastActiveAt' | 'markers' | 'subscription' | 'queue' | 'turns' | 'finishedTurns' | 'delivery'
>;

export const telemetrySpoolPath = () => path.join(appDataRoot(), 'telemetry-spool.json');

export function telemetryConfigFields(state: TelemetryState): TelemetryState {
  if (!state.enabled) return { enabled: false };
  return {
    enabled: true,
    ...(state.installationId ? { installationId: state.installationId } : {}),
    ...(state.anonymousId ? { anonymousId: state.anonymousId } : {}),
    ...(state.userId ? { userId: state.userId } : {}),
    ...(state.firstSeenAt ? { firstSeenAt: state.firstSeenAt } : {}),
    ...(state.installationAttribution ? { installationAttribution: state.installationAttribution } : {}),
  };
}

export function telemetrySpoolFields(state: TelemetryState): TelemetrySpoolState {
  return {
    ...(state.sessionId ? { sessionId: state.sessionId } : {}),
    ...(state.lastActiveAt !== undefined ? { lastActiveAt: state.lastActiveAt } : {}),
    ...(state.markers && Object.keys(state.markers).length ? { markers: state.markers } : {}),
    ...(state.subscription ? { subscription: state.subscription } : {}),
    ...(state.queue?.length ? { queue: state.queue } : {}),
    ...(state.turns?.length ? { turns: state.turns } : {}),
    ...(state.finishedTurns && Object.keys(state.finishedTurns).length ? { finishedTurns: state.finishedTurns } : {}),
    ...(state.delivery ? { delivery: state.delivery } : {}),
  };
}

export function sameTelemetryConfig(current: TelemetryState | undefined, next: TelemetryState): boolean {
  if (!current) return false;
  if (current.enabled !== next.enabled) return false;
  if (!next.enabled) return true;
  if (
    current.installationId !== next.installationId
    || current.anonymousId !== next.anonymousId
    || current.userId !== next.userId
    || current.firstSeenAt !== next.firstSeenAt
  ) return false;
  const a = current.installationAttribution;
  const b = next.installationAttribution;
  if (!a && !b) return true;
  if (!a || !b || a.status !== b.status) return false;
  return ('downloadId' in a ? a.downloadId : undefined) === ('downloadId' in b ? b.downloadId : undefined);
}

export function noteDelivery(state: TelemetryState, key: keyof HostDelivery['counters'], now: number, amount = 1): void {
  if (!amount) return;
  state.delivery ??= { series_id: randomUUID(), started_at: new Date(now).toISOString(), counters: {} };
  countDelivery(state.delivery, key, amount);
}

/** Validate the disk queue just like incoming events. Only current, bounded
 * envelopes survive; old formats and arbitrary properties cannot be uploaded.
 * When `runtimeSource` is supplied, high-frequency queue/turn/delivery state is
 * read from the host spool while preferences and identity come from config.json. */
export function usageState(config: AppConfigFile, now: number, runtimeSource?: unknown): TelemetryState {
  const raw = config.telemetry;
  if (raw === undefined) return { enabled: true };
  if (raw?.enabled !== true) return { enabled: false };
  const runtime: Partial<TelemetryState> = runtimeSource !== undefined
    ? (runtimeSource && typeof runtimeSource === 'object' && !Array.isArray(runtimeSource) ? runtimeSource as Partial<TelemetryState> : {})
    : raw;
  const identity = usageIdentitySchema.safeParse(raw);
  const delivery = hostDeliverySchema.safeParse(runtime.delivery);
  const attribution = installationAttributionSchema.safeParse(raw.installationAttribution);
  const queue: QueuedUsage[] = [];
  let expired = 0;
  let invalid = 0;
  for (const item of Array.isArray(runtime.queue) ? runtime.queue : []) {
    const parsed = queuedUsageSchema.safeParse(item);
    if (!parsed.success || queue.length >= QUEUE_LIMIT) { invalid++; continue; }
    const age = usageAge(parsed.data.timestamp, now, queuedClockSkewTime(parsed.data));
    if (age < -60_000) invalid++;
    else if (age >= QUEUE_TTL) expired++;
    else queue.push(parsed.data);
  }
  const health: TelemetryState = { enabled: true, ...(delivery.success ? { delivery: delivery.data } : {}) };
  noteDelivery(health, 'expired', now, expired);
  noteDelivery(health, 'invalid_queued', now, invalid);
  return {
    enabled: true,
    ...(health.delivery ? { delivery: health.delivery } : {}),
    ...(identity.success ? identity.data : {}),
    ...(attribution.success && (identity.success || attribution.data.status === 'ignored') ? { installationAttribution: attribution.data } : {}),
    ...(id.safeParse(runtime.sessionId).success ? { sessionId: runtime.sessionId } : {}),
    ...(Number.isFinite(runtime.lastActiveAt) ? { lastActiveAt: runtime.lastActiveAt } : {}),
    ...(typeof runtime.subscription === 'string' && /^(free|plus|pro|other):(true|false):(true|false)$/.test(runtime.subscription)
      ? { subscription: runtime.subscription } : {}),
    markers: Object.fromEntries(Object.entries(runtime.markers ?? {}).filter(([key, time]) =>
      /^(app_active:(welcome|documents|chat)|document_engaged:(read|edit):(md|txt|json|csv|html|pdf|docx|pptx|image|audio|generic))$/.test(key)
      && Number.isFinite(time) && time > now - 60_000 && time <= now)),
    turns: (Array.isArray(runtime.turns) ? runtime.turns.slice(0, TURN_LIMIT) : []).flatMap((entry) => {
      const parsed = turnSchema.safeParse(entry);
      return parsed.success && parsed.data.installationId === raw.installationId
        && Date.parse(parsed.data.startedAt) > now - QUEUE_TTL ? [parsed.data] : [];
    }),
    finishedTurns: Object.fromEntries(Object.entries(runtime.finishedTurns ?? {}).filter(([key, time]) =>
      id.safeParse(key).success && Number.isFinite(time) && time > now - QUEUE_TTL).slice(-QUEUE_LIMIT)),
    queue,
  };
}

export function accountUsageId(config: AppConfigFile): string | undefined {
  const result = userId.safeParse(config.account?.session?.userId);
  return result.success ? result.data : undefined;
}

export function usageIdentity(state: TelemetryState, now: number): UsageIdentity {
  state.installationId ??= randomUUID();
  state.anonymousId ??= randomUUID();
  state.firstSeenAt ??= new Date(now).toISOString();
  return { installationId: state.installationId, anonymousId: state.anonymousId,
    firstSeenAt: state.firstSeenAt, ...(state.userId ? { userId: state.userId } : {}) };
}

export function usagePayload(entry: QueuedUsage) {
  const { event, ...properties } = entry.event;
  return {
    uuid: entry.uuid,
    distinct_id: entry.userId ? `user:${entry.userId}` : entry.anonymousId,
    event,
    timestamp: queuedClockSkewTime(entry) ?? entry.timestamp,
    properties: {
      ...properties,
      installation_id: entry.installationId,
      anonymous_id: entry.anonymousId,
      ...(entry.userId ? { user_id: entry.userId } : {}),
      installation_first_seen_at: entry.firstSeenAt,
      ...(entry.sessionId ? { $session_id: entry.sessionId } : {}),
      ...(event === '$identify' ? { $anon_distinct_id: entry.anonymousId } : {}),
      ...(entry.delivery ? { delivery: entry.delivery } : {}),
      ...(entry.rendererDelivery ? { renderer_delivery: entry.rendererDelivery } : {}),
      app_version: entry.version, app_distribution: entry.distribution, os: entry.os, schema_version: 10,
      $process_person_profile: Boolean(entry.userId), $geoip_disable: true, $ip: null,
    },
  };
}

export const serverStartTelemetryRoot = () => path.join(appDataRoot(), 'server-start-telemetry');

/** Reading an admitted collector's seed must never recreate a revoked spool. */
export function readInitialUsageIdentity(directory = serverStartTelemetryRoot()): UsageIdentity | undefined {
  try {
    return usageIdentitySchema.omit({ userId: true }).strict().parse(JSON.parse(fs.readFileSync(path.join(directory, 'identity.json'), 'utf8')));
  } catch { return undefined; }
}

/** Main cannot write the host's app-config. Publish an initial anonymous seed
 * separately; the host adopts it only while telemetry has never been initialized. */
export function initialUsageIdentity(directory = serverStartTelemetryRoot(), now = Date.now()): UsageIdentity | undefined {
  const file = path.join(directory, 'identity.json');
  try {
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (!fs.existsSync(file)) {
      const identity = usageIdentity({ enabled: true }, now);
      try { fs.writeFileSync(file, JSON.stringify(identity), { flag: 'wx', mode: 0o600 }); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    }
    return readInitialUsageIdentity(directory);
  } catch { return undefined; }
}

export function clearServerStartTelemetry(directory = serverStartTelemetryRoot()): void {
  try { fs.rmSync(directory, { recursive: true, force: true }); }
  catch { /* A failed analytics cleanup must not block privacy preferences. */ }
}
