/** The browser sign-in a window can follow or stop. */
export interface AgentSignInAttempt {
  readonly id: string;
  readonly enterprise?: true | undefined;
}

/** An explicit account choice or the specific sign-in to stop. */
export type AgentPreparationRequestOptions = { enterprise: true } | { signInAttemptId: string };
