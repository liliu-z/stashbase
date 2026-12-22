/**
 * Catalog-driven recommender mapping onboarding focus selections and optional
 * notes to available template modules using each module's declared `onboarding`
 * rules from `modules.json`. Never hardcodes module IDs or focus rules.
 */
import type {
  OnboardingFocusId,
  OnboardingFocusOption,
  OnboardingRecommendation,
  OnboardingTemplate,
} from './types';

const PRIMARY_POINTS = 3;
const SECONDARY_POINTS = 1;
const NOTE_MATCH_POINTS = 2;
const MAX_RECOMMENDATIONS = 3;
const MAX_AUTO_SELECTED = 2;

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

function templateHaystack(template: OnboardingTemplate): string {
  return [
    template.id,
    template.name,
    template.category,
    template.description,
    ...(template.onboarding?.keywords ?? []),
  ]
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
  focusOptions: readonly OnboardingFocusOption[] = [],
): OnboardingRecommendation[] {
  if (availableTemplates.length === 0) return [];

  const uniqueFocus = [...new Set(focusAreas)];
  const noteTokens = extractNoteTokens(note);
  if (uniqueFocus.length === 0 && noteTokens.length === 0) return [];

  const labelByFocusId = new Map(focusOptions.map((option) => [option.id, option.label]));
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

    const primaryIds = template.onboarding?.primary;
    const secondaryIds = template.onboarding?.secondary;
    let score = 0;
    const reasons: string[] = [];

    const add = (points: number, reason: string) => {
      score += points;
      if (!reasons.includes(reason)) reasons.push(reason);
    };

    for (const focusId of uniqueFocus) {
      const label = labelByFocusId.get(focusId) ?? focusId;
      if (primaryIds?.includes(focusId)) {
        add(PRIMARY_POINTS, label);
      } else if (secondaryIds?.includes(focusId)) {
        add(SECONDARY_POINTS, label);
      }
    }

    if (noteTokens.length > 0) {
      const haystack = templateHaystack(template);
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
 * Choose which recommended templates should be pre-checked when entering Step 2:
 * only strong matches (primary focus or explicit note match, never weak
 * secondary-only matches), capped at 2 so a new project stays light.
 */
export function selectInitialTemplateIds(
  recommendations: readonly OnboardingRecommendation[],
): string[] {
  return recommendations
    .filter((item) => item.score >= NOTE_MATCH_POINTS)
    .slice(0, MAX_AUTO_SELECTED)
    .map((item) => item.template.id);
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
