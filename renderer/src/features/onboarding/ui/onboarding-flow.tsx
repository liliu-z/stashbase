/**
 * Multi-step personalized onboarding container with progress indicator,
 * subtle motion transitions, and optional template preview slot.
 */
import { motion } from 'framer-motion';
import { useState, type ReactNode } from 'react';

import type { OnboardingPort } from '@/features/onboarding/application/ports';
import type {
  OnboardingPreferences,
  OnboardingStepId,
  OnboardingTemplate,
} from '@/features/onboarding/domain/types';
import {
  useOnboardingFlow,
  type OnboardingFlowStage,
  type OnboardingFolderPicker,
} from '@/features/onboarding/hooks/use-onboarding';
import { useShape } from '@/lib/shape-context';
import { spring } from '@/lib/springs';
import { useMotionTier } from '@/lib/use-motion-tier';
import { cn } from '@/lib/utils';

import { OnboardingCompletion } from './onboarding-completion';
import { TemplateRecommendationsStep } from './template-recommendations-step';
import { UserGoalsStep } from './user-goals-step';
import { UserInterestsStep } from './user-interests-step';
import { WelcomeStep } from './welcome-step';
import { WorkspaceSetupStep } from './workspace-setup-step';

export interface OnboardingPreviewContext {
  template: OnboardingTemplate;
  selected: boolean;
  onToggleSelect(): void;
  onClose(): void;
}

export interface OnboardingFlowProps {
  port: OnboardingPort;
  folderPicker: OnboardingFolderPicker;
  availableTemplates: readonly OnboardingTemplate[];
  initialPreferences: OnboardingPreferences | null;
  initialStage?: OnboardingStepId | undefined;
  accountEmail?: string | null | undefined;
  onEnterWorkspace(folderPath: string, signal: AbortSignal): Promise<void>;
  onSkipComplete?: (() => void) | undefined;
  onWorkspaceRegistered?: (() => void) | undefined;
  renderPreview?: ((context: OnboardingPreviewContext) => ReactNode) | undefined;
}

const PROGRESS_STEPS: readonly { id: OnboardingStepId; number: number; label: string }[] = [
  { id: 'interests', number: 1, label: 'Interests' },
  { id: 'goals', number: 2, label: 'Goals' },
  { id: 'recommendations', number: 3, label: 'Templates' },
  { id: 'workspace', number: 4, label: 'Workspace' },
];

function stepNumberFor(stage: OnboardingFlowStage): number | null {
  return PROGRESS_STEPS.find((item) => item.id === stage)?.number ?? null;
}

export function OnboardingFlow({
  port,
  folderPicker,
  availableTemplates,
  initialPreferences,
  initialStage,
  accountEmail,
  onEnterWorkspace,
  onSkipComplete,
  onWorkspaceRegistered,
  renderPreview,
}: OnboardingFlowProps) {
  const shape = useShape();
  const arrive = useMotionTier(spring.moderate);
  const [previewTemplateId, setPreviewTemplateId] = useState<string | null>(null);

  const flow = useOnboardingFlow({
    port,
    folderPicker,
    availableTemplates,
    initialPreferences,
    initialStage,
    accountEmail,
    onEnterWorkspace,
    onSkipComplete,
    onWorkspaceRegistered,
  });

  const activeStepNumber = stepNumberFor(flow.stage);
  const previewTemplate = previewTemplateId
    ? (availableTemplates.find((candidate) => candidate.id === previewTemplateId) ?? null)
    : null;

  return (
    <div className="flex h-full flex-col overflow-y-auto px-6 py-10">
      <main className="my-auto flex w-full flex-col items-center">
        <div
          className={cn(
            'w-full max-w-3xl border border-border bg-surface-2 p-6 shadow-surface-2 sm:p-8',
            shape.card,
          )}
        >
          {activeStepNumber !== null && (
            <nav aria-label="Onboarding progress" className="mb-6">
              <div className="flex items-center justify-between gap-2 text-caption text-muted-foreground">
                <span className="font-medium text-foreground">
                  Step {activeStepNumber} of {PROGRESS_STEPS.length}
                </span>
                <span>{PROGRESS_STEPS[activeStepNumber - 1]?.label}</span>
              </div>
              <div className="mt-2 grid grid-cols-4 gap-2" role="list">
                {PROGRESS_STEPS.map((item) => {
                  const done = item.number <= activeStepNumber;
                  return (
                    <div
                      key={item.id}
                      aria-current={item.number === activeStepNumber ? 'step' : undefined}
                      className={cn(
                        'h-1.5 transition-colors duration-fast',
                        shape.circle,
                        done ? 'bg-foreground' : 'bg-border',
                      )}
                      role="listitem"
                      title={`Step ${item.number}: ${item.label}`}
                    />
                  );
                })}
              </div>
            </nav>
          )}

          <motion.div
            key={flow.stage}
            animate={{ opacity: 1, y: 0 }}
            initial={{ opacity: 0, y: 6 }}
            transition={arrive}
          >
            {flow.stage === 'welcome' && (
              <WelcomeStep
                onGetStarted={() => flow.goToStage('interests')}
                onSkip={() => void flow.skipOnboarding()}
              />
            )}

            {flow.stage === 'interests' && (
              <UserInterestsStep
                onBack={() => flow.goToStage('welcome')}
                onContinue={() => flow.goToStage('goals')}
                onOtherInterestChange={flow.setOtherInterest}
                onSkip={() => void flow.skipOnboarding()}
                onToggle={flow.toggleInterest}
                otherInterest={flow.otherInterest}
                selected={flow.interests}
              />
            )}

            {flow.stage === 'goals' && (
              <UserGoalsStep
                onBack={() => flow.goToStage('interests')}
                onContinue={flow.enterRecommendations}
                onSkipOnboarding={() => void flow.skipOnboarding()}
                onSkipStep={flow.enterRecommendations}
                onToggle={flow.toggleGoal}
                selected={flow.goals}
              />
            )}

            {flow.stage === 'recommendations' && (
              <TemplateRecommendationsStep
                availableTemplates={flow.availableTemplates}
                onBack={() => flow.goToStage('goals')}
                onClearSelection={flow.clearSelectedTemplates}
                onContinue={() => flow.goToStage('workspace')}
                onPreview={(template) => setPreviewTemplateId(template.id)}
                onSelectAll={flow.selectTemplates}
                onSkip={() => void flow.skipOnboarding()}
                onToggleTemplate={flow.toggleTemplate}
                recommendations={flow.recommendations}
                selectedTemplateIds={flow.selectedTemplateIds}
              />
            )}

            {flow.stage === 'workspace' && (
              <WorkspaceSetupStep
                creating={flow.creating}
                failure={flow.failure}
                location={flow.location}
                locationLoaded={flow.locationLoaded}
                onBack={() => flow.goToStage('recommendations')}
                onChooseLocation={() => void flow.chooseLocation()}
                onCreate={() => void flow.createWorkspace()}
                onSkip={() => void flow.skipOnboarding()}
                onWorkspaceNameChange={flow.setWorkspaceName}
                selectedTemplates={flow.selectedTemplates}
                workspaceName={flow.workspaceName}
                workspaceNameIssue={flow.workspaceNameIssue}
              />
            )}

            {flow.stage === 'completion' && flow.createdWorkspace && (
              <OnboardingCompletion
                failure={flow.failure}
                onOpenWorkspace={() => void flow.openCreatedWorkspace()}
                opening={flow.opening}
                workspace={flow.createdWorkspace}
              />
            )}
          </motion.div>
        </div>
      </main>

      {previewTemplate &&
        renderPreview?.({
          template: previewTemplate,
          selected: flow.selectedTemplateIds.includes(previewTemplate.id),
          onToggleSelect: () => flow.toggleTemplate(previewTemplate.id),
          onClose: () => setPreviewTemplateId(null),
        })}
    </div>
  );
}
