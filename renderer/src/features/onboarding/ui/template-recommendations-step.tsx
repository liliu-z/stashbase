/**
 * Step 3 of 4: Display the four built-in modules, preselecting and labeling
 * the top 2-3 matches as "Recommended" while letting the user toggle any
 * module or select all.
 */
import { Check, Eye } from 'lucide-react';

import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import {
  filterValidOnboardingModuleIds,
  orderOnboardingModules,
} from '@/features/onboarding/domain/recommendations';
import type {
  OnboardingRecommendation,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

export interface TemplateRecommendationsStepProps {
  recommendations: readonly OnboardingRecommendation[];
  availableTemplates: readonly OnboardingTemplate[];
  selectedTemplateIds: readonly string[];
  onToggleTemplate(templateId: string): void;
  onSelectAll(templateIds: readonly string[]): void;
  onClearSelection(): void;
  onPreview(template: OnboardingTemplate): void;
  onBack(): void;
  onContinue(): void;
  onSkip(): void;
  skipping?: boolean;
}

function TemplateOptionCard({
  template,
  reason,
  recommended,
  selected,
  onToggle,
  onPreview,
}: {
  template: OnboardingTemplate;
  reason: string | null;
  recommended: boolean;
  selected: boolean;
  onToggle(): void;
  onPreview(): void;
}) {
  const shape = useShape();
  return (
    <div
      className={cn(
        'flex flex-col justify-between gap-4 border p-4 transition-colors duration-fast',
        shape.panel,
        selected
          ? 'border-foreground/40 bg-surface-3 shadow-surface-2'
          : 'border-border bg-surface-2',
      )}
    >
      <div>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-1.5">
              <Badge className="capitalize" color="gray" size="compact">
                {template.category}
              </Badge>
              {recommended && (
                <Badge color="blue" size="compact">
                  Recommended
                </Badge>
              )}
            </div>
            <h3 className="mt-2 text-body font-semibold text-foreground">{template.name}</h3>
          </div>
          {selected && (
            <Badge className="shrink-0" color="green" size="compact">
              Selected
            </Badge>
          )}
        </div>

        <p className="mt-1.5 text-caption leading-relaxed text-muted-foreground">
          {template.description}
        </p>

        {reason && <p className="mt-2.5 text-caption leading-snug text-foreground/80">{reason}</p>}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <Button
          aria-label={`Preview ${template.name}`}
          leadingIcon={Eye}
          onClick={onPreview}
          size="compact"
          variant="ghost"
        >
          Preview
        </Button>
        <Button
          aria-pressed={selected}
          {...(selected ? { leadingIcon: Check } : {})}
          onClick={onToggle}
          size="compact"
          variant={selected ? 'secondary' : 'tertiary'}
        >
          {selected ? 'Selected' : 'Select'}
        </Button>
      </div>
    </div>
  );
}

export function TemplateRecommendationsStep({
  recommendations,
  availableTemplates,
  selectedTemplateIds,
  onToggleTemplate,
  onSelectAll,
  onClearSelection,
  onPreview,
  onBack,
  onContinue,
  onSkip,
  skipping = false,
}: TemplateRecommendationsStepProps) {
  const shape = useShape();
  const reasonById = new Map(recommendations.map((item) => [item.template.id, item.reason]));
  const { displayedTemplates, recommendedIds } = orderOnboardingModules(
    recommendations,
    availableTemplates,
  );
  const displayedIds = displayedTemplates.map((template) => template.id);
  const selectedIds = filterValidOnboardingModuleIds(selectedTemplateIds, displayedTemplates);
  const selectedCount = selectedIds.length;
  const allDisplayedSelected = displayedIds.length > 0 && selectedCount === displayedIds.length;

  return (
    <div className="flex flex-col">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-title font-semibold tracking-tight text-foreground">
            Here are some templates to get you started
          </h2>
          <p className="mt-1.5 text-body text-muted-foreground">
            {recommendations.length > 0
              ? `Your top matches are preselected and labeled Recommended. Toggle any module or choose Select all to combine all ${displayedTemplates.length}.`
              : `Choose any of the ${displayedTemplates.length} modules below to build your workspace, or choose Select all.`}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {displayedTemplates.length > 0 && (
            <Badge color={selectedCount > 0 ? 'green' : 'gray'} size="compact">
              {selectedCount} of {displayedTemplates.length} selected
            </Badge>
          )}
          {displayedTemplates.length > 0 && (
            <Button
              disabled={allDisplayedSelected}
              onClick={() => onSelectAll(displayedIds)}
              size="compact"
              variant="tertiary"
            >
              Select all
            </Button>
          )}
          <Button
            disabled={selectedCount === 0}
            onClick={onClearSelection}
            size="compact"
            variant="ghost"
          >
            Deselect all
          </Button>
        </div>
      </div>

      {recommendations.length === 0 && (
        <div
          className={cn(
            'mt-4 border border-border bg-surface-2 px-4 py-3 text-caption text-muted-foreground',
            shape.panel,
          )}
        >
          No interests or goals were selected, so nothing is preselected. Pick any module below or
          continue with the standard StashBase starter.
        </div>
      )}

      <div className="mt-5 grid grid-cols-1 gap-3.5 sm:grid-cols-2">
        {displayedTemplates.map((template) => (
          <TemplateOptionCard
            key={template.id}
            onPreview={() => onPreview(template)}
            onToggle={() => onToggleTemplate(template.id)}
            reason={reasonById.get(template.id) ?? null}
            recommended={recommendedIds.has(template.id)}
            selected={selectedIds.includes(template.id)}
            template={template}
          />
        ))}
      </div>

      <div className="mt-8 flex flex-wrap items-center justify-between gap-3 border-t border-border pt-5">
        <Button onClick={onBack} variant="ghost">
          Back
        </Button>
        <div className="flex flex-wrap items-center gap-2">
          <Button disabled={skipping} onClick={onSkip} variant="ghost">
            Skip
          </Button>
          <Button onClick={onContinue} variant="primary">
            {selectedCount === 0
              ? 'Continue without templates'
              : `Continue (${selectedCount} selected)`}
          </Button>
        </div>
      </div>
    </div>
  );
}
