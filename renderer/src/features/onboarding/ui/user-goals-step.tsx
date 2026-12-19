import { Check } from 'lucide-react';

import { Button } from '@/components/ui/button';
import { USER_GOALS, type OnboardingGoalId } from '@/features/onboarding/domain/types';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export interface UserGoalsStepProps {
  selected: readonly OnboardingGoalId[];
  onToggle(id: OnboardingGoalId): void;
  onBack(): void;
  onContinue(): void;
  onSkipStep(): void;
  onSkipOnboarding(): void;
  skipping?: boolean;
}

export function UserGoalsStep({
  selected,
  onToggle,
  onBack,
  onContinue,
  onSkipStep,
  onSkipOnboarding,
  skipping = false,
}: UserGoalsStepProps) {
  const shape = useShape();

  return (
    <div className="flex flex-col">
      <div>
        <h2 className="text-title font-semibold tracking-tight text-foreground">
          What would you like to accomplish with StashBase?
        </h2>
        <p className="mt-1.5 text-body text-muted-foreground">
          Pick any goals that fit your workflow, or skip this step.
        </p>
      </div>

      <div
        aria-label="Workspace goals"
        className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3"
        role="group"
      >
        {USER_GOALS.map((goal) => {
          const isSelected = selected.includes(goal.id);
          return (
            <button
              key={goal.id}
              aria-pressed={isSelected}
              className={cn(
                'flex cursor-pointer items-center justify-between gap-3 border px-3.5 py-3 text-left transition-colors duration-fast outline-none',
                shape.item,
                focusRing(),
                isSelected
                  ? 'border-foreground/40 bg-surface-3 shadow-surface-1'
                  : 'border-border bg-surface-2 hover:border-foreground/25 hover:bg-hover',
              )}
              onClick={() => onToggle(goal.id)}
              type="button"
            >
              <span className="text-body font-medium text-foreground">{goal.label}</span>
              <span
                aria-hidden="true"
                className={cn(
                  'flex size-5 shrink-0 items-center justify-center border transition-colors duration-fast',
                  shape.circle,
                  isSelected
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border bg-transparent text-transparent',
                )}
              >
                <Check className="size-3" strokeWidth={2.5} />
              </span>
            </button>
          );
        })}
      </div>

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <div className="flex items-center gap-2">
          <Button onClick={onBack} variant="ghost">
            Back
          </Button>
          <Button disabled={skipping} onClick={onSkipOnboarding} variant="ghost">
            Skip setup
          </Button>
        </div>
        <div className="flex items-center gap-2">
          <Button onClick={onSkipStep} variant="tertiary">
            Skip step
          </Button>
          <Button onClick={onContinue} variant="primary">
            Continue
          </Button>
        </div>
      </div>
    </div>
  );
}
