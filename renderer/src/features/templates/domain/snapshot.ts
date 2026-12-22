/** Bundled modules and onboarding focus options render before the network answers and remain usable offline. */
import type { TemplateEntry, TemplateFocusOption } from './entry';

export const ONBOARDING_FOCUS_SNAPSHOT: readonly TemplateFocusOption[] = [
  { id: 'building-in-public', label: 'Building in public', icon: 'megaphone' },
  { id: 'personal-brand', label: 'Personal brand', icon: 'sparkles' },
  { id: 'client-work', label: 'Client work', icon: 'briefcase' },
  { id: 'reports-proposals', label: 'Reports & proposals', icon: 'file-text' },
  { id: 'research-analysis', label: 'Research & analysis', icon: 'search' },
  { id: 'general-writing', label: 'General writing', icon: 'pen-line' },
];

export const TEMPLATES_SNAPSHOT: readonly TemplateEntry[] = [
  {
    about:
      'Draft LinkedIn posts from your real work and past posts instead of starting from a blank page.\n\n1. Set up: say "Set me up" in chat to share your LinkedIn audience, topics, and style. Drop 2 or 3 past posts into linkedin-ghostwriter/context/past-posts/ so the agent matches your voice.\n\n2. Capture ideas: share a rough thought anytime to save it for later, or ask "What should I post?" to pull concrete post angles from your notes.\n\n3. Draft and publish: say "Write a LinkedIn post about …" to draft from real details, revise in chat, and archive finished posts under linkedin-ghostwriter/posted/.',
    author: null,
    authorUrl: null,
    category: 'writing',
    description: 'Turn work notes and rough ideas into LinkedIn posts in your own voice.',
    dir: 'linkedin-ghostwriter',
    id: 'linkedin-ghostwriter',
    name: 'LinkedIn Ghostwriter',
    onboarding: {
      primary: ['building-in-public', 'personal-brand'],
      keywords: [
        'linkedin',
        'post',
        'posts',
        'public',
        'ghostwriter',
        'voice',
        'brand',
        'writing',
        'social',
        'content',
      ],
    },
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/linkedin-ghostwriter',
  },
  {
    about:
      'Turn rough call notes and emails into clear decisions, action lists, pre-call briefs, and client-ready weekly updates.\n\n1. Log notes: paste call notes, transcripts, or emails in chat. The agent saves a clean summary and updates client-coordinator/tracker.md with decisions, owners, and due dates.\n\n2. Prep for calls: say "Prep a brief for my next client call" to pull open actions, recent decisions, and unresolved questions into a one-page agenda.\n\n3. Draft updates: say "Draft this week\'s client status update" to turn verified progress into a send-ready update under client-coordinator/updates/.',
    author: null,
    authorUrl: null,
    category: 'clients',
    description: 'Track client decisions, open actions, meeting briefs, and weekly updates.',
    dir: 'client-coordinator',
    id: 'client-coordinator',
    name: 'Client Coordinator',
    onboarding: {
      primary: ['client-work'],
      secondary: ['reports-proposals'],
      keywords: ['client', 'clients', 'meeting', 'call', 'brief', 'agency', 'operations'],
    },
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/client-coordinator',
  },
  {
    about:
      'Turn raw tables, notes, and project files into consistent, verified reports without guessing missing numbers or drifting off-format across a batch.\n\n1. Share a template: drop a sample report into report-drafter/templates/ (or describe the sections you need), and keep your raw inputs anywhere in the project.\n\n2. Approve one pilot: say "Draft a report for …" to build a single pilot report first, mark missing data as [MISSING], and confirm the layout before running the rest.\n\n3. Run and verify: once approved, ask to run the rest of the batch—or say "Audit these draft reports against the source files"—to save verified reports and a check-summary.md under report-drafter/output/.',
    author: null,
    authorUrl: null,
    category: 'documents',
    description: 'Draft and verify consistent reports from your templates and raw project files.',
    dir: 'report-drafter',
    id: 'report-drafter',
    name: 'Report Drafter',
    onboarding: {
      primary: ['reports-proposals'],
      secondary: ['client-work', 'research-analysis'],
      keywords: ['report', 'reports', 'proposal', 'proposals', 'batch', 'update', 'documents'],
    },
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/report-drafter',
  },
  {
    about:
      'Search, verify, and compare dense local files with exact citations and without editing your original documents.\n\n1. Add your files: drop PDFs, spreadsheets, Word docs, or photos anywhere in the project. Source files always stay read-only.\n\n2. Ask or compare: ask any question directly in chat for a fast cited lookup, or say "Compare these documents side by side" for a structured comparison table.\n\n3. Save notes: say "Summarize the key findings into research notes" to save clean, cited Markdown briefs under research-analyst/notes/.',
    author: null,
    authorUrl: null,
    category: 'research',
    description: 'Distill PDFs, spreadsheets, and docs into cited notes and comparison tables.',
    dir: 'research-analyst',
    id: 'research-analyst',
    name: 'Research Analyst',
    onboarding: {
      primary: ['research-analysis'],
      secondary: ['building-in-public', 'personal-brand'],
      keywords: ['research', 'pdf', 'spreadsheet', 'citations', 'compare', 'market', 'analysis'],
    },
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/research-analyst',
  },
  {
    about:
      'A ready-to-play animated 9:16 Christmas card from StashBase—easy to personalize and share.\n\n1. Make a card for someone: say "Make a Christmas card for …" and mention your relationship in one line. Your agent writes the wish, updates the live card, and remembers any details you share along the way.\n\n2. Export card to video: export your animated 9:16 Christmas card as an MP4 video saved right in christmas-card/cards/, ready to send on phones.',
    author: null,
    authorUrl: null,
    category: 'seasonal',
    dashboard: 'index.html',
    description:
      'An animated 9:16 Christmas card you can personalize and send to friends and family.',
    dir: 'christmas-card',
    id: 'christmas-card',
    name: 'Christmas Card',
    placement: 'welcome-card',
    screenshot: null,
    sourceUrl: 'https://github.com/liliu-z/stashbase/tree/main/modules/christmas-card',
  },
];
