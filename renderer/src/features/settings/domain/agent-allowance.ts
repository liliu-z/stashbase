import type { AgentAllowance } from './agent-catalog';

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
