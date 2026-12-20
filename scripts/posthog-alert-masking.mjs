#!/usr/bin/env node
/**
 * Inspect or configure PostHog Realtime Destination `masking` (deduplication /
 * cooldown by custom Hog template hash) for StashBase crash alerts.
 *
 * PostHog's web UI only offers preset Trigger options (all / per-person), while
 * the Hog Functions API supports arbitrary Hog template hashes such as
 * grouping by (source, operation, app_version, diagnostic.code, message prefix).
 *
 * Env:
 *   POSTHOG_PERSONAL_API_KEY   Personal API key with `hog_function:read`
 *                              (and `hog_function:write` when passing `--apply`)
 *   POSTHOG_PROJECT_ID         PostHog project ID (default 384555)
 *   POSTHOG_HOST               Defaults to https://us.posthog.com
 *
 * Flags:
 *   --list                     List all destination hog functions and their masking
 *   --id=<uuid>                Target a specific hog function ID
 *   --match=<text>             Match destination name substring (fails if != 1 match)
 *   --ttl=21600                Cooldown window in seconds (60..86400, default 21600 = 6h)
 *   --threshold=<N|null>       Optional event-count threshold (default null = alert on 1st only)
 *   --include-os               Include event.properties.os in the dedup hash
 *   --ignore-version           Omit event.properties.app_version from the dedup hash
 *   --hash=<hog-template>      Override the Hog template hash expression explicitly
 *   --clear                    Clear masking (set masking: null)
 *   --apply                    Persist the PATCH to PostHog (default is preview only)
 */

import { pathToFileURL } from 'node:url';

export const MIN_TTL_SECONDS = 60;
export const MAX_TTL_SECONDS = 86_400;
export const DEFAULT_TTL_SECONDS = 21_600;

export function buildMaskingHash({ includeOs = false, includeVersion = true } = {}) {
  const parts = [
    '{event.event}',
    "{coalesce(event.properties.source, '')}",
    "{coalesce(event.properties.operation, '')}",
  ];
  if (includeVersion) parts.push("{coalesce(event.properties.app_version, '')}");
  if (includeOs) parts.push("{coalesce(event.properties.os, '')}");
  parts.push(
    "{coalesce(event.properties.diagnostic.code, '')}",
    "{substring(coalesce(event.properties.diagnostic.message, ''), 1, 80)}",
  );
  return parts.join('|');
}

export function buildMaskingConfig({
  ttl = DEFAULT_TTL_SECONDS,
  threshold = null,
  includeOs = false,
  includeVersion = true,
  hash = '',
  clear = false,
} = {}) {
  if (clear) return null;
  if (!Number.isInteger(ttl) || ttl < MIN_TTL_SECONDS || ttl > MAX_TTL_SECONDS) {
    throw new Error(`Invalid --ttl=${ttl}: must be an integer between ${MIN_TTL_SECONDS} and ${MAX_TTL_SECONDS} seconds`);
  }
  if (threshold !== null && (!Number.isInteger(threshold) || threshold < 1)) {
    throw new Error(`Invalid --threshold=${threshold}: must be a positive integer or null`);
  }
  return {
    ttl,
    threshold,
    hash: hash || buildMaskingHash({ includeOs, includeVersion }),
  };
}

export function parseArgs(argv) {
  const opts = {
    list: false,
    id: '',
    match: '',
    ttl: DEFAULT_TTL_SECONDS,
    threshold: null,
    includeOs: false,
    includeVersion: true,
    hash: '',
    clear: false,
    apply: false,
  };

  for (const arg of argv) {
    if (arg === '--list') opts.list = true;
    else if (arg === '--include-os') opts.includeOs = true;
    else if (arg === '--ignore-version') opts.includeVersion = false;
    else if (arg === '--clear') opts.clear = true;
    else if (arg === '--apply') opts.apply = true;
    else if (arg.startsWith('--hash=')) opts.hash = arg.slice('--hash='.length).trim();
    else if (arg.startsWith('--id=')) opts.id = arg.slice('--id='.length).trim();
    else if (arg.startsWith('--match=')) opts.match = arg.slice('--match='.length).trim();
    else if (arg.startsWith('--ttl=')) {
      const parsed = Number(arg.slice('--ttl='.length));
      if (!Number.isInteger(parsed)) {
        throw new Error(`Invalid --ttl value: ${arg}`);
      }
      opts.ttl = parsed;
    } else if (arg.startsWith('--threshold=')) {
      const raw = arg.slice('--threshold='.length).trim();
      if (!raw || raw === 'null') {
        opts.threshold = null;
      } else {
        const parsed = Number(raw);
        if (!Number.isInteger(parsed)) {
          throw new Error(`Invalid --threshold value: ${arg}`);
        }
        opts.threshold = parsed;
      }
    }
  }
  return opts;
}

export function selectTargetDestination(functions, { id = '', match = '' } = {}) {
  const destinations = (Array.isArray(functions) ? functions : []).filter(
    (fn) => fn && (!fn.type || fn.type === 'destination'),
  );
  if (id) {
    const found = destinations.find((fn) => fn.id === id);
    if (!found) throw new Error(`Destination not found for --id=${id}`);
    return found;
  }
  if (!match) {
    throw new Error('Specify --list, --id=<uuid>, or --match=<name-substring>');
  }
  const needle = match.toLowerCase();
  const matches = destinations.filter((fn) => String(fn.name ?? '').toLowerCase().includes(needle));
  if (matches.length === 0) {
    throw new Error(`No destination name matched --match=${JSON.stringify(match)}`);
  }
  if (matches.length > 1) {
    const summary = matches.map((fn) => `${fn.id} (${fn.name})`).join(', ');
    throw new Error(`Multiple destinations matched --match=${JSON.stringify(match)}: ${summary}. Pass --id=<uuid> instead.`);
  }
  return matches[0];
}

export function formatPostHogApiError(status, payload) {
  const missingScopes = payload?.extra?.missing_scopes;
  if (status === 403 && Array.isArray(missingScopes) && missingScopes.length > 0) {
    return `PostHog API rejected request (403): API key is missing required scope(s): ${missingScopes.join(', ')}. Create or update a PostHog Personal API Key with hog_function:read and hog_function:write.`;
  }
  return `PostHog API request failed (${status}): ${JSON.stringify(payload)}`;
}

async function posthogRequest(pathname, { method = 'GET', body, host, projectId, apiKey, fetchImpl = fetch }) {
  const res = await fetchImpl(`${host}/api/projects/${projectId}${pathname}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(formatPostHogApiError(res.status, payload));
  }
  return payload;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const host = (process.env.POSTHOG_HOST || 'https://us.posthog.com').replace(/\/$/, '');
  const apiKey = (process.env.POSTHOG_PERSONAL_API_KEY || '').trim();
  const projectId = (process.env.POSTHOG_PROJECT_ID || '384555').trim();

  if (!apiKey) {
    console.error('Missing POSTHOG_PERSONAL_API_KEY');
    process.exit(1);
  }

  const listResponse = await posthogRequest('/hog_functions/?limit=100', { host, projectId, apiKey });
  const functions = (listResponse?.results ?? []).filter((fn) => fn.type === 'destination');

  if (opts.list || (!opts.id && !opts.match)) {
    const detailed = await Promise.all(
      functions.map((fn) => posthogRequest(`/hog_functions/${fn.id}/`, { host, projectId, apiKey })),
    );
    for (const fn of detailed) {
      console.log(JSON.stringify({
        id: fn.id,
        name: fn.name,
        enabled: fn.enabled,
        masking: fn.masking ?? null,
      }, null, 2));
    }
    if (!opts.list) {
      console.log('\nPass --id=<uuid> or --match=<substring> (plus --apply to persist).');
    }
    return;
  }

  const matched = selectTargetDestination(functions, { id: opts.id, match: opts.match });
  const target = await posthogRequest(`/hog_functions/${matched.id}/`, { host, projectId, apiKey });
  const desiredMasking = buildMaskingConfig({
    ttl: opts.ttl,
    threshold: opts.threshold,
    includeOs: opts.includeOs,
    includeVersion: opts.includeVersion,
    hash: opts.hash,
    clear: opts.clear,
  });

  console.log('Target destination:', JSON.stringify({
    id: target.id,
    name: target.name,
    enabled: target.enabled,
    currentMasking: target.masking ?? null,
    nextMasking: desiredMasking,
  }, null, 2));

  if (!opts.apply) {
    console.log('\nDry-run only. Re-run with --apply to update PostHog.');
    return;
  }

  const updated = await posthogRequest(`/hog_functions/${target.id}/`, {
    method: 'PATCH',
    body: { masking: desiredMasking },
    host,
    projectId,
    apiKey,
  });

  console.log('\nUpdated destination masking:', JSON.stringify({
    id: updated.id,
    name: updated.name,
    masking: updated.masking ?? null,
  }, null, 2));
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((err) => {
    console.error('[posthog-alert-masking] Error:', err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
