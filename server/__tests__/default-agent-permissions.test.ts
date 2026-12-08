import assert from 'node:assert/strict';
import test from 'node:test';
import { reviewDefaultAgentPermission } from '../default-agent-permissions.ts';

const request = { name: 'Bash', input: { command: 'git status' }, project: '/project', userRequest: 'Show the repository status.' };

test('Auto returns to manual approval at its deadline even if credential acquisition is still pending', async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let finish!: (value: string) => void;
  let callSignal!: AbortSignal;
  const review = reviewDefaultAgentPermission(request, async (_messages, signal) => {
    callSignal = signal;
    return new Promise<string>((resolve) => { finish = resolve; });
  }, new AbortController().signal);
  timeout.abort();
  assert.equal(await review, 'review_timeout');
  assert.equal(callSignal.aborted, true);
  finish('ALLOW');
});

test('Auto retains explicit authority for destructive tools, missing arguments, and excessive review input', async () => {
  let calls = 0;
  for (const action of [
    { ...request, name: 'stashbase_delete_file' },
    { ...request, name: 'stashbase_move_file' },
    { ...request, name: 'unknown_mcp_tool' },
    { ...request, input: {} },
    { ...request, userRequest: '' },
    { ...request, input: { command: 'x'.repeat(24_000) } },
  ]) {
    assert.equal(await reviewDefaultAgentPermission(action, async () => { calls++; return 'ALLOW'; }, new AbortController().signal), 'card_shown');
  }
  assert.equal(calls, 0);
});

test('Auto allows plainly read-only commands and asks for shell writes without a review call', async () => {
  let calls = 0;
  const decide = (command: string, input: Record<string, unknown> = { command }) =>
    reviewDefaultAgentPermission({ ...request, input }, async () => { calls++; return 'ALLOW'; }, new AbortController().signal);
  for (const command of ['pwd', 'Get-Location']) assert.equal(await decide(command), 'local_allow', command);
  for (const command of [
    'mv a.md b.md', 'cd minutes && cp a b', 'Move-Item a.md archive', 'mkdir drafts', 'npm install left-pad',
    'ls | tee out.txt', 'ls > list.txt', 'find . -delete', 'find . -exec rm {} ;', 'ls | sort -o out.txt',
  ]) {
    assert.equal(await decide(command), 'card_shown', command);
  }
  assert.equal(calls, 0);
  // Anything else still goes to review, which this fixture always allows.
  const reviewed = [
    'ls -la', 'head -n 20 "minutes/spring meeting.md"', 'Get-Content minutes\\notes.md', 'ls | sort',
    'Test-Path minutes; Get-ChildItem | Select-Object Name',
    'tail -f log.txt', 'Get-Content -Wait log.txt', 'rg --pre ./x foo',
    'ls; whoami', 'ls && pwd', 'ls || pwd', 'grep "a|b" notes.md', 'grep "a > b" notes.md',
    'cat $(echo a)', 'cat ../outside.md', 'cat /etc/hosts', 'cat ~/notes', 'Get-ChildItem env:', 'type C:\\secret.txt',
    'type \\\\server\\share\\a.txt', 'cat .env', 'grep "unclosed', 'node count.js',
    // Quote-joining, backslash-escape, flag-attached path, and prototype-name bypasses stay reviewed.
    'find . -""delete', 'sort -""o out.txt in.txt', 'rg --""pre ./evil foo', 'cat .""./outside.md', 'cat .e""nv',
    'find . -d\\elete', 'rg --p\\re ./evil foo', 'cat .\\./outside.md', 'cat .e\\nv',
    'diff --from-file=/etc/passwd a b', 'grep -f/etc/passwd a', 'toString',
  ];
  for (const command of reviewed) assert.equal(await decide(command), 'review_allow', command);
  assert.equal(calls, reviewed.length);
  // An outside-path ask for a read-only command is reviewed, not allowlisted.
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', directories: ['/outside'] }), 'review_allow');
  assert.equal(calls, reviewed.length + 1);
});
