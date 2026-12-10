/**
 * Settings section allowing users to revisit and edit their saved onboarding
 * interests and goals locally, and launch the template recommendation wizard.
 */
import { Sparkles } from 'lucide-react';
import { useEffect, useState } from 'react';

import { Button } from '@/components/ui/button';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { OnboardingPort } from '@/features/onboarding/application/ports';
import {
  USER_GOALS,
  USER_INTERESTS,
  type OnboardingGoalId,
  type OnboardingInterestId,
} from '@/features/onboarding/domain/types';
import {
  useOnboardingPreferences,
  useUpdateOnboardingPreferences,
} from '@/features/onboarding/hooks/use-onboarding-preferences';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export interface OnboardingSettingsGroupProps {
  port: OnboardingPort;
  onStartSetupGuide?: () => void;
}

export function OnboardingSettingsGroup({
  port,
  onStartSetupGuide,
}: OnboardingSettingsGroupProps) {
  const shape = useShape();
  const { data: prefs } = useOnboardingPreferences(port);
  const update = useUpdateOnboardingPreferences(port);

  const [interests, setInterests] = useState<OnboardingInterestId[]>([]);
  const [otherInterest, setOtherInterest] = useState('');
  const [goals, setGoals] = useState<OnboardingGoalId[]>([]);
  const [dirty, setDirty] = useState(false);

  useEffect(() => {
    if (!prefs || dirty) return;
    setInterests([...prefs.interests]);
    setOtherInterest(prefs.otherInterest);
    setGoals([...prefs.goals]);
  }, [dirty, prefs]);

  if (!prefs) return null;

  const toggleInterest = (id: OnboardingInterestId) => {
    setDirty(true);
    setInterests((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const toggleGoal = (id: OnboardingGoalId) => {
    setDirty(true);
    setGoals((current) =>
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id],
    );
  };

  const save = async () => {
    await update.mutateAsync({
      interests,
      otherInterest,
      goals,
    });
    setDirty(false);
  };

  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-caption font-semibold text-foreground">
            Workspace personalization
          </h3>
          <p className="text-caption text-muted-foreground">
            Your interests and goals stay local to tailor template recommendations.
          </p>
        </div>
        {onStartSetupGuide && (
          <Button
            leadingIcon={Sparkles}
            onClick={onStartSetupGuide}
            size="compact"
            variant="tertiary"
          >
            Recommended templates
          </Button>
        )}
      </div>

      <div className={cn('flex flex-col gap-4 border border-border p-4', shape.panel)}>
        <div>
          <p className="text-caption font-medium text-foreground">What you&apos;re working on</p>
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Saved interests">
            {USER_INTERESTS.map((item) => {
              const selected = interests.includes(item.id);
              return (
                <Button
                  key={item.id}
                  aria-pressed={selected}
                  onClick={() => toggleInterest(item.id)}
                  size="compact"
                  variant={selected ? 'secondary' : 'tertiary'}
                >
                  {item.label}
                </Button>
              );
            })}
          </div>
          {interests.includes('other') && (
            <div className="mt-3">
              <InputGroup className="w-full" size="compact">
                <InputField
                  label="Other workflow"
                  maxLength={300}
                  onChange={(value) => {
                    setDirty(true);
                    setOtherInterest(value);
                  }}
                  placeholder="Describe your workflow"
                  resting="filled"
                  value={otherInterest}
                />
              </InputGroup>
            </div>
          )}
        </div>

        <div>
          <p className="text-caption font-medium text-foreground">Goals</p>
          <div className="mt-2 flex flex-wrap gap-1.5" role="group" aria-label="Saved goals">
            {USER_GOALS.map((goal) => {
              const selected = goals.includes(goal.id);
              return (
                <Button
                  key={goal.id}
                  aria-pressed={selected}
                  onClick={() => toggleGoal(goal.id)}
                  size="compact"
                  variant={selected ? 'secondary' : 'tertiary'}
                >
                  {goal.label}
                </Button>
              );
            })}
          </div>
        </div>

        <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
          <span className="text-caption text-muted-foreground" role="status">
            {update.isError
              ? 'Could not save preferences locally. Try again.'
              : update.isSuccess && !dirty
                ? 'Preferences saved locally.'
                : ''}
          </span>
          <Button
            disabled={!dirty || update.isPending}
            loading={update.isPending}
            onClick={() => void save()}
            size="compact"
            variant="primary"
          >
            Save preferences
          </Button>
        </div>
      </div>
    </section>
  );
}
