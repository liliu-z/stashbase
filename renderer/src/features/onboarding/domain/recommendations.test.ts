import { describe, expect, it } from 'vite-plus/test';

import {
  EXISTING_ONBOARDING_MODULE_IDS,
  filterValidOnboardingModuleIds,
  getRecommendedTemplates,
  recommend,
} from '@/features/onboarding/domain/recommendations';
import type { OnboardingTemplate } from '@/features/onboarding/domain/types';
import { TEST_GALLERY_TEMPLATES } from '@/test/fakes/onboarding';

describe('recommend / getRecommendedTemplates', () => {
  it('returns nothing when nothing is selected or only empty Other is checked', () => {
    expect(recommend([], [], TEST_GALLERY_TEMPLATES)).toEqual([]);
    expect(recommend(['other'], [], TEST_GALLERY_TEMPLATES, '   ')).toEqual([]);
  });

  it('maps each interest option to its primary (3) and secondary (1) existing module', () => {
    for (const creatorInterest of [
      'building-in-public',
      'personal-brand',
      'content-creator',
    ] as const) {
      const results = recommend([creatorInterest], [], TEST_GALLERY_TEMPLATES);
      expect(results.map((item) => item.template.id)).toEqual([
        'linkedin-posts',
        'research-analyst',
      ]);
      expect(results.map((item) => item.score)).toEqual([3, 1]);
    }

    const clientResults = recommend(['freelancer-agency'], [], TEST_GALLERY_TEMPLATES);
    expect(clientResults.map((item) => item.template.id)).toEqual([
      'client-coordinator',
      'report-drafter',
    ]);
    expect(clientResults.map((item) => item.score)).toEqual([3, 1]);

    const reportResults = recommend(['reporting-proposals'], [], TEST_GALLERY_TEMPLATES);
    expect(reportResults.map((item) => item.template.id)).toEqual([
      'report-drafter',
      'client-coordinator',
    ]);
    expect(reportResults.map((item) => item.score)).toEqual([3, 1]);

    const researchResults = recommend(['research-analysis'], [], TEST_GALLERY_TEMPLATES);
    expect(researchResults.map((item) => item.template.id)).toEqual([
      'research-analyst',
      'report-drafter',
    ]);
    expect(researchResults.map((item) => item.score)).toEqual([3, 1]);
  });

  it('maps each goal option to its primary (3) and secondary (1) existing module', () => {
    expect(
      recommend([], ['write-linkedin-posts'], TEST_GALLERY_TEMPLATES).map((r) => [
        r.template.id,
        r.score,
      ]),
    ).toEqual([
      ['linkedin-posts', 3],
      ['research-analyst', 1],
    ]);

    expect(
      recommend([], ['share-building-in-public'], TEST_GALLERY_TEMPLATES).map((r) => [
        r.template.id,
        r.score,
      ]),
    ).toEqual([
      ['linkedin-posts', 3],
      ['research-analyst', 1],
    ]);

    expect(
      recommend([], ['manage-clients', 'prep-client-calls'], TEST_GALLERY_TEMPLATES).map((r) => [
        r.template.id,
        r.score,
      ]),
    ).toEqual([
      ['client-coordinator', 6],
      ['report-drafter', 2],
    ]);

    expect(
      recommend([], ['write-reports', 'draft-proposals-updates'], TEST_GALLERY_TEMPLATES).map(
        (r) => [r.template.id, r.score],
      ),
    ).toEqual([
      ['report-drafter', 6],
      ['client-coordinator', 2],
    ]);

    expect(
      recommend([], ['analyze-market-competitors', 'distill-research-docs'], TEST_GALLERY_TEMPLATES).map(
        (r) => [r.template.id, r.score],
      ),
    ).toEqual([
      ['research-analyst', 6],
      ['report-drafter', 2],
    ]);
  });

  it('caps results at top 3 modules by accumulated score when all 4 modules receive points', () => {
    const results = getRecommendedTemplates(
      ['building-in-public', 'freelancer-agency', 'research-analysis'],
      ['write-reports'],
      TEST_GALLERY_TEMPLATES,
    );
    // Scores: report-drafter = 5 (1+1+3), client-coordinator = 4 (3+1), research-analyst = 4 (1+3), linkedin-posts = 3
    expect(results).toHaveLength(3);
    expect(results.map((item) => item.template.id)).toEqual([
      'report-drafter',
      'client-coordinator',
      'research-analyst',
    ]);
    expect(results.map((item) => item.score)).toEqual([5, 4, 4]);
  });

  it('breaks ties stably according to catalog order', () => {
    // freelancer-agency (3 client-coordinator, 1 report-drafter) + reporting-proposals (3 report-drafter, 1 client-coordinator) => tie 4 vs 4
    const forward = recommend(
      ['freelancer-agency', 'reporting-proposals'],
      [],
      TEST_GALLERY_TEMPLATES,
    );
    expect(forward.map((item) => item.template.id)).toEqual([
      'client-coordinator',
      'report-drafter',
    ]);

    const reversedCatalog = [...TEST_GALLERY_TEMPLATES].reverse();
    const reversed = recommend(['freelancer-agency', 'reporting-proposals'], [], reversedCatalog);
    expect(reversed.map((item) => item.template.id)).toEqual([
      'report-drafter',
      'client-coordinator',
    ]);
  });

  it('never recommends IDs outside the 4 existing built-in modules', () => {
    const catalogWithExtras: readonly OnboardingTemplate[] = [
      ...TEST_GALLERY_TEMPLATES,
      {
        id: 'custom-extra-module',
        name: 'Extra Module',
        category: 'writing',
        description: 'LinkedIn posts, client reports, and research analysis.',
        about: null,
        screenshot: null,
      },
    ];
    const results = recommend(
      ['building-in-public', 'other'],
      ['analyze-market-competitors'],
      catalogWithExtras,
      'client research reports',
    );
    for (const item of results) {
      expect(EXISTING_ONBOARDING_MODULE_IDS).toContain(item.template.id);
    }
    expect(results.map((item) => item.template.id)).not.toContain('custom-extra-module');
  });

  it('matches custom Other workflow keywords deterministically against existing modules', () => {
    const results = recommend(
      ['other'],
      [],
      TEST_GALLERY_TEMPLATES,
      'Distill competitor PDFs and market research',
    );
    expect(results.map((item) => item.template.id)).toEqual(['research-analyst']);
    expect(results[0]?.reason).toContain('mentions');
  });

  it('intersects saved template selections with the 4 valid onboarding modules', () => {
    expect(
      filterValidOnboardingModuleIds(
        ['linkedin-posts', 'software-architect', 'seo-article-writer'],
        TEST_GALLERY_TEMPLATES,
      ),
    ).toEqual(['linkedin-posts']);
  });
});
