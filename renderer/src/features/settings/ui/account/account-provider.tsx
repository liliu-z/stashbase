import type { ReactNode } from 'react';

import type { AccountPort } from '@/features/settings/application/ports';
import { AccountContext, AccountPortContext } from '@/features/settings/hooks/account-context';
import { useAccount, type SignInPromptObserver } from '@/features/settings/hooks/use-account';

import { AccountAccessDialog } from './account-access-dialog';

export function AccountProvider({
  children,
  launchPromptEnabled = true,
  onSignInPrompt,
  openExternal,
  port,
}: {
  children: ReactNode;
  /** `null` while the window's active project state is still loading. */
  launchPromptEnabled?: boolean | null | undefined;
  onSignInPrompt?: SignInPromptObserver | undefined;
  openExternal: (href: string) => Promise<boolean> | void;
  port: AccountPort;
}) {
  const account = useAccount(port, openExternal, onSignInPrompt, launchPromptEnabled);
  return (
    <AccountPortContext value={port}>
      <AccountContext value={account}>
        {children}
        {account.accessOpen && (
          <AccountAccessDialog
            key={account.account?.email ?? 'signed-out'}
            account={account}
            port={port}
          />
        )}
      </AccountContext>
    </AccountPortContext>
  );
}
