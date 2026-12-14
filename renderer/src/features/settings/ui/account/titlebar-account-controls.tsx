/** Compact Settings and Account controls hosted in the Welcome titlebar when
 *  no project folder (and thus no sidebar) is open. */
import { Settings as SettingsIcon, UserRound } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownTrigger } from '@/components/ui/dropdown';
import { Tooltip } from '@/components/ui/tooltip';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import { accountLabel } from '@/features/settings/domain/account';
import { SizeProvider } from '@/lib/size-context';

import { AccountMenuContent, SignInWaiting, useAccountMenuState } from './account-menu-content';

export interface TitlebarAccountControlsProps {
  agentRuntimeApi: AgentRuntimePort;
  onOpenAccount(): void;
  onOpenSettings(): void;
}

export function TitlebarAccountControls({
  agentRuntimeApi,
  onOpenAccount,
  onOpenSettings,
}: TitlebarAccountControlsProps) {
  const { account, credits, person, signedIn } = useAccountMenuState(agentRuntimeApi);

  const settingsButton = (
    <Tooltip content="Settings" side="bottom">
      <Button aria-label="Settings" onClick={onOpenSettings} size="icon-compact" variant="ghost">
        <SettingsIcon aria-hidden="true" />
      </Button>
    </Tooltip>
  );

  if (!person || !signedIn) {
    return (
      <SizeProvider size="compact">
        <div className="flex items-center gap-1">
          {settingsButton}
          <Button
            // A browser wait leaves the button live so clicking it reopens the
            // dialog on that wait (with Open page again and Stop waiting), and
            // keeps the action's name visible beside the spinner.
            disabled={account.loading || (!person && !account.loadFailed)}
            leadingIcon={account.signInPending ? SignInWaiting : UserRound}
            onClick={account.loadFailed ? account.retryAccount : () => account.signIn('titlebar')}
            size="compact"
            title={account.failure?.message}
            variant="ghost"
          >
            {account.loadFailed ? 'Retry' : 'Sign in'}
          </Button>
        </div>
      </SizeProvider>
    );
  }

  const label = accountLabel(person);
  return (
    <SizeProvider size="compact">
      <div className="flex items-center gap-1">
        {settingsButton}
        <DropdownMenu
          disabled={account.busy}
          onOpenChange={(open) => {
            if (open) void credits.refetch();
          }}
        >
          <DropdownTrigger
            render={
              <Button
                aria-label={`Account: ${label}`}
                leadingIcon={UserRound}
                size="compact"
                title={account.failure?.message}
                variant="ghost"
              >
                <span className="-my-1 block max-w-40 truncate py-1">{label}</span>
              </Button>
            }
          />
          <AccountMenuContent
            account={person}
            align="end"
            allowance={credits.isError ? undefined : credits.data}
            creditsError={credits.isError}
            label={label}
            onOpenAccount={onOpenAccount}
            onOpenSettings={onOpenSettings}
            onSignOut={() => account.signOut()}
            side="bottom"
          />
        </DropdownMenu>
      </div>
    </SizeProvider>
  );
}
