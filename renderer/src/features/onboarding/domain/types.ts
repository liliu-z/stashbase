/**
 * Core domain types and option catalogs for personalized first-time onboarding.
 */
export type OnboardingInterestId =
  | 'building-in-public'
  | 'content-creator'
  | 'personal-brand'
  | 'founder'
  | 'seo-blog'
  | 'developer'
  | 'other';

export type OnboardingGoalId =
  | 'write-linkedin-posts'
  | 'create-social-content'
  | 'plan-manage-content'
  | 'write-seo-articles'
  | 'document-software-architecture'
  | 'organize-project-research'
  | 'manage-recurring-workflows'
  | 'create-professional-documents'
  | 'track-startup-progress';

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
  | 'sparkles'
  | 'user-check'
  | 'rocket'
  | 'file-text'
  | 'code'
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
    description: 'Sharing progress, learnings and product updates publicly.',
    icon: 'megaphone',
  },
  {
    id: 'content-creator',
    label: 'Content Creator',
    description: 'Creating social media posts, newsletters, videos and other content.',
    icon: 'sparkles',
  },
  {
    id: 'personal-brand',
    label: 'Building a Personal Brand',
    description: 'Growing professional visibility and creating a consistent online presence.',
    icon: 'user-check',
  },
  {
    id: 'founder',
    label: 'Founder / Startup Builder',
    description: 'Managing product development, planning and startup activities.',
    icon: 'rocket',
  },
  {
    id: 'seo-blog',
    label: 'SEO & Blog Writing',
    description: 'Writing SEO-friendly articles, blog posts and website content.',
    icon: 'file-text',
  },
  {
    id: 'developer',
    label: 'Developer / Software Engineer',
    description: 'Managing technical projects, software architecture and documentation.',
    icon: 'code',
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
  { id: 'create-social-content', label: 'Create social media content' },
  { id: 'plan-manage-content', label: 'Plan and manage content' },
  { id: 'write-seo-articles', label: 'Write SEO articles' },
  { id: 'document-software-architecture', label: 'Document software architecture' },
  { id: 'organize-project-research', label: 'Organize project research' },
  { id: 'manage-recurring-workflows', label: 'Manage recurring workflows' },
  { id: 'create-professional-documents', label: 'Create professional documents' },
  { id: 'track-startup-progress', label: 'Track startup/product progress' },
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
