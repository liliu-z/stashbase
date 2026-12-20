/**
 * Step 1 of 4: Multi-select cards for user interests plus optional custom
 * workflow text when "Other" is selected.
 */
import {
  Briefcase,
  Check,
  FileText,
  Megaphone,
  Search,
  SlidersHorizontal,
  Sparkles,
  UserCheck,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { InputField, InputGroup } from '@/components/ui/input-group';
import {
  USER_INTERESTS,
  type InterestIconKey,
  type OnboardingInterestId,
} from '@/features/onboarding/domain/types';
import { focusRing } from '@/lib/focus-ring';
import type { IconComponent } from '@/lib/icon-context';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

const INTEREST_ICONS: Readonly<Record<InterestIconKey, IconComponent>> = {
  megaphone: Megaphone,
  'user-check': UserCheck,
  sparkles: Sparkles,
  briefcase: Briefcase,
  'file-text': FileText,
  search: Search,
  sliders: SlidersHorizontal,
};

export interface UserInterestsStepProps {
  selected: readonly OnboardingInterestId[];
  otherInterest: string;
  onToggle(id: OnboardingInterestId): void;
  onOtherInterestChange(value: string): void;
  onBack(): void;
  onContinue(): void;
  onSkip(): void;
  skipping?: boolean;
}

export function UserInterestsStep({
  selected,
  otherInterest,
  onToggle,
  onOtherInterestChange,
  onBack,
  onContinue,
  onSkip,
  skipping = false,
}: UserInterestsStepProps) {
  const shape = useShape();
  const otherSelected = selected.includes('other');

  return (
    <div className="flex flex-col">
      <div>
        <h2 className="text-title font-semibold tracking-tight text-foreground">
          What best describes what you&apos;re working on?
        </h2>
        <p className="mt-1.5 text-body text-muted-foreground">
          Select as many as apply — you can combine creator, client work, reporting, and research.
        </p>
      </div>

      <div
        aria-label="Work interests"
        className="mt-6 grid grid-cols-1 gap-3 sm:grid-cols-2"
        role="group"
      >
        {USER_INTERESTS.map((option) => {
          const Icon = INTEREST_ICONS[option.icon];
          const isSelected = selected.includes(option.id);
          return (
            <button
              key={option.id}
              aria-pressed={isSelected}
              className={cn(
                'flex cursor-pointer items-start gap-3.5 border p-4 text-left transition-colors duration-fast outline-none',
                shape.panel,
                focusRing(),
                isSelected
                  ? 'border-foreground/40 bg-surface-3 shadow-surface-2'
                  : 'border-border bg-surface-2 hover:border-foreground/25 hover:bg-hover',
              )}
              onClick={() => onToggle(option.id)}
              type="button"
            >
              <span
                className={cn(
                  'mt-0.5 flex size-9 shrink-0 items-center justify-center border transition-colors duration-fast',
                  shape.item,
                  isSelected
                    ? 'border-foreground bg-foreground text-background'
                    : 'border-border bg-surface-3 text-muted-foreground',
                )}
              >
                <Icon aria-hidden="true" className="size-4" strokeWidth={1.75} />
              </span>

              <span className="min-w-0 flex-1">
                <span className="flex items-center justify-between gap-2">
                  <span className="text-body font-medium text-foreground">{option.label}</span>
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
                </span>
                <span className="mt-1 block text-caption leading-snug text-muted-foreground">
                  {option.description}
                </span>
              </span>
            </button>
          );
        })}
      </div>

      {otherSelected && (
        <div className="mt-4">
          <InputGroup className="w-full" size="default">
            <InputField
              label="Describe your workflow (optional)"
              maxLength={300}
              onChange={onOtherInterestChange}
              placeholder="e.g., academic writing, product research, technical docs"
              resting="filled"
              value={otherInterest}
            />
          </InputGroup>
        </div>
      )}

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <Button onClick={onBack} variant="ghost">
          Back
        </Button>
        <div className="flex items-center gap-2">
          <Button disabled={skipping} onClick={onSkip} variant="ghost">
            Skip
          </Button>
          <Button onClick={onContinue} variant="primary">
            Continue
          </Button>
        </div>
      </div>
    </div>
  );
}
