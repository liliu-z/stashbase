/**
 * The sidebar's account row, at the foot of the window's left column.
 *
 * Signed out it is one button that opens the sign-in dialog, where the
 * reader chooses email or Google; what the account is worth (the bundled
 * Agent's free credits) is stated in Settings → Account rather than inside
 * this row. It is the same dialog the Agents section opens, through the same
 * account, so the two entries can never disagree. While a browser sign-in
 * waits, the row keeps its name and turns its glyph into a spinner, and
 * opens the dialog on that wait. Signed in, the row leads with the same
 * person glyph as every other sidebar row, and its menu opens on the
 * initials disc, then the credits, Plans and billing (the plan in
 * Settings → Account), Sign-in methods, Settings, and sign-out.
 */
import { LoaderCircle, Settings as SettingsIcon, UserRound } from 'lucide-react';

import { DropdownMenu, DropdownTrigger } from '@/components/ui/dropdown';
import { SidebarMenuButton, SidebarMenuItem } from '@/components/ui/sidebar-menu';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import { accountLabel } from '@/features/settings/domain/account';
import type { IconComponentProps } from '@/lib/icon-context';
import { cn } from '@/lib/utils';
import { FailureNotice } from '@/shared/ui/failure-notice';

import { AccountMenuContent, useAccountMenuState } from './account-menu-content';

export interface SidebarAccountRowProps {
  agentRuntimeApi: AgentRuntimePort;
  /** Opens Settings — the menu is its sidebar home, not a standing row. */
  onOpenSettings(): void;
  /** Opens the subscription, which lives with the credits in Settings → Account. */
  onOpenAccount(): void;
}

/** The menu hangs off the account row and is read as the bottom of the left
 *  column, so its rows keep the sidebar's own geometry rather than the compact
 *  step's tighter menu spacing: the 8px inset and 8px glyph gap that
 *  sidebar-menu-button writes, around the same 14px glyph. Without it a menu
 *  row's label sat 6px left of the sidebar label directly beneath it. */
const SIDEBAR_ROW = 'gap-2 px-2';

/** The row's glyph while a browser sign-in waits: ongoing work is a spinner,
 *  never a dot, and the label keeps the action's name. */
function SignInWaiting({ className, ...props }: IconComponentProps) {
  return <LoaderCircle {...props} className={cn(className, 'motion-safe:animate-spin')} />;
}

export function SidebarAccountRow({
  agentRuntimeApi,
  onOpenAccount,
  onOpenSettings,
}: SidebarAccountRowProps) {
  const { account, credits, person, signedIn } = useAccountMenuState(agentRuntimeApi);

  if (!person || !signedIn) {
    return (
      <>
        {/* No account, no menu — Settings keeps a standing row so the
         *  complete local workspace stays reachable signed out. */}
        <SidebarMenuItem>
          <SidebarMenuButton icon={SettingsIcon} label="Settings" onClick={onOpenSettings} />
        </SidebarMenuItem>
        <SidebarMenuItem>
          <SidebarMenuButton
            // A browser wait leaves the row live: it opens the dialog on
            // that wait, which has the page again and Stop waiting.
            disabled={account.loading || (!person && !account.loadFailed)}
            icon={account.signInPending ? SignInWaiting : UserRound}
            // The row is the action and nothing else, the length of Gallery
            // and Settings above it. It used to carry the reason inline in a
            // second tone, which made the one row in the column that reads as
            // a sentence; the offer belongs where it is acted on, so Settings
            // → Account states it. The label is the row's name, so it needs no
            // hover hint repeating it; the failure under a Retry says what
            // failed.
            label={account.loadFailed ? 'Retry' : 'Sign in'}
            onClick={account.loadFailed ? account.retryAccount : account.signIn}
          />
          {account.failure && <FailureNotice className="px-2 pb-1" failure={account.failure} />}
        </SidebarMenuItem>
      </>
    );
  }

  const label = accountLabel(person);
  return (
    <SidebarMenuItem>
      <DropdownMenu
        disabled={account.busy}
        onOpenChange={(open) => {
          if (open) void credits.refetch();
        }}
      >
        <DropdownTrigger
          render={
            <SidebarMenuButton
              aria-label={`Account: ${label}`}
              label={label}
              // The same glyph as the signed-out row: the name beside it says
              // who, so the row needs no initials disc of its own, and it keeps
              // the column's glyph-and-label rhythm. The menu's header keeps
              // the disc, where it heads the account's details.
              icon={UserRound}
            />
          }
        />
        <AccountMenuContent
          account={person}
          align="start"
          allowance={credits.isError ? undefined : credits.data}
          creditsError={credits.isError}
          label={label}
          onOpenAccount={onOpenAccount}
          onOpenSettings={onOpenSettings}
          onSignOut={() => account.signOut()}
          rowClassName={SIDEBAR_ROW}
          side="top"
        />
      </DropdownMenu>
      {account.failure && <FailureNotice className="px-2 pb-1" failure={account.failure} />}
    </SidebarMenuItem>
  );
}
