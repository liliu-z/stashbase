/** Native processes only spool diagnostics. The host remains the sole owner
 * of analytics identity, consent, queueing and network delivery. */
// The Electron boundary bundle exposes the same admission rule as the host.
export { telemetryAvailable } from './telemetry-state.ts';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { readAppConfigStrict, type AppConfigFile } from './app-config.ts';
import { appDataRoot } from './local-data.ts';
import { writeFileAtomic } from './atomic-write.ts';
import { usageState, accountUsageId, QUEUE_TTL, usageDistributionSchema, usageAge, clockSkewWarningTime } from './telemetry-state.ts';
import { diagnosticSchema, diagnosticText, errorDiagnostic } from '../shared/protocols/diagnostics.ts';
import { boundedDiagnosticContext, diagnosticContextSchema, NATIVE_PROCESS_EXIT_WINDOW_MS, type DiagnosticContext } from '../shared/protocols/http/telemetry.ts';

const recordSchema = z.object({
  uuid: z.string().uuid(), timestamp: z.string().datetime(), version: z.string().max(80),
  distribution: usageDistributionSchema,
  os: z.string().max(20), accountId: z.string().optional(),
  identity: z.object({ installationId: z.string().uuid(), anonymousId: z.string().uuid(),
    firstSeenAt: z.string().datetime(), userId: z.string().optional() }).optional(),
  operation: z.string().max(200), diagnostic: diagnosticSchema,
  severity: z.enum(['error', 'warning', 'info']).optional(),
  context: diagnosticContextSchema,
}).strict();
export type NativeDiagnostic = z.infer<typeof recordSchema>;

type PendingDiagnostic = { file: string; record: NativeDiagnostic };

/** Only actual abnormal native process exits are eligible. Keep normal closure,
 * startup, suspend and other errors on their original reporting path. */
function exitGroupKey(record: NativeDiagnostic): string | undefined {
  const { operation, context, severity } = record;
  if ((severity ?? 'error') !== 'error' || context.stage !== 'exit'
    || !context.app_session_id || !context.process || context.reason === 'clean-exit'
    || !['window-lifecycle', 'host-lifecycle', 'native'].includes(operation)) return undefined;
  return JSON.stringify([context.app_session_id, record.accountId, record.version, record.distribution, record.os]);
}

function groupedNativeExit(records: NativeDiagnostic[], startedAt: number): NativeDiagnostic {
  const first = records[0]!;
  // Keep the detailed host log when available and use an existing crash
  // operation so the current escalation and diagnostic routing still applies.
  const primary = records.find(record => record.operation === 'host-lifecycle')
    ?? records.find(record => record.operation === 'window-lifecycle') ?? first;
  return {
    ...first,
    identity: records.find(record => record.identity)?.identity,
    severity: 'error',
    operation: primary.operation,
    diagnostic: { ...primary.diagnostic, message: 'Multiple application processes exited unexpectedly', code: 'NATIVE_PROCESS_EXIT_GROUP' },
    context: {
      ...primary.context,
      process_exits: records.slice(0, 50).map(record => ({
        process: record.context.process!,
        reason: record.context.reason,
        message: diagnosticText(record.diagnostic.message, 200),
        exit_code: record.diagnostic.exit_code,
        signal: record.diagnostic.signal,
        offset_ms: Date.parse(record.timestamp) - startedAt,
        window_id: record.context.window_id,
        host_instance_id: record.context.host_instance_id,
        pid: record.context.pid,
        web_contents_id: record.context.web_contents_id,
      })),
    },
  };
}

function drainPendingDiagnostics(pending: PendingDiagnostic[], now: number, accept: (record: NativeDiagnostic) => boolean): void {
  const groups: { key?: string; startedAt: number; hostId?: string; identity?: string; entries: [PendingDiagnostic, ...PendingDiagnostic[]] }[] = [];
  for (const item of pending) {
    const { record } = item;
    const key = exitGroupKey(record);
    const at = Date.parse(record.timestamp);
    const hostId = record.context.host_instance_id;
    const identity = record.identity && JSON.stringify(record.identity);
    const group = key === undefined ? undefined : groups.find(candidate =>
      candidate.key === key && at - candidate.startedAt < NATIVE_PROCESS_EXIT_WINDOW_MS
      && (!hostId || !candidate.hostId || candidate.hostId === hostId)
      && (!identity || !candidate.identity || candidate.identity === identity));
    if (group) {
      group.entries.push(item);
      group.hostId ??= hostId;
      group.identity ??= identity;
    } else groups.push({ key, startedAt: at, hostId, identity, entries: [item] });
  }
  for (const group of groups) {
    // The main process may be killed before a timer could summarize an exit.
    // Keep original spool files until the host can see the complete window.
    if (group.key !== undefined && now - group.startedAt < NATIVE_PROCESS_EXIT_WINDOW_MS) continue;
    const [first, ...rest] = group.entries;
    const record = rest.length ? groupedNativeExit(group.entries.map(item => item.record), group.startedAt) : first.record;
    if (!accept(record)) continue;
    // The oldest original UUID anchors idempotency in the durable host queue.
    // Remove it last so an interrupted cleanup cannot pick a new incident UUID.
    for (const { file } of rest) fs.rmSync(file, { force: true });
    fs.rmSync(first.file, { force: true });
  }
}

export function createNativeDiagnostics(options: {
  available: boolean; version: string; directory?: string;
  distribution: NativeDiagnostic['distribution'];
  read?: () => AppConfigFile; now?: () => number;
}) {
  const directory = options.directory ?? path.join(appDataRoot(), 'native-diagnostics');
  const read = options.read ?? readAppConfigStrict;
  const now = options.now ?? Date.now;
  const files = () => fs.existsSync(directory) ? fs.readdirSync(directory).filter((name) => /^[0-9a-f-]{36}\.json$/.test(name)) : [];
  const clear = () => { for (const name of files()) fs.rmSync(path.join(directory, name), { force: true }); };
  return {
    clear() { try { clear(); } catch { /* Never block preference changes. */ } },
    record(error: unknown, operation: string, context: DiagnosticContext = {}, severity: 'error' | 'warning' | 'info' = 'error') {
      try {
        if (!options.available) return;
        const config = read();
        const state = usageState(config, now());
        if (!state.enabled) { clear(); return; }
        const pending = files();
        if (pending.length >= (severity === 'info' ? 25 : 50)) return;
        const identity = state.userId === accountUsageId(config) && state.installationId && state.anonymousId && state.firstSeenAt
          ? { installationId: state.installationId, anonymousId: state.anonymousId, firstSeenAt: state.firstSeenAt,
            ...(accountUsageId(config) ? { userId: accountUsageId(config) } : {}) } : undefined;
        const record = recordSchema.parse({ uuid: randomUUID(), timestamp: new Date(now()).toISOString(),
          version: options.version, distribution: options.distribution, os: process.platform, accountId: accountUsageId(config), identity,
          operation, severity, diagnostic: errorDiagnostic(error), context: boundedDiagnosticContext(context) });
        fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
        const file = path.join(directory, `${record.uuid}.json`);
        writeFileAtomic(file, JSON.stringify(record), { mode: 0o600 });
      } catch { /* A broken host must not make crash reporting fatal. */ }
    },
    drain(accept: (record: NativeDiagnostic) => boolean) {
      try {
        if (!options.available) return;
        const config = read();
        if (!usageState(config, now()).enabled) { clear(); return; }
        const pending: PendingDiagnostic[] = [];
        for (const name of files()) {
          const file = path.join(directory, name);
          let remove = false;
          try {
            if (fs.statSync(file).size > 200_000) { remove = true; continue; }
            const record = recordSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
            const serverTime = record.severity === 'warning' ? clockSkewWarningTime(record.operation, record.context) : undefined;
            const age = usageAge(record.timestamp, now(), serverTime);
            // Without a previously allocated identity, do not attribute an old
            // startup failure to an account that signed in afterward.
            remove = age > QUEUE_TTL || age < -60_000
              || (!record.identity && record.accountId !== accountUsageId(config));
            if (!remove) pending.push({ file, record });
          } catch { remove = true; }
          finally { if (remove) fs.rmSync(file, { force: true }); }
        }
        // UUID filenames have no chronology. Replay offline diagnostics in
        // occurrence order so aggregation uses their original time windows.
        pending.sort((a, b) => a.record.timestamp.localeCompare(b.record.timestamp) || a.record.uuid.localeCompare(b.record.uuid));
        drainPendingDiagnostics(pending, now(), accept);
      } catch { /* Retry after the host or filesystem recovers. */ }
    },
  };
}
