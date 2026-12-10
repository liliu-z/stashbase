import assert from 'node:assert/strict';
import test from 'node:test';
import {
  commandSessionKey,
  externalDirectoryScope,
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

  // Project moves and deletes stay distinct.
  memory.grant({ kind: 'project-moves' });
  assert.equal(memory.isAllowed({ kind: 'project-moves' }), true);
  assert.equal(memory.isAllowed({ kind: 'project-deletes' }), false);

  // Clearing on mode switch revokes everything.
  memory.clear();
  assert.equal(memory.isAllowed(pytestB), false);
  assert.equal(memory.isAllowed({ kind: 'project-moves' }), false);
  assert.equal(memory.isAllowed({ kind: 'web-host', host: 'docs.python.org' }), false);
});
