import type { AgentAllowance } from './agent-catalog';

/** Keep non-zero balances visible in the account menu, settings and chat. */
export function creditPercentLabel(percent: number): string {
  if (percent > 0 && percent < 1) return '<1%';
  return `${Math.max(0, Math.min(100, Math.round(percent)))}%`;
}

export function monthlyCreditPercent({
  creditBreakdown,
  remainingPercent,
}: AgentAllowance): number {
  const base = creditBreakdown?.base;
  const percent =
    base && Number(base.grantedCredits) > 0
      ? (100 * Number(base.availableCredits)) / Number(base.grantedCredits)
      : remainingPercent;
  if (percent > 0 && percent < 1) return percent;
  return Math.max(0, Math.min(100, Math.round(percent)));
}

/** The ledger can still have spendable credits when the monthly percentage rounds to zero. */
export function agentCreditBalance(allowance: AgentAllowance) {
  const { creditBreakdown, remainingPercent } = allowance;
  const available = creditBreakdown
    ? Number(creditBreakdown.agentAvailableCredits)
    : remainingPercent;
  if (available <= 0) {
    return { kind: 'exhausted', label: '0% of monthly credits left' } as const;
  }

  const monthly = monthlyCreditPercent(allowance);
  if (monthly > 0 || !creditBreakdown) return availableBalance('monthly', monthly);

  const { bonus } = creditBreakdown;
  return availableBalance(
    'bonus',
    (100 * Number(bonus.availableCredits)) / Number(bonus.entitlementCredits),
  );
}

function availableBalance(source: 'monthly' | 'bonus', percent: number) {
  if (!Number.isFinite(percent) || percent <= 0) return null;
  return {
    kind: 'available',
    label: `${creditPercentLabel(percent)} of ${source} credits left`,
  } as const;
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
  return `${creditPercentLabel(percent)} temporarily reserved`;
}

// The API publishes fixed-point credits. Remove display padding without
// passing their integral or fractional digits through floating point.
export function formatCredits(credits: string): string {
  return credits.replace(/\.?0+$/u, '');
}
