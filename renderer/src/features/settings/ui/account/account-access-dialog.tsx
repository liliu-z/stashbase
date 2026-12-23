/** Login and current-email verification share the modal chrome and host email flow. */
import { useState } from 'react';

import { Button } from '@/components/ui/button';
import type { AccountPort } from '@/features/settings/application/ports';
import type { AccountViewModel } from '@/features/settings/hooks/use-account';
import { useAccountAccess } from '@/features/settings/hooks/use-account-access';

import { AccountEmailDialog } from './account-email-dialog';
import { BrowserWait } from './browser-wait';

export function AccountAccessDialog({
  account,
  port,
  emailVerification,
}: {
  account: AccountViewModel;
  port: AccountPort;
  emailVerification?: { onClose(): void; onVerified(): void };
}) {
  const [emailMode, setEmailMode] = useState(false);
  const view = useAccountAccess(
    port,
    account,
    emailVerification
      ? { email: account.account?.email ?? '', onVerified: emailVerification.onVerified }
      : undefined,
  );
  const waiting = !emailVerification && account.signInPending;
  const emailFallback = !emailVerification && !waiting && account.googleSignInFailed;
  const launch = !emailVerification && account.accessEntry === 'launch';
  const title = emailVerification
    ? 'Verify email sign-in'
    : launch
      ? 'Welcome to StashBase'
      : 'Sign in to StashBase';
  const description = emailVerification
    ? 'Verify that you can receive sign-in codes at your account email.'
    : emailFallback
      ? 'Google sign-in could not finish. Sign in with an email code to continue.'
      : launch
        ? 'Sign in to get free Agent credits every month.'
        : 'Get free Agent credits every month.';
  const skipAction = launch && (
    <Button
      className="mt-1 w-full"
      disabled={view.busy}
      onClick={account.skipLaunchPrompt}
      variant="ghost"
    >
      Continue without signing in
    </Button>
  );

  return (
    <AccountEmailDialog
      title={title}
      description={description}
      email={view.email}
      onEmailChange={emailVerification ? undefined : view.setEmail}
      access={{
        ...view,
        failure: view.failure ?? (view.sent && emailFallback ? null : account.failure),
      }}
      submitLabel={emailVerification ? 'Verify email' : 'Sign in'}
      onClose={emailVerification?.onClose ?? account.closeAccess}
      choice={
        !emailVerification && !emailMode && !emailFallback ? (
          <div className="flex flex-col gap-2.5">
            <Button className="w-full" disabled={view.busy} onClick={account.signInWithGoogle}>
              Continue with Google
            </Button>
            <Button
              className="w-full"
              disabled={view.busy}
              onClick={() => setEmailMode(true)}
              variant="tertiary"
            >
              Continue with Email
            </Button>
            {skipAction}
          </div>
        ) : undefined
      }
      alternative={
        !emailVerification && (
          <>
            <div className="flex items-center gap-4 text-muted-foreground">
              <span aria-hidden="true" className="h-px flex-1 bg-border" />
              <span>or</span>
              <span aria-hidden="true" className="h-px flex-1 bg-border" />
            </div>
            <Button disabled={view.busy} onClick={account.signInWithGoogle} variant="tertiary">
              Continue with Google
            </Button>
            {skipAction}
          </>
        )
      }
      waiting={
        waiting && (
          <BrowserWait
            url={account.signInUrl}
            onOpen={(url) => void account.openExternal(url)}
            onStop={account.canStopWaiting ? account.stopWaiting : null}
          />
        )
      }
    />
  );
}
