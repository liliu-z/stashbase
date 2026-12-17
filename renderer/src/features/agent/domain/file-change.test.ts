import { describe, expect, it } from 'vite-plus/test';

import {
  changedSource,
  fileChangesForTool,
  settledFileChanges,
  turnMayHaveChangedFilesUnseen,
} from './file-change';
import type { AgentTranscriptBlock } from './session-transcript';

function tool(
  id: string,
  name: string,
  input: Record<string, unknown>,
  status: Extract<AgentTranscriptBlock, { kind: 'tool' }>['status'] = 'done',
): AgentTranscriptBlock {
  return { id, input, kind: 'tool', name, status };
}

describe('Agent file changes', () => {
  it('reads Claude edits and writes as fragments and whole files', () => {
    expect(
      fileChangesForTool('Edit', {
        file_path: '/project/Research/notes.md',
        new_string: 'b',
        old_string: 'a',
      }),
    ).toEqual([
      {
        action: 'edited',
        path: '/project/Research/notes.md',
        text: { after: 'b', before: 'a', extent: 'fragment' },
      },
    ]);
    expect(
      fileChangesForTool('Edit', {
        filePath: '/project/Research/notes.md',
        newString: 'after',
        oldString: 'before',
      }),
    ).toEqual([
      {
        action: 'edited',
        path: '/project/Research/notes.md',
        text: { after: 'after', before: 'before', extent: 'fragment' },
      },
    ]);
    expect(
      fileChangesForTool('MultiEdit', {
        edits: [
          { new_string: '2', old_string: '1' },
          { new_string: '4', old_string: '3' },
        ],
        file_path: 'notes.md',
      }),
    ).toHaveLength(2);
    expect(fileChangesForTool('Write', { content: '# New', file_path: 'new.md' })).toEqual([
      { action: 'wrote', path: 'new.md', text: { after: '# New', before: '', extent: 'file' } },
    ]);
    expect(
      fileChangesForTool('NotebookEdit', { new_source: 'x', notebook_path: 'a.ipynb' }),
    ).toEqual([{ action: 'edited', path: 'a.ipynb' }]);
  });

  it('unwraps MCP mutation arguments and ignores reads', () => {
    expect(
      fileChangesForTool('mcp__stashbase__edit_file', {
        arguments: { new_text: 'after', old_text: 'before', path: '/project/Research/notes.md' },
      }),
    ).toEqual([
      {
        action: 'edited',
        path: '/project/Research/notes.md',
        text: { after: 'after', before: 'before', extent: 'fragment' },
      },
    ]);
    expect(
      fileChangesForTool('stashbase_write_file', { arguments: { content: 'hi', path: 'a.md' } }),
    ).toMatchObject([{ action: 'wrote', path: 'a.md' }]);
    expect(fileChangesForTool('stashbase_delete_file', { path: 'a.md' })).toEqual([
      { action: 'deleted', path: 'a.md' },
    ]);
    expect(fileChangesForTool('stashbase_read_file', { path: 'a.md' })).toEqual([]);
    expect(fileChangesForTool('Bash', { command: 'rm a.md' })).toEqual([]);
  });

  it('keeps server diffs whole with their counts and reads Codex patches', () => {
    expect(
      fileChangesForTool('FileDiff', {
        additions: 1,
        after: 'one\ntwo\n',
        before: 'one\n',
        deletions: 0,
        path: 'notes.md',
      }),
    ).toEqual([
      {
        action: 'changed',
        counts: { additions: 1, deletions: 0 },
        path: 'notes.md',
        text: { after: 'one\ntwo\n', before: 'one\n', extent: 'file' },
      },
    ]);
    expect(
      fileChangesForTool('FileDiff', { after: 'x', before: '', path: 'new.md' }),
    ).toMatchObject([{ action: 'created' }]);
    expect(
      fileChangesForTool('File change', {
        changes: [
          { diff: '@@ -1 +1 @@\n-a\n+b\n', kind: { type: 'update' }, path: 'notes.md' },
          { kind: 'add', path: 'new.md' },
          { path: '' },
          'junk',
        ],
      }),
    ).toEqual([
      { action: 'edited', patch: '@@ -1 +1 @@\n-a\n+b\n', path: 'notes.md' },
      { action: 'created', path: 'new.md' },
    ]);
  });

  it('lists only settled changes, once per path with the latest action', () => {
    const changes = settledFileChanges([
      { input: { content: 'a', file_path: 'a.md' }, name: 'Write', status: 'done' },
      {
        input: { file_path: 'a.md', new_string: 'b', old_string: 'a' },
        name: 'Edit',
        status: 'done',
      },
      { input: { content: 'x', file_path: 'denied.md' }, name: 'Write', status: 'denied' },
      { input: { content: 'x', file_path: 'running.md' }, name: 'Write', status: 'running' },
      { input: { command: 'ls' }, name: 'Bash', status: 'done' },
    ]);
    expect(changes).toMatchObject([{ action: 'edited', path: 'a.md' }]);
  });

  it('resolves changed paths to sources only inside the scoped folder', () => {
    const scope = { kind: 'folder' as const, path: '/project/Research' };
    expect(changedSource(scope, '/project/Research/notes/a.md')).toEqual({
      folderPath: '/project/Research',
      path: 'notes/a.md',
    });
    expect(changedSource(scope, 'notes/a.md')).toEqual({
      folderPath: '/project/Research',
      path: 'notes/a.md',
    });
    expect(changedSource(scope, './a.md')).toEqual({
      folderPath: '/project/Research',
      path: 'a.md',
    });
    expect(changedSource(scope, '/project/Other/a.md')).toBeNull();
    expect(changedSource(scope, '/project/Research')).toBeNull();
    expect(changedSource(scope, '../a.md')).toBeNull();
    expect(changedSource(scope, 'C:/Users/a.md')).toBeNull();
    expect(
      changedSource(
        { kind: 'folder', path: 'C:\\Library\\Research' },
        'C:\\Library\\Research\\a.md',
      ),
    ).toEqual({
      folderPath: 'C:\\Library\\Research',
      path: 'a.md',
    });
  });

  it('matches a Windows drive letter in either case and every directory exactly', () => {
    const scope = { kind: 'folder' as const, path: 'C:\\Users\\Me\\Research' };
    // Agents report `c:\…` for a project opened as `C:\…`; both name one drive.
    for (const reported of [
      'c:\\Users\\Me\\Research\\notes\\Plan.md',
      'c:/Users/Me/Research/notes/Plan.md',
    ]) {
      expect(changedSource(scope, reported), reported).toEqual({
        folderPath: 'C:\\Users\\Me\\Research',
        path: 'notes/Plan.md',
      });
    }
    // A directory can be case-sensitive on Windows, so `research` may be a
    // different folder from the open `Research`.
    expect(changedSource(scope, 'C:\\users\\me\\research\\notes\\Plan.md')).toBeNull();
    expect(
      changedSource({ kind: 'folder', path: 'C:/work/Project' }, 'C:/work/project/notes.md'),
    ).toBeNull();
    expect(changedSource(scope, 'c:\\Users\\Me\\Research')).toBeNull();
    expect(changedSource(scope, 'c:\\Users\\Me\\Research-old\\a.md')).toBeNull();
    expect(changedSource(scope, 'd:\\Users\\Me\\Research\\a.md')).toBeNull();
    // UNC shares and POSIX folders keep an exact match.
    expect(
      changedSource(
        { kind: 'folder', path: '\\\\server\\share\\Notes' },
        '\\\\SERVER\\share\\notes\\a.md',
      ),
    ).toBeNull();
    expect(
      changedSource({ kind: 'folder', path: '/project/Research' }, '/project/research/a.md'),
    ).toBeNull();
  });

  it('resolves a project at a drive root from either drive-letter case', () => {
    for (const root of ['C:\\', 'C:/', 'c:\\']) {
      const scope = { kind: 'folder' as const, path: root };
      expect(changedSource(scope, 'c:/notes.md'), root).toEqual({
        folderPath: root,
        path: 'notes.md',
      });
      expect(changedSource(scope, 'C:\\drafts\\a.md'), root).toEqual({
        folderPath: root,
        path: 'drafts/a.md',
      });
      expect(changedSource(scope, 'D:\\notes.md'), root).toBeNull();
      expect(changedSource(scope, 'C:'), root).toBeNull();
      expect(changedSource(scope, 'c:'), root).toBeNull();
    }
    // A relative POSIX name that merely starts with a letter and a colon keeps
    // its spelling.
    expect(changedSource({ kind: 'folder', path: '/project' }, 'x:notes.md')).toEqual({
      folderPath: '/project',
      path: 'x:notes.md',
    });
  });

  it('tells a turn that may have written unseen from one that only read or reported', () => {
    const prompt: AgentTranscriptBlock = { id: 'u2', kind: 'user', text: 'Draft the intro' };
    const earlier = [
      { id: 'u1', kind: 'user', text: 'Look around' } satisfies AgentTranscriptBlock,
      tool('bash-0', 'Bash', { command: 'mkdir research' }),
    ];
    const readOnly = [
      tool('read-1', 'Read', { file_path: '/project/Research/roles/writer.md' }),
      tool('list-1', 'mcp__stashbase__list_directory', { path: '/project/Research' }),
      tool('search-1', 'mcp__stashbase__search_project', { query: 'Jev' }),
      tool('ask-1', 'AskUserQuestion', { questions: [] }),
    ];

    // A shell heredoc and a subagent both write without naming a file.
    expect(
      turnMayHaveChangedFilesUnseen([
        ...earlier,
        prompt,
        ...readOnly,
        tool('bash-1', 'Bash', { command: "cat > drafts/intro.md <<'EOF'\n# Jev\nEOF" }),
      ]),
    ).toBe(true);
    expect(
      turnMayHaveChangedFilesUnseen([
        prompt,
        tool('agent-1', 'Agent', { prompt: 'Draft the intro', subagent_type: 'general-purpose' }),
      ]),
    ).toBe(true);
    // A write this module reads has already reported its path as it settled.
    expect(
      turnMayHaveChangedFilesUnseen([
        ...earlier,
        prompt,
        ...readOnly,
        tool('write-1', 'Write', { content: '# Jev', file_path: 'drafts/intro.md' }),
      ]),
    ).toBe(false);
    // A denied command never ran; the earlier turn's command is not this one.
    expect(
      turnMayHaveChangedFilesUnseen([
        ...earlier,
        prompt,
        tool('bash-1', 'Bash', { command: 'rm -rf drafts' }, 'denied'),
      ]),
    ).toBe(false);
    expect(turnMayHaveChangedFilesUnseen([prompt, ...readOnly])).toBe(false);
  });
});
