import type { AgentAllowance } from './agent-catalog';

/** The ledger can still have spendable credits when the monthly percentage rounds to zero. */
export function agentCreditBalance({ creditBreakdown, remainingPercent }: AgentAllowance) {
  const available = creditBreakdown
    ? Number(creditBreakdown.agentAvailableCredits)
    : remainingPercent;
  if (available <= 0) {
    return { kind: 'exhausted', label: '0% of monthly credits left' } as const;
  }

  if (!creditBreakdown) return availableBalance('monthly', remainingPercent);

  const { base, bonus } = creditBreakdown;
  if (Number(base.availableCredits) > 0) {
    return availableBalance(
      'monthly',
      (100 * Number(base.availableCredits)) / Number(base.grantedCredits),
    );
  }
  return availableBalance(
    'bonus',
    (100 * Number(bonus.availableCredits)) / Number(bonus.entitlementCredits),
  );
}

function availableBalance(source: 'monthly' | 'bonus', percent: number) {
  if (!Number.isFinite(percent) || percent <= 0) return null;
  const amount = percent < 1 ? '<1' : Math.min(100, Math.round(percent));
  return { kind: 'available', label: `${amount}% of ${source} credits left` } as const;
}

export function reservedCreditsDetail(allowance: AgentAllowance): string | null {
  if (allowance.creditBreakdown) {
    const { base, bonus } = allowance.creditBreakdown;
    const held = [base, bonus].some(
      (source) => Number(source.reservedCredits) > 0 || Number(source.provisionalCredits) > 0,
    );
    return held ? 'Credits temporarily reserved' : null;
  }
  const percent = allowance.reservedPercent ?? 0;
  if (percent <= 0) return null;
  return `${percent < 1 ? '<1' : Math.round(percent)}% temporarily reserved`;
}

// The API publishes fixed-point credits. Remove display padding without
// passing their integral or fractional digits through floating point.
export function formatCredits(credits: string): string {
  return credits.replace(/\.?0+$/u, '');
}
