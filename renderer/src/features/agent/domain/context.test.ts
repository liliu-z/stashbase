import { describe, expect, it } from 'vite-plus/test';

import { externalSource } from '@/shared/domain/external-source';

import {
  addContextItem,
  contextItemKey,
  contextItemName,
  PASSAGE_QUOTE_LIMIT,
  passageContextItem,
  passageLocatable,
  rankMentionSuggestions,
  removeContextItem,
  removeMentionText,
  segmentFileMentions,
  staleContext,
  validateContext,
  type AgentContextItem,
  type AgentScopeListing,
} from './context';
import { currentContextSource } from './draft-context';
import { renderPromptContext } from './prompt-context';

const listing: AgentScopeListing = {
  files: [
    { format: 'md', path: 'docs/archive/agent-panel.md' },
    { format: 'md', path: 'docs/agent.md' },
    { format: 'md', path: 'agent-notes.md' },
    { format: 'md', path: 'notes/agent.md' },
    { format: 'md', path: 'readme.md' },
    { format: 'generic', path: 'agent.bin' },
  ],
  folders: ['docs', 'docs/archive', 'social/x-posts'],
};

const source = (path: string, format: 'md' | 'pdf' = 'md'): AgentContextItem => ({
  boundVersion: null,
  format,
  kind: 'source',
  source: { folderPath: '/Library/Research', path },
});

const passage = (path: string, quote: string): AgentContextItem => {
  const item = passageContextItem({ folderPath: '/Library/Research', path }, quote);
  if (!item) throw new Error('empty passage');
  return item;
};

const transient: AgentContextItem = {
  kind: 'transient',
  name: 'screen shot.png',
  path: '/tmp/stashbase-attachments/batch/screen shot.png',
};

describe('context items', () => {
  it('keys, names, adds without duplicates, and removes by key', () => {
    const a = source('docs/agent.md');
    expect(contextItemKey(a)).toBe('source:/Library/Research/docs/agent.md');
    expect(contextItemKey(transient)).toBe(
      'transient:/tmp/stashbase-attachments/batch/screen shot.png',
    );
    expect(contextItemName(a)).toBe('agent.md');
    expect(contextItemName(transient)).toBe('screen shot.png');
    const once = addContextItem([], a);
    const twice = addContextItem(once, { ...a });
    expect(twice).toEqual([a]);
    expect(addContextItem(twice, transient)).toEqual([a, transient]);
    expect(removeContextItem([a, transient], contextItemKey(a))).toEqual([transient]);
  });

  it('keeps two passages of one file, and the file itself, apart', () => {
    const first = passage('docs/agent.md', 'First paragraph.');
    const keys = [
      contextItemKey(first),
      contextItemKey(passage('docs/agent.md', 'Second paragraph.')),
      contextItemKey(source('docs/agent.md')),
    ];
    expect(new Set(keys).size).toBe(3);
    expect(contextItemKey(passage('docs/agent.md', '  First paragraph.\n'))).toBe(keys[0]);
    expect(addContextItem([first], passage('docs/agent.md', 'First paragraph.'))).toEqual([first]);
    expect(passageContextItem({ folderPath: '/Library/Research', path: 'a.md' }, ' \n ')).toBe(
      null,
    );
  });

  it('distinguishes identical quotes at different source locations and marks PDF/DOCX/PPTX locatable', () => {
    const page2 = passageContextItem(
      { folderPath: '/Library/Research', path: 'report.pdf' },
      'Key figure',
      { pdfPage: 2 },
    );
    const page5 = passageContextItem(
      { folderPath: '/Library/Research', path: 'report.pdf' },
      'Key figure',
      { pdfPage: 5 },
    );
    if (!page2 || !page5) throw new Error('expected passages');
    expect(contextItemKey(page2)).not.toBe(contextItemKey(page5));
    expect(addContextItem([page2], page5)).toHaveLength(2);
    expect(passageLocatable({ folderPath: '/Library/Research', path: 'a.md' })).toBe(true);
    expect(passageLocatable({ folderPath: '/Library/Research', path: 'report.pdf' })).toBe(true);
    expect(passageLocatable({ folderPath: '/Library/Research', path: 'contract.docx' })).toBe(true);
    expect(passageLocatable({ folderPath: '/Library/Research', path: 'deck.pptx' })).toBe(true);
    expect(passageLocatable({ folderPath: '/Library/Research', path: 'sales.csv' })).toBe(false);
  });
});

describe('mention ranking', () => {
  it('prioritizes exact filename and prefix matches and includes generic files for native fallback', () => {
    expect(rankMentionSuggestions(listing, 'agent').map((s) => s.path)).toEqual([
      'docs/agent.md',
      'notes/agent.md',
      'agent.bin',
      'agent-notes.md',
      'docs/archive/agent-panel.md',
    ]);
  });

  it('is stable for an empty query, caps results, and includes folders', () => {
    expect(rankMentionSuggestions(listing, '', [], 2).map((s) => s.path)).toEqual([
      'docs',
      'docs/archive',
    ]);
    expect(rankMentionSuggestions(listing, 'archive').map((s) => [s.path, s.kind])).toEqual([
      ['docs/archive', 'folder'],
      ['docs/archive/agent-panel.md', 'file'],
    ]);
  });

  it('ignores punctuation, case, and accents and returns nothing without a listing', () => {
    expect(rankMentionSuggestions(listing, 'xpos').map((s) => s.path)).toEqual(['social/x-posts']);
    expect(
      rankMentionSuggestions(
        { files: [{ format: 'md', path: 'Docs/Résumé 2026/案例-总结.md' }], folders: [] },
        'resume/2026案例总结',
      ),
    ).toEqual([{ format: 'md', kind: 'file', path: 'Docs/Résumé 2026/案例-总结.md' }]);
    expect(rankMentionSuggestions(null, 'agent')).toEqual([]);
  });

  it('leads with the open documents and keeps them ahead of equal scores', () => {
    expect(rankMentionSuggestions(listing, '', ['notes/agent.md'], 3).map((s) => s.path)).toEqual([
      'notes/agent.md',
      'docs',
      'docs/archive',
    ]);
    expect(rankMentionSuggestions(listing, 'agent', ['notes/agent.md']).map((s) => s.path)).toEqual(
      [
        'notes/agent.md',
        'docs/agent.md',
        'agent.bin',
        'agent-notes.md',
        'docs/archive/agent-panel.md',
      ],
    );
    // Being open never outranks a closer match.
    expect(
      rankMentionSuggestions(listing, 'archive', ['docs/archive/agent-panel.md']).map(
        (s) => s.path,
      ),
    ).toEqual(['docs/archive', 'docs/archive/agent-panel.md']);
  });

  it('prefers the active directory and project root over archived duplicates with the same basename', () => {
    const duplicateListing: AgentScopeListing = {
      files: [
        { format: 'md', path: 'archive/draft.md' },
        { format: 'md', path: 'draft.md' },
        { format: 'md', path: 'notes/draft.md' },
        { format: 'md', path: 'notes/brief.md' },
      ],
      folders: ['archive', 'notes'],
    };
    expect(rankMentionSuggestions(duplicateListing, 'draft').map((s) => s.path)).toEqual([
      'draft.md',
      'notes/draft.md',
      'archive/draft.md',
    ]);
    expect(
      rankMentionSuggestions(duplicateListing, 'draft', [], 8, 'notes/brief.md').map((s) => s.path),
    ).toEqual(['notes/draft.md', 'draft.md', 'archive/draft.md']);
  });
});

describe('mention text editing', () => {
  it('removes a mention run at the end and in the middle', () => {
    expect(removeMentionText('read @docs/agent.md ', 'docs/agent.md')).toBe('read ');
    expect(removeMentionText('read @docs/agent.md now', 'docs/agent.md')).toBe('read now');
    expect(removeMentionText('@docs/agent.md first', 'docs/agent.md')).toBe('first');
    expect(removeMentionText('see @docs/agent.md', 'docs/agent.md')).toBe('see');
    expect(removeMentionText('see @docs/agent.md.bak', 'docs/agent.md')).toBe(
      'see @docs/agent.md.bak',
    );
  });
});

describe('context validation', () => {
  const scope = { kind: 'folder', path: '/Library/Research' } as const;

  it('reports each status and lets only stale items block a send', () => {
    const items = [
      source('docs/agent.md'),
      source('gone.md'),
      source('paper.pdf', 'pdf'),
      source('scan.pdf', 'pdf'),
      source('talk.pdf', 'pdf'),
      transient,
    ];
    const validations = validateContext(items, {
      listing: {
        files: [
          { format: 'md', path: 'docs/agent.md' },
          { format: 'pdf', path: 'paper.pdf' },
          { format: 'pdf', path: 'scan.pdf' },
          { format: 'pdf', path: 'talk.pdf' },
        ],
        folders: [],
      },
      readiness: { 'paper.pdf': 'pending', 'scan.pdf': 'failed', 'talk.pdf': 'blocked' },
      scope,
    });
    expect(validations.map((v) => [v.status, v.reason])).toEqual([
      ['ready', null],
      ['stale', 'This file is no longer in the project.'],
      ['preparing', 'Searchable text is still being prepared.'],
      ['failed', 'Searchable text unavailable; the agent will read the original file.'],
      ['blocked', 'Preparation is blocked.'],
      ['ready', null],
    ]);
    expect(staleContext(validations).map((v) => v.item)).toEqual([source('gone.md')]);
  });

  it('treats a project scope or another folder as stale and an unknown listing as ready', () => {
    expect(
      validateContext([source('docs/agent.md')], {
        listing: null,
        readiness: {},
        scope: { kind: 'folder', path: '/project/Research' },
      })[0],
    ).toMatchObject({ reason: 'This file belongs to a different project.', status: 'stale' });
    expect(
      validateContext([source('docs/agent.md')], {
        listing: null,
        readiness: {},
        scope: { kind: 'folder', path: '/Library/Other' },
      })[0]?.status,
    ).toBe('stale');
    expect(
      validateContext([source('docs/agent.md')], { listing: null, readiness: {}, scope })[0]
        ?.status,
    ).toBe('ready');
  });

  it('refuses a passage only when its file left the folder or it is too long', () => {
    const validations = validateContext(
      [
        passage('docs/agent.md', 'Short.'),
        passage('docs/agent.md', 'x'.repeat(PASSAGE_QUOTE_LIMIT + 1)),
        passage('gone.md', 'Short.'),
      ],
      {
        listing,
        // A pending or changed file does not matter: the quote travels itself.
        readiness: { 'docs/agent.md': 'pending' },
        scope,
        versions: { 'docs/agent.md': 7 },
      },
    );
    expect(validations.map((v) => v.status)).toEqual(['ready', 'stale', 'stale']);
    expect(validations[1]?.reason).toContain('longer than');
    expect(validations[2]?.reason).toBe('This file is no longer in the project.');
  });
});

const outside = (token: string, format: 'md' | 'pdf' = 'pdf'): AgentContextItem => ({
  boundVersion: null,
  format,
  kind: 'source',
  source: externalSource(token, `/Users/reader/Desktop/report.${format}`),
});

describe('external files', () => {
  const scope = { kind: 'folder', path: '/Library/Research' } as const;

  it('binds by its own path whatever grant it was opened under', () => {
    expect(contextItemKey(outside('grant-one-abcdefghijklmn'))).toBe(
      contextItemKey(outside('grant-two-abcdefghijklmn')),
    );
    expect(
      addContextItem([outside('grant-one-abcdefghijklmn')], outside('grant-two-abcdefghijklmn')),
    ).toHaveLength(1);
  });

  it('is ready outside the listing and gives the Agent its absolute path', () => {
    const passageItem = passageContextItem(
      externalSource('grant-one-abcdefghijklmn', '/Users/reader/Desktop/report.md'),
      'Quote.',
    );
    if (!passageItem) throw new Error('empty passage');
    const validations = validateContext([outside('grant-one-abcdefghijklmn'), passageItem], {
      listing,
      readiness: {},
      scope,
    });
    expect(validations.map((v) => v.status)).toEqual(['ready', 'ready']);
    expect(
      renderPromptContext('What does it say?', [
        { item: passageItem, resolved: null },
        { item: outside('grant-one-abcdefghijklmn'), resolved: null },
      ]),
    ).toBe(
      [
        'What does it say?',
        '',
        'Selected passages:',
        '- /Users/reader/Desktop/report.md',
        '  > Quote.',
        '',
        'Attached files:',
        '- /Users/reader/Desktop/report.pdf',
      ].join('\n'),
    );
  });

  it('is included while in front for any visible file format, until already bound', () => {
    const environment = (path: string) => ({
      activeSource: externalSource('grant-one-abcdefghijklmn', path),
      folderPath: '/Library/Research',
      listing,
      readiness: {},
      versions: {},
    });
    expect(currentContextSource(environment('/Users/reader/report.pdf'), [])?.path).toBe(
      '/Users/reader/report.pdf',
    );
    expect(currentContextSource(environment('/Users/reader/data.csv'), [])?.path).toBe(
      '/Users/reader/data.csv',
    );
    expect(currentContextSource(environment('/Users/reader/deck.pptx'), [])?.path).toBe(
      '/Users/reader/deck.pptx',
    );
    expect(
      currentContextSource(environment('/Users/reader/Desktop/report.pdf'), [
        outside('grant-two-abcdefghijklmn'),
      ]),
    ).toBeNull();
  });
});

describe('prompt rendering', () => {
  it('leaves text alone without context and renders the legacy suffix otherwise', () => {
    expect(renderPromptContext('hello', [])).toBe('hello');
    const rendered = renderPromptContext('Summarize these.', [
      { item: source('notes.md'), resolved: null },
      {
        item: source('paper.pdf', 'pdf'),
        resolved: {
          available: true,
          kind: 'derived',
          path: '/Library/Research/paper.pdf',
          reason: '',
          sourceFormat: 'pdf',
          sourcePath: 'paper.pdf',
        },
      },
      {
        item: source('scan.pdf', 'pdf'),
        resolved: {
          available: false,
          kind: 'direct',
          path: '/Library/Research/scan.pdf',
          reason: 'Searchable text is pending or preparation failed.',
          sourceFormat: 'pdf',
          sourcePath: 'scan.pdf',
        },
      },
      { item: transient, resolved: null },
    ]);
    expect(rendered).toBe(
      [
        'Summarize these.',
        '',
        'Attached files:',
        '- /Library/Research/notes.md',
        '- paper.pdf (for text context, use mcp__stashbase__read_file with path /Library/Research/paper.pdf; it returns the derived text representation for this pdf)',
        '- /Library/Research/scan.pdf (StashBase text extraction is not ready; read this pdf directly with native tools)',
        '- /tmp/stashbase-attachments/batch/screen shot.png',
      ].join('\n'),
    );
    expect(renderPromptContext('', [{ item: transient, resolved: null }])).toBe(
      'Attached files:\n- /tmp/stashbase-attachments/batch/screen shot.png',
    );
  });

  it('renders passages as quoted blocks ahead of the attached files', () => {
    const rendered = renderPromptContext('Tighten these.', [
      { item: source('notes.md'), resolved: null },
      { item: passage('docs/agent.md', 'First line.\n\nThird line.'), resolved: null },
      { item: passage('notes.md', 'Only line.'), resolved: null },
    ]);
    expect(rendered).toBe(
      [
        'Tighten these.',
        '',
        'Selected passages:',
        '- /Library/Research/docs/agent.md',
        '  > First line.',
        '  >',
        '  > Third line.',
        '- /Library/Research/notes.md',
        '  > Only line.',
        '',
        'Attached files:',
        '- /Library/Research/notes.md',
      ].join('\n'),
    );
    expect(renderPromptContext('', [{ item: passage('a.md', 'Quote.'), resolved: null }])).toBe(
      'Selected passages:\n- /Library/Research/a.md\n  > Quote.',
    );
  });

  it('serializes PDF page, PPTX slide, and DOCX section locations in Selected passages headers', () => {
    const pdfPassage = passageContextItem(
      { folderPath: '/Library/Research', path: 'report.pdf' },
      'Revenue increased.',
      { pdfPage: 4, pdfPageEnd: 5 },
    );
    const pptxPassage = passageContextItem(
      { folderPath: '/Library/Research', path: 'deck.pptx' },
      'Q4 Roadmap',
      { slide: 3 },
    );
    const docxPassage = passageContextItem(
      { folderPath: '/Library/Research', path: 'msa.docx' },
      'Liability cap.',
      { section: 'Limitation of Liability' },
    );
    if (!pdfPassage || !pptxPassage || !docxPassage) throw new Error('expected passages');
    expect(
      renderPromptContext('Compare these.', [
        { item: pdfPassage, resolved: null },
        { item: pptxPassage, resolved: null },
        { item: docxPassage, resolved: null },
      ]),
    ).toBe(
      [
        'Compare these.',
        '',
        'Selected passages:',
        '- /Library/Research/report.pdf (pages 4-5)',
        '  > Revenue increased.',
        '- /Library/Research/deck.pptx (slide 3)',
        '  > Q4 Roadmap',
        '- /Library/Research/msa.docx (section: Limitation of Liability)',
        '  > Liability cap.',
      ].join('\n'),
    );
  });

  it('adds read_file extraction hints for transient Office attachments only when enabled', () => {
    const pptx: AgentContextItem = {
      kind: 'transient',
      name: 'Presentation1.pptx',
      path: '/tmp/stashbase-attachments/batch/Presentation1.pptx',
    };
    const xlsx: AgentContextItem = {
      kind: 'transient',
      name: 'Budget.xlsx',
      path: '/tmp/stashbase-attachments/batch/Budget.xlsx',
    };
    const docx: AgentContextItem = {
      kind: 'transient',
      name: 'Brief.docx',
      path: '/tmp/stashbase-attachments/batch/Brief.docx',
    };
    const pdf: AgentContextItem = {
      kind: 'transient',
      name: 'Slides.pdf',
      path: '/tmp/stashbase-attachments/batch/Slides.pdf',
    };
    const items = [
      { item: pptx, resolved: null },
      { item: xlsx, resolved: null },
      { item: docx, resolved: null },
      { item: pdf, resolved: null },
      { item: transient, resolved: null },
    ];

    expect(renderPromptContext('Read these', items, { hintTransientExtraction: true })).toBe(
      [
        'Read these',
        '',
        'Attached files:',
        '- /tmp/stashbase-attachments/batch/Presentation1.pptx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Presentation1.pptx; it returns the derived text representation for this pptx)',
        '- /tmp/stashbase-attachments/batch/Budget.xlsx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Budget.xlsx; it returns the derived text representation for this xlsx)',
        '- /tmp/stashbase-attachments/batch/Brief.docx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Brief.docx; it returns the derived text representation for this docx)',
        '- /tmp/stashbase-attachments/batch/Slides.pdf',
        '- /tmp/stashbase-attachments/batch/screen shot.png',
      ].join('\n'),
    );

    expect(
      renderPromptContext('Read these', items, {
        hintTransientExtraction: true,
        hintTransientPdfExtraction: true,
      }),
    ).toBe(
      [
        'Read these',
        '',
        'Attached files:',
        '- /tmp/stashbase-attachments/batch/Presentation1.pptx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Presentation1.pptx; it returns the derived text representation for this pptx)',
        '- /tmp/stashbase-attachments/batch/Budget.xlsx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Budget.xlsx; it returns the derived text representation for this xlsx)',
        '- /tmp/stashbase-attachments/batch/Brief.docx (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Brief.docx; it returns the derived text representation for this docx)',
        '- /tmp/stashbase-attachments/batch/Slides.pdf (for text context, use mcp__stashbase__read_file with path /tmp/stashbase-attachments/batch/Slides.pdf; it returns the derived text representation for this pdf)',
        '- /tmp/stashbase-attachments/batch/screen shot.png',
      ].join('\n'),
    );

    expect(renderPromptContext('Read these', [{ item: pptx, resolved: null }])).toBe(
      'Read these\n\nAttached files:\n- /tmp/stashbase-attachments/batch/Presentation1.pptx',
    );
  });

  it('uses each runtime tool name for derived file hints', () => {
    const derivedPdf = {
      item: source('paper.pdf', 'pdf'),
      resolved: {
        available: true,
        kind: 'derived' as const,
        path: '/Library/Research/paper.pdf',
        reason: '',
        sourceFormat: 'pdf',
        sourcePath: 'paper.pdf',
      },
    };
    expect(renderPromptContext('Read', [derivedPdf], { agent: 'stashbase' })).toBe(
      'Read\n\nAttached files:\n- paper.pdf (for text context, use stashbase_read_file with path /Library/Research/paper.pdf; it returns the derived text representation for this pdf)',
    );
    expect(renderPromptContext('Read', [derivedPdf], { agent: 'antigravity' })).toBe(
      'Read\n\nAttached files:\n- paper.pdf (for text context, use StashBase MCP read_file with path /Library/Research/paper.pdf; it returns the derived text representation for this pdf)',
    );
  });
});

describe('file mention segmentation', () => {
  it('chips @ mentions, bare paths, and attachment paths while keeping prose as text', () => {
    expect(segmentFileMentions('See @topic/note.md and docs/a.pdf now')).toEqual([
      { kind: 'text', text: 'See' },
      { kind: 'text', text: ' ' },
      { kind: 'mention', path: 'topic/note.md', start: 3 },
      { kind: 'text', text: ' and' },
      { kind: 'text', text: ' ' },
      { kind: 'mention', path: 'docs/a.pdf', start: 22 },
      { kind: 'text', text: ' now' },
    ]);
    const attached = '/tmp/batch/screen shot.png';
    expect(segmentFileMentions(`Look at ${attached}.`, [attached])).toEqual([
      { kind: 'text', text: 'Look at ' },
      { kind: 'mention', path: attached, start: 8 },
      { kind: 'text', text: '.' },
    ]);
    expect(segmentFileMentions('Read the README.md first')).toEqual([
      { kind: 'text', text: 'Read the README.md first' },
    ]);
  });
});
