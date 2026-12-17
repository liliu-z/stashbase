/**
 * The hosted StashBase Agent's model profiles, as the StashBase API approves them.
 *
 * The catalog supplies names and limits for the native runtime, including
 * a version for comparing prewarmed configurations. The gateway selects the
 * actual upstream model for each new turn.
 */
import { z } from 'zod';
import type { AgentModel } from '../shared/agent-protocol.ts';
import { hostedAccessToken, stashbaseClientVersion, STASHBASE_API_URL } from './hosted-account.ts';

/** The native profile name a runtime uses without a readable catalog. Older
 * chats also recorded it. */
export const DEFAULT_HOSTED_AGENT_PROFILE = 'stashbase-agent-default';

const hostedAgentProfileSchema = z.object({
  id: z.string().trim().min(1).max(100),
  version: z.number().int().positive(),
  displayName: z.string().trim().min(1).max(200),
  contextTokenLimit: z.number().int().positive(),
  outputTokenLimit: z.number().int().positive(),
  isDefault: z.boolean().optional().default(false),
}).passthrough();

export interface HostedAgentProfile {
  id: string;
  version: number;
  displayName: string;
  contextTokenLimit: number;
  outputTokenLimit: number;
  isDefault: boolean;
}

export interface HostedAgentModelDependencies {
  accessToken(options?: { forceRefresh?: boolean }): Promise<string>;
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

const defaultDependencies: HostedAgentModelDependencies = {
  accessToken: hostedAccessToken,
  fetch: (input, init) => globalThis.fetch(input, init),
};

/** Entries this client cannot read are left out rather than failing the
 * whole list, so a later API field never hides the models it can run. */
export function parseHostedAgentProfiles(payload: unknown): HostedAgentProfile[] {
  const models = (payload as { models?: unknown } | null)?.models;
  if (!Array.isArray(models)) throw new Error('The agent model list has an unexpected shape.');
  const profiles: HostedAgentProfile[] = [];
  for (const entry of models) {
    const parsed = hostedAgentProfileSchema.safeParse(entry);
    if (!parsed.success || profiles.some((profile) => profile.id === parsed.data.id)) continue;
    const { id, version, displayName, contextTokenLimit, outputTokenLimit, isDefault } = parsed.data;
    profiles.push({ id, version, displayName, contextTokenLimit, outputTokenLimit, isDefault });
  }
  return profiles;
}

export async function fetchHostedAgentProfiles(
  dependencies: HostedAgentModelDependencies = defaultDependencies,
  forceRefresh = false,
): Promise<HostedAgentProfile[]> {
  const token = await dependencies.accessToken({ forceRefresh });
  const response = await dependencies.fetch(`${STASHBASE_API_URL}/v1/agent/models`, {
    signal: AbortSignal.timeout(10_000),
    headers: {
      authorization: `Bearer ${token}`,
      'x-stashbase-client-version': stashbaseClientVersion(),
    },
  });
  if (response.status === 401 && !forceRefresh) {
    await response.body?.cancel();
    return fetchHostedAgentProfiles(dependencies, true);
  }
  const payload = await response.json().catch(() => null) as { message?: unknown } | null;
  if (!response.ok) {
    throw new Error(typeof payload?.message === 'string' && payload.message
      ? payload.message
      : `The agent model list is unavailable (HTTP ${response.status}).`);
  }
  return parseHostedAgentProfiles(payload);
}

/** The profile a turn runs on when nothing was chosen: the one the service
 * flags, else the first it lists. */
export function defaultHostedAgentProfile(profiles: readonly HostedAgentProfile[]): HostedAgentProfile | undefined {
  return profiles.find((profile) => profile.isDefault) ?? profiles[0];
}

/** Providers state limits in both decimal (128,000) and binary (65,536)
 * units; each reads in the unit it was set in, as 128K and 64K. */
function tokenCount(value: number): string {
  const [kilo, mega] = value % 1_000 !== 0 && value % 1_024 === 0 ? [1_024, 1_048_576] : [1_000, 1_000_000];
  if (value >= mega) return `${Number((value / mega).toFixed(1))}M`;
  if (value >= kilo) return `${Math.round(value / kilo)}K`;
  return String(value);
}

/** The picker's view of a profile. Versions and limits stay on the host. */
export function hostedAgentCatalogModels(profiles: readonly HostedAgentProfile[]): AgentModel[] {
  return profiles.map((profile) => ({
    id: profile.id,
    label: profile.displayName,
    description: `${tokenCount(profile.contextTokenLimit)} context · ${tokenCount(profile.outputTokenLimit)} output`,
    ...(profile.isDefault ? { isDefault: true } : {}),
  }));
}
