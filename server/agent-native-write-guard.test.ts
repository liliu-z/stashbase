import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CanUseTool, HookCallbackMatcher, HookInput, Query } from '@anthropic-ai/claude-agent-sdk';
import type { WebSocket } from 'ws';
import { AgentSession } from './agent.ts';
import { isAllowedAgentFileRead, isOrdinaryProjectRead } from './agent-file-permissions.ts';
import { isOrdinaryClaudeRead, nativeWriteTargetsProtectedProjectDir, projectNativeWriteGuard } from './agent-native-write-guard.ts';
import { antigravityToolDecision } from './antigravity-protocol.ts';
import { nativeDerivedReadRedirect } from './claude-session-helpers.ts';
import { attachRoot, recordUploadedAttachments } from './transient-attachments.ts';
import { DIRECTORY_LINK } from './__tests__/filesystem-links.ts';

function fixture(t: TestContext): { project: string; outside: string } {
  // Deliberately unresolved: macOS temp paths reach /private/var through /var.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-write-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(project, 'drafts'), { recursive: true });
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(project, 'note.md'), 'project note');
  return { project, outside };
}

function write(file: string): Record<string, unknown> {
  return { file_path: file, content: 'draft' };
}

function preToolUse(tool: string, input: Record<string, unknown>, cwd: string): HookInput {
  return {
    hook_event_name: 'PreToolUse', tool_name: tool, tool_input: input, tool_use_id: 'tool-1',
    session_id: 'session', transcript_path: '', cwd,
  };
}

async function decide(guard: HookCallbackMatcher, input: HookInput): Promise<unknown> {
  return guard.hooks[0]!(input, 'tool-1', { signal: new AbortController().signal });
}

test('native writes only block protected project directories (.git, .hg, .stashbase)', async (t) => {
  const { project, outside } = fixture(t);
  const blocked = (tool: string, input: Record<string, unknown>, cwd = project) =>
    nativeWriteTargetsProtectedProjectDir(tool, input, project, cwd);

  // Ordinary project paths—including build/dist/target—remain writable via native tools.
  assert.equal(await blocked('Write', write(path.join(project, 'note.md'))), false);
  assert.equal(await blocked('Edit', { file_path: path.join(project, 'note.md'), old_string: 'a', new_string: 'b' }), false);
  assert.equal(await blocked('MultiEdit', { file_path: path.join(project, 'note.md'), edits: [] }), false);
  assert.equal(await blocked('NotebookEdit', { notebook_path: path.join(project, 'analysis.ipynb') }), false);
  assert.equal(await blocked('Write', write(path.join(project, 'build', 'output.md'))), false);
  assert.equal(await blocked('Write', write(path.join(project, 'dist', 'report.md'))), false);
  assert.equal(await blocked('Write', write(path.join(project, 'target', 'notes.md'))), false);
  assert.equal(await blocked('Write', write(path.join(outside, 'draft.txt'))), false);
  assert.equal(await blocked('Read', { file_path: path.join(project, '.git', 'config') }), false, 'only write tools are checked');
  assert.equal(await blocked('GitInspect', { path: path.join(project, '.git', 'config'), diff: true }), false, 'boolean diff flags on unknown tools are not writes');
  assert.equal(await blocked('FuturePatch', { path: path.join(project, '.git', 'config'), diff: '--- a\n+++ b\n@@ -1 +1 @@\n-x\n+y\n' }), true, 'unified patch payloads targeting protected dirs are blocked');
  assert.equal(await blocked('Write', {}), false);

  // Protected directories are refused across write tools, relative paths, and case variants.
  assert.equal(await blocked('Write', write(path.join(project, '.git', 'hooks', 'pre-commit'))), true);
  assert.equal(await blocked('Edit', { file_path: path.join(project, '.git', 'config'), old_string: 'a', new_string: 'b' }), true);
  assert.equal(await blocked('MultiEdit', { file_path: path.join(project, '.hg', 'hgrc'), edits: [] }), true);
  assert.equal(await blocked('NotebookEdit', { notebook_path: path.join(project, '.stashbase', 'state.ipynb') }), true);
  assert.equal(await blocked('Write', write(path.join(project, '.stashbase-rename-1', 'temp.md'))), true);
  assert.equal(await blocked('Write', write(path.join('.GIT', 'config'))), true);
  assert.equal(await blocked('Write', write(path.join('..', 'project', '.git', 'config')), outside), true);
});

test('links decide protected-directory checks by where a native write would land', async (t) => {
  const { project, outside } = fixture(t);
  fs.mkdirSync(path.join(project, '.git', 'hooks'), { recursive: true });
  const blocked = (file: string) => nativeWriteTargetsProtectedProjectDir('Write', write(file), project);
  try { fs.symlinkSync(path.join(project, '.git'), path.join(project, 'git-alias'), DIRECTORY_LINK); }
  catch { t.skip('directory links unavailable'); return; }
  fs.symlinkSync(outside, path.join(project, 'escape'), DIRECTORY_LINK);
  fs.symlinkSync(path.join(project, '.git'), path.join(outside, 'into-git'), DIRECTORY_LINK);

  assert.equal(await blocked(path.join(project, 'git-alias', 'hooks', 'pre-commit')), true);
  assert.equal(await blocked(path.join(outside, 'into-git', 'config')), true);
  assert.equal(await blocked(path.join(project, 'escape', 'draft.txt')), false, 'external targets stay on normal runtime permissions');
});

test('the PreToolUse guard denies protected workspace writes and leaves ordinary and external writes to session permissions', async (t) => {
  const { project, outside } = fixture(t);
  const guard = projectNativeWriteGuard(project);
  assert.equal(guard.matcher, '*');

  const denied = await decide(guard, preToolUse('Write', write(path.join(project, '.git', 'hooks', 'pre-commit')), project)) as {
    hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
  };
  assert.equal(denied.hookSpecificOutput?.permissionDecision, 'deny');
  assert.match(denied.hookSpecificOutput?.permissionDecisionReason ?? '', /\.git.*\.stashbase/);
  const deniedRenamed = await decide(guard, preToolUse('FuturePatchTool', { target_file: path.join(project, '.stashbase', 'config.json') }, project)) as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  assert.equal(deniedRenamed.hookSpecificOutput?.permissionDecision, 'deny');
  // Unrecognized non-write tools (e.g. a future read/inspect tool) must not be blanket hard-denied.
  assert.deepEqual(await decide(guard, preToolUse('ViewFile', { file_path: path.join(project, '.git', 'HEAD') }, project)), {});
  assert.deepEqual(await decide(guard, preToolUse('GitStatus', { path: path.join(project, '.git') }, project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Read', write(path.join(project, '.git', 'config')), project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Write', write(path.join(project, 'drafts', 'new.md')), project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Write', write(path.join(project, 'build', 'report.md')), project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Write', write(path.join(outside, 'draft.txt')), project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Write', write('draft.txt'), outside)), {}, 'relative to the tool cwd');
});

test('Claude sessions install the guard for their bound project', async (t) => {
  const { project, outside } = fixture(t);
  let hooks: { PreToolUse?: HookCallbackMatcher[] } | undefined;
  let canUseTool: CanUseTool | undefined;
  const ws = new class extends EventEmitter {
    readyState = 1;
    send(raw: string) {
      const event = JSON.parse(raw);
      if (event.t === 'permission') this.emit('approval', event);
    }
    close() {}
  }();
  const session = new AgentSession(
    ws as unknown as WebSocket, 'native-write-guard-window', undefined, undefined, 'auto', undefined, undefined,
    ((request: { prompt: AsyncIterable<unknown>; options: { hooks?: typeof hooks; canUseTool: CanUseTool } }) => {
      hooks = request.options.hooks;
      canUseTool = request.options.canUseTool;
      return {
        async *[Symbol.asyncIterator]() { for await (const _ of request.prompt) { /* Stay live until disposal. */ } },
        supportedModels: async () => [],
        supportedCommands: async () => [],
        setModel: async () => {},
        setPermissionMode: async () => {},
        interrupt: async () => {},
      } as unknown as Query;
    }) as never,
    () => '/fake/claude',
    undefined,
    project,
  );
  t.after(() => session.dispose());
  session.begin();
  for (let i = 0; i < 20 && !hooks; i++) await new Promise((resolve) => setImmediate(resolve));

  const [guard, readGuard] = hooks?.PreToolUse ?? [];
  assert.ok(guard, 'Claude must receive the PreToolUse guard');
  assert.deepEqual(await decide(guard, preToolUse('Write', write(path.join(project, 'note.md')), project)), {});
  const result = await decide(guard, preToolUse('Write', write(path.join(project, '.git', 'config')), project)) as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  assert.equal(result.hookSpecificOutput?.permissionDecision, 'deny');
  assert.ok(readGuard, 'Claude must check native reads before its permission mode');
  assert.deepEqual(await decide(readGuard, preToolUse('Read', { file_path: 'note.md' }, project)), {});
  // Non-sensitive local reads and directory searches pass automatically in Auto mode.
  assert.deepEqual(await decide(readGuard, preToolUse('Grep', { path: project }, project)), {});
  assert.deepEqual(await decide(readGuard, preToolUse('Read', { file_path: path.join(outside, 'draft.txt') }, project)), {});
  assert.deepEqual(await decide(readGuard, preToolUse('Grep', { path: outside }, project)), {});
  for (const [tool, file] of [
    ['Read', path.join(project, '.env')],
    ['Read', path.join(outside, '.env')],
    ['Grep', path.join(outside, '.ssh')],
  ] as const) {
    const checked = await decide(readGuard, preToolUse(tool, { path: file }, project)) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    assert.equal(checked.hookSpecificOutput?.permissionDecision, 'ask');
  }

  assert.ok(canUseTool);
  const input = { file_path: '.env' };
  await decide(readGuard, preToolUse('Read', input, outside));
  const approval = once(ws, 'approval').then(([card]) => card);
  const read = canUseTool('Read', input, { toolUseID: 'tool-1', signal: new AbortController().signal });
  const card = await Promise.race([approval, read.then(() => undefined)]);
  assert.equal(card?.input.cwd, outside, 'the callback honors the hook’s working directory');
  ws.emit('message', JSON.stringify({ t: 'permission-reply', id: card.id, allow: false }));
  assert.equal((await read).behavior, 'deny');

  // Switching to Turbo bypasses the native read guard while keeping protected directories blocked.
  ws.emit('message', JSON.stringify({ t: 'set-mode', mode: 'turbo' }));
  for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(await decide(readGuard, preToolUse('Read', { file_path: path.join(project, '.env') }, project)), {});
  assert.deepEqual(await decide(readGuard, preToolUse('Read', { file_path: path.join(outside, 'draft.txt') }, project)), {});
  assert.deepEqual(await decide(guard, preToolUse('Write', write(path.join(project, 'note.md')), project)), {});
  const turboWrite = await decide(guard, preToolUse('Write', write(path.join(project, '.stashbase', 'state.json')), project)) as {
    hookSpecificOutput?: { permissionDecision?: string };
  };
  assert.equal(turboWrite.hookSpecificOutput?.permissionDecision, 'deny');
});

test('live transient attachments are allowed for file-read tools in Auto mode without widening directory or shell access', async (t) => {
  const projectA = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-perm-attach-a-'));
  const projectB = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-perm-attach-b-'));
  const batchRoot = attachRoot();
  fs.mkdirSync(batchRoot, { recursive: true, mode: 0o700 });
  const batchDir = fs.mkdtempSync(path.join(batchRoot, 'perm-test-'));
  t.after(() => {
    fs.rmSync(batchDir, { recursive: true, force: true });
    fs.rmSync(projectA, { recursive: true, force: true });
    fs.rmSync(projectB, { recursive: true, force: true });
  });

  const pptxPath = path.join(batchDir, 'Presentation1.pptx');
  const pdfPath = path.join(batchDir, 'Slides.pdf');
  const unregisteredPath = path.join(batchDir, 'other.txt');
  const bytes = Buffer.from('fixture');
  fs.writeFileSync(pptxPath, bytes);
  fs.writeFileSync(pdfPath, bytes);
  fs.writeFileSync(unregisteredPath, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  recordUploadedAttachments(projectA, new Map([[pptxPath, digest], [pdfPath, digest]]));

  // Strict project-read check stays false so shell write/exec/cd policy is never widened.
  assert.equal(await isOrdinaryProjectRead(pptxPath, projectA), false);
  // Read-only file-read check allows the exact uploaded file for projectA only.
  assert.equal(await isAllowedAgentFileRead(pptxPath, projectA), true);
  assert.equal(await isAllowedAgentFileRead(fs.realpathSync(pptxPath), projectA), true);
  assert.equal(await isAllowedAgentFileRead(pptxPath, projectB), false);
  assert.equal(await isAllowedAgentFileRead(unregisteredPath, projectA), false);

  // Claude Read allows attached files while Grep/Glob on temp dirs still prompt.
  assert.equal(await isOrdinaryClaudeRead('Read', { file_path: pptxPath }, projectA), true);
  assert.equal(await isOrdinaryClaudeRead('Grep', { path: batchDir }, projectA), false);
  assert.equal(await isOrdinaryClaudeRead('Read', { file_path: pptxPath }, projectB), false);

  // Antigravity file-read allows the attached file in Auto mode, while search stays gated.
  assert.equal(
    await antigravityToolDecision('auto', { kind: 'file-read', paths: [pdfPath] }, projectA),
    'allow',
  );
  assert.equal(
    await antigravityToolDecision('auto', { kind: 'file-read', paths: [pdfPath] }, projectB),
    'ask',
  );
  assert.equal(
    await antigravityToolDecision('auto', { kind: 'search', paths: [batchDir] }, projectA),
    'ask',
  );

  // Claude native Read on a transient PPTX redirects once to mcp__stashbase__read_file, then allows fallback.
  const redirected = new Set<string>();
  const first = await nativeDerivedReadRedirect('Read', { file_path: pptxPath }, projectA, redirected);
  assert.equal(first?.behavior, 'deny');
  assert.match(first?.behavior === 'deny' ? first.message : '', /mcp__stashbase__read_file/);
  assert.equal(await nativeDerivedReadRedirect('Read', { file_path: pptxPath }, projectA, redirected), null);
  // Transient PDFs are not redirected to read_file (native Read handles them directly).
  assert.equal(await nativeDerivedReadRedirect('Read', { file_path: pdfPath }, projectA, redirected), null);
});
