import { describe, expect, it } from 'vite-plus/test';

import { orderOnboardingTemplates, recommendTemplates } from './recommendations';
import type { OnboardingTemplate } from './types';

const CATALOG: readonly OnboardingTemplate[] = [
  {
    id: 'linkedin-ghostwriter',
    name: 'LinkedIn Ghostwriter',
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    about: null,
    dir: 'linkedin-ghostwriter',
    screenshot: null,
  },
  {
    id: 'client-coordinator',
    name: 'Client Coordinator',
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    about: null,
    dir: 'client-coordinator',
    screenshot: null,
  },
  {
    id: 'report-drafter',
    name: 'Report Drafter',
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    about: null,
    dir: 'report-drafter',
    screenshot: null,
  },
  {
    id: 'research-analyst',
    name: 'Research Analyst',
    category: 'research',
    description: 'Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.',
    about: null,
    dir: 'research-analyst',
    screenshot: null,
  },
];

describe('recommendTemplates', () => {
  it('returns empty when nothing is selected or only general-writing is selected', () => {
    expect(recommendTemplates([], CATALOG)).toEqual([]);
    expect(recommendTemplates(['general-writing'], CATALOG)).toEqual([]);
  });

  it('ranks primary matches ahead of secondary matches deterministically', () => {
    const recs = recommendTemplates(['building-in-public', 'reports-proposals'], CATALOG);
    expect(recs.map((item) => item.template.id)).toEqual([
      'linkedin-ghostwriter',
      'report-drafter',
      'client-coordinator',
    ]);
    expect(recs[0]?.reason).toContain('Building in public');
  });

  it('matches newly added catalog modules dynamically by category and note keywords', () => {
    const extended: readonly OnboardingTemplate[] = [
      ...CATALOG,
      {
        id: 'investor-memo',
        name: 'Investor Memo',
        category: 'reports',
        description: 'Prepare quarterly investor updates and board memos.',
        about: null,
        dir: 'investor-memo',
        screenshot: null,
      },
    ];
    const recs = recommendTemplates(['reports-proposals'], extended, 'quarterly investor');
    expect(recs.map((item) => item.template.id)).toContain('investor-memo');
  });

  it('orders recommended templates first while keeping all remaining catalog entries available', () => {
    const recs = recommendTemplates(['research-analysis'], CATALOG);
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
});
