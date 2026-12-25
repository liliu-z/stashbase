/**
 * The runtime catalog a conversation reads, and the one place the service's
 * runtime vocabulary becomes this feature's.
 *
 * The Agents panel reads the same endpoint to answer a different question, so
 * the two features map it separately: this one only ever asks whether a runtime
 * can carry a turn, what stands in the way when it cannot, and what a turn on
 * it may use. Capabilities the service omits are resolved here, so no view
 * repeats a `?? true` of its own.
 */
import { AgentSessionError, type AgentCatalogPort } from '@/features/agent/application/ports';
import { AGENT_ACCESS_MODES } from '@/features/agent/domain/access';
import type {
  Agent,
  AgentAbilities,
  AgentCatalog,
  AgentPreparation,
} from '@/features/agent/domain/agent-catalog';
import type { AgentModel } from '@/features/agent/domain/runtime-catalog';
import { toModel } from '@/features/agent/infrastructure/model-wire';
import type { AgentSignInBrowserController } from '@/platform/agent-sign-in-browser';
import {
  hasPendingCatalogMetadata,
  parseRunningBootstrapWire,
  runningBootstrapSignIn,
  type RunningBootstrapPhaseWire,
} from '@/platform/http/agent-catalog-wire';
import type { HttpClient } from '@/platform/http/client';
import { fetchAgentCatalogWire, postAgentActionWire } from '@/platform/http/endpoints';
import type { AgentsResponseWire, AgentWire } from '@/protocols/http/agent-runtime';

/** A runtime that advertises nothing runs plain prompts. `modes` is the one
 *  capability every runtime has unless it says otherwise: a service that
 *  omits capabilities honors every promise, and one that lists them is taken
 *  at its word, in the composer's order rather than the wire's. */
function toAbilities(wire: AgentWire['capabilities']): AgentAbilities {
  const honored = wire?.modes;
  return {
    attachments: wire?.attachments === true,
    effort: wire?.effort === true,
    models: wire?.models === true,
    modes:
      honored === undefined
        ? AGENT_ACCESS_MODES
        : AGENT_ACCESS_MODES.filter((mode) => honored.includes(mode)),
    skills: wire?.skills === true,
    steering: wire?.steering === true,
  };
}

/** The catalog the service remembers for a runtime. A runtime that flags no
 *  default of its own gets the model it last ran with nothing chosen marked
 *  as one, so the composer names it the same way. */
function markedDefault(model: AgentModel): AgentModel {
  return { ...model, isDefault: true };
}

function toRememberedModels(remembered: AgentWire['catalog']): readonly AgentModel[] {
  if (!remembered) return [];
  const models = remembered.models.map(toModel);
  const flagged = models.some((model) => model.isDefault === true);
  if (flagged || remembered.defaultModel === undefined) return models;
  return models.map((model) =>
    model.id === remembered.defaultModel ? markedDefault(model) : model,
  );
}

const PREPARATION_STEPS: Record<RunningBootstrapPhaseWire, AgentPreparation['step']> = {
  authenticating: 'sign-in',
  configuring: 'check',
  installing: 'install',
};

/** The service's running phase, as the step a reader waits on. */
function toPreparation(wire: AgentWire['bootstrap']): AgentPreparation | undefined {
  const running = parseRunningBootstrapWire(wire);
  if (!running) return undefined;
  return {
    step: PREPARATION_STEPS[running.phase],
    ...(running.note ? { note: running.note } : {}),
    ...runningBootstrapSignIn(running),
  };
}

/** The refusals a sign-in clears: a native runtime's own, and the StashBase
 *  account the StashBase Agent runs on. Only the StashBase Agent is refused for
 *  the account, so a native runtime's login-first path is unchanged. */
const SIGN_IN_REFUSALS: ReadonlySet<string> = new Set([
  'authentication-required',
  'account-required',
]);

function toAgent(wire: AgentWire): Agent {
  const preparation = toPreparation(wire.bootstrap);
  return {
    id: wire.id,
    abilities: toAbilities(wire.capabilities),
    installed: wire.installed,
    label: wire.label,
    models: toRememberedModels(wire.catalog),
    needsSignIn:
      SIGN_IN_REFUSALS.has(wire.bootstrap?.failure?.code ?? '') ||
      wire.bootstrap?.failure?.retryAction === 'login',
    ...(preparation ? { preparation } : {}),
    ...(wire.bootstrap?.failure
      ? {
          setupFailure: {
            stage: wire.bootstrap.failure.stage,
            message: wire.bootstrap.failure.message,
            ...(wire.bootstrap.failure.retryAction
              ? { retryAction: wire.bootstrap.failure.retryAction }
              : {}),
            ...(wire.bootstrap.failure.code === 'account-refused' ? { accountRefused: true } : {}),
            ...(wire.bootstrap.failure.code === 'authentication-timed-out'
              ? { timedOut: true }
              : {}),
          },
        }
      : {}),
    ready: wire.bootstrap?.phase === 'ready' && wire.state !== 'failed',
    updatable: wire.updatable === true,
    ...(wire.availableVersion ? { availableVersion: wire.availableVersion } : {}),
    ...(wire.upgrade ? { upgrade: wire.upgrade } : {}),
  };
}

function toCatalog(wire: AgentsResponseWire): AgentCatalog {
  return {
    agents: wire.clis.map(toAgent),
    ...(hasPendingCatalogMetadata(wire) ? { metadataPending: true } : {}),
  };
}

const CATALOG_OPTIONS = { error: AgentSessionError } as const;

export function createAgentCatalogAdapter(
  client: HttpClient,
  signInBrowser?: Pick<
    AgentSignInBrowserController,
    'loginBody' | 'observeLoginResponse' | 'cancelRuntime'
  >,
): AgentCatalogPort {
  return {
    async listAgents(signal, view) {
      return toCatalog(await fetchAgentCatalogWire(client, CATALOG_OPTIONS, signal, view));
    },
    async prepareAgent(id, action, signal, options) {
      const body =
        action === 'login' && signInBrowser ? signInBrowser.loginBody(id, options) : options;
      const wire = await postAgentActionWire(client, CATALOG_OPTIONS, id, action, signal, body);
      if (action === 'login') signInBrowser?.observeLoginResponse(id, wire.clis);
      else if (action === 'stop') signInBrowser?.cancelRuntime(id);
      return toCatalog(wire);
    },
  };
}
