/**
 * Catalog-driven recommender mapping onboarding focus selections and optional
 * notes to available template modules. Never hardcodes an allowlist of IDs so
 * newly added catalog modules appear and match automatically.
 */
import {
  ONBOARDING_FOCUS_OPTIONS,
  type OnboardingFocusId,
  type OnboardingRecommendation,
  type OnboardingTemplate,
} from './types';

const PRIMARY_POINTS = 3;
const SECONDARY_POINTS = 1;
const NOTE_MATCH_POINTS = 2;
const MAX_RECOMMENDATIONS = 3;

interface FocusRule {
  readonly primaryIds: readonly string[];
  readonly secondaryIds: readonly string[];
  readonly categories: readonly string[];
  readonly keywords: readonly string[];
}

const FOCUS_RULES: Readonly<Record<OnboardingFocusId, FocusRule | null>> = {
  'building-in-public': {
    primaryIds: ['linkedin-ghostwriter', 'linkedin-posts'],
    secondaryIds: ['research-analyst'],
    categories: ['writing', 'social', 'content'],
    keywords: ['linkedin', 'post', 'posts', 'public', 'ghostwriter'],
  },
  'personal-brand': {
    primaryIds: ['linkedin-ghostwriter', 'linkedin-posts'],
    secondaryIds: ['research-analyst'],
    categories: ['writing', 'content'],
    keywords: ['linkedin', 'voice', 'brand', 'post', 'writing'],
  },
  'client-work': {
    primaryIds: ['client-coordinator'],
    secondaryIds: ['report-drafter'],
    categories: ['clients', 'operations'],
    keywords: ['client', 'clients', 'meeting', 'call', 'brief', 'agency'],
  },
  'reports-proposals': {
    primaryIds: ['report-drafter'],
    secondaryIds: ['client-coordinator'],
    categories: ['documents', 'reports'],
    keywords: ['report', 'reports', 'proposal', 'proposals', 'batch', 'update'],
  },
  'research-analysis': {
    primaryIds: ['research-analyst'],
    secondaryIds: ['report-drafter'],
    categories: ['research', 'analysis'],
    keywords: ['research', 'pdf', 'spreadsheet', 'citations', 'compare', 'market'],
  },
  // Clean flexible workspace: do not force-recommend a specialized module.
  'general-writing': null,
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

function focusLabel(id: OnboardingFocusId): string {
  return ONBOARDING_FOCUS_OPTIONS.find((item) => item.id === id)?.label ?? id;
}

function templateHaystack(template: OnboardingTemplate): string {
  return [template.id, template.name, template.category, template.description]
    .join(' ')
    .toLowerCase();
}

function matchesWord(haystack: string, word: string): boolean {
  const escaped = word.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return new RegExp(`\\b${escaped}\\b`, 'iu').test(haystack);
}

function extractNoteTokens(note: string): string[] {
  const tokens = note
    .toLowerCase()
    .split(/[^a-z0-9-]+/u)
    .map((token) => token.trim())
    .filter((token) => token.length >= 3 && !STOP_WORDS.has(token));
  return [...new Set(tokens)].slice(0, 12);
}

function formatReason(reasons: readonly string[]): string {
  if (reasons.length === 0) return 'Available in Templates.';
  if (reasons.length === 1) return `Matches ${reasons[0]}.`;
  return `Matches ${reasons[0]} and ${reasons[1]}.`;
}

/**
 * Score catalog templates against selected focus areas and an optional note,
 * returning up to 3 top matches in descending score order (ties preserve
 * catalog order). Returns `[]` when nothing matches.
 */
export function recommendTemplates(
  focusAreas: readonly OnboardingFocusId[],
  availableTemplates: readonly OnboardingTemplate[],
  note = '',
): OnboardingRecommendation[] {
  if (availableTemplates.length === 0) return [];

  const uniqueFocus = [...new Set(focusAreas)];
  const noteTokens = extractNoteTokens(note);
  if (uniqueFocus.length === 0 && noteTokens.length === 0) return [];

  const seen = new Set<string>();
  const scored: {
    template: OnboardingTemplate;
    index: number;
    score: number;
    reasons: string[];
  }[] = [];

  for (const [index, template] of availableTemplates.entries()) {
    if (seen.has(template.id)) continue;
    seen.add(template.id);

    const haystack = templateHaystack(template);
    const category = template.category.toLowerCase();
    let score = 0;
    const reasons: string[] = [];

    const add = (points: number, reason: string) => {
      score += points;
      if (!reasons.includes(reason)) reasons.push(reason);
    };

    for (const focusId of uniqueFocus) {
      const rule = FOCUS_RULES[focusId];
      if (!rule) continue;
      if (rule.primaryIds.includes(template.id)) {
        add(PRIMARY_POINTS, focusLabel(focusId));
      } else if (rule.secondaryIds.includes(template.id)) {
        add(SECONDARY_POINTS, focusLabel(focusId));
      } else if (
        rule.categories.includes(category) ||
        rule.keywords.some((keyword) => matchesWord(haystack, keyword))
      ) {
        add(PRIMARY_POINTS - 1, focusLabel(focusId));
      }
    }

    if (noteTokens.length > 0) {
      const matched = noteTokens.find((token) => matchesWord(haystack, token));
      if (matched) add(NOTE_MATCH_POINTS, `"${matched}"`);
    }

    if (score > 0) {
      scored.push({ template, index, score, reasons });
    }
  }

  return scored
    .toSorted((left, right) => right.score - left.score || left.index - right.index)
    .slice(0, MAX_RECOMMENDATIONS)
    .map((item) => ({
      template: item.template,
      reason: formatReason(item.reasons),
      score: item.score,
    }));
}

/**
 * Order all catalog templates with recommended templates first, keeping every
 * remaining catalog template available right below.
 */
export function orderOnboardingTemplates(
  recommendations: readonly OnboardingRecommendation[],
  availableTemplates: readonly OnboardingTemplate[],
): {
  readonly orderedTemplates: readonly OnboardingTemplate[];
  readonly recommendedById: ReadonlyMap<string, OnboardingRecommendation>;
} {
  const recommendedById = new Map(recommendations.map((item) => [item.template.id, item]));
  const seen = new Set<string>();
  const ordered: OnboardingTemplate[] = [];

  for (const item of recommendations) {
    if (!seen.has(item.template.id)) {
      seen.add(item.template.id);
      ordered.push(item.template);
    }
  }
  for (const template of availableTemplates) {
    if (!seen.has(template.id)) {
      seen.add(template.id);
      ordered.push(template);
    }
  }

  return { orderedTemplates: ordered, recommendedById };
}
