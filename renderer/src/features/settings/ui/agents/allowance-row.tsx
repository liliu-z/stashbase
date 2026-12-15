import {
  creditPercentLabel,
  monthlyCreditPercent,
  formatCredits,
  reservedCreditsDetail,
} from '@/features/settings/domain/agent-allowance';
import type { AgentAllowance } from '@/features/settings/domain/agent-catalog';
import { accountDate } from '@/features/settings/domain/referrals';
import { ProgressBar, SettingsRow } from '@/features/settings/ui/rows';

export function AllowanceRow({ allowance }: { allowance: AgentAllowance }) {
  const { creditBreakdown } = allowance;
  const percent = monthlyCreditPercent(allowance);
  const windowEndsAt = creditBreakdown ? creditBreakdown.base.windowEndsAt : allowance.windowEndsAt;
  const refill = windowEndsAt
    ? `Refills ${accountDate(windowEndsAt)}`
    : 'Refills one month after first use';
  const reserved = reservedCreditsDetail(allowance);
  const bonus = creditBreakdown?.bonus;

  return (
    <SettingsRow
      as="li"
      title="Monthly base credits"
      trail={<span className="text-body text-muted-foreground">{creditPercentLabel(percent)}</span>}
    >
      <div
        aria-label="Monthly base credits remaining"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        aria-valuetext={creditPercentLabel(percent)}
        role="meter"
      >
        <ProgressBar value={percent} />
      </div>
      <div className="mt-2.5 space-y-1 text-caption text-muted-foreground">
        <p>{refill}</p>
        {bonus && Number(bonus.availableCredits) > 0 && (
          <p>
            {formatCredits(bonus.availableCredits)} bonus credits
            {bonus.nextExpiry && ` · Next expiry ${accountDate(bonus.nextExpiry.at)}`}
          </p>
        )}
        {reserved && <p>{reserved}</p>}
      </div>
    </SettingsRow>
  );
}
