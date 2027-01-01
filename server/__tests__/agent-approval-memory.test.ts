import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentApprovalGate } from '../agent-approval-gate.ts';
import {
  commandSessionKey,
  externalDirectoryScope,
  fileReadSessionKey,
  SessionApprovalMemory,
  webHostScope,
} from '../agent-approval-memory.ts';
import { classifyShellSessionBuckets } from '../agent-shell-policy.ts';

test('classifyShellSessionBuckets groups commands into coarse categories and keeps high-risk hazards allow-once', () => {
  assert.deepEqual(classifyShellSessionBuckets('rm temp.txt'), ['destructive']);
  assert.deepEqual(classifyShellSessionBuckets('for f in *.tmp; do rm "$f"; done'), ['destructive']);
  assert.deepEqual(classifyShellSessionBuckets('curl https://example.com'), ['network']);
  assert.deepEqual(classifyShellSessionBuckets('git push origin main'), ['network']);
  assert.deepEqual(classifyShellSessionBuckets('pip install requests'), ['package']);
  assert.deepEqual(classifyShellSessionBuckets('curl https://example.com && rm temp.txt'), ['network', 'destructive']);
  assert.deepEqual(classifyShellSessionBuckets('echo $(date)'), ['other']);

  // High-impact hazards stay allow-once only (never session-remembered).
  assert.equal(classifyShellSessionBuckets('rm -rf dist'), null);
  assert.equal(classifyShellSessionBuckets('sudo apt install jq'), null);
  assert.equal(classifyShellSessionBuckets('git reset --hard'), null);
  assert.equal(classifyShellSessionBuckets('git push --force'), null);
  assert.equal(classifyShellSessionBuckets('git restore notes.md'), null);
  assert.equal(classifyShellSessionBuckets('git checkout -- notes.md'), null);
  assert.equal(classifyShellSessionBuckets('git checkout .'), null);
  assert.equal(classifyShellSessionBuckets('git stash drop'), null);
  assert.equal(classifyShellSessionBuckets('cat .env'), null);
  assert.equal(classifyShellSessionBuckets('echo x > .git/HEAD'), null);
  assert.equal(classifyShellSessionBuckets(''), null);
});

test('SessionApprovalMemory matches coarse shell buckets, chat-wide external reads, hosts, and project actions', () => {
  const memory = new SessionApprovalMemory();

  // Coarse shell bucket matching: approving plain `rm` covers later plain `rm` / `unlink`,
  // without broadening into `curl` or `pip install`, while `rm -rf` stays allow-once.
  const rmA = commandSessionKey('rm a.tmp');
  const rmLoop = commandSessionKey('for f in *.tmp; do rm "$f"; done');
  const curlCmd = commandSessionKey('curl https://example.com');
  const rmRf = commandSessionKey('rm -rf dist');
  assert.equal(rmRf, null);
  assert.equal(memory.isAllowed(rmA), false);
  memory.grant(rmA);
  assert.equal(memory.isAllowed(rmLoop), true);
  assert.equal(memory.isAllowed(curlCmd), false);
  assert.equal(memory.isAllowed(commandSessionKey('curl https://example.com && rm b.tmp')), false);

  // Non-sensitive external reads share one chat-wide bucket; external writes stay directory-scoped.
  const readKeyA = fileReadSessionKey('/outside/docs/a.md', '/project', false);
  const readKeyB = fileReadSessionKey('/elsewhere/notes/c.md', '/project', false);
  assert.deepEqual(readKeyA, { kind: 'external-read' });
  assert.deepEqual(readKeyB, { kind: 'external-read' });
  memory.grant(readKeyA);
  assert.equal(memory.isAllowed(readKeyB), true);
  const dirA = externalDirectoryScope('/outside/docs/a.md', '/project');
  assert.ok(dirA);
  assert.equal(memory.isAllowed({ kind: 'external-write', dir: dirA }), false);

  // Web hostname scoping.
  const host = webHostScope('https://docs.python.org/3/library/os.html?q=1');
  assert.equal(host, 'docs.python.org');
  memory.grant({ kind: 'web-host', host: host! });
  assert.equal(memory.isAllowed({ kind: 'web-host', host: 'docs.python.org' }), true);
  assert.equal(memory.isAllowed({ kind: 'web-host', host: 'evil.example' }), false);

  // Project moves and deletes share one destructive project bucket.
  memory.grant({ kind: 'project-destructive' });
  assert.equal(memory.isAllowed({ kind: 'project-destructive' }), true);

  // Clearing on mode switch revokes everything.
  memory.clear();
  assert.equal(memory.isAllowed(rmLoop), false);
  assert.equal(memory.isAllowed(readKeyB), false);
  assert.equal(memory.isAllowed({ kind: 'project-destructive' }), false);
  assert.equal(memory.isAllowed({ kind: 'web-host', host: 'docs.python.org' }), false);

  // Sensitive paths are allow-once only and never produce a session memory key.
  assert.equal(fileReadSessionKey('/project/.env', '/project', false), null);
  assert.equal(fileReadSessionKey('/home/user/.ssh/id_rsa', '/project', false), null);
});

test('AgentApprovalGate settles each request once, honors AbortSignal, and drains matching cards on Turbo', () => {
  const gate = new AgentApprovalGate<{ name: string; resolved: string[] }>();
  const aborted: string[] = [];
  const controller = new AbortController();
  const a = { name: 'Bash', resolved: [] as string[] };
  const q = { name: 'AskUserQuestion', resolved: [] as string[] };
  const b = { name: 'Write', resolved: [] as string[] };

  gate.grant({ kind: 'project-destructive' });
  gate.add('a', a, { signal: controller.signal, onAbort: () => aborted.push('a') });
  gate.add('q', q);
  gate.add('b', b);

  controller.abort();
  assert.deepEqual(aborted, ['a']);
  assert.equal(gate.take('a'), null);

  const approved: string[] = [];
  gate.switchToTurbo(
    (entry) => approved.push(entry.name),
    (entry) => entry.name !== 'AskUserQuestion',
  );
  assert.deepEqual(approved, ['Write']);
  assert.equal(gate.isAllowed({ kind: 'project-destructive' }), false);
  assert.equal(gate.size, 1);
  assert.equal(gate.take('q')?.name, 'AskUserQuestion');
  assert.equal(gate.size, 0);
});
