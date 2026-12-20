/**
 * Deterministic recommendation engine mapping user interests and goals to
 * existing templates in the StashBase Gallery. Never fabricates templates.
 */
import {
  USER_GOALS,
  USER_INTERESTS,
  type OnboardingGoalId,
  type OnboardingInterestId,
  type OnboardingRecommendation,
  type OnboardingTemplate,
} from './types';

interface RecommendationRule {
  readonly templateIds: readonly string[];
  readonly keywords: readonly string[];
  readonly weight: number;
}

const INTEREST_RULES: Readonly<Record<OnboardingInterestId, RecommendationRule>> = {
  'building-in-public': {
    templateIds: ['software-architect', 'linkedin-ghostwriter', 'linkedin-posts'],
    keywords: [],
    weight: 3,
  },
  'content-creator': {
    templateIds: ['linkedin-ghostwriter', 'linkedin-posts', 'cartoon-explainer-video'],
    keywords: ['newsletter', 'social media', 'content creator', 'video', 'post'],
    weight: 3,
  },
  'personal-brand': {
    templateIds: ['linkedin-ghostwriter', 'linkedin-posts', 'resume-builder'],
    keywords: ['personal brand', 'career', 'resume'],
    weight: 3,
  },
  founder: {
    templateIds: ['software-architect', 'paper-tracker-for-industry', 'client-coordinator'],
    keywords: ['startup', 'founder', 'product planning', 'roadmap'],
    weight: 3,
  },
  'seo-blog': {
    templateIds: ['seo-article-writer'],
    keywords: ['seo', 'blog', 'article', 'copywriting', 'editorial'],
    weight: 3,
  },
  developer: {
    templateIds: ['software-architect'],
    keywords: ['developer', 'software', 'architecture', 'documentation', 'engineering', 'api docs'],
    weight: 3,
  },
  other: {
    templateIds: [],
    keywords: [],
    weight: 2,
  },
};

const GOAL_RULES: Readonly<Record<OnboardingGoalId, RecommendationRule>> = {
  'write-linkedin-posts': {
    templateIds: ['linkedin-ghostwriter', 'linkedin-posts'],
    keywords: ['linkedin'],
    weight: 2,
  },
  'create-social-content': {
    templateIds: ['linkedin-ghostwriter', 'linkedin-posts', 'cartoon-explainer-video'],
    keywords: ['social', 'video', 'post'],
    weight: 2,
  },
  'plan-manage-content': {
    templateIds: ['linkedin-ghostwriter', 'linkedin-posts', 'cartoon-explainer-video'],
    keywords: ['content calendar', 'content', 'newsletter'],
    weight: 2,
  },
  'write-seo-articles': {
    templateIds: ['seo-article-writer'],
    keywords: ['seo', 'blog', 'article'],
    weight: 2,
  },
  'document-software-architecture': {
    templateIds: ['software-architect'],
    keywords: ['architecture', 'software design', 'engineering'],
    weight: 2,
  },
  'organize-project-research': {
    templateIds: ['llm-wiki-for-papers', 'paper-tracker-for-industry', 'research-analyst'],
    keywords: ['research', 'papers', 'wiki'],
    weight: 2,
  },
  'manage-recurring-workflows': {
    templateIds: [
      'paper-tracker-for-industry',
      'linkedin-ghostwriter',
      'client-coordinator',
      'report-drafter',
    ],
    keywords: ['recurring', 'digest', 'tracker'],
    weight: 1,
  },
  'create-professional-documents': {
    templateIds: ['resume-builder', 'report-drafter'],
    keywords: ['resume', 'cover letter', 'career', 'report'],
    weight: 2,
  },
  'track-startup-progress': {
    templateIds: ['software-architect', 'linkedin-ghostwriter', 'client-coordinator'],
    keywords: ['startup', 'roadmap', 'product'],
    weight: 2,
  },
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
 * Compute deterministic template recommendations from user selections against
 * the actual available Gallery templates. Only existing templates are returned,
 * deduplicated by template ID, with human-readable explanations.
 */
export function getRecommendedTemplates(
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
    string,
    { template: OnboardingTemplate; index: number; score: number; reasons: string[] }
  >();

  const recordMatch = (
    template: OnboardingTemplate,
    index: number,
    points: number,
    reasonClause: string,
  ) => {
    const existing = candidates.get(template.id);
    if (existing) {
      existing.score += points;
      if (!existing.reasons.includes(reasonClause)) {
        existing.reasons.push(reasonClause);
      }
      return;
    }
    candidates.set(template.id, {
      template,
      index,
      score: points,
      reasons: [reasonClause],
    });
  };

  const applyRules = <Id extends string>(
    template: OnboardingTemplate,
    index: number,
    haystack: string,
    ids: readonly Id[],
    rules: Readonly<Record<Id, RecommendationRule>>,
    keywordFloor: number,
    describe: (id: Id) => string,
  ) => {
    for (const id of ids) {
      const rule = rules[id];
      if (!rule) continue;
      const idMatch = rule.templateIds.includes(template.id);
      const keywordMatch =
        !idMatch && rule.keywords.some((keyword) => matchesKeyword(haystack, keyword));
      if (idMatch || keywordMatch) {
        recordMatch(
          template,
          index,
          idMatch ? rule.weight : Math.max(keywordFloor, rule.weight - 1),
          describe(id),
        );
      }
    }
  };

  for (const [index, template] of availableTemplates.entries()) {
    const haystack = templateSearchText(template);

    applyRules(
      template,
      index,
      haystack,
      uniqueInterests,
      INTEREST_RULES,
      0,
      (interest) => `you selected ${interestLabel(interest)}`,
    );

    if (customTokens.length > 0) {
      const matchedToken = customTokens.find((token) => matchesKeyword(haystack, token));
      if (matchedToken) {
        recordMatch(template, index, 2, `your workflow mentions "${matchedToken}"`);
      }
    }

    applyRules(
      template,
      index,
      haystack,
      uniqueGoals,
      GOAL_RULES,
      1,
      (goal) => `you want to ${goalLabel(goal).toLowerCase()}`,
    );
  }

  return [...candidates.values()]
    .toSorted((left, right) => {
      if (right.score !== left.score) return right.score - left.score;
      return left.index - right.index;
    })
    .map((item) => ({
      template: item.template,
      reasons: item.reasons,
      reason: formatRecommendationReason(item.reasons),
      score: item.score,
    }));
}
