import type { ExternalNavigationResponse } from '@/protocols/electron/external-navigation';

export interface ExternalNavigationBridge {
  open(url: string): Promise<ExternalNavigationResponse>;
}

type ExternalNavigationOutcome =
  | 'ok'
  | 'timeout'
  | 'unauthorized'
  | 'invalid_request'
  | 'unavailable'
  | 'failed';

export interface ExternalNavigationResult {
  readonly ok: boolean;
  readonly outcome: ExternalNavigationOutcome;
  readonly elapsedMs: number;
}

export interface ExternalNavigation {
  open(url: string): Promise<boolean>;
  openDetailed(url: string): Promise<ExternalNavigationResult>;
}

function failureOutcome(
  kind: Exclude<ExternalNavigationResponse, { ok: true }>['failure']['kind'],
): ExternalNavigationOutcome {
  return kind === 'invalid-request' ? 'invalid_request' : kind;
}

export function createExternalNavigation(bridge: ExternalNavigationBridge): ExternalNavigation {
  const openDetailed = async (url: string): Promise<ExternalNavigationResult> => {
    const startedAt = Date.now();
    try {
      const response = await bridge.open(url);
      const elapsedMs = Math.max(0, Date.now() - startedAt);
      if (response.ok) return { ok: true, outcome: 'ok', elapsedMs };
      return { ok: false, outcome: failureOutcome(response.failure.kind), elapsedMs };
    } catch {
      return { ok: false, outcome: 'failed', elapsedMs: Math.max(0, Date.now() - startedAt) };
    }
  };
  return {
    async open(url) {
      return (await openDetailed(url)).ok;
    },
    openDetailed,
  };
}
