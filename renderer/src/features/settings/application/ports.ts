/** Settings feature ports: account, agent runtimes, appearance, billing, MCP,
 *  referrals, speech, telemetry, and updates. */
import type {
  AccountLoginEntry,
  HostedAccount,
  HostedSignIn,
  HostedSignInStatus,
} from '@/features/settings/domain/account';
import type {
  AgentAllowance,
  AgentCatalog,
  AgentDebugPatch,
} from '@/features/settings/domain/agent-catalog';
import type {
  AppearanceChange,
  AppearancePreferences,
} from '@/features/settings/domain/appearance';
import type { BillingChange, BillingPlan, BillingStatus } from '@/features/settings/domain/billing';
import type { LocalComponentStatus } from '@/features/settings/domain/local-component';
import type { McpAccess, McpHttpAccess } from '@/features/settings/domain/mcp-access';
import type {
  ReferralAccount,
  ReferralCheckoutInput,
  ReferralGrants,
  ReferralHistory,
  ReferralPreview,
} from '@/features/settings/domain/referrals';
import type { AgentAccessMode } from '@/shared/domain/agent-access';
import type { AgentId } from '@/shared/domain/agent-id';
import type { AgentPreparationRequestOptions } from '@/shared/domain/agent-sign-in';
import {
  featureErrorClass,
  type FeatureError,
  type FeatureFailureKind,
  type TransportFailureKind,
} from '@/shared/domain/feature-error';
import type { VoiceModelState } from '@/shared/domain/voice-typing';

export interface AgentRuntimePort {
  listAgents(signal: AbortSignal): Promise<AgentCatalog>;
  /** Starts a preparation step, or `stop`s waiting on one the reader started,
   *  such as a browser sign-in; the answer is the catalog that follows. */
  prepareAgent(
    id: AgentId,
    action: 'check' | 'bootstrap' | 'login' | 'stop' | 'update',
    signal: AbortSignal,
    options?: AgentPreparationRequestOptions,
  ): Promise<AgentCatalog>;
  updateDebug(patch: AgentDebugPatch, signal: AbortSignal): Promise<AgentCatalog>;
  getAllowance(signal: AbortSignal, generation?: string): Promise<AgentAllowance>;
  /** The public plan catalog. */
  getBillingPlans(signal: AbortSignal): Promise<readonly BillingPlan[]>;
  getBillingStatus(signal: AbortSignal, generation?: string): Promise<BillingStatus>;
  changeBilling(input: BillingChange, signal: AbortSignal, generation?: string): Promise<void>;
  /** A Stripe page offered for this account’s explicit Checkout choice. */
  startCheckout(input: ReferralCheckoutInput, signal: AbortSignal): Promise<string>;
  /** The Stripe Customer Portal for an existing subscription. */
  openBillingPortal(signal: AbortSignal, generation?: string): Promise<string>;
  /** The user's global default permission mode inherited by new projects. */
  getDefaultAccessMode?(signal: AbortSignal): Promise<AgentAccessMode>;
  setDefaultAccessMode?(mode: AgentAccessMode, signal: AbortSignal): Promise<AgentAccessMode>;
}

export type AgentRuntimeFailureKind = TransportFailureKind;

export type AgentRuntimeError = FeatureError;
export const AgentRuntimeError = featureErrorClass('AgentRuntimeError');

/** Both calls resolve the full record, because the server's answer is what the
 *  window applies. */
export interface AppearancePort {
  load(signal: AbortSignal): Promise<AppearancePreferences>;
  update(change: AppearanceChange, signal: AbortSignal): Promise<AppearancePreferences>;
}

/** The spellchecker languages this computer offers. Empty on macOS. */
export interface SystemTextPort {
  /** Empty where the system picks the language itself (macOS). */
  spellcheckLanguages(): Promise<readonly string[]>;
}

/** The StashBase account, which identifies the bundled Agent's free or subscribed credits. A
 *  sign-in is a browser round trip the server owns: the renderer starts it,
 *  hands the URL to the browser, and polls until the server says the flow
 *  finished. Sign-out answers with the signed-out account. */
export interface AccountPort {
  readonly referrals: ReferralPort;
  /** The provider's picture as bytes, or null when there is none to show.
   *  Optional throughout: a missing picture is an initials fallback, never a
   *  failure. */
  avatar(signal: AbortSignal): Promise<Blob | null>;
  load(signal: AbortSignal): Promise<HostedAccount>;
  /** Dismisses the cold-launch sign-in prompt for this host run; answers the account. */
  dismissSignInPrompt(signal: AbortSignal): Promise<HostedAccount>;
  /** Development: shows the cold-launch sign-in modal again; answers the account. */
  resetSignInPrompt(signal: AbortSignal): Promise<HostedAccount>;
  signInStatus(flowId: string, signal: AbortSignal): Promise<HostedSignInStatus>;
  signOut(signal: AbortSignal): Promise<HostedAccount>;
  startSignIn(signal: AbortSignal, entry?: AccountLoginEntry): Promise<HostedSignIn>;
  cancelSignIn(flowId: string): Promise<void>;
  sendEmail(
    email: string,
    signal: AbortSignal,
    entry?: AccountLoginEntry,
  ): Promise<{ flowId: string }>;
  verifyEmail(flowId: string, otp: string, signal: AbortSignal): Promise<HostedAccount>;
  cancelEmail(flowId: string): Promise<void>;
  methods(signal: AbortSignal): Promise<{ email: string; google: boolean }>;
  /** Current mailbox proof; never creates or replaces a login session. */
  sendEmailProof(signal: AbortSignal): Promise<void>;
  verifyEmailProof(otp: string, signal: AbortSignal): Promise<void>;
  sendLinkCode(signal: AbortSignal): Promise<void>;
  linkGoogle(otp: string, signal: AbortSignal): Promise<{ ticket: string; url: string }>;
  unlinkGoogle(otp: string, signal: AbortSignal): Promise<void>;
  linkStatus(
    ticket: string,
    signal: AbortSignal,
  ): Promise<{ state: 'pending' | 'complete' | 'error' }>;
}

/** The MCP page reads access details and changes how they are reached; it
 *  never configures a third-party client. Each write answers with the listener
 *  state it produced, so the panel never has to guess what took effect. */
export interface McpAccessPort {
  status(signal: AbortSignal): Promise<McpAccess>;
  rotateToken(signal: AbortSignal): Promise<McpHttpAccess>;
  setDockerAccess(enabled: boolean, signal: AbortSignal): Promise<McpHttpAccess>;
  setDockerPort(port: number, signal: AbortSignal): Promise<McpHttpAccess>;
}

export type SettingsFailureKind = FeatureFailureKind<'invalid-request'>;

export type SettingsError = FeatureError<'invalid-request'>;
export const SettingsError = featureErrorClass<'invalid-request'>('SettingsError');
export const AccountAccessError = featureErrorClass<'invalid-request'>('AccountAccessError');

export interface LocalComponentPort {
  load(signal: AbortSignal): Promise<LocalComponentStatus>;
  retry(signal: AbortSignal): Promise<LocalComponentStatus>;
}

export interface ReferralPort {
  load(generation: string, signal: AbortSignal): Promise<ReferralAccount>;
  preview(generation: string, code: string, signal: AbortSignal): Promise<ReferralPreview>;
  accept(
    input: {
      generation: string;
      campaignVersionId: string;
      referralRevision: string;
      code: string;
    },
    signal: AbortSignal,
  ): Promise<void>;
  skip(generation: string, signal: AbortSignal): Promise<void>;
  history(generation: string, cursor: string | null, signal: AbortSignal): Promise<ReferralHistory>;
  grants(generation: string, cursor: string | null, signal: AbortSignal): Promise<ReferralGrants>;
}

interface TelemetryPreferences {
  enabled: boolean;
  available: boolean;
}

export interface TelemetryPort {
  load(signal: AbortSignal): Promise<TelemetryPreferences>;
  update(change: { enabled: boolean }, signal: AbortSignal): Promise<TelemetryPreferences>;
}

export interface VoiceModelPort {
  load(signal: AbortSignal): Promise<VoiceModelState>;
  command(action: 'stop' | 'resume' | 'retry', signal: AbortSignal): Promise<VoiceModelState>;
}
