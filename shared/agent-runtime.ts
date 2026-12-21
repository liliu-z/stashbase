/**
 * Agent runtime discovery and bootstrap vocabulary, shared by the server
 * that performs a bootstrap and the renderer that reports its progress.
 *
 * Every field here reaches the user as chrome: a phase drives the Agents
 * panel's button, and a failure decides whether that button offers a retry
 * or a manual recovery route. Both processes therefore have to agree on the
 * exact spelling of each state, which is what makes this a contract rather
 * than an implementation detail of either side.
 */

export type AgentBootstrapPhase = 'idle' | 'installing' | 'authenticating' | 'configuring' | 'ready' | 'failed';

/** The product's two permission promises, in the order the composer offers
 * them: Auto and Turbo. A runtime declares which of them it can honor in its
 * `modes` capability; the wording of each promise is the product's, and each
 * adapter owns how its native policy fulfils it. */
export const AGENT_ACCESS_MODES = ['auto', 'turbo'] as const;
export type AgentAccessMode = (typeof AGENT_ACCESS_MODES)[number];

export type AgentBootstrapFailureStage = 'discovery' | 'installation' | 'authentication' | 'mcp';

export type AgentBootstrapFailureCode =
  | 'simulated'
  | 'operation-failed'
  | 'runtime-unavailable'
  | 'account-required'
  | 'authentication-required'
  | 'authentication-check-failed'
  /** Browser sign-in did not finish before the wait window expired. */
  | 'authentication-timed-out'
  /** Signed in, but the provider refuses the account (region, eligibility). */
  | 'account-refused';

export type AgentBootstrapManualRecovery = 'install-command' | 'mcp-settings';
export type AgentBootstrapAction = 'bootstrap' | 'login' | 'update';
export type AgentBootstrapRetryAction = AgentBootstrapAction | 'reset-provider';

export interface AgentSignInAttempt {
  id: string;
  enterprise?: true;
  /** True when the host captured the sign-in URL without launching a browser
   *  from a hidden child process, expecting the desktop shell to open it via
   *  `shell.openExternal` once per attempt. */
  clientOpensBrowser?: true;
}

export interface AgentBootstrapFailure {
  stage: AgentBootstrapFailureStage;
  code: AgentBootstrapFailureCode;
  message: string;
  retryable: boolean;
  manualRecovery?: AgentBootstrapManualRecovery;
  /** Retry the operation that failed, rather than only rechecking readiness. */
  retryAction?: AgentBootstrapRetryAction;
}

export interface AgentBootstrapStatus {
  phase: AgentBootstrapPhase;
  progress?: number;
  message?: string;
  /** While signing in: the provider page the runtime's own login opened or
   * printed, for a browser that did not open by itself. */
  signInUrl?: string;
  /** While signing in: the provider CLI command that completes sign-in from a
   * terminal when browser launch is blocked or stuck. */
  signInCommand?: string;
  signInAttempt?: AgentSignInAttempt;
  failure?: AgentBootstrapFailure;
}


export type AgentSetupFailureSimulation = 'none' | 'installation' | 'authentication' | 'mcp';

export type AgentTurnFailureSimulation =
  | 'none'
  | 'rate-limit'
  | 'quota'
  | 'auth-expired'
  | 'network'
  | 'crash';

export interface AgentRuntimeDebugState {
  enabled: boolean;
  /** Development-only, mutually exclusive failure for the next matching
   * readiness stage. A consumed failure resets this field to `none`. */
  nextFailure: AgentSetupFailureSimulation;
  /** Development-only failure for the next prompt in any live Agent session.
   * One-shot like `nextFailure`; independent of the setup simulation. */
  nextTurnFailure: AgentTurnFailureSimulation;
}

/** What a runtime was last seen offering: its models in its own order, the
 * model it ran when nothing was chosen, and when that was read. A property
 * of the runtime rather than of any chat, remembered by the server. */
export interface AgentModelCatalog {
  models: import('./agent-protocol.ts').AgentModel[];
  defaultModel?: string;
  readAt: string;
}

/** A model an installed runtime says it is too old to run, in that runtime's
 * own words. StashBase compares no versions of its own: the runtime knows
 * which models its account may use and which of them its build cannot run,
 * and this carries that answer through. */
export interface AgentUpgradeOffer {
  model: string;
  note: string;
}

export interface Agent {
  id: import('./agent-protocol.ts').AgentId;
  label: string;
  vendor: string;
  installHint: string;
  installed: boolean;
  /** Runtime ownership. `bundled` ships with StashBase, `system` is a provider-owned
   * installation discovered on the user’s machine. */
  source?: 'bundled' | 'system' | null;
  /** The installed runtime's own version string, when its executable reports
   * one; null for a runtime that is missing or does not say. */
  version?: string | null;
  /** Whether StashBase can update this runtime through its official native installer. */
  updatable?: boolean;
  /** A newer release than the installed version, when a background check
   *  found one. Absent when there is none or nothing is known. */
  availableVersion?: string;
  bootstrap?: AgentBootstrapStatus;
  /** Full shell command the panel feeds to the shell once it's ready
   *  (e.g. `claude --theme light`). Built by the server from the agent
   *  registry so the renderer doesn't have to track per-agent flags. */
  launchCommand: string;
  /** Shared Agent Contract endpoint. Both current adapters use this common
   * bridge; `id` selects the native runtime. */
  endpoint?: string;
  state?: 'available' | 'unavailable' | 'failed';
  error?: string;
  capabilities?: {
    connection: true;
    prompts: true;
    interrupt: true;
    transcript: true;
    approvals: true;
    history: true;
    attachments: boolean;
    /** The permission promises this runtime can honor; empty hides the control. */
    modes: readonly AgentAccessMode[];
    effort: boolean;
    models: boolean;
    skills: boolean;
    steering: boolean;
    titleHint: boolean;
  };
  /** Present once the runtime's catalog has been read at least once. */
  catalog?: AgentModelCatalog;
  /** Present only while the runtime names a model it is too old to run. */
  upgrade?: AgentUpgradeOffer;
}
