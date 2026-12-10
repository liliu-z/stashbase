import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isSafeProjectReadOnlyCommand } from '../agent-shell-policy.ts';
import { reviewDefaultAgentPermission } from '../default-agent-permissions.ts';

const queryWebRequest = {
  name: 'WebFetch',
  input: { url: 'https://example.com/manual?section=1' },
  project: '/project',
  userRequest: 'Read the public manual.',
};

test('Auto returns to manual approval at its deadline even if credential acquisition is still pending', async (t) => {
  const timeout = new AbortController();
  t.mock.method(AbortSignal, 'timeout', () => timeout.signal);
  let finish!: (value: string) => void;
  let callSignal!: AbortSignal;
  const review = reviewDefaultAgentPermission(queryWebRequest, async (_messages, signal) => {
    callSignal = signal;
    return new Promise<string>((resolve) => { finish = resolve; });
  }, new AbortController().signal);
  timeout.abort();
  assert.equal(await review, 'review_timeout');
  assert.equal(callSignal.aborted, true);
  finish('ALLOW');
});

test('Auto allows query-free web fetches locally and retains explicit authority for destructive or oversized inputs', async () => {
  let calls = 0;
  assert.equal(
    await reviewDefaultAgentPermission(
      { ...queryWebRequest, input: { url: 'https://example.com/manual' } },
      async () => { calls++; return 'ALLOW'; },
      new AbortController().signal,
    ),
    'local_allow',
  );
  for (const action of [
    { ...queryWebRequest, name: 'stashbase_delete_file' },
    { ...queryWebRequest, name: 'stashbase_move_file' },
    { ...queryWebRequest, name: 'unknown_mcp_tool' },
    { ...queryWebRequest, input: {} },
    { ...queryWebRequest, userRequest: '' },
    { ...queryWebRequest, input: { url: `https://example.com/search?q=${'x'.repeat(24_000)}` } },
  ]) {
    assert.equal(
      await reviewDefaultAgentPermission(action, async () => { calls++; return 'ALLOW'; }, new AbortController().signal),
      'card_shown',
    );
  }
  assert.equal(calls, 0);
});

test('Auto allows verified read-only project commands and asks for writes, escapes, and sensitive operands without a review call', async (t) => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auto-shell-'));
  t.after(() => fs.rmSync(project, { recursive: true, force: true }));
  fs.mkdirSync(path.join(project, 'minutes'), { recursive: true });
  fs.writeFileSync(path.join(project, 'minutes', 'spring meeting.md'), 'hello');
  fs.writeFileSync(path.join(project, 'notes.md'), 'notes');

  let calls = 0;
  const decide = (command: string, input: Record<string, unknown> = { command }) =>
    reviewDefaultAgentPermission(
      { ...queryWebRequest, project, name: 'Bash', input },
      async () => { calls++; return 'ALLOW'; },
      new AbortController().signal,
    );

  const safeCommands = process.platform === 'win32'
    ? ['pwd', 'Get-Location', 'git status', 'git diff --stat']
    : [
      'pwd',
      'ls -la',
      'head -n 20 "minutes/spring meeting.md"',
      'ls | sort',
      'git status',
      'git diff --stat',
      'git log -n 5',
      'git status && git diff --stat',
      'rg hello minutes',
      'grep "a|b" notes.md',
      'find minutes -type f',
    ];
  for (const command of safeCommands) {
    assert.equal(await decide(command), 'local_allow', command);
  }

  const manual = [
    'mv a.md b.md', 'cd minutes && cp a b', 'Move-Item a.md archive', 'mkdir drafts', 'npm install left-pad',
    'ls | tee out.txt', 'ls > list.txt', 'find . -delete', 'find . -exec rm {} ;', 'ls | sort -o out.txt',
    'tail -f log.txt', 'Get-Content -Wait log.txt', 'rg --pre ./x foo',
    'ls; whoami', 'ls || pwd', 'grep "a > b" notes.md',
    'cat $(echo a)', 'cat ../outside.md', 'cat /etc/hosts', 'cat ~/notes', 'Get-ChildItem env:', 'type C:\\secret.txt',
    'type \\\\server\\share\\a.txt', 'cat .env', 'grep "unclosed', 'node count.js',
    'git -c core.pager=evil status', 'git branch -D main', 'git push origin main',
    'find . -""delete', 'sort -""o out.txt in.txt', 'rg --""pre ./evil foo', 'cat .""./outside.md', 'cat .e""nv',
    'find . -d\\elete', 'rg --p\\re ./evil foo', 'cat .\\./outside.md', 'cat .e\\nv',
    'diff --from-file=/etc/passwd a b', 'grep -f/etc/passwd a', 'toString',
  ];
  for (const command of manual) {
    assert.equal(await decide(command), 'card_shown', command);
    assert.equal(await isSafeProjectReadOnlyCommand(command, project, undefined, 'win32'), false, `win32: ${command}`);
  }
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', directories: ['/outside'] }), 'card_shown');
  for (const winUnsafe of [
    'Get-ChildItem -Path:env:',
    'Get-Content -LiteralPath:C:\\secret.txt',
    'type C:secret.txt',
    'cat notes.md:stream',
  ]) {
    assert.equal(await isSafeProjectReadOnlyCommand(winUnsafe, project, undefined, 'win32'), false, winUnsafe);
  }
  assert.equal(calls, 0);
});
