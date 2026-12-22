import { describe, expect, it } from 'vite-plus/test';

import {
  orderOnboardingTemplates,
  recommendTemplates,
  selectInitialTemplateIds,
} from './recommendations';
import type { OnboardingFocusOption, OnboardingTemplate } from './types';

const FOCUS_OPTIONS: readonly OnboardingFocusOption[] = [
  { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
  { id: 'personal-brand', label: 'Personal brand', icon: 'sparkles' },
  { id: 'client-work', label: 'Client work', icon: 'briefcase' },
  { id: 'reports-proposals', label: 'Reports & proposals', icon: 'file-text' },
  { id: 'research-analysis', label: 'Research & analysis', icon: 'search' },
  { id: 'general-writing', label: 'General writing', icon: 'pen-line' },
];

const CATALOG: readonly OnboardingTemplate[] = [
  {
    id: 'linkedin-ghostwriter',
    name: 'LinkedIn Ghostwriter',
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    about: null,
    dir: 'linkedin-ghostwriter',
    onboarding: {
      primary: ['building-in-public', 'personal-brand'],
      keywords: ['linkedin', 'ghostwriter', 'brand'],
    },
    screenshot: null,
  },
  {
    id: 'client-coordinator',
    name: 'Client Coordinator',
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    about: null,
    dir: 'client-coordinator',
    onboarding: {
      primary: ['client-work'],
      secondary: ['reports-proposals'],
      keywords: ['agency', 'brief'],
    },
    screenshot: null,
  },
  {
    id: 'report-drafter',
    name: 'Report Drafter',
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    about: null,
    dir: 'report-drafter',
    onboarding: {
      primary: ['reports-proposals'],
      secondary: ['client-work', 'research-analysis'],
      keywords: ['proposal', 'proposals'],
    },
    screenshot: null,
  },
  {
    id: 'research-analyst',
    name: 'Research Analyst',
    category: 'research',
    description: 'Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.',
    about: null,
    dir: 'research-analyst',
    onboarding: {
      primary: ['research-analysis'],
      secondary: ['building-in-public', 'personal-brand'],
      keywords: ['pdf', 'citations'],
    },
    screenshot: null,
  },
];

describe('recommendTemplates', () => {
  it('returns empty when nothing is selected or only an unmatched focus is selected', () => {
    expect(recommendTemplates([], CATALOG, '', FOCUS_OPTIONS)).toEqual([]);
    expect(recommendTemplates(['general-writing'], CATALOG, '', FOCUS_OPTIONS)).toEqual([]);
  });

  it('ranks primary matches ahead of secondary matches deterministically from module metadata', () => {
    const recs = recommendTemplates(
      ['building-in-public', 'reports-proposals'],
      CATALOG,
      '',
      FOCUS_OPTIONS,
    );
    expect(recs.map((item) => item.template.id)).toEqual([
      'linkedin-ghostwriter',
      'report-drafter',
      'client-coordinator',
    ]);
    expect(recs[0]?.reason).toContain('Building in public');
  });

  it('supports new catalog focus IDs and module keywords without client rule changes', () => {
    const extendedFocus: readonly OnboardingFocusOption[] = [
      ...FOCUS_OPTIONS,
      { id: 'investor-relations', label: 'Investor relations', icon: 'bar-chart' },
    ];
    const extended: readonly OnboardingTemplate[] = [
      ...CATALOG,
      {
        id: 'investor-memo',
        name: 'Investor Memo',
        category: 'finance',
        description: 'Prepare quarterly board updates.',
        about: null,
        dir: 'investor-memo',
        onboarding: {
          primary: ['investor-relations'],
          keywords: ['fundraising', 'shareholders'],
        },
        screenshot: null,
      },
    ];
    const byFocus = recommendTemplates(['investor-relations'], extended, '', extendedFocus);
    expect(byFocus.map((item) => item.template.id)).toEqual(['investor-memo']);
    expect(byFocus[0]?.reason).toBe('Matches Investor relations.');

    const byNoteKeyword = recommendTemplates(
      [],
      extended,
      'seed fundraising update',
      extendedFocus,
    );
    expect(byNoteKeyword.map((item) => item.template.id)).toEqual(['investor-memo']);
  });

  it('orders recommended templates first while keeping all remaining catalog entries available', () => {
    const recs = recommendTemplates(['research-analysis'], CATALOG, '', FOCUS_OPTIONS);
    const { orderedTemplates, recommendedById } = orderOnboardingTemplates(recs, CATALOG);
    expect(orderedTemplates.map((item) => item.id)).toEqual([
      'research-analyst',
      'report-drafter',
      'linkedin-ghostwriter',
      'client-coordinator',
    ]);
    expect(recommendedById.has('research-analyst')).toBe(true);
    expect(recommendedById.has('linkedin-ghostwriter')).toBe(false);
  });

  it('pre-checks only strong matches and caps initial selection at 2', () => {
    const singleFocus = recommendTemplates(['research-analysis'], CATALOG, '', FOCUS_OPTIONS);
    expect(singleFocus.map((item) => item.template.id)).toEqual([
      'research-analyst',
      'report-drafter',
    ]);
    expect(selectInitialTemplateIds(singleFocus)).toEqual(['research-analyst']);

    const manyPrimaries = recommendTemplates(
      ['building-in-public', 'client-work', 'reports-proposals'],
      CATALOG,
      '',
      FOCUS_OPTIONS,
    );
    expect(manyPrimaries).toHaveLength(3);
    expect(selectInitialTemplateIds(manyPrimaries)).toEqual([
      'client-coordinator',
      'report-drafter',
    ]);
  });
});
