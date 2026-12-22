import fs from 'node:fs';
import path from 'node:path';
import { readAppConfigStrict, writeAppConfigStrict, type AppConfigFile } from './app-config.ts';
import { hostedAuthRequest } from './hosted-auth-transport.ts';
import { initialUsageIdentity, telemetryAvailable, usageIdentity, usageState, type UsageIdentity } from './telemetry-state.ts';

export const isDownloadId = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

type Proof = { download_id: string; installation_id: string };
interface Options {
  available: boolean;
  read(): AppConfigFile;
  write(config: AppConfigFile): void;
  installerTicket(): string | undefined;
  initialIdentity(): UsageIdentity | undefined;
  request(proof: Proof, signal: AbortSignal): Promise<Response>;
}

/** The host owns the first-touch ticket and shares the existing installation ID.
 * All analytics admission and storage failures are optional to authentication. */
export function createInstallationAttribution(options: Options) {
  let flight: Promise<void> | undefined;
  let controller: AbortController | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  let retryDelay = 15_000;
  let collectionStopped = false;

  function browserIdentity(): string | undefined {
    if (!options.available || collectionStopped) return undefined;
    try {
      const config = options.read();
      const now = Date.now();
      const state = usageState(config, now);
      if (!state.enabled) return undefined;
      if (state.installationId) return state.installationId;
      if (config.telemetry === undefined) Object.assign(state, options.initialIdentity());
      const identity = usageIdentity(state, now);
      config.telemetry = state;
      options.write(config);
      return identity.installationId;
    } catch { return undefined; }
  }

  function scheduleRetry() {
    if (retry || collectionStopped) return;
    retry = setTimeout(() => { retry = undefined; void claim(); }, retryDelay);
    retry.unref();
    retryDelay = Math.min(retryDelay * 4, 300_000);
  }

  function proof(downloadId?: string): Proof | undefined {
    if (!options.available || collectionStopped) return undefined;
    try {
      const config = options.read();
      const now = Date.now();
      const state = usageState(config, now);
      if (!state.enabled) return undefined;
      const current = state.installationAttribution;
      const candidate = !current ? (options.installerTicket() ?? downloadId)
        : current.status === 'rejected' || current.status === 'ignored' ? downloadId : undefined;
      if (isDownloadId(candidate)) {
        if (config.telemetry === undefined) Object.assign(state, options.initialIdentity());
        usageIdentity(state, now);
        state.installationAttribution = { downloadId: candidate, status: 'pending' };
        config.telemetry = state;
        options.write(config);
      }
      const ticket = state.installationAttribution;
      if (ticket && (ticket.status === 'pending' || ticket.status === 'claimed') && state.installationId) {
        return { download_id: ticket.downloadId, installation_id: state.installationId };
      }
    } catch { /* Attribution cannot prevent account access. */ }
    return undefined;
  }

  function claim(): Promise<void> {
    if (flight) return flight;
    clearTimeout(retry);
    retry = undefined;
    const pending = proof();
    if (!pending) return Promise.resolve();
    try {
      if (options.read().telemetry?.installationAttribution?.status !== 'pending') return Promise.resolve();
    } catch { return Promise.resolve(); }
    const abort = new AbortController();
    controller = abort;
    flight = (async () => {
      try {
        const response = await options.request(pending, AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]));
        if (abort.signal.aborted) return;
        if (!response.ok) { scheduleRetry(); return; }
        const result = await response.json() as { claimed?: unknown };
        if (abort.signal.aborted) return;
        if (typeof result.claimed !== 'boolean') { scheduleRetry(); return; }
        const config = options.read();
        const state = usageState(config, Date.now());
        if (!state.enabled || state.installationId !== pending.installation_id
          || state.installationAttribution?.status !== 'pending'
          || state.installationAttribution.downloadId !== pending.download_id) return;
        state.installationAttribution = { downloadId: pending.download_id, status: result.claimed ? 'claimed' : 'rejected' };
        config.telemetry = state;
        options.write(config);
        retryDelay = 15_000;
      } catch { if (!abort.signal.aborted) scheduleRetry(); }
    })().finally(() => { flight = undefined; controller = undefined; });
    return flight;
  }

  return { proof: () => proof(), browserIdentity, accept: (id: string) => { if (isDownloadId(id)) proof(id); }, claim,
    resume: () => { collectionStopped = false; },
    cancel: () => { collectionStopped = true; clearTimeout(retry); retry = undefined; controller?.abort(); } };
}

export function readInstallerDownloadId(resourcesDirectory: string): string | undefined {
  try {
    const file = path.join(resourcesDirectory, 'stashbase-download-id');
    if (fs.statSync(file).size !== 32) return;
    const value = fs.readFileSync(file, 'utf8');
    return isDownloadId(value) ? value : undefined;
  } catch { return undefined; }
}

function installerTicket(): string | undefined {
  if (process.platform !== 'win32' || process.env.STASHBASE_PACKAGED !== '1' || !process.env.STASHBASE_RESOURCES_PATH) return;
  return readInstallerDownloadId(process.env.STASHBASE_RESOURCES_PATH);
}

export const installationAttribution = createInstallationAttribution({
  available: telemetryAvailable(), read: readAppConfigStrict, write: writeAppConfigStrict,
  installerTicket, initialIdentity: initialUsageIdentity,
  request: (body, signal) => hostedAuthRequest('/attribution/claim', { body, signal }),
});
