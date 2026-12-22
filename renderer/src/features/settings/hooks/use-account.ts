/**
 * The StashBase account: who is signed in, and the two commands that change
 * it.
 *
 * A browser sign-in is tracked by its flow id and polled until the server
 * reports the flow finished. Either way the account changes, everything that
 * depends on it is re-read: the bundled Agent's readiness, credits, and
 * subscription.
 *
 * The sign-in dialog stays open through its own browser wait and shows it,
 * with the page again for a browser that did not open. A send waiting on the
 * account is held for as long as that dialog is open; leaving the dialog or
 * stopping the wait cancels the pending local OAuth flow as well.
 */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { settingsFailure } from '@/features/settings/application/failure-messages';
import type { AccountPort } from '@/features/settings/application/ports';
import { accountQuery, settingsQueryKeys } from '@/features/settings/application/queries';
import type { AccountLoginEntry, HostedAccount } from '@/features/settings/domain/account';
import {
  anyBusy,
  firstCommandFailure,
  useSettingsCommand,
} from '@/features/settings/hooks/use-settings-command';
import type { FailureView } from '@/shared/domain/feature-error';
import { useWindowFocus } from '@/shared/runtime/use-window-focus';

import { broadcastAccountChange, useAccountSignals } from './account-signals';

const SIGN_IN_POLL_MS = 1_500;

/** The keys a changed account invalidates, in the order a reader would notice
 *  them. The account itself is written from the command's answer. */
const DEPENDENT_KEYS = [
  settingsQueryKeys.agentCatalog,
  settingsQueryKeys.agentAllowance,
  settingsQueryKeys.billingStatus,
  settingsQueryKeys.referrals,
] as const;

export interface AccountViewModel {
  /** Null until the first read lands, or while it cannot. */
  readonly account: HostedAccount | null;
  /** Any account command is open, including the browser round trip. */
  readonly busy: boolean;
  readonly failure: FailureView | null;
  readonly loading: boolean;
  readonly loadFailed: boolean;
  retryAccount(): void;
  /** Hands a page to the system browser, as sign-in does. */
  openExternal(href: string): Promise<boolean> | void;
  /** The browser round trip is open: started, and not yet reported finished. */
  readonly signInPending: boolean;
  readonly googleSignInFailed: boolean;
  /** The page the open browser flow started on, for a browser that did not
   *  open by itself. Null when no flow is open. */
  readonly signInUrl: string | null;
  /** A browser flow is open and its local wait can be stopped. */
  readonly canStopWaiting: boolean;
  /** Stops local polling and cancels the pending local OAuth flow. */
  stopWaiting(): void;
  /** Opens the sign-in dialog, which shows the browser wait while one is
   *  open. */
  signIn(entry?: AccountLoginEntry): void;
  readonly accessOpen: boolean;
  readonly accessEntry: AccountLoginEntry | null;
  /** The reader left the dialog. Any waiting send is let go and any pending
   *  browser sign-in flow is cancelled. */
  closeAccess(): void;
  /** Skips the cold-launch sign-in prompt ("Continue without signing in"). */
  skipLaunchPrompt(): void;
  /** Starts the flow and hands its page to the browser, keeping the dialog
   *  open on the wait. */
  signInWithGoogle(): void;
  emailSignedIn(next: HostedAccount): void;
  /** Opens the sign-in dialog and waits for it: true once signed in, false
   *  once the reader leaves it. Aborting the caller never revokes browser
   *  authorization. */
  signInAndWait(signal: AbortSignal, entry?: AccountLoginEntry): Promise<boolean>;
  signOut(): void;
  /** Development: shows the cold-launch sign-in modal again. */
  resetSignInPrompt(): void;
}

export type SignInPromptObserver = (
  entry: AccountLoginEntry,
  outcome: 'shown' | 'skipped' | 'dismissed',
) => void;

export function useAccount(
  port: AccountPort,
  openExternal: (href: string) => Promise<boolean> | void,
  onSignInPrompt?: SignInPromptObserver,
  launchPromptEnabled: boolean | null = true,
): AccountViewModel {
  const queryClient = useQueryClient();
  const account = useQuery(accountQuery(port));
  const refreshAccount = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: settingsQueryKeys.account, exact: true });
  }, [queryClient]);
  useWindowFocus(refreshAccount, true);
  useAccountSignals((change) => {
    if (change !== 'identity') return;
    // Withdraw the old window view immediately while the host settles identity.
    void queryClient.resetQueries({ queryKey: settingsQueryKeys.account, exact: true });
  });

  const [signInFlow, setSignInFlow] = useState<string | null>(null);
  const [signInUrl, setSignInUrl] = useState<string | null>(null);
  const [signInError, setSignInError] = useState<FailureView | null>(null);
  const [accessOpen, setAccessOpen] = useState(false);
  const [accessEntry, setAccessEntry] = useState<AccountLoginEntry | null>(null);
  const launchPromptOpened = useRef(false);
  const promptObserver = useRef(onSignInPrompt);
  promptObserver.current = onSignInPrompt;
  const command = useRef<'sign-in' | 'sign-out' | null>(null);
  const waiters = useRef(new Set<(success: boolean) => void>());
  const finishWaiters = useCallback((success: boolean) => {
    for (const finish of waiters.current) finish(success);
    waiters.current.clear();
  }, []);
  useEffect(() => () => finishWaiters(false), [finishWaiters]);

  const flow = useQuery({
    enabled: signInFlow !== null,
    queryFn: ({ signal }) => port.signInStatus(signInFlow ?? '', signal),
    queryKey: [...settingsQueryKeys.account, 'sign-in', signInFlow] as const,
    refetchInterval: (query) => (query.state.data?.state === 'pending' ? SIGN_IN_POLL_MS : false),
    retry: false,
  });

  const invalidateDependents = useCallback(() => {
    for (const queryKey of DEPENDENT_KEYS) void queryClient.invalidateQueries({ queryKey });
  }, [queryClient]);

  const previousIdentity = useRef<string | undefined>(undefined);
  const identity = account.data?.generation;
  useEffect(() => {
    const previous = previousIdentity.current;
    previousIdentity.current = identity;
    if (previous === undefined || previous === identity) return;
    // Cancel the retired scope's requests, then discard its private data.
    for (const key of DEPENDENT_KEYS) {
      if (key === settingsQueryKeys.agentCatalog) continue;
      const queryKey = [...key, previous];
      void queryClient.cancelQueries({ queryKey });
      queryClient.removeQueries({ queryKey });
    }
    void queryClient.invalidateQueries({ queryKey: settingsQueryKeys.agentCatalog });
  }, [identity, queryClient]);

  // A flow that fails leaves the dialog, when it is open, saying why and
  // offering the choices again, so a send waiting on it keeps waiting.
  const [lastSettledFlow, setLastSettledFlow] = useState<{
    id: string;
    succeeded: boolean;
  } | null>(null);
  const handledFlowRef = useRef<{ id: string; succeeded: boolean } | null>(null);
  const settledFlow =
    signInFlow !== null &&
    (flow.isError || (flow.data !== undefined && flow.data.state !== 'pending'))
      ? {
          error: flow.isError
            ? settingsFailure(flow.error)
            : flow.data?.state === 'error'
              ? { message: flow.data.error, tone: 'input' as const }
              : null,
          id: signInFlow,
          succeeded: !flow.isError && flow.data?.state !== 'error',
        }
      : null;
  if (settledFlow) {
    setSignInFlow(null);
    if (settledFlow.error) {
      setSignInError(settledFlow.error);
    } else {
      setAccessOpen(false);
      setAccessEntry(null);
    }
    setLastSettledFlow({ id: settledFlow.id, succeeded: settledFlow.succeeded });
  }
  useEffect(() => {
    if (!lastSettledFlow || handledFlowRef.current === lastSettledFlow) return;
    handledFlowRef.current = lastSettledFlow;
    command.current = null;
    if (!lastSettledFlow.succeeded) return;
    broadcastAccountChange('identity');
    void queryClient.invalidateQueries({ queryKey: settingsQueryKeys.account });
    invalidateDependents();
    finishWaiters(true);
  }, [finishWaiters, invalidateDependents, lastSettledFlow, queryClient]);

  const startSignIn = useSettingsCommand(
    'startSignIn',
    async (entry: AccountLoginEntry | undefined, signal) => {
      const started = await port.startSignIn(signal, entry);
      if (signal.aborted) {
        void port.cancelSignIn(started.flowId).catch(() => {
          // swallowed: cancellation is best effort; the host flow also expires.
        });
        signal.throwIfAborted();
      }
      return started;
    },
    {
      onStart: () => setSignInError(null),
      onFailed: () => {
        command.current = null;
      },
      onDone: (started) => {
        // The page is kept whatever the browser answers: a browser that did
        // not open leaves the reader the link, not a wait with no way on.
        setSignInUrl(started.url);
        setSignInFlow(started.flowId);
        void Promise.resolve(openExternal(started.url)).catch(() => false);
      },
    },
  );

  const stopWaiting = () => {
    if (startSignIn.busy) startSignIn.cancel();
    if (signInFlow) {
      void queryClient.cancelQueries({
        queryKey: [...settingsQueryKeys.account, 'sign-in', signInFlow],
        exact: true,
      });
      void port.cancelSignIn(signInFlow).catch(() => {
        // swallowed: cancellation is best effort; the host flow also expires.
      });
    }
    setSignInFlow(null);
    setSignInUrl(null);
    setSignInError(null);
    if (command.current === 'sign-in') command.current = null;
  };
  const signOut = useSettingsCommand('signOut', (_input: void, signal) => port.signOut(signal), {
    onStart: () => queryClient.cancelQueries({ queryKey: settingsQueryKeys.account, exact: true }),
    onSettled: () => {
      command.current = null;
    },
    onDone: (next) => {
      queryClient.setQueryData(settingsQueryKeys.account, next);
      broadcastAccountChange('identity');
      invalidateDependents();
    },
  });

  const writeAccount = useCallback(
    (next: HostedAccount) => {
      queryClient.setQueryData(settingsQueryKeys.account, next);
    },
    [queryClient],
  );
  const dismissSignInPrompt = useSettingsCommand<void, HostedAccount>(
    'dismissSignInPrompt',
    (_input: void, signal) => port.dismissSignInPrompt(signal),
    {
      // Dismisses at once and cancels in-flight reads so a stale response
      // cannot re-open the cold-launch modal.
      onStart: () => {
        void queryClient.cancelQueries({ queryKey: settingsQueryKeys.account, exact: true });
        const current = queryClient.getQueryData<HostedAccount>(settingsQueryKeys.account);
        if (current?.signInPrompt) writeAccount({ ...current, signInPrompt: false });
      },
      onDone: writeAccount,
    },
  );
  const resetSignInPrompt = useSettingsCommand(
    'resetSignInPrompt',
    (_input: void, signal) => port.resetSignInPrompt(signal),
    {
      onDone: (next) => {
        launchPromptOpened.current = false;
        writeAccount(next);
      },
    },
  );

  // Re-check account state once a window enters a project so the host can
  // offer the cold-launch sign-in prompt after Welcome rather than before a
  // project is open.
  const previousLaunchPromptEnabled = useRef(launchPromptEnabled);
  useEffect(() => {
    const wasEnabled = previousLaunchPromptEnabled.current;
    previousLaunchPromptEnabled.current = launchPromptEnabled;
    if (wasEnabled === true || launchPromptEnabled !== true || command.current === 'sign-out') {
      return;
    }
    const state = queryClient.getQueryState<HostedAccount>(settingsQueryKeys.account);
    if (state?.status === 'error') return;
    if (state?.data?.signedIn || state?.data?.signInPrompt) return;
    if (wasEnabled === null && state?.status !== 'success') return;
    void queryClient.refetchQueries(
      { queryKey: settingsQueryKeys.account, exact: true },
      { cancelRefetch: true },
    );
  }, [launchPromptEnabled, queryClient]);

  // Open the centered sign-in modal automatically on a signed-out cold launch
  // once the window is inside a project.
  const shouldPromptLaunch =
    launchPromptEnabled === true &&
    account.data !== undefined &&
    !account.data.signedIn &&
    account.data.signInPrompt &&
    command.current !== 'sign-out';
  useEffect(() => {
    if (!shouldPromptLaunch) {
      launchPromptOpened.current = false;
      return;
    }
    if (launchPromptOpened.current || accessOpen) return;
    launchPromptOpened.current = true;
    setAccessEntry('launch');
    setAccessOpen(true);
    promptObserver.current?.('launch', 'shown');
  }, [accessOpen, shouldPromptLaunch]);

  const signInWithGoogle = () => {
    if (command.current || !account.data) return;
    command.current = 'sign-in';
    startSignIn.run(accessEntry ?? 'other');
  };

  // While a browser wait is open this reopens the dialog on it, so every
  // entry that offers sign-in leads to the one place the wait is shown.
  const signIn = (entry: AccountLoginEntry = 'other') => {
    if (command.current === 'sign-out' || !account.data) return;
    if (!accessOpen) {
      setAccessEntry(entry);
      setAccessOpen(true);
      promptObserver.current?.(entry, 'shown');
    }
  };

  const leaveAccess = (reason: 'dismissed' | 'skipped') => {
    const entry = accessEntry;
    const shouldDismissPrompt = entry === 'launch' || account.data?.signInPrompt === true;
    stopWaiting();
    setAccessOpen(false);
    setAccessEntry(null);
    if (entry) promptObserver.current?.(entry, reason);
    if (shouldDismissPrompt) {
      dismissSignInPrompt.run();
    } else {
      void queryClient.invalidateQueries({ queryKey: settingsQueryKeys.account });
    }
    finishWaiters(false);
  };

  // One pending flag spans the whole browser round trip: the start call and
  // the poll that follows it are a single wait as far as the reader is
  // concerned, and a button must not flicker back between them.
  const signInPending = startSignIn.busy || signInFlow !== null;
  const busy = signInPending || anyBusy(signOut);
  const failure =
    (account.isError ? settingsFailure(account.error) : null) ??
    signInError ??
    firstCommandFailure(startSignIn, signOut);
  const actionsRef = useRef({
    account,
    dismissSignInPrompt,
    finishWaiters,
    invalidateDependents,
    leaveAccess,
    openExternal,
    resetSignInPrompt,
    signIn,
    signInWithGoogle,
    signOut,
    stopWaiting,
    writeAccount,
  });
  actionsRef.current = {
    account,
    dismissSignInPrompt,
    finishWaiters,
    invalidateDependents,
    leaveAccess,
    openExternal,
    resetSignInPrompt,
    signIn,
    signInWithGoogle,
    signOut,
    stopWaiting,
    writeAccount,
  };
  const stableActions = useMemo(
    () => ({
      closeAccess: () => actionsRef.current.leaveAccess('dismissed'),
      emailSignedIn: (next: HostedAccount) => {
        setAccessOpen(false);
        setAccessEntry(null);
        // A recovery read may still describe the expired account. Retire it
        // before publishing the new sign-in, even if its transport answers late.
        void queryClient.cancelQueries({ queryKey: settingsQueryKeys.account, exact: true });
        actionsRef.current.writeAccount(next);
        broadcastAccountChange('identity');
        actionsRef.current.invalidateDependents();
        actionsRef.current.finishWaiters(true);
      },
      openExternal: (href: string) => actionsRef.current.openExternal(href),
      resetSignInPrompt: () => actionsRef.current.resetSignInPrompt.run(),
      retryAccount: () => {
        void actionsRef.current.account.refetch({ cancelRefetch: false });
      },
      signIn: (entry?: AccountLoginEntry) => actionsRef.current.signIn(entry),
      signInAndWait: (signal: AbortSignal, entry: AccountLoginEntry = 'agent') => {
        const current = actionsRef.current.account.data;
        if (signal.aborted || !current || command.current === 'sign-out')
          return Promise.resolve(false);
        // Signed in elsewhere already, such as in another window or by a
        // browser wait the reader left running.
        if (current.signedIn) return Promise.resolve(true);
        return new Promise<boolean>((resolve) => {
          const finish = (success: boolean) => {
            signal.removeEventListener('abort', abort);
            waiters.current.delete(finish);
            resolve(success);
          };
          const abort = () => finish(false);
          waiters.current.add(finish);
          signal.addEventListener('abort', abort, { once: true });
          actionsRef.current.signIn(entry);
        });
      },
      signInWithGoogle: () => actionsRef.current.signInWithGoogle(),
      signOut: () => {
        if (command.current) return;
        command.current = 'sign-out';
        actionsRef.current.signOut.run();
      },
      skipLaunchPrompt: () => actionsRef.current.leaveAccess('skipped'),
      stopWaiting: () => actionsRef.current.stopWaiting(),
    }),
    [queryClient],
  );
  const googleSignInFailed = !!(signInError ?? firstCommandFailure(startSignIn));
  const currentAccount = account.data ?? null;
  const activeSignInUrl = signInFlow !== null ? signInUrl : null;

  return useMemo(
    () => ({
      account: currentAccount,
      busy,
      failure,
      loading: account.isFetching,
      loadFailed: account.isError,
      ...stableActions,
      accessOpen,
      accessEntry,
      signInPending,
      googleSignInFailed,
      signInUrl: activeSignInUrl,
      canStopWaiting: signInPending,
    }),
    [
      accessEntry,
      accessOpen,
      account.isError,
      account.isFetching,
      activeSignInUrl,
      busy,
      currentAccount,
      failure,
      googleSignInFailed,
      signInPending,
      stableActions,
    ],
  );
}
