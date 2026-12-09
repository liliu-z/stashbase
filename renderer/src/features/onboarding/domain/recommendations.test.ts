import { describe, expect, it } from 'vite-plus/test';

import { getRecommendedTemplates } from '@/features/onboarding/domain/recommendations';
import type { OnboardingTemplate } from '@/features/onboarding/domain/types';
import { TEST_GALLERY_TEMPLATES } from '@/test/fakes/onboarding';

describe('getRecommendedTemplates', () => {
  it('maps Building in Public to Software Architect and LinkedIn Ghostwriter', () => {
    const results = getRecommendedTemplates(['building-in-public'], [], TEST_GALLERY_TEMPLATES);
    expect(results.map((item) => item.template.id)).toEqual([
      'linkedin-ghostwriter',
      'software-architect',
    ]);
    expect(results[0]?.reason).toContain('Building in Public');
  });

  it('maps Content Creator and Personal Brand to existing matching templates without duplicates', () => {
    const results = getRecommendedTemplates(
      ['content-creator', 'personal-brand'],
      ['write-linkedin-posts'],
      TEST_GALLERY_TEMPLATES,
    );
    const ids = results.map((item) => item.template.id);
    expect(ids).toContain('linkedin-ghostwriter');
    expect(ids).toContain('cartoon-explainer-video');
    expect(ids).toContain('resume-builder');
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('does not fabricate SEO or blog templates when none exist in the gallery', () => {
    const results = getRecommendedTemplates(['seo-blog'], ['write-seo-articles'], TEST_GALLERY_TEMPLATES);
    expect(results).toEqual([]);
  });

  it('recommends real SEO or blog templates when the live gallery includes them', () => {
    const liveCatalog: readonly OnboardingTemplate[] = [
      ...TEST_GALLERY_TEMPLATES,
      {
        id: 'seo-blog-writer',
        name: 'SEO Blog Writer',
        category: 'writing',
        description: 'Plan and draft SEO-friendly blog articles with keyword briefs.',
        about: null,
        repo: 'https://github.com/stashbase-org/template-seo-blog-writer',
        screenshot: null,
      },
    ];
    const results = getRecommendedTemplates(['seo-blog'], ['write-seo-articles'], liveCatalog);
    expect(results.map((item) => item.template.id)).toEqual(['seo-blog-writer']);
  });

  it('excludes templates that are unavailable or removed from the gallery', () => {
    const reducedCatalog = TEST_GALLERY_TEMPLATES.filter((entry) => entry.id !== 'linkedin-ghostwriter');
    const results = getRecommendedTemplates(
      ['building-in-public', 'personal-brand'],
      ['write-linkedin-posts'],
      reducedCatalog,
    );
    expect(results.map((item) => item.template.id)).not.toContain('linkedin-ghostwriter');
    expect(results.map((item) => item.template.id)).toContain('software-architect');
    expect(results.map((item) => item.template.id)).toContain('resume-builder');
  });

  it('matches custom Other workflow keywords deterministically against available templates', () => {
    const results = getRecommendedTemplates(
      ['other'],
      [],
      TEST_GALLERY_TEMPLATES,
      'I want to organize academic research papers',
    );
    expect(results.map((item) => item.template.id)).toContain('llm-wiki-for-papers');
    expect(results[0]?.reason).toContain('mentions');
  });

  it('supports Developer / Software Engineer and Founder selections together', () => {
    const results = getRecommendedTemplates(
      ['developer', 'founder'],
      ['document-software-architecture', 'organize-project-research'],
      TEST_GALLERY_TEMPLATES,
    );
    const ids = results.map((item) => item.template.id);
    expect(ids[0]).toBe('software-architect');
    expect(ids).toContain('paper-tracker-for-industry');
    expect(ids).toContain('llm-wiki-for-papers');
  });
});
