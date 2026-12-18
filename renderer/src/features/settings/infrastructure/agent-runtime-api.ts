/**
 * The Agents panel's transport, and the one place the service's runtime
 * vocabulary becomes this feature's.
 *
 * The service names its list `clis`, keeps a bootstrap phase beside a nullable
 * failure, names its steps after the mechanism that runs them, and sends debug
 * controls with an `enabled` flag the renderer has no authority over. All four
 * translations happen here, so nothing above this file reads a wire shape.
 */

import { AgentRuntimeError, type AgentRuntimePort } from '@/features/settings/application/ports';
import type {
  AgentCatalog,
  AgentDebugControls,
  AgentPreparation,
  AgentPreparationFailure,
  AgentPreparationStage,
  AgentRuntime,
  AgentRuntimeStage,
  AgentAllowance,
} from '@/features/settings/domain/agent-catalog';
import type { BillingPlan, BillingStatus } from '@/features/settings/domain/billing';
import type { AgentSignInBrowserController } from '@/platform/agent-sign-in-browser';
import {
  hasPendingCatalogMetadata,
  parseRunningBootstrapWire,
  runningBootstrapSignIn,
  type RunningBootstrapPhaseWire,
} from '@/platform/http/agent-catalog-wire';
import {
  request,
  requestOptions,
  type TransportCall,
  type TransportRequest,
} from '@/platform/http/classify';
import type { HttpClient } from '@/platform/http/client';
import {
  fetchAgentCatalogWire,
  fetchAgentPreferencesWire,
  postAgentActionWire,
  putAgentPreferencesWire,
} from '@/platform/http/endpoints';
import {
  agentPreferencesSchema,
  globalAgentPreferenceUpdateSchema,
} from '@/protocols/http/agent-preferences';
import {
  agentRuntimeDebugPatchRequestSchema,
  agentRuntimeFailureSchema,
  agentsResponseSchema,
  hostedAgentAllowanceSchema,
  hostedBillingPlansSchema,
  hostedBillingRedirectSchema,
  hostedBillingStatusSchema,
  hostedBillingChangeRequestSchema,
  hostedBillingChangeResponseSchema,
  type AgentBootstrapFailureWire,
  type AgentBootstrapStatusWire,
  type AgentRuntimeDebugStateWire,
  type AgentsResponseWire,
  type AgentWire,
  type HostedAgentAllowanceWire,
  type HostedBillingPlanWire,
  type HostedBillingStatusWire,
} from '@/protocols/http/agent-runtime';
import { referralCheckoutInputSchema } from '@/protocols/http/referrals';

import { referralRequest } from './account-api';

/** The service names a step after the mechanism that runs it; the track names
 *  it after what the reader is waiting for. */
function toStage(step: AgentBootstrapFailureWire['stage']): AgentRuntimeStage {
  switch (step) {
    case 'installation':
      return 'install';
    case 'authentication':
      return 'authenticate';
    case 'mcp':
      return 'configure';
    case 'discovery':
      return 'discover';
  }
}

/** The stage a still-running bootstrap is standing on. */
function runningStage(phase: RunningBootstrapPhaseWire): AgentPreparationStage {
  switch (phase) {
    case 'installing':
      return 'install';
    case 'authenticating':
      return 'authenticate';
    case 'configuring':
      return 'configure';
  }
}

/** The daemon writes its own note about a step that stopped — it names the
 *  binary, the port, the login — so it is carried as the failure's `note` and
 *  reaches the panel only where nothing on the ladder says more. */
function toFailure(wire: AgentBootstrapFailureWire): AgentPreparationFailure {
  return {
    note: wire.message.trim() === '' ? null : wire.message,
    refusal: wire.code,
    stage: toStage(wire.stage),
    ...(wire.retryAction
      ? { retryAction: wire.retryAction === 'bootstrap' ? ('install' as const) : wire.retryAction }
      : {}),
  };
}

/** A withheld bootstrap and an `idle` one mean the same thing to the panel:
 *  nothing has run yet. A `failed` phase without a failure body cannot say
 *  which stage stopped, so it reports the stage nothing has passed. */
function toPreparation(wire: AgentBootstrapStatusWire | undefined): AgentPreparation {
  if (!wire) return { kind: 'idle' };
  if (wire.phase === 'failed') {
    return {
      kind: 'failed',
      failure: wire.failure
        ? toFailure(wire.failure)
        : { note: null, refusal: 'operation-failed', stage: 'discover' },
    };
  }
  const running = parseRunningBootstrapWire(wire);
  if (running) {
    return {
      kind: 'running',
      note: running.note,
      stage: runningStage(running.phase),
      ...runningBootstrapSignIn(running),
    };
  }
  return wire.phase === 'ready' ? { kind: 'ready' } : { kind: 'idle' };
}

function toRuntime(wire: AgentWire): AgentRuntime {
  return {
    id: wire.id,
    installed: wire.installed,
    label: wire.label,
    ownership: wire.source ?? null,
    preparation: toPreparation(wire.bootstrap),
    updatable: wire.updatable ?? false,
    availableVersion: wire.availableVersion ?? null,
    upgrade: wire.upgrade ?? null,
    version: wire.version ?? null,
  };
}

/** Debugging is the service's call, not the renderer's: controls it sends with
 *  `enabled` false are an absence here rather than a disabled block. */
function toDebugControls(wire: AgentRuntimeDebugStateWire | undefined): AgentDebugControls | null {
  if (!wire?.enabled) return null;
  return {
    nextSetupResult: wire.nextFailure,
    nextTurnResult: wire.nextTurnFailure,
  };
}

/** The one place the service's `clis` field becomes this feature's `runtimes`. */
function toAgentCatalog(wire: AgentsResponseWire): AgentCatalog {
  return {
    debug: toDebugControls(wire.debug),
    runtimes: wire.clis.map(toRuntime),
    ...(hasPendingCatalogMetadata(wire) ? { metadataPending: true } : {}),
  };
}

/** The panel shows a window and a balance; the profile name and window start
 *  the service also sends have no reader. */
function toAllowance(wire: HostedAgentAllowanceWire): AgentAllowance {
  return {
    cacheReadTokens: wire.cacheReadTokens,
    inputTokens: wire.inputTokens,
    outputTokens: wire.outputTokens,
    remainingPercent: wire.remainingPercent,
    ...(wire.creditBreakdown ? { creditBreakdown: wire.creditBreakdown } : {}),
    ...(wire.reservedPercent !== undefined ? { reservedPercent: wire.reservedPercent } : {}),
    windowEndsAt: wire.windowEndsAt,
  };
}

/** Keep published monthly credits alongside the purchase price. */
function toBillingPlan(wire: HostedBillingPlanWire): BillingPlan {
  return {
    amount: wire.amount,
    available: wire.available,
    currency: wire.currency,
    interval: wire.interval,
    name: wire.name,
    priceId: wire.priceId,
    planKey: wire.planKey,
    monthlyGrantPicodollars: wire.monthlyGrantPicodollars ?? null,
  };
}

function toBillingStatus(wire: HostedBillingStatusWire): BillingStatus {
  return {
    cancelAtPeriodEnd: wire.cancelAtPeriodEnd,
    canManage: wire.canManage,
    paidThrough: wire.paidThrough,
    planName: wire.plan?.name ?? null,
    planKey: wire.plan?.planKey ?? null,
    scheduledChange: wire.scheduledChange ?? null,
    changePending: wire.changePending ?? false,
    changeError: wire.changeError ?? null,
    status: wire.subscriptionStatus ?? wire.status,
  };
}

function runtime(
  path: string,
  signal: AbortSignal,
  extra?: { body?: unknown; method?: TransportCall['method'] },
): TransportRequest {
  return requestOptions({
    ...extra,
    error: AgentRuntimeError,
    failureSchema: agentRuntimeFailureSchema,
    path,
    signal,
  });
}

async function catalog(
  client: HttpClient,
  path: string,
  signal: AbortSignal,
  extra?: { body?: unknown; method?: TransportRequest['method'] },
): Promise<AgentCatalog> {
  return toAgentCatalog(
    await request(client, {
      ...runtime(path, signal, extra),
      schema: agentsResponseSchema,
    }),
  );
}

function accountPath(path: string, generation?: string): string {
  return generation ? `${path}?${new URLSearchParams({ generation })}` : path;
}

const RUNTIME_OPTIONS = {
  error: AgentRuntimeError,
  failureSchema: agentRuntimeFailureSchema,
} as const;

export function createAgentRuntimeAdapter(
  client: HttpClient,
  signInBrowser?: Pick<
    AgentSignInBrowserController,
    'loginBody' | 'observeLoginResponse' | 'cancelRuntime'
  >,
): AgentRuntimePort {
  return {
    async listAgents(signal) {
      return toAgentCatalog(await fetchAgentCatalogWire(client, RUNTIME_OPTIONS, signal, 'setup'));
    },
    async prepareAgent(id, action, signal, options) {
      const body =
        action === 'login' && signInBrowser ? signInBrowser.loginBody(id, options) : options;
      const wire = await postAgentActionWire(client, RUNTIME_OPTIONS, id, action, signal, body);
      if (action === 'login') signInBrowser?.observeLoginResponse(id, wire.clis);
      else if (action === 'stop') signInBrowser?.cancelRuntime(id);
      return toAgentCatalog(wire);
    },
    updateDebug(patch, signal) {
      return catalog(client, '/api/terminal/debug', signal, {
        body: agentRuntimeDebugPatchRequestSchema.parse({
          ...(patch.nextSetupResult === undefined ? {} : { nextFailure: patch.nextSetupResult }),
          ...(patch.nextTurnResult === undefined ? {} : { nextTurnFailure: patch.nextTurnResult }),
        }),
        method: 'PUT',
      });
    },
    async getAllowance(signal, generation) {
      return toAllowance(
        await request(client, {
          ...runtime(accountPath('/api/account/agent-usage', generation), signal, {
            method: 'GET',
          }),
          schema: hostedAgentAllowanceSchema,
        }),
      );
    },
    async getBillingPlans(signal) {
      const answer = await request(client, {
        ...runtime('/api/account/billing/plans', signal, { method: 'GET' }),
        schema: hostedBillingPlansSchema,
      });
      return answer.plans.map(toBillingPlan);
    },
    async getBillingStatus(signal, generation) {
      return toBillingStatus(
        await request(client, {
          ...runtime(accountPath('/api/account/billing/status', generation), signal, {
            method: 'GET',
          }),
          schema: hostedBillingStatusSchema,
        }),
      );
    },
    async changeBilling(input, signal, generation) {
      await request(client, {
        ...referralRequest(accountPath('/api/account/billing/change', generation), signal),
        body: hostedBillingChangeRequestSchema.parse(input),
        method: 'POST',
        schema: hostedBillingChangeResponseSchema,
      });
    },
    async startCheckout(input, signal) {
      const answer = await request(client, {
        ...referralRequest('/api/account/billing/checkout', signal),
        body: referralCheckoutInputSchema.parse(input),
        method: 'POST',
        schema: hostedBillingRedirectSchema,
      });
      return answer.url;
    },
    async openBillingPortal(signal, generation) {
      const answer = await request(client, {
        ...runtime(accountPath('/api/account/billing/portal', generation), signal, {
          method: 'POST',
        }),
        schema: hostedBillingRedirectSchema,
      });
      return answer.url;
    },
    async getDefaultAccessMode(signal) {
      const answer = await fetchAgentPreferencesWire(client, RUNTIME_OPTIONS, signal);
      return answer.defaultAccessMode ?? 'auto';
    },
    async setDefaultAccessMode(mode, signal) {
      const answer = await putAgentPreferencesWire(
        client,
        RUNTIME_OPTIONS,
        globalAgentPreferenceUpdateSchema.parse({ defaultAccessMode: mode }),
        signal,
        agentPreferencesSchema,
      );
      return answer.defaultAccessMode ?? mode;
    },
  };
}
