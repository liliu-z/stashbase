/** Test fixture mirroring the four bundled StashBase modules without
 *  introducing a cross-feature import in feature unit tests. */
export const TEST_GALLERY_TEMPLATES = [
  {
    id: 'linkedin-posts',
    name: 'LinkedIn Ghostwriter',
    dir: 'linkedin-posts',
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    about: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
    screenshot: null,
  },
  {
    id: 'client-coordinator',
    name: 'Client Coordinator',
    dir: 'client-ops',
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    about: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/client-coordinator',
    screenshot: null,
  },
  {
    id: 'report-drafter',
    name: 'Report Drafter',
    dir: 'reports',
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    about: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/report-drafter',
    screenshot: null,
  },
  {
    id: 'research-analyst',
    name: 'Research Analyst',
    dir: 'research',
    category: 'research',
    description: 'Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.',
    about: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/research-analyst',
    screenshot: null,
  },
];
