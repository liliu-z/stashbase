/**
 * Settings section allowing users to edit their saved onboarding interests and
 * goals, immediately generate recommended templates to select, and create one
 * unified modular workspace from those selections.
 */
import { Check, Eye, FolderOpen, Sparkles } from 'lucide-react';
import { useMemo, useState } from 'react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { OnboardingPort } from '@/features/onboarding/application/ports';
import { getRecommendedTemplates } from '@/features/onboarding/domain/recommendations';
import {
  USER_GOALS,
  USER_INTERESTS,
  type OnboardingGoalId,
  type OnboardingInterestId,
  type OnboardingPreferences,
  type OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import {
  useOnboardingPreferences,
  useUpdateOnboardingPreferences,
} from '@/features/onboarding/hooks/use-onboarding-preferences';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export interface OnboardingSettingsGroupProps {
  port: OnboardingPort;
  availableTemplates?: readonly OnboardingTemplate[];
  onPreviewTemplate?: (template: OnboardingTemplate) => void;
  onCreateWorkspace?: () => void;
  onStartSetupGuide?: () => void;
}

interface OnboardingDraft {
  interests: OnboardingInterestId[];
  otherInterest: string;
  goals: OnboardingGoalId[];
}

const EMPTY_TEMPLATES: readonly OnboardingTemplate[] = [];
const EMPTY_INTERESTS: readonly OnboardingInterestId[] = [];
const EMPTY_GOALS: readonly OnboardingGoalId[] = [];
const FALLBACK_PREFERENCES: OnboardingPreferences = {
  completed: false,
  skipped: false,
  step: 'welcome',
  interests: [],
  otherInterest: '',
  goals: [],
  selectedTemplateIds: [],
  workspaceName: 'My Workspace',
  promptedAccounts: [],
  updatedAt: null,
};

export function OnboardingSettingsGroup({
  port,
  availableTemplates = EMPTY_TEMPLATES,
  onPreviewTemplate,
  onCreateWorkspace,
  onStartSetupGuide,
}: OnboardingSettingsGroupProps) {
  const shape = useShape();
  const { data: prefsData, isLoading } = useOnboardingPreferences(port);
  const update = useUpdateOnboardingPreferences(port);
  const [draft, setDraft] = useState<OnboardingDraft | null>(null);
  const [browseAll, setBrowseAll] = useState(false);

  const prefs = prefsData ?? FALLBACK_PREFERENCES;

  const interests = useMemo(
    () => [...(draft?.interests ?? prefs.interests ?? EMPTY_INTERESTS)],
    [draft?.interests, prefs.interests],
  );
  const otherInterest = draft?.otherInterest ?? prefs.otherInterest ?? '';
  const goals = useMemo(
    () => [...(draft?.goals ?? prefs.goals ?? EMPTY_GOALS)],
    [draft?.goals, prefs.goals],
  );
  const dirty = draft !== null;

  const recommendations = useMemo(
    () => getRecommendedTemplates(interests, goals, availableTemplates, otherInterest),
    [availableTemplates, goals, interests, otherInterest],
  );

  if (isLoading && !prefsData) {
    return (
      <section className="flex flex-col gap-2">
        <h3 className="text-caption font-semibold text-foreground">Workspace personalization</h3>
        <p className="text-caption text-muted-foreground">Loading personalization preferences…</p>
      </section>
    );
  }

  const selectedTemplateIds = prefs.selectedTemplateIds;
  const hasSavedCriteria =
    prefs.interests.length > 0 || prefs.goals.length > 0 || prefs.selectedTemplateIds.length > 0;
  const showTemplatesSection = availableTemplates.length > 0 && hasSavedCriteria;
  const reasonById = new Map(recommendations.map((item) => [item.template.id, item.reason]));
  const showingAll = browseAll || recommendations.length === 0;
  const displayedTemplates = showingAll
    ? availableTemplates
    : recommendations.map((item) => item.template);

  const toggleInterest = (id: OnboardingInterestId) => {
    setDraft({
      interests: interests.includes(id)
        ? interests.filter((item) => item !== id)
        : [...interests, id],
      otherInterest,
      goals,
    });
  };

  const toggleGoal = (id: OnboardingGoalId) => {
    setDraft({
      interests,
      otherInterest,
      goals: goals.includes(id) ? goals.filter((item) => item !== id) : [...goals, id],
    });
  };

  const save = async () => {
    const nextSelected = recommendations.map((item) => item.template.id);
    await update.mutateAsync({
      interests,
      otherInterest,
      goals,
      selectedTemplateIds: nextSelected,
    });
    setDraft(null);
  };

  const toggleTemplate = (templateId: string) => {
    const nextSelected = selectedTemplateIds.includes(templateId)
      ? selectedTemplateIds.filter((id) => id !== templateId)
      : [...selectedTemplateIds, templateId];
    void update.mutateAsync({ selectedTemplateIds: nextSelected });
  };

  const displayedIds = displayedTemplates.map((template) => template.id);
  const allDisplayedSelected =
    displayedIds.length > 0 && displayedIds.every((id) => selectedTemplateIds.includes(id));

  const selectAllDisplayed = () => {
    const merged = [...new Set([...selectedTemplateIds, ...displayedIds])];
    void update.mutateAsync({ selectedTemplateIds: merged });
  };

  const clearTemplates = () => {
    void update.mutateAsync({ selectedTemplateIds: [] });
  };

  return (
    <section className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-caption font-semibold text-foreground">Workspace personalization</h3>
          <p className="text-caption text-muted-foreground">
            Select your interests and goals, save to generate templates, then pick modules for a
            unified workspace.
          </p>
        </div>
        {onStartSetupGuide && (
          <Button
            leadingIcon={Sparkles}
            onClick={onStartSetupGuide}
            size="compact"
            variant="tertiary"
          >
            Open setup wizard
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
                    setDraft({
                      interests,
                      otherInterest: value,
                      goals,
                    });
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
                ? 'Preferences saved. Templates updated below.'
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

      {showTemplatesSection && (
        <div
          aria-label="Generated templates"
          className={cn('flex flex-col gap-3 border border-border bg-surface-2 p-4', shape.panel)}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <p className="text-caption font-semibold text-foreground">Recommended templates</p>
              <Badge color={selectedTemplateIds.length > 0 ? 'green' : 'gray'} size="compact">
                {selectedTemplateIds.length} selected
              </Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              {displayedTemplates.length > 0 && (
                <Button
                  disabled={allDisplayedSelected || update.isPending}
                  onClick={selectAllDisplayed}
                  size="compact"
                  variant="tertiary"
                >
                  Select all
                </Button>
              )}
              <Button
                disabled={selectedTemplateIds.length === 0 || update.isPending}
                onClick={clearTemplates}
                size="compact"
                variant="ghost"
              >
                Deselect all
              </Button>
              {recommendations.length > 0 && (
                <Button
                  leadingIcon={FolderOpen}
                  onClick={() => setBrowseAll((current) => !current)}
                  size="compact"
                  variant="tertiary"
                >
                  {browseAll ? 'Show recommended' : `Browse all (${availableTemplates.length})`}
                </Button>
              )}
            </div>
          </div>

          {recommendations.length === 0 && (
            <p className="text-caption text-muted-foreground">
              No specific template matched those criteria. You can select any template below or
              create a starter workspace.
            </p>
          )}

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {displayedTemplates.map((template) => {
              const selected = selectedTemplateIds.includes(template.id);
              const reason = reasonById.get(template.id) ?? null;
              return (
                <div
                  key={template.id}
                  className={cn(
                    'flex flex-col justify-between gap-2.5 border p-3',
                    shape.panel,
                    selected
                      ? 'border-foreground/40 bg-surface-3 shadow-surface-2'
                      : 'border-border bg-surface-1',
                  )}
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <span className="text-body font-medium text-foreground">{template.name}</span>
                      <Badge className="shrink-0 capitalize" color="gray" size="compact">
                        {template.category}
                      </Badge>
                    </div>
                    <p className="mt-1 text-caption text-muted-foreground">
                      {template.description}
                    </p>
                    {reason && <p className="mt-1.5 text-caption text-foreground/80">{reason}</p>}
                  </div>
                  <div className="flex items-center justify-between gap-2 border-t border-border pt-2">
                    {onPreviewTemplate ? (
                      <Button
                        aria-label={`Preview ${template.name}`}
                        leadingIcon={Eye}
                        onClick={() => onPreviewTemplate(template)}
                        size="compact"
                        variant="ghost"
                      >
                        Preview
                      </Button>
                    ) : (
                      <span />
                    )}
                    <Button
                      aria-pressed={selected}
                      {...(selected ? { leadingIcon: Check } : {})}
                      onClick={() => toggleTemplate(template.id)}
                      size="compact"
                      variant={selected ? 'secondary' : 'tertiary'}
                    >
                      {selected ? 'Selected' : 'Select'}
                    </Button>
                  </div>
                </div>
              );
            })}
          </div>

          {onCreateWorkspace && (
            <div className="flex items-center justify-between gap-2 border-t border-border pt-3">
              <p className="text-caption text-muted-foreground">
                Selected templates combine into one project with one shared profile, while each
                module keeps its own context.
              </p>
              <Button
                disabled={dirty || update.isPending}
                onClick={onCreateWorkspace}
                size="compact"
                variant="primary"
              >
                {selectedTemplateIds.length > 0
                  ? `Create unified workspace (${selectedTemplateIds.length})`
                  : 'Create starter workspace'}
              </Button>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
