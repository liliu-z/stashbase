/** Follow host-owned preparation through installation, sign-in and runtime updates. */
import type {
  Agent,
  AgentCatalog,
  AgentPreparation,
  AgentSetupFailure,
} from '@/features/agent/domain/agent-catalog';
import type { AgentId } from '@/features/agent/domain/session';
import { FeatureError } from '@/shared/domain/feature-error';

import type { AgentCatalogPort } from './ports';

function pause(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 1000);
    signal.addEventListener('abort', abort, { once: true });
  });
}

// The host bounds installation (8 minutes) and provider sign-in (10 minutes).
// Keep polling long enough to receive its actionable failure and release of ownership.
const PREPARATION_LIMIT_MS = 20 * 60_000;

const boundedPreparation = (signal: AbortSignal) =>
  AbortSignal.any([signal, AbortSignal.timeout(PREPARATION_LIMIT_MS)]);

/** How a caller follows a preparation: each step the service reports, and the
 *  pause between reads. */
interface PreparationFollow {
  onStep?: (preparation: AgentPreparation) => void;
  wait?: typeof pause;
}

/** The runtime's entry once the service has stopped preparing it: the
 *  acknowledgement a setup route answers with is followed until it settles,
 *  and each step it reaches on the way is reported. */
async function settledAgent(
  port: AgentCatalogPort,
  agent: AgentId,
  catalog: AgentCatalog,
  signal: AbortSignal,
  wait: typeof pause,
  onStep: (preparation: AgentPreparation) => void = () => undefined,
): Promise<Agent | undefined> {
  let entry = catalog.agents.find((candidate) => candidate.id === agent);
  while (entry?.preparation) {
    onStep(entry.preparation);
    await wait(signal);
    signal.throwIfAborted();
    entry = (await port.listAgents(signal, 'setup')).agents.find(
      (candidate) => candidate.id === agent,
    );
  }
  return entry;
}

/** Setup routes acknowledge starting work; only the selected runtime becoming ready finishes it. */
export async function connectAgent(
  port: AgentCatalogPort,
  agent: AgentId,
  known: Agent | undefined,
  signal: AbortSignal,
  {
    enterprise,
    resetProvider,
    onStep,
    wait = pause,
  }: PreparationFollow & { enterprise?: true; resetProvider?: true } = {},
): Promise<Agent> {
  const bounded = boundedPreparation(signal);
  const settled = (catalog: AgentCatalog) =>
    settledAgent(port, agent, catalog, bounded, wait, onStep);
  const enterpriseLogin = enterprise === true && agent === 'antigravity';
  let current = known;
  if (current?.preparation) {
    // A preparation already running, such as a sign-in started in Settings or
    // one left going behind Not now, is followed: the service refuses a second.
    let signingIn = current.preparation.signInAttempt !== undefined;
    let followingEnterprise = current.preparation.signInAttempt?.enterprise === true;
    current = await settledAgent(
      port,
      agent,
      await port.listAgents(bounded, 'setup'),
      bounded,
      wait,
      (step) => {
        signingIn ||= step.step === 'sign-in' || step.signInAttempt !== undefined;
        if (step.signInAttempt) followingEnterprise = step.signInAttempt.enterprise === true;
        onStep?.(step);
      },
    );
    bounded.throwIfAborted();
    if (current?.ready && (!enterpriseLogin || followingEnterprise)) return current;
    // A browser sign-in followed to an end without signing in, such as one
    // stopped in Settings, is this answer too: it is reported rather than
    // opened again, and answering once more starts a new one.
    if (signingIn && !current?.ready) throw new AgentSetupRefused(current?.setupFailure);
  }
  const shouldResetProvider =
    agent === 'antigravity' &&
    (resetProvider === true || current?.setupFailure?.retryAction === 'reset-provider');
  const loginFirst =
    shouldResetProvider ||
    current?.needsSignIn ||
    (enterpriseLogin && (current?.ready || current?.setupFailure?.accountRefused));
  const login = () =>
    shouldResetProvider
      ? port.prepareAgent(agent, 'login', bounded, { resetProvider: true })
      : enterpriseLogin
        ? port.prepareAgent(agent, 'login', bounded, { enterprise: true })
        : port.prepareAgent(agent, 'login', bounded);
  const retryAction = current?.setupFailure?.retryAction;
  const action = loginFirst
    ? 'login'
    : retryAction && retryAction !== 'reset-provider'
      ? retryAction
      : 'bootstrap';
  let entry = await settled(
    await (action === 'login' ? login() : port.prepareAgent(agent, action, bounded)),
  );
  if (
    action !== 'login' &&
    (entry?.needsSignIn ||
      (enterpriseLogin && (entry?.ready || entry?.setupFailure?.accountRefused)))
  ) {
    entry = await settled(await login());
  }
  bounded.throwIfAborted();
  if (!entry?.ready) throw new AgentSetupRefused(entry?.setupFailure);
  return entry;
}

/** Keep the failed step and its explanation through the first-send gate. */
export class AgentSetupRefused extends FeatureError {
  constructor(readonly setup: AgentSetupFailure | undefined) {
    super('AgentSetupRefused', 'unavailable', 'Agent setup did not finish.');
  }
}

/** The service stopped an update short. Its own sentence about why, where it
 *  wrote one, travels as the cause for the failure-message module to read. */
export class AgentUpdateRefused extends FeatureError {
  readonly needsSignIn: boolean;

  constructor(entry: Agent | undefined) {
    const sentence = entry?.setupFailure?.message;
    super(
      'AgentUpdateRefused',
      'unavailable',
      'The runtime update did not end ready.',
      sentence ? { cause: new Error(sentence) } : undefined,
    );
    this.needsSignIn = entry?.needsSignIn === true || entry?.preparation?.step === 'sign-in';
  }
}

/** The native installer, run through the service. Done only when the
 *  updated runtime is ready to carry a turn again, so a resend that follows
 *  never races the update it depends on. Each step the service reports on
 *  the way is passed on, so the reader sees the installer working. */
export async function updateAgent(
  port: AgentCatalogPort,
  agent: AgentId,
  signal: AbortSignal,
  { onStep, wait = pause }: PreparationFollow = {},
): Promise<void> {
  const bounded = boundedPreparation(signal);
  const entry = await settledAgent(
    port,
    agent,
    await port.prepareAgent(agent, 'update', bounded),
    bounded,
    wait,
    onStep,
  );
  bounded.throwIfAborted();
  if (!entry?.ready) throw new AgentUpdateRefused(entry);
}
