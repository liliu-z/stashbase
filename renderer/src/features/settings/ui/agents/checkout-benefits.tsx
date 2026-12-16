import { Check } from 'lucide-react';
import { useId } from 'react';

import type { BillingPlan } from '@/features/settings/domain/billing';
import { accountDate } from '@/features/settings/domain/referrals';
import type { ReferralViewModel } from '@/features/settings/hooks/use-referrals';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export function CheckoutBenefits({
  plan,
  referrals,
}: {
  plan: BillingPlan;
  referrals: ReferralViewModel;
}) {
  const name = useId();
  const shape = useShape();
  const binding = referrals.data?.binding;
  const amount = new Intl.NumberFormat(undefined, {
    style: 'currency',
    currency: plan.currency,
  }).format(plan.amount / 100);
  const radioClass = focusRing(
    cn(
      'mt-0.5 size-4 shrink-0 cursor-pointer appearance-none border border-border bg-transparent transition-colors duration-fast outline-none checked:border-foreground checked:bg-foreground checked:shadow-[inset_0_0_0_3px_var(--card)]',
      shape.circle,
    ),
  );
  return (
    <fieldset className="mt-1 grid min-w-0 gap-2 text-caption">
      <legend className="mb-1 text-foreground">Choose a benefit for {plan.name} Checkout</legend>
      <label className="flex cursor-pointer items-start gap-2">
        <input
          checked={referrals.benefit === 'referral'}
          className={radioClass}
          name={name}
          onChange={() => referrals.choose('referral')}
          type="radio"
        />
        <span>
          Keep invitation rewards. This Checkout won’t accept promotion codes.
          {binding && (
            <span className="block text-muted-foreground">
              Qualifying payment by {accountDate(binding.paymentDeadlineAt)}.
            </span>
          )}
        </span>
      </label>
      <label className="flex cursor-pointer items-start gap-2">
        <input
          checked={referrals.benefit === 'discount'}
          className={radioClass}
          name={name}
          onChange={() => referrals.choose('discount')}
          type="radio"
        />
        <span>
          Use a discount code in Checkout. A redeemed discount replaces both invitation rewards.
        </span>
      </label>
      {referrals.showImmediate && (
        <label className="flex cursor-pointer items-start gap-2">
          <span className="relative mt-0.5 flex size-4 shrink-0 items-center justify-center">
            <input
              checked={referrals.immediate}
              className={focusRing(
                cn(
                  'peer size-4 cursor-pointer appearance-none border border-border bg-transparent transition-colors duration-fast outline-none checked:border-foreground checked:bg-foreground',
                  shape.mark,
                ),
              )}
              onChange={(event) => referrals.setImmediate(event.target.checked)}
              type="checkbox"
            />
            <Check
              aria-hidden="true"
              className="pointer-events-none absolute size-2.5 text-background opacity-0 transition-opacity duration-fast peer-checked:opacity-100"
              strokeWidth={2.5}
            />
          </span>
          <span>
            I agree to pay {amount} immediately before any discount. This Checkout starts paid
            access without a trial.
          </span>
        </label>
      )}
    </fieldset>
  );
}
