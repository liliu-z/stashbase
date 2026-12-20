/** Bundled modules render before the network answers and remain usable offline. */
import type { TemplateEntry } from './entry';

export const TEMPLATES_SNAPSHOT: readonly TemplateEntry[] = [
  {
    about:
      'Draft LinkedIn posts from your real work and past posts instead of starting from a blank page.\n\n1. Set up: say "Set me up" in chat to share your LinkedIn audience, topics, and style. Drop 2 or 3 past posts into linkedin-posts/context/past-posts/ so the agent matches your voice.\n\n2. Capture ideas: say "I have an idea: …" to save a rough thought right away, or ask "What should I post?" to pull concrete post angles from your notes.\n\n3. Draft and publish: say "Write a LinkedIn post about …" to draft from real details, revise in chat, and archive finished posts under linkedin-posts/posted/.',
    author: null,
    authorUrl: null,
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    dir: 'linkedin-posts',
    id: 'linkedin-posts',
    name: 'LinkedIn Ghostwriter',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-posts',
  },
  {
    about:
      'Turn rough call notes and emails into clear decisions, action lists, pre-call briefs, and client-ready weekly updates.\n\n1. Log notes: paste call notes, transcripts, or emails and say "Log these meeting notes". The agent saves a clean summary and updates client-ops/tracker.md with decisions, owners, and due dates.\n\n2. Prep for calls: say "Prep a brief for my next client call" to pull open actions, recent decisions, and unresolved questions into a one-page agenda.\n\n3. Draft updates: say "Draft this week\'s client status update" to turn verified progress into a send-ready update under client-ops/updates/.',
    author: null,
    authorUrl: null,
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    dir: 'client-ops',
    id: 'client-coordinator',
    name: 'Client Coordinator',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/client-coordinator',
  },
  {
    about:
      'Turn raw tables, notes, and project files into consistent, verified reports without guessing missing numbers or drifting off-format across a batch.\n\n1. Share a template: drop a sample report into reports/templates/ (or describe the sections you need), and keep your raw inputs anywhere in the project.\n\n2. Approve one pilot: say "Draft one pilot report for …" to build a single report first, mark missing data as [MISSING], and confirm the layout before running the rest.\n\n3. Run and verify: say "Run the batch and check for gaps" to generate the remaining reports under reports/output/ with a check-summary.md listing sources and items to review.',
    author: null,
    authorUrl: null,
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    dir: 'reports',
    id: 'report-drafter',
    name: 'Report Drafter',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/report-drafter',
  },
  {
    about:
      'Search, verify, and compare dense local files with exact citations and without editing your original documents.\n\n1. Add your files: drop PDFs, spreadsheets, Word docs, or photos anywhere in the project. Source files always stay read-only.\n\n2. Ask or compare: say "Answer a question from these files with citations" for a fast read-only lookup, or "Compare these documents side by side" for a structured comparison table.\n\n3. Save notes: say "Summarize the key findings into research notes" to save clean, cited Markdown briefs under research/notes/.',
    author: null,
    authorUrl: null,
    category: 'research',
    description: 'Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.',
    dir: 'research',
    id: 'research-analyst',
    name: 'Research Analyst',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/research-analyst',
  },
  {
    about:
      'Talk through the system you are building and turn decisions into clear architecture specs, module boundaries, and ADRs.\n\n1. Set up: say "Set me up" in chat to share your project, stack, and constraints.\n\n2. Design: say "Design the architecture for …" to map modules, interfaces, and key data flows in software-architect/specs/.\n\n3. Decide and review: say "Record an ADR for …" or "Review this architecture" to track trade-offs and update the diagram in software-architect/index.html.',
    author: null,
    authorUrl: null,
    category: 'engineering',
    description:
      'Design modular software systems, interfaces, and architecture decisions a coding agent can build from.',
    dir: 'software-architect',
    id: 'software-architect',
    name: 'Software Architect',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/software-architect',
  },
  {
    about:
      'Turn real product knowledge, customer questions, and research notes into search-friendly articles—without generic filler or fabricated metrics.\n\n1. Set up: say "Set me up" in chat to share your website, target reader, core topic clusters, and editorial guardrails.\n\n2. Plan a brief: say "Plan a brief for …" to create a grounded keyword brief and structured outline in briefs/ and update assets/articles.json.\n\n3. Draft & track: say "Write an article about …" to draft with the on-page SEO checklist, and "Audit or mark published …" to keep your pipeline tracker current.',
    author: null,
    authorUrl: null,
    category: 'writing',
    description:
      'Plan keyword briefs, outlines, and on-page SEO drafts grounded in your real work without inventing search-volume numbers or facts.',
    dir: 'seo-articles',
    id: 'seo-article-writer',
    name: 'SEO Article Writer',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/seo-article-writer',
  },
];
