/**
 * Deterministic scoring recommender mapping onboarding interests and goals to
 * the four existing built-in modules (`client-coordinator`, `report-drafter`,
 * `linkedin-posts`, `research-analyst`). Never fabricates or returns removed modules.
 */
import {
  USER_GOALS,
  USER_INTERESTS,
  type OnboardingGoalId,
  type OnboardingInterestId,
  type OnboardingRecommendation,
  type OnboardingTemplate,
} from './types';

export const EXISTING_ONBOARDING_MODULE_IDS = [
  'linkedin-posts',
  'client-coordinator',
  'report-drafter',
  'research-analyst',
] as const;

export type ExistingOnboardingModuleId = (typeof EXISTING_ONBOARDING_MODULE_IDS)[number];

const EXISTING_MODULE_ID_SET = new Set<string>(EXISTING_ONBOARDING_MODULE_IDS);

const PRIMARY_POINTS = 3;
const SECONDARY_POINTS = 1;
const MAX_RECOMMENDATIONS = 3;

interface WeightedRule {
  readonly primary: ExistingOnboardingModuleId;
  readonly secondary: ExistingOnboardingModuleId;
}

const INTEREST_RULES: Readonly<Record<OnboardingInterestId, WeightedRule | null>> = {
  'building-in-public': { primary: 'linkedin-posts', secondary: 'research-analyst' },
  'personal-brand': { primary: 'linkedin-posts', secondary: 'research-analyst' },
  'content-creator': { primary: 'linkedin-posts', secondary: 'research-analyst' },
  'freelancer-agency': { primary: 'client-coordinator', secondary: 'report-drafter' },
  'reporting-proposals': { primary: 'report-drafter', secondary: 'client-coordinator' },
  'research-analysis': { primary: 'research-analyst', secondary: 'report-drafter' },
  other: null,
};

const GOAL_RULES: Readonly<Record<OnboardingGoalId, WeightedRule>> = {
  'write-linkedin-posts': { primary: 'linkedin-posts', secondary: 'research-analyst' },
  'share-building-in-public': { primary: 'linkedin-posts', secondary: 'research-analyst' },
  'manage-clients': { primary: 'client-coordinator', secondary: 'report-drafter' },
  'prep-client-calls': { primary: 'client-coordinator', secondary: 'report-drafter' },
  'write-reports': { primary: 'report-drafter', secondary: 'client-coordinator' },
  'draft-proposals-updates': { primary: 'report-drafter', secondary: 'client-coordinator' },
  'analyze-market-competitors': { primary: 'research-analyst', secondary: 'report-drafter' },
  'distill-research-docs': { primary: 'research-analyst', secondary: 'report-drafter' },
};

const MODULE_OTHER_KEYWORDS: Readonly<Record<ExistingOnboardingModuleId, readonly string[]>> = {
  'linkedin-posts': ['linkedin', 'post', 'posts', 'ghostwriter', 'public', 'brand', 'content'],
  'client-coordinator': ['client', 'clients', 'freelancer', 'agency', 'meeting', 'call', 'brief'],
  'report-drafter': ['report', 'reports', 'proposal', 'proposals', 'update', 'updates', 'batch'],
  'research-analyst': [
    'research',
    'market',
    'competitor',
    'analysis',
    'papers',
    'pdf',
    'spreadsheet',
    'citations',
  ],
};

const STOP_WORDS = new Set([
  'the',
  'and',
  'for',
  'with',
  'that',
  'this',
  'from',
  'into',
  'your',
  'you',
  'are',
  'want',
  'work',
  'working',
  'using',
  'build',
  'building',
  'create',
  'manage',
  'project',
  'projects',
  'notes',
]);

function isExistingModuleId(id: string): id is ExistingOnboardingModuleId {
  return EXISTING_MODULE_ID_SET.has(id);
}

function templateSearchText(template: OnboardingTemplate): string {
  return [template.id, template.name, template.category, template.description]
    .join(' ')
    .toLowerCase();
}

function matchesKeyword(haystack: string, keyword: string): boolean {
  const escaped = keyword.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'iu').test(haystack);
}

function extractCustomTokens(otherInterest: string): string[] {
  const rawTokens = otherInterest
    .toLowerCase()
    .split(/[^a-z0-9-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
  return [...new Set(rawTokens)].slice(0, 12);
}

function interestLabel(id: OnboardingInterestId): string {
  return USER_INTERESTS.find((item) => item.id === id)?.label ?? id;
}

function goalLabel(id: OnboardingGoalId): string {
  return USER_GOALS.find((item) => item.id === id)?.label ?? id;
}

function formatRecommendationReason(reasons: readonly string[]): string {
  if (reasons.length === 0) return 'Available in the StashBase Gallery.';
  if (reasons.length === 1) return `Recommended because ${reasons[0]}.`;
  if (reasons.length === 2) return `Recommended because ${reasons[0]} and ${reasons[1]}.`;
  return `Recommended because ${reasons[0]}, ${reasons[1]}, and ${reasons.length - 2} more.`;
}

/**
 * Score selected onboarding answers (primary = 3, secondary = 1) and return the
 * top 2-3 existing modules sorted descending by score with stable ordering on
 * ties. Returns [] when nothing is selected.
 */
export function recommend(
  interests: readonly OnboardingInterestId[],
  goals: readonly OnboardingGoalId[],
  availableTemplates: readonly OnboardingTemplate[],
  otherInterest = '',
): OnboardingRecommendation[] {
  if (availableTemplates.length === 0) return [];

  const uniqueInterests = [...new Set(interests)];
  const uniqueGoals = [...new Set(goals)];
  const customTokens = uniqueInterests.includes('other') ? extractCustomTokens(otherInterest) : [];

  const candidates = new Map<
    ExistingOnboardingModuleId,
    { template: OnboardingTemplate; index: number; score: number; reasons: string[] }
  >();

  for (const [index, template] of availableTemplates.entries()) {
    if (!isExistingModuleId(template.id) || candidates.has(template.id)) continue;

    let score = 0;
    const reasons: string[] = [];
    const addScore = (points: number, clause: string) => {
      score += points;
      if (!reasons.includes(clause)) reasons.push(clause);
    };

    for (const interest of uniqueInterests) {
      const rule = INTEREST_RULES[interest];
      if (!rule) continue;
      if (rule.primary === template.id) {
        addScore(PRIMARY_POINTS, `you selected ${interestLabel(interest)}`);
      } else if (rule.secondary === template.id) {
        addScore(SECONDARY_POINTS, `you selected ${interestLabel(interest)}`);
      }
    }

    if (customTokens.length > 0) {
      const haystack = `${templateSearchText(template)} ${MODULE_OTHER_KEYWORDS[template.id].join(' ')}`;
      const matchedToken = customTokens.find((token) => matchesKeyword(haystack, token));
      if (matchedToken) {
        addScore(PRIMARY_POINTS, `your workflow mentions "${matchedToken}"`);
      }
    }

    for (const goal of uniqueGoals) {
      const rule = GOAL_RULES[goal];
      if (!rule) continue;
      if (rule.primary === template.id) {
        addScore(PRIMARY_POINTS, `you want to ${goalLabel(goal).toLowerCase()}`);
      } else if (rule.secondary === template.id) {
        addScore(SECONDARY_POINTS, `you want to ${goalLabel(goal).toLowerCase()}`);
      }
    }

    if (score > 0) {
      candidates.set(template.id, { template, index, score, reasons });
    }
  }

  return [...candidates.values()]
    .toSorted((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.index - right.index;
    })
    .slice(0, MAX_RECOMMENDATIONS)
    .map((item) => ({
      template: item.template,
      reasons: item.reasons,
      reason: formatRecommendationReason(item.reasons),
      score: item.score,
    }));
}

export const getRecommendedTemplates = recommend;

/**
 * Intersect candidate module IDs with the 4 valid onboarding modules (and, when
 * provided, the currently available template entries), deduplicating cleanly.
 */
export function filterValidOnboardingModuleIds(
  ids: readonly string[] | undefined,
  availableTemplates?: readonly OnboardingTemplate[],
): string[] {
  if (!ids || ids.length === 0) return [];
  const allowedIds = availableTemplates
    ? new Set(availableTemplates.map((template) => template.id).filter((id) => isExistingModuleId(id)))
    : EXISTING_MODULE_ID_SET;
  const seen = new Set<string>();
  for (const id of ids) {
    if (allowedIds.has(id)) seen.add(id);
  }
  return [...seen];
}

/**
 * Return the 4 existing modules ordered with top recommendations first,
 * followed by remaining available modules in catalog order.
 */
export function orderOnboardingModules(
  recommendations: readonly OnboardingRecommendation[],
  availableTemplates: readonly OnboardingTemplate[],
): {
  displayedTemplates: OnboardingTemplate[];
  recommendedIds: Set<string>;
} {
  const existingTemplates = availableTemplates.filter((template) => isExistingModuleId(template.id));
  const byId = new Map(existingTemplates.map((template) => [template.id, template]));
  const recommendedTemplates = recommendations
    .map((item) => byId.get(item.template.id) ?? item.template)
    .filter((template, index, list) => list.findIndex((entry) => entry.id === template.id) === index);
  const recommendedIds = new Set(recommendedTemplates.map((template) => template.id));
  const remainingTemplates = existingTemplates.filter(
    (template) => !recommendedIds.has(template.id),
  );
  return {
    displayedTemplates: [...recommendedTemplates, ...remainingTemplates],
    recommendedIds,
  };
}
