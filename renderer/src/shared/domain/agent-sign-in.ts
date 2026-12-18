import type { AgentId } from '@/shared/domain/agent-id';

/** The browser sign-in a window can follow or stop. */
export interface AgentSignInAttempt {
  readonly id: string;
  readonly enterprise?: true | undefined;
  readonly clientOpensBrowser?: true | undefined;
}

/** An explicit account choice, provider reset, or the specific sign-in to stop. */
export type AgentPreparationRequestOptions =
  | { enterprise: true }
  | { resetProvider: true }
  | { signInAttemptId: string };

/** Manual browser-recovery actions observed by UI surfaces during sign-in. */
export interface AgentSignInBrowserActions {
  openManualSignIn(runtime: AgentId, url: string, attemptId?: string): Promise<boolean> | void;
  recordCopyAction(
    runtime: AgentId,
    action: 'copy_link' | 'copy_command',
    attemptId?: string,
  ): void;
}
