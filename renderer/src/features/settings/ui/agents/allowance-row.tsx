import {
  creditHoldDetail,
  formatCredits,
  reservedCreditsDetail,
} from '@/features/settings/domain/agent-allowance';
import type { AgentAllowance } from '@/features/settings/domain/agent-catalog';
import { accountDate } from '@/features/settings/domain/referrals';
import { ProgressBar, SettingsRow } from '@/features/settings/ui/rows';
import { clamp } from '@/shared/utils/clamp';

export function AllowanceRow({ allowance }: { allowance: AgentAllowance }) {
  const { creditBreakdown } = allowance;
  const percent = clamp(Math.round(allowance.remainingPercent), 0, 100);
  const windowEndsAt = creditBreakdown ? creditBreakdown.base.windowEndsAt : allowance.windowEndsAt;
  const refill = windowEndsAt
    ? `Refills ${accountDate(windowEndsAt)}`
    : 'Refills one month after first use';
  const reserved = reservedCreditsDetail(allowance);

  return (
    <SettingsRow
      as="li"
      title="Monthly base credits"
      trail={<span className="text-body text-muted-foreground">{percent}%</span>}
    >
      <div
        aria-label="Monthly base credits remaining"
        aria-valuemax={100}
        aria-valuemin={0}
        aria-valuenow={percent}
        role="meter"
      >
        <ProgressBar value={percent} />
      </div>
      {creditBreakdown ? (
        <div className="mt-2.5 space-y-1 text-caption text-muted-foreground">
          <p>{formatCredits(creditBreakdown.agentAvailableCredits)} Agent credits available</p>
          <dl className="grid gap-1">
            <div className="flex flex-wrap gap-x-2">
              <dt>Base</dt>
              <dd>
                {formatCredits(creditBreakdown.base.availableCredits)} available · {refill}
              </dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt>Bonus</dt>
              <dd>
                {formatCredits(creditBreakdown.bonus.availableCredits)} available
                {creditBreakdown.bonus.nextExpiry &&
                  ` · ${formatCredits(creditBreakdown.bonus.nextExpiry.availableCredits)} expires ${accountDate(creditBreakdown.bonus.nextExpiry.at)}`}
              </dd>
            </div>
            <div className="flex flex-wrap gap-x-2">
              <dt>In use</dt>
              <dd>{creditHoldDetail(creditBreakdown)}</dd>
            </div>
          </dl>
        </div>
      ) : (
        <p className="mt-2.5 text-caption text-muted-foreground">
          {reserved ? `${reserved} · ` : ''}
          {refill}
        </p>
      )}
    </SettingsRow>
  );
}
