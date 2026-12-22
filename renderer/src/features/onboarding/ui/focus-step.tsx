/**
 * Step 2 (New project 1 of 2): Lightweight chip selector for focus areas plus
 * an optional short note, used to suggest templates and seed `context/me.md`.
 */
import {
  BarChart3,
  BookOpen,
  Briefcase,
  Calendar,
  Check,
  Code,
  FileText,
  Folder,
  Globe,
  Layers,
  Lightbulb,
  Mail,
  Megaphone,
  PenLine,
  Search,
  Sparkles,
  Users,
  type LucideIcon,
} from 'lucide-react';

import { Button } from '@/components/ui/button';
import { DialogDescription, DialogTitle } from '@/components/ui/dialog';
import { InputField, InputGroup } from '@/components/ui/input-group';
import type { OnboardingFocusId, OnboardingFocusOption } from '@/features/onboarding/domain/types';
import { focusRing } from '@/lib/focus-ring';
import { useShape } from '@/lib/shape-context';
import { cn } from '@/lib/utils';

const FOCUS_ICONS: Readonly<Record<string, LucideIcon>> = {
  megaphone: Megaphone,
  sparkles: Sparkles,
  briefcase: Briefcase,
  'file-text': FileText,
  search: Search,
  'pen-line': PenLine,
  'book-open': BookOpen,
  code: Code,
  'bar-chart': BarChart3,
  users: Users,
  calendar: Calendar,
  folder: Folder,
  lightbulb: Lightbulb,
  mail: Mail,
  globe: Globe,
  layers: Layers,
};

export interface FocusStepProps {
  readonly focusOptions: readonly OnboardingFocusOption[];
  readonly selected: readonly OnboardingFocusId[];
  readonly note: string;
  onToggle(id: OnboardingFocusId): void;
  onNoteChange(value: string): void;
  onBack(): void;
  onSkip(): void;
  onContinue(): void;
}

export function FocusStep({
  focusOptions,
  selected,
  note,
  onToggle,
  onNoteChange,
  onBack,
  onSkip,
  onContinue,
}: FocusStepProps) {
  const shape = useShape();

  return (
    <div className="flex flex-col">
      <div className="pr-8">
        <p className="text-caption font-medium text-muted-foreground">Step 1 of 2</p>
        <DialogTitle className="mt-1">What are you working on?</DialogTitle>
        <DialogDescription className="mt-1">
          Pick any that fit, or skip to choose templates yourself.
        </DialogDescription>
      </div>

      <div className="mt-5 flex flex-wrap gap-2" role="group" aria-label="Focus areas">
        {focusOptions.map((option) => {
          const Icon = (option.icon ? FOCUS_ICONS[option.icon] : undefined) ?? Sparkles;
          const isSelected = selected.includes(option.id);
          return (
            <button
              key={option.id}
              aria-pressed={isSelected}
              className={cn(
                'inline-flex cursor-pointer items-center gap-2 border px-3 py-2 text-body font-medium transition-colors duration-fast outline-none',
                shape.chip,
                focusRing(),
                isSelected
                  ? 'border-foreground bg-foreground text-background'
                  : 'border-border bg-surface-1 text-foreground hover:border-foreground/30 hover:bg-hover',
              )}
              onClick={() => onToggle(option.id)}
              type="button"
            >
              {isSelected ? (
                <Check aria-hidden="true" className="size-3.5 shrink-0" strokeWidth={2.25} />
              ) : (
                <Icon
                  aria-hidden="true"
                  className="size-3.5 shrink-0 text-muted-foreground"
                  strokeWidth={1.75}
                />
              )}
              <span>{option.label}</span>
            </button>
          );
        })}
      </div>

      <div className="mt-5">
        <InputGroup className="w-full">
          <InputField
            autoComplete="off"
            label="Note (optional)"
            maxLength={300}
            onChange={onNoteChange}
            placeholder="e.g. fantasy novel, exam prep, job hunt…"
            resting="outline"
            value={note}
          />
        </InputGroup>
      </div>

      <div className="mt-6 flex items-center justify-between gap-2">
        <Button onClick={onBack} type="button" variant="ghost">
          Back
        </Button>
        <div className="flex items-center gap-2">
          <Button onClick={onSkip} type="button" variant="ghost">
            Skip
          </Button>
          <Button onClick={onContinue} type="button">
            Continue
          </Button>
        </div>
      </div>
    </div>
  );
}
