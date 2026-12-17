import { describe, expect, it } from 'vite-plus/test';

import { agentCommandSummary, agentCommandSummaryText } from './command-presentation';
import {
  agentActivitySummary,
  agentPermissionTitle,
  agentToolPayload,
  agentToolResult,
  agentToolRow,
  type AgentToolBlock,
} from './tool-presentation';

const projectPathFor = (path: string) =>
  path.startsWith('/project/') ? path.slice('/project/'.length) : null;

const tool = (overrides: Partial<AgentToolBlock> = {}): AgentToolBlock => ({
  id: 'tool-1',
  input: { command: 'pnpm test:agent' },
  kind: 'tool',
  name: 'Bash',
  status: 'running',
  ...overrides,
});

describe('Agent tool presentation', () => {
  it('uses human verbs and count-free activity summaries', () => {
    expect(agentToolRow(tool())).toEqual({
      mono: true,
      target: 'pnpm test:agent',
      verb: 'Ran',
    });
    expect(
      agentActivitySummary(
        [tool({ status: 'done' }), tool({ id: 'tool-2', status: 'done' })],
        false,
      ),
    ).toBe('Ran commands');
  });

  it('names the step in hand while the work moves, and clips a long one once', () => {
    // The turn is what makes a group live, so the header still names the last
    // step between two calls, when nothing is running.
    expect(
      agentActivitySummary(
        [tool({ status: 'done' }), tool({ id: 'tool-2', status: 'done' })],
        true,
      ),
    ).toBe('Ran pnpm test:agent…');
    // Parallel calls: the one still running is the step in hand, even when a
    // later call has already settled.
    expect(
      agentActivitySummary(
        [
          tool(),
          {
            ...tool({ id: 'read-1', status: 'done' }),
            input: { path: '/project/plan.md' },
            name: 'stashbase_read_file',
          },
        ],
        true,
      ),
    ).toBe('Ran pnpm test:agent…');
    const long = agentActivitySummary(
      [tool({ input: { command: `pnpm exec vitest run ${'x'.repeat(80)}` } })],
      true,
    );
    expect(long.endsWith('…')).toBe(true);
    expect(long.endsWith('……')).toBe(false);
    expect(long.length).toBeLessThan(60);
  });

  it('unwraps MCP arguments and bounds payloads and results', () => {
    expect(agentToolPayload({ command: 'ls -la /project' })).toBe('ls -la /project');
    expect(agentToolPayload({ arguments: { path: 'notes.md', empty: '' }, server: '' })).toBe(
      'path: notes.md',
    );
    expect(agentToolPayload({ text: 'x'.repeat(2_000) })).toContain('characters)');
    expect(agentToolResult('x'.repeat(4_100))).toContain('result truncated');
  });

  it('names explicit command and write decisions', () => {
    expect(agentPermissionTitle(tool())).toBe('Run this command?');
    expect(
      agentPermissionTitle(tool({ name: 'stashbase_write_file', permissionTitle: null })),
    ).toBe('Apply these changes?');
    expect(
      agentPermissionTitle(
        tool({
          input: {
            command:
              'ls -la /Users/me/StashBase/stashbase-web/scripts; ls -la /Users/me/StashBase/',
          },
          permissionTitle: 'Allow Antigravity to run this command?',
        }),
        (path) => (path.startsWith('/Users/me/MyProject/') ? path.slice(20) : null),
      ),
    ).toBe('View folders outside this project?');
  });

  it('summarizes shell commands deterministically without trusting unsafe syntax as read-only', () => {
    const ls = agentCommandSummary(
      {
        command: 'ls -la /Users/me/StashBase/stashbase-web/scripts; ls -la /Users/me/StashBase/',
      },
      projectPathFor,
    );
    expect(ls?.title).toBe('View folders outside this project?');
    expect(ls && agentCommandSummaryText(ls)).toBe(
      'Checks stashbase-web/scripts/ and ~/StashBase/ (read-only)',
    );
    expect(ls?.parts.filter((part) => part.kind === 'path').map((part) => part.value)).toEqual([
      'stashbase-web/scripts/',
      '~/StashBase/',
    ]);

    const del = agentCommandSummary({ command: 'rm -rf /project/build' }, projectPathFor);
    expect(del?.title).toBe('Delete files?');
    expect(del && agentCommandSummaryText(del)).toBe('Removes build — cannot be undone');

    const net = agentCommandSummary({ command: 'curl https://example.com/api' });
    expect(net?.title).toBe('Connect to the internet?');
    expect(net && agentCommandSummaryText(net)).toBe(
      'Connects to example.com — may send or download data',
    );

    expect(agentCommandSummary({ command: 'pnpm install lodash' })?.title).toBe(
      'Install or update packages?',
    );
    const script = agentCommandSummary({ command: 'python scripts/export.py' });
    expect(script?.title).toBe('Run export.py?');
    expect(script && agentCommandSummaryText(script)).toBe('May change files');

    // Redirections or command substitutions must never be classified as read-only.
    const unsafe = agentCommandSummary({
      command: 'ls /project > /tmp/out.txt',
      description: 'Just listing files',
    });
    expect(unsafe?.title).toBe('Run this command?');
    expect(unsafe && agentCommandSummaryText(unsafe)).toBe('Just listing files (may change files)');
  });
});
