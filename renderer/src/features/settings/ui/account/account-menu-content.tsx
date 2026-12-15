/** Shared signed-in account dropdown content for the sidebar footer and the
 *  Welcome titlebar. */
import { useQuery } from '@tanstack/react-query';
import {
  CreditCard,
  Gauge,
  KeyRound,
  LoaderCircle,
  LogOut,
  Settings as SettingsIcon,
} from 'lucide-react';

import { DropdownContent, DropdownLabel, DropdownSeparator } from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import type { AgentRuntimePort } from '@/features/settings/application/ports';
import { agentAllowanceQuery } from '@/features/settings/application/queries';
import type { HostedAccount } from '@/features/settings/domain/account';
import {
  creditPercentLabel,
  monthlyCreditPercent,
  formatCredits,
} from '@/features/settings/domain/agent-allowance';
import type { AgentAllowance } from '@/features/settings/domain/agent-catalog';
import { useAccountView } from '@/features/settings/hooks/account-context';
import { ProgressBar } from '@/features/settings/ui/rows';
import type { IconComponentProps } from '@/lib/icon-context';
import { useSize } from '@/lib/size-context';
import { cn } from '@/lib/utils';
import { useWindowFocus } from '@/shared/runtime/use-window-focus';

import { AccountAvatar } from './account-avatar';

/** The control's glyph while a browser sign-in waits: ongoing work is a spinner,
 *  never a dot, and the label keeps the action's name. */
export function SignInWaiting({ className, ...props }: IconComponentProps) {
  return <LoaderCircle {...props} className={cn(className, 'motion-safe:animate-spin')} />;
}

export function useAccountMenuState(agentRuntimeApi: AgentRuntimePort) {
  const account = useAccountView();
  const person = account.account;
  const signedIn = person?.signedIn ?? false;
  const credits = useQuery({
    ...agentAllowanceQuery(agentRuntimeApi, person?.generation),
    enabled: signedIn,
  });

  useWindowFocus(credits.refetch, signedIn);

  return { account, credits, person, signedIn };
}

export interface AccountMenuContentProps {
  account: HostedAccount;
  align: 'start' | 'end';
  allowance: AgentAllowance | undefined;
  creditsError: boolean;
  label: string;
  onOpenAccount(): void;
  onOpenSettings(): void;
  onSignOut(): void;
  rowClassName?: string;
  side: 'top' | 'bottom';
}

export function AccountMenuContent({
  account,
  align,
  allowance,
  creditsError,
  label,
  onOpenAccount,
  onOpenSettings,
  onSignOut,
  rowClassName,
  side,
}: AccountMenuContentProps) {
  const sizeClasses = useSize();
  const percent = allowance ? monthlyCreditPercent(allowance) : null;
  const bonus = allowance?.creditBreakdown?.bonus.availableCredits;

  return (
    <DropdownContent align={align} className="w-72" side={side}>
      <DropdownLabel className="flex items-center gap-2.5 text-foreground">
        <AccountAvatar account={account} size={32} />
        <span className="min-w-0">
          <span className="block truncate font-medium">{label}</span>
          {account.email && account.email !== label && (
            <span className="block truncate text-muted-foreground">{account.email}</span>
          )}
        </span>
      </DropdownLabel>
      <DropdownSeparator />
      <DropdownLabel>
        <span
          className={cn(
            'flex items-center justify-between gap-3 text-foreground',
            sizeClasses.text,
          )}
        >
          <span className="flex items-center gap-2 font-medium">
            <Gauge
              aria-hidden="true"
              className="text-muted-foreground"
              size={sizeClasses.icon}
              strokeWidth={1.5}
            />
            Monthly base credits
          </span>
          <span className="text-muted-foreground">
            {percent !== null ? creditPercentLabel(percent) : creditsError ? 'Unavailable' : '…'}
          </span>
        </span>
        {percent !== null && (
          <div
            aria-label="Monthly base credits remaining"
            aria-valuemax={100}
            aria-valuemin={0}
            aria-valuenow={percent}
            aria-valuetext={creditPercentLabel(percent)}
            className="mt-1.5"
            role="meter"
          >
            <ProgressBar value={percent} />
          </div>
        )}
        {bonus && Number(bonus) > 0 && (
          <span className="mt-1.5 block text-muted-foreground">
            {formatCredits(bonus)} bonus credits
          </span>
        )}
      </DropdownLabel>
      <MenuItem
        className={rowClassName}
        icon={CreditCard}
        label="Plans and billing"
        onSelect={onOpenAccount}
      />
      <DropdownSeparator />
      <MenuItem
        className={rowClassName}
        icon={KeyRound}
        label="Sign-in methods"
        onSelect={onOpenAccount}
      />
      <MenuItem
        className={rowClassName}
        icon={SettingsIcon}
        label="Settings"
        onSelect={onOpenSettings}
      />
      <MenuItem className={rowClassName} icon={LogOut} label="Sign out" onSelect={onSignOut} />
    </DropdownContent>
  );
}
