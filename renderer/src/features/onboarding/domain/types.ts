/**
 * Core domain types and option catalogs for personalized first-time onboarding.
 */
export type OnboardingInterestId =
  | 'building-in-public'
  | 'personal-brand'
  | 'content-creator'
  | 'freelancer-agency'
  | 'reporting-proposals'
  | 'research-analysis'
  | 'other';

export type OnboardingGoalId =
  | 'write-linkedin-posts'
  | 'share-building-in-public'
  | 'manage-clients'
  | 'prep-client-calls'
  | 'write-reports'
  | 'draft-proposals-updates'
  | 'analyze-market-competitors'
  | 'distill-research-docs';

export type OnboardingStepId = 'welcome' | 'interests' | 'goals' | 'recommendations' | 'workspace';

export interface OnboardingPreferences {
  readonly completed: boolean;
  readonly skipped: boolean;
  readonly step: OnboardingStepId;
  readonly interests: readonly OnboardingInterestId[];
  readonly otherInterest: string;
  readonly goals: readonly OnboardingGoalId[];
  readonly selectedTemplateIds: readonly string[];
  readonly workspaceName: string;
  readonly promptedAccounts?: readonly string[];
  readonly updatedAt: string | null;
}

export type InterestIconKey =
  | 'megaphone'
  | 'user-check'
  | 'sparkles'
  | 'briefcase'
  | 'file-text'
  | 'search'
  | 'sliders';

export interface UserInterestOption {
  readonly id: OnboardingInterestId;
  readonly label: string;
  readonly description: string;
  readonly icon: InterestIconKey;
}

export interface UserGoalOption {
  readonly id: OnboardingGoalId;
  readonly label: string;
}

export const USER_INTERESTS: readonly UserInterestOption[] = [
  {
    id: 'building-in-public',
    label: 'Building in Public',
    description: 'Sharing progress, learnings, and updates publicly.',
    icon: 'megaphone',
  },
  {
    id: 'personal-brand',
    label: 'Building a Personal Brand',
    description: 'Growing professional visibility and sharing posts in your own voice.',
    icon: 'user-check',
  },
  {
    id: 'content-creator',
    label: 'Content Creator',
    description: 'Turning work notes and rough ideas into consistent LinkedIn posts.',
    icon: 'sparkles',
  },
  {
    id: 'freelancer-agency',
    label: 'Freelancer / Agency',
    description: 'Managing clients, call notes, decisions, and recurring updates.',
    icon: 'briefcase',
  },
  {
    id: 'reporting-proposals',
    label: 'Writing Reports & Proposals',
    description: 'Drafting consistent reports, proposals, and status updates from raw files.',
    icon: 'file-text',
  },
  {
    id: 'research-analysis',
    label: 'Research & Competitor Analysis',
    description: 'Distilling PDFs, spreadsheets, and market research into cited notes.',
    icon: 'search',
  },
  {
    id: 'other',
    label: 'Other',
    description: 'Describe your workflow in a short optional note.',
    icon: 'sliders',
  },
];

export const USER_GOALS: readonly UserGoalOption[] = [
  { id: 'write-linkedin-posts', label: 'Write LinkedIn posts' },
  { id: 'share-building-in-public', label: 'Share building-in-public updates' },
  { id: 'manage-clients', label: 'Manage client work and actions' },
  { id: 'prep-client-calls', label: 'Prep client briefs & meeting notes' },
  { id: 'write-reports', label: 'Write consistent reports' },
  { id: 'draft-proposals-updates', label: 'Draft proposals & client updates' },
  { id: 'analyze-market-competitors', label: 'Run market or competitor analysis' },
  { id: 'distill-research-docs', label: 'Distill PDFs, spreadsheets & docs' },
];

/** Existing Templates entry shape consumed by the recommendation engine. */
export interface OnboardingTemplate {
  readonly id: string;
  readonly name: string;
  readonly category: string;
  readonly description: string;
  readonly about: string | null;
  readonly dir?: string;
  readonly sourceUrl?: string | null;
  readonly repo?: string;
  readonly screenshot: string | null;
}

export interface OnboardingRecommendation {
  readonly template: OnboardingTemplate;
  readonly reasons: readonly string[];
  readonly reason: string;
  readonly score: number;
}

export interface OnboardingWorkspaceSeed {
  readonly interests: readonly OnboardingInterestId[];
  readonly goals: readonly OnboardingGoalId[];
  readonly otherInterest: string;
}

interface CopiedOnboardingTemplate {
  readonly id: string;
  readonly name: string;
  readonly relativePath: string;
}

export interface CreatedOnboardingWorkspace {
  readonly path: string;
  readonly workspaceName: string;
  readonly copiedTemplates: readonly CopiedOnboardingTemplate[];
  readonly rootFiles: readonly string[];
}
