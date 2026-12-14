/** The browser sign-in a window can follow or stop. */
export interface AgentSignInAttempt {
  readonly id: string;
  readonly enterprise?: true | undefined;
}

/** An explicit account choice, provider reset, or the specific sign-in to stop. */
export type AgentPreparationRequestOptions =
  | { enterprise: true }
  | { resetProvider: true }
  | { signInAttemptId: string };
