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
import { commandApprovalKeys } from '../agent-shell-policy.ts';

test('commandApprovalKeys groups similar commands without broadening subcommand CLIs', () => {
  assert.deepEqual(commandApprovalKeys('pytest tests/a.py'), ['pytest']);
  assert.deepEqual(commandApprovalKeys('git commit -m "fix"'), ['git commit']);
  assert.deepEqual(commandApprovalKeys('pnpm test --filter web'), ['pnpm test']);
  assert.deepEqual(commandApprovalKeys('NODE_ENV=test node script.js && pytest -q'), ['node', 'pytest']);
  // Command substitutions refuse generalization.
  assert.equal(commandApprovalKeys('echo $(whoami)'), null);
  assert.equal(commandApprovalKeys(''), null);
});

test('SessionApprovalMemory matches granted command families, directories, hosts, and project actions', () => {
  const memory = new SessionApprovalMemory();

  // Command family matching: approving `pytest` covers later `pytest` runs, not `rm`.
  const pytestA = commandSessionKey('pytest tests/a.py');
  const pytestB = commandSessionKey('pytest tests/b.py');
  const rmFile = commandSessionKey('rm -rf dist');
  assert.equal(memory.isAllowed(pytestA), false);
  memory.grant(pytestA);
  assert.equal(memory.isAllowed(pytestB), true);
  assert.equal(memory.isAllowed(rmFile), false);
  assert.equal(memory.isAllowed(commandSessionKey('pytest tests/b.py && rm -rf dist')), false);

  // External directory read/write scoping.
  const dirA = externalDirectoryScope('/outside/docs/a.md', '/project');
  const dirB = externalDirectoryScope('/outside/docs/sub/b.md', '/project');
  const dirOther = externalDirectoryScope('/elsewhere/c.md', '/project');
  assert.ok(dirA && dirB && dirOther);
  memory.grant({ kind: 'external-read', dir: dirA });
  assert.equal(memory.isAllowed({ kind: 'external-read', dir: dirB }), true);
  assert.equal(memory.isAllowed({ kind: 'external-read', dir: dirOther }), false);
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
  assert.equal(memory.isAllowed(pytestB), false);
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
