import { describe, expect, it } from 'vite-plus/test';

import { httpClient } from '@/test/fakes/http';

import { createAgentSessionAdapter } from './session-api';

describe('Agent session history', () => {
  it('replays a quoted attachment in the chat folder as a passage and the rest as uploads', async () => {
    const api = createAgentSessionAdapter(
      httpClient({
        effort: null,
        messages: [
          {
            attachments: [
              {
                name: 'essay.md',
                path: '/project/Research/drafts/essay.md',
                quote: 'The opening line.',
              },
              { name: 'other.md', path: '/project/Plans/other.md', quote: 'Elsewhere.' },
              { name: 'chart.png', path: '/tmp/chart.png', previewUrl: '/api/preview?p=chart' },
            ],
            id: 'user-1',
            kind: 'user',
            text: 'Is this clear?',
          },
        ],
        protocol: 2,
      }),
      'http://127.0.0.1:1',
    );
    const replay = await api.replay(
      {
        agent: 'codex',
        hasContent: true,
        id: 'session-1',
        lastModified: 42,
        scope: { kind: 'folder', path: '/project/Research' },
        title: 'Research',
      },
      new AbortController().signal,
    );

    expect(replay.transcript).toEqual([
      {
        context: [
          {
            kind: 'passage',
            quote: 'The opening line.',
            source: { folderPath: '/project/Research', path: 'drafts/essay.md' },
          },
          { kind: 'transient', name: 'other.md', path: '/project/Plans/other.md' },
          {
            kind: 'transient',
            name: 'chart.png',
            path: '/tmp/chart.png',
            previewUrl: 'http://127.0.0.1:1/api/preview?p=chart',
          },
        ],
        id: 'user-1',
        kind: 'user',
        text: 'Is this clear?',
      },
    ]);
  });

  it('replays project file attachments as bound sources while leaving external and uploaded files transient', async () => {
    const api = createAgentSessionAdapter(
      httpClient({
        effort: null,
        messages: [
          {
            attachments: [
              { name: 'index.html', path: '/project/Research/index.html' },
              { name: 'report.pdf', path: 'papers/report.pdf' },
              { name: 'outside.md', path: '/project/Other/outside.md' },
              {
                name: 'shot.png',
                path: '/tmp/stashbase-attachments/1/shot.png',
                previewUrl: '/api/agent/attachment-preview?path=shot',
              },
            ],
            id: 'user-1',
            kind: 'user',
            text: 'Check these files',
          },
          {
            attachments: [
              { name: 'only-upload.png', path: '/tmp/stashbase-attachments/1/only-upload.png' },
            ],
            id: 'user-2',
            kind: 'user',
            text: 'Only transient upload',
          },
        ],
        protocol: 2,
      }),
      'http://127.0.0.1:1',
    );
    const replay = await api.replay(
      {
        agent: 'codex',
        hasContent: true,
        id: 'session-1',
        lastModified: 42,
        scope: { kind: 'folder', path: '/project/Research' },
        title: 'Research',
      },
      new AbortController().signal,
    );

    expect(replay.transcript).toEqual([
      {
        context: [
          {
            boundVersion: null,
            format: 'html',
            kind: 'source',
            source: { folderPath: '/project/Research', path: 'index.html' },
          },
          {
            boundVersion: null,
            format: 'pdf',
            kind: 'source',
            source: { folderPath: '/project/Research', path: 'papers/report.pdf' },
          },
          { kind: 'transient', name: 'outside.md', path: '/project/Other/outside.md' },
          {
            kind: 'transient',
            name: 'shot.png',
            path: '/tmp/stashbase-attachments/1/shot.png',
            previewUrl: 'http://127.0.0.1:1/api/agent/attachment-preview?path=shot',
          },
        ],
        id: 'user-1',
        kind: 'user',
        text: 'Check these files',
      },
      {
        attachments: [
          { name: 'only-upload.png', path: '/tmp/stashbase-attachments/1/only-upload.png' },
        ],
        id: 'user-2',
        kind: 'user',
        text: 'Only transient upload',
      },
    ]);
  });

  it('replays Windows project paths and quotes as bound sources regardless of drive letter case', async () => {
    const api = createAgentSessionAdapter(
      httpClient({
        effort: null,
        messages: [
          {
            attachments: [
              { name: 'index.html', path: 'c:\\project\\Research\\index.html' },
              {
                name: 'essay.md',
                path: 'c:/project/Research/drafts/essay.md',
                quote: 'Opening line.',
              },
            ],
            id: 'user-win',
            kind: 'user',
            text: 'Update the page',
          },
        ],
        protocol: 2,
      }),
      'http://127.0.0.1:1',
    );
    const replay = await api.replay(
      {
        agent: 'codex',
        hasContent: true,
        id: 'session-win',
        lastModified: 42,
        scope: { kind: 'folder', path: 'C:\\project\\Research' },
        title: 'Research',
      },
      new AbortController().signal,
    );

    expect(replay.transcript).toEqual([
      {
        context: [
          {
            boundVersion: null,
            format: 'html',
            kind: 'source',
            source: { folderPath: 'C:\\project\\Research', path: 'index.html' },
          },
          {
            kind: 'passage',
            quote: 'Opening line.',
            source: { folderPath: 'C:\\project\\Research', path: 'drafts/essay.md' },
          },
        ],
        id: 'user-win',
        kind: 'user',
        text: 'Update the page',
      },
    ]);
  });

  it('attributes folder-scoped history rows to the requested folder', async () => {
    const historyClient = httpClient([
      { hasContent: true, id: 'session-1', title: 'Research', lastModified: 42 },
    ]);

    await expect(
      createAgentSessionAdapter(historyClient, 'http://127.0.0.1:1').list(
        'codex',
        { kind: 'folder', path: '/Library/Research' },
        new AbortController().signal,
      ),
    ).resolves.toEqual([
      {
        agent: 'codex',
        hasContent: true,
        id: 'session-1',
        lastModified: 42,
        scope: { kind: 'folder', path: '/Library/Research' },
        title: 'Research',
      },
    ]);
  });
});
