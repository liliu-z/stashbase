#!/usr/bin/env node
/**
 * PostHog crash spike escalation checker for packaged StashBase builds.
 *
 * Designed to pair with 6-hour per-error `masking` on PostHog's real-time
 * Feishu crash webhook: the real-time webhook delivers the first alert
 * immediately and stays quiet for 6 hours per error signature, while this
 * script detects multi-device crash spikes via HogQL and posts an escalation
 * alert to Feishu only when thresholds are crossed.
 *
 * Env:
 *   POSTHOG_PERSONAL_API_KEY      Personal API key with `query:read`
 *   POSTHOG_PROJECT_ID            PostHog project ID (e.g. 384555)
 *   POSTHOG_HOST                  Defaults to https://us.posthog.com
 *   POSTHOG_DASHBOARD_ID          Optional dashboard ID (default 2520647)
 *   FEISHU_PATROL_WEBHOOK_URL     Feishu custom bot webhook URL
 *   FEISHU_PATROL_WEBHOOK_SECRET  Optional Feishu signing secret
 *
 * Flags:
 *   --window-minutes=60           Lookback window in minutes (default 60)
 *   --cooldown-minutes=360        Per-signature re-alert cooldown in minutes (default 360)
 *   --min-installs=3              Min distinct installations for application_error spike (default 3)
 *   --min-burst-installs=2        Min installations for high-volume burst (default 2)
 *   --min-burst-occurrences=20    Min total occurrences for high-volume burst (default 20)
 *   --min-start-failed-installs=2 Min installations for server_start_failed spike (default 2)
 *   --state-file=<path>           Optional JSON file persisting recent escalation state
 *   --github-output=<path>        Optional file (e.g. $GITHUB_OUTPUT) to write state_changed/alert_count
 *   --dry-run                     Print decision and message without posting to Feishu or writing state
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { sendFeishuNotification } from './notify-upstream-audit-feishu.mjs';

export const CRASH_OPERATIONS = Object.freeze([
  'uncaught',
  'unhandled-rejection',
  'render',
  'startup',
  'host-lifecycle',
  'window-lifecycle',
]);

export const DEFAULT_OPTIONS = Object.freeze({
  windowMinutes: 60,
  cooldownMinutes: 360,
  minInstalls: 3,
  minBurstInstalls: 2,
  minBurstOccurrences: 20,
  minStartFailedInstalls: 2,
  stateFile: '',
  githubOutput: '',
  dryRun: false,
});

function clampInt(raw, fallback, min, max) {
  const value = Number(raw);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

export function parseArgs(argv) {
  const opts = { ...DEFAULT_OPTIONS };
  for (const arg of argv) {
    if (arg === '--dry-run') opts.dryRun = true;
    else if (arg.startsWith('--window-minutes=')) opts.windowMinutes = clampInt(arg.split('=')[1], opts.windowMinutes, 5, 1440);
    else if (arg.startsWith('--cooldown-minutes=')) opts.cooldownMinutes = clampInt(arg.split('=')[1], opts.cooldownMinutes, 1, 2880);
    else if (arg.startsWith('--min-installs=')) opts.minInstalls = clampInt(arg.split('=')[1], opts.minInstalls, 1, 10_000);
    else if (arg.startsWith('--min-burst-installs=')) opts.minBurstInstalls = clampInt(arg.split('=')[1], opts.minBurstInstalls, 1, 10_000);
    else if (arg.startsWith('--min-burst-occurrences=')) opts.minBurstOccurrences = clampInt(arg.split('=')[1], opts.minBurstOccurrences, 1, 1_000_000);
    else if (arg.startsWith('--min-start-failed-installs=')) opts.minStartFailedInstalls = clampInt(arg.split('=')[1], opts.minStartFailedInstalls, 1, 10_000);
    else if (arg.startsWith('--state-file=')) opts.stateFile = arg.slice('--state-file='.length).trim();
    else if (arg.startsWith('--github-output=')) opts.githubOutput = arg.slice('--github-output='.length).trim();
  }
  return opts;
}

export function buildSpikeQuery({
  windowMinutes = DEFAULT_OPTIONS.windowMinutes,
  operations = CRASH_OPERATIONS,
} = {}) {
  const safeWindow = clampInt(windowMinutes, DEFAULT_OPTIONS.windowMinutes, 5, 1440);
  const opList = operations
    .map((op) => `'${String(op).replace(/'/g, "''")}'`)
    .join(', ');

  return `
    SELECT
      event,
      coalesce(properties.source, if(event = 'server_start_failed', 'native', '')) AS source,
      coalesce(properties.operation, if(event = 'server_start_failed', 'startup', '')) AS operation,
      coalesce(properties.app_version, '') AS app_version,
      coalesce(properties.diagnostic.code, '') AS code,
      left(coalesce(properties.diagnostic.message, ''), 80) AS msg,
      uniqExact(properties.installation_id) AS installs,
      sum(coalesce(toInt(properties.occurrences), 1)) AS total,
      arrayStringConcat(arraySlice(arrayFilter(x -> x != '', groupUniqArray(coalesce(properties.os, ''))), 1, 3), ',') AS oses,
      argMax(toString(uuid), timestamp) AS latest_uuid,
      toString(toTimeZone(max(timestamp), 'UTC')) AS latest_ts
    FROM events
    WHERE properties.app_distribution = 'packaged'
      AND timestamp >= now() - INTERVAL ${safeWindow} MINUTE
      AND (
        event = 'server_start_failed'
        OR (
          event = 'application_error'
          AND coalesce(properties.operation, '') IN (${opList})
        )
      )
    GROUP BY event, source, operation, app_version, code, msg
    HAVING installs >= 1
    ORDER BY installs DESC, total DESC
    LIMIT 100
  `.trim();
}

export function normalizePostHogTimestamp(raw) {
  const value = String(raw ?? '').trim();
  if (!value) return '';
  if (/^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return value.endsWith('Z') || /[+-]\d{2}:\d{2}$/.test(value) ? value : `${value}Z`;
  }
  const match = value.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2})(?:\.(\d+))?$/);
  if (!match) return value;
  const [, date, time, frac = ''] = match;
  const ms = frac ? `.${frac.slice(0, 3).padEnd(3, '0')}` : '';
  return `${date}T${time}${ms}Z`;
}

export function parseSpikeRows(rawRows) {
  return (Array.isArray(rawRows) ? rawRows : []).map((row) => ({
    event: String(row[0] ?? ''),
    source: String(row[1] ?? ''),
    operation: String(row[2] ?? ''),
    appVersion: String(row[3] ?? ''),
    code: String(row[4] ?? ''),
    message: String(row[5] ?? ''),
    installs: Number(row[6] ?? 0) || 0,
    total: Number(row[7] ?? 0) || 0,
    oses: String(row[8] ?? ''),
    latestUuid: String(row[9] ?? ''),
    latestTimestamp: normalizePostHogTimestamp(row[10] ?? ''),
  }));
}

export function rowFingerprint(row) {
  return [
    row.event,
    row.source,
    row.operation,
    row.appVersion,
    row.code,
    row.message,
  ].join('|');
}

export function qualifiesAsSpike(row, opts = DEFAULT_OPTIONS) {
  if (row.event === 'server_start_failed') {
    return row.installs >= (opts.minStartFailedInstalls ?? DEFAULT_OPTIONS.minStartFailedInstalls);
  }
  const minInstalls = opts.minInstalls ?? DEFAULT_OPTIONS.minInstalls;
  const minBurstInstalls = opts.minBurstInstalls ?? DEFAULT_OPTIONS.minBurstInstalls;
  const minBurstOccurrences = opts.minBurstOccurrences ?? DEFAULT_OPTIONS.minBurstOccurrences;
  return row.installs >= minInstalls || (row.installs >= minBurstInstalls && row.total >= minBurstOccurrences);
}

export function readState(stateFile) {
  const empty = { version: 1, fingerprints: {} };
  if (!stateFile || !fs.existsSync(stateFile)) return empty;
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || typeof parsed.fingerprints !== 'object' || parsed.fingerprints === null) {
      return empty;
    }
    return { version: 1, fingerprints: { ...parsed.fingerprints } };
  } catch {
    return empty;
  }
}

export function writeState(stateFile, state) {
  if (!stateFile) return;
  fs.mkdirSync(path.dirname(path.resolve(stateFile)), { recursive: true });
  fs.writeFileSync(stateFile, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

export function evaluateSpikes(rows, state, {
  nowMs = Date.now(),
  cooldownMinutes = DEFAULT_OPTIONS.cooldownMinutes,
  minInstalls = DEFAULT_OPTIONS.minInstalls,
  minBurstInstalls = DEFAULT_OPTIONS.minBurstInstalls,
  minBurstOccurrences = DEFAULT_OPTIONS.minBurstOccurrences,
  minStartFailedInstalls = DEFAULT_OPTIONS.minStartFailedInstalls,
} = {}) {
  const cooldownMs = cooldownMinutes * 60_000;
  const retentionMs = Math.max(cooldownMs * 4, 24 * 60 * 60_000);
  const nextFingerprints = {};

  for (const [key, entry] of Object.entries(state?.fingerprints ?? {})) {
    const ts = Date.parse(entry?.lastAlertedAt ?? '');
    if (Number.isFinite(ts) && nowMs - ts < retentionMs) {
      nextFingerprints[key] = entry;
    }
  }

  const alerts = [];
  const suppressed = [];

  for (const row of rows) {
    if (!qualifiesAsSpike(row, {
      minInstalls,
      minBurstInstalls,
      minBurstOccurrences,
      minStartFailedInstalls,
    })) {
      continue;
    }

    const fingerprint = rowFingerprint(row);
    const prev = nextFingerprints[fingerprint];
    const prevTs = prev ? Date.parse(prev.lastAlertedAt) : Number.NaN;
    const insideCooldown = Number.isFinite(prevTs) && nowMs - prevTs < cooldownMs;

    if (!insideCooldown) {
      const reason = prev ? 'persisting_spike' : 'new_spike';
      alerts.push({ ...row, fingerprint, reason, previousInstalls: prev?.lastInstalls ?? null });
      nextFingerprints[fingerprint] = {
        lastAlertedAt: new Date(nowMs).toISOString(),
        lastInstalls: row.installs,
        lastTotal: row.total,
      };
      continue;
    }

    const prevInstalls = Number(prev?.lastInstalls ?? 0) || 0;
    const blastExpanded = row.installs >= Math.max(prevInstalls * 2, prevInstalls + 3);
    if (blastExpanded) {
      alerts.push({
        ...row,
        fingerprint,
        reason: 'blast_radius_expanded',
        previousInstalls: prevInstalls,
      });
      nextFingerprints[fingerprint] = {
        lastAlertedAt: new Date(nowMs).toISOString(),
        lastInstalls: row.installs,
        lastTotal: row.total,
      };
    } else {
      suppressed.push({ ...row, fingerprint, previousInstalls: prevInstalls });
    }
  }

  const nextState = { version: 1, fingerprints: nextFingerprints };
  const stateChanged = JSON.stringify(state?.fingerprints ?? {}) !== JSON.stringify(nextFingerprints);

  return { alerts, suppressed, nextState, stateChanged };
}

export function formatSpikeMessage(alerts, {
  host = 'https://us.posthog.com',
  projectId = '384555',
  dashboardId = '2520647',
  windowMinutes = DEFAULT_OPTIONS.windowMinutes,
  now = new Date(),
} = {}) {
  const cleanHost = host.replace(/\/$/, '');
  const dateLabel = now.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false });
  const lines = [
    `[StashBase 崩溃爆发升级] 过去 ${windowMinutes} 分钟检测到 ${alerts.length} 类高影响异常（${dateLabel}）`,
    '',
  ];

  for (const item of alerts.slice(0, 8)) {
    const badge = item.reason === 'blast_radius_expanded'
      ? `📈 影响面扩大（${item.previousInstalls}人 → ${item.installs}人）`
      : item.event === 'server_start_failed'
        ? '🚨 启动失败爆发'
        : '🔥 爆发升级';
    const tag = [item.source, item.operation, item.code].filter(Boolean).join('/');
    const verLabel = item.appVersion ? `v${item.appVersion}` : 'unknown';
    const osLabel = item.oses || 'unknown';
    lines.push(`• ${badge} [${item.installs}人/${item.total}次] ${tag} · ${verLabel} (${osLabel})`);
    lines.push(`  信息: ${item.message || '(no message)'}`);
    if (item.latestUuid && item.latestTimestamp) {
      lines.push(`  查看: ${cleanHost}/project/${projectId}/events/${item.latestUuid}/${encodeURIComponent(item.latestTimestamp)}`);
    }
  }

  if (alerts.length > 8) {
    lines.push(`• … 另有 ${alerts.length - 8} 类爆发异常，请查看看板`);
  }

  lines.push('', `🔗 看板详情: ${cleanHost}/project/${projectId}/dashboard/${dashboardId}`);
  return lines.join('\n');
}

async function hogql(query, { host, projectId, apiKey, fetchImpl = fetch }) {
  const res = await fetchImpl(`${host}/api/projects/${projectId}/query/`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ query: { kind: 'HogQLQuery', query } }),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(`PostHog query failed (${res.status}): ${JSON.stringify(data)}`);
  }
  return data?.results ?? [];
}

function writeGithubOutput(outputPath, values) {
  if (!outputPath) return;
  const lines = Object.entries(values).map(([k, v]) => `${k}=${v}`);
  fs.appendFileSync(outputPath, `${lines.join('\n')}\n`, 'utf8');
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const host = (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/$/, '');
  const apiKey = (process.env.POSTHOG_PERSONAL_API_KEY || '').trim();
  const projectId = (process.env.POSTHOG_PROJECT_ID || '').trim();
  const dashboardId = (process.env.POSTHOG_DASHBOARD_ID || '2520647').trim();
  const webhook = (process.env.FEISHU_PATROL_WEBHOOK_URL || '').trim();
  const secret = (process.env.FEISHU_PATROL_WEBHOOK_SECRET || '').trim();

  if (!apiKey || !projectId) {
    console.error('Missing POSTHOG_PERSONAL_API_KEY or POSTHOG_PROJECT_ID');
    process.exit(1);
  }
  if (!opts.dryRun && !webhook) {
    console.error('Missing FEISHU_PATROL_WEBHOOK_URL (or pass --dry-run)');
    process.exit(1);
  }

  const query = buildSpikeQuery({ windowMinutes: opts.windowMinutes });
  const rawRows = await hogql(query, { host, projectId, apiKey });
  const rows = parseSpikeRows(rawRows);
  const prevState = readState(opts.stateFile);
  const { alerts, suppressed, nextState, stateChanged } = evaluateSpikes(rows, prevState, opts);

  console.log(
    `[crash-spike] window=${opts.windowMinutes}m candidates=${rows.length} alerts=${alerts.length} suppressed=${suppressed.length}`,
  );

  if (alerts.length === 0) {
    if (!opts.dryRun && stateChanged && opts.stateFile) {
      writeState(opts.stateFile, nextState);
    }
    writeGithubOutput(opts.githubOutput, {
      alert_count: 0,
      state_changed: !opts.dryRun && stateChanged ? 'true' : 'false',
    });
    return;
  }

  const text = formatSpikeMessage(alerts, {
    host,
    projectId,
    dashboardId,
    windowMinutes: opts.windowMinutes,
  });

  if (opts.dryRun) {
    console.log('\n--- Dry-run Preview ---\n' + text);
    writeGithubOutput(opts.githubOutput, {
      alert_count: alerts.length,
      state_changed: 'false',
    });
    return;
  }

  const responseBody = await sendFeishuNotification(webhook, text, { secret });
  if (opts.stateFile) {
    writeState(opts.stateFile, nextState);
  }
  writeGithubOutput(opts.githubOutput, {
    alert_count: alerts.length,
    state_changed: 'true',
  });
  console.log(`[crash-spike] Sent escalation alert to Feishu: ${responseBody}`);
  console.log('\n--- Sent Message ---\n' + text);
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error('[crash-spike] Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
