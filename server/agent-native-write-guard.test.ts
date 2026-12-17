import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { CanUseTool, HookCallbackMatcher, HookInput, Query } from '@anthropic-ai/claude-agent-sdk';
import type { WebSocket } from 'ws';
import { AgentSession } from './agent.ts';
import { nativeWriteTargetsProtectedProjectDir, projectNativeWriteGuard } from './agent-native-write-guard.ts';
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
  // Ordinary project directory searches pass automatically in Auto mode.
  assert.deepEqual(await decide(readGuard, preToolUse('Grep', { path: project }, project)), {});
  for (const [tool, file] of [
    ['Read', path.join(project, '.env')],
    ['Read', path.join(outside, 'draft.txt')],
    ['Grep', outside],
  ] as const) {
    const checked = await decide(readGuard, preToolUse(tool, { path: file }, project)) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    assert.equal(checked.hookSpecificOutput?.permissionDecision, 'ask');
  }

  assert.ok(canUseTool);
  const input = { file_path: 'note.md' };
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
