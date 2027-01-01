import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  composeAgentRuntimeInstructions,
  projectModuleInstructionsFingerprint,
  projectSetupInstructionMode,
} from '../agent-runtime-instructions.ts';
import {
  hasProjectFirstChatStarted,
  markProjectFirstChatStarted,
  registerProjectFolderAsync,
  removeRecentAsync,
} from '../folder.ts';

test('the shared agent policy gives every runtime one dollar-math convention and consistent reply language', () => {
  const instructions = composeAgentRuntimeInstructions();

  assert.match(instructions, /Use `\$\.\.\.\$` for inline formulas, with no space just inside the dollar signs/u);
  assert.match(instructions, /Write dollar amounts such as \$5 or \$50-\$100 normally/u);
  assert.doesNotMatch(instructions, /\\\(|\\\$/u, 'neither the \\(...\\) form nor escaped dollars are requested');
  assert.match(instructions, /keeping all visible replies \(including brief progress notes between tool calls\) in the user's language/u);
});

test('composeAgentRuntimeInstructions names StashBase project tools using each runtime vocabulary', () => {
  const pi = composeAgentRuntimeInstructions(undefined, { runtime: 'stashbase' });
  for (const tool of ['stashbase_search_project', 'stashbase_read_file', 'stashbase_move_file', 'stashbase_delete_file', 'stashbase_create_interactive_note']) {
    assert.ok(pi.includes(`\`${tool}\``), `Pi policy should name ${tool}`);
  }
  assert.doesNotMatch(pi, /StashBase MCP/u, 'Pi exposes built-in project tools directly rather than MCP terminology');

  for (const runtime of ['claude', 'codex'] as const) {
    const policy = composeAgentRuntimeInstructions(undefined, { runtime });
    for (const tool of ['mcp__stashbase__search_project', 'mcp__stashbase__read_file', 'mcp__stashbase__move_file', 'mcp__stashbase__delete_file', 'mcp__stashbase__create_interactive_note']) {
      assert.ok(policy.includes(`\`${tool}\``), `${runtime} policy should name ${tool}`);
    }
  }

  const agy = composeAgentRuntimeInstructions(undefined, { runtime: 'antigravity' });
  assert.match(agy, /StashBase MCP `search_project`/u);
  assert.match(agy, /StashBase MCP `create_interactive_note`/u);
});

test('composeAgentRuntimeInstructions scans top-level module AGENTS.md files and disappears cleanly on folder deletion', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-module-instructions-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  // Empty project adds no module block.
  assert.equal(composeAgentRuntimeInstructions(root), composeAgentRuntimeInstructions());
  assert.equal(projectModuleInstructionsFingerprint(root), '');

  // Self-contained module folders are discovered in alphabetical order.
  await fs.mkdir(path.join(root, 'zeta-writer'));
  await fs.writeFile(path.join(root, 'zeta-writer', 'AGENTS.md'), '# Zeta\nWrite concisely.\n', 'utf8');
  await fs.mkdir(path.join(root, 'alpha-notes'));
  await fs.writeFile(path.join(root, 'alpha-notes', 'AGENTS.md'), '\uFEFF# Alpha\nTrack notes.\n', 'utf8');

  // Hidden folders, node_modules, nested subdirectories, and non-file AGENTS.md are ignored.
  await fs.mkdir(path.join(root, '.hidden-mod'));
  await fs.writeFile(path.join(root, '.hidden-mod', 'AGENTS.md'), '# Hidden\n', 'utf8');
  await fs.mkdir(path.join(root, 'node_modules', 'pkg'), { recursive: true });
  await fs.writeFile(path.join(root, 'node_modules', 'AGENTS.md'), '# Ignored\n', 'utf8');
  await fs.mkdir(path.join(root, 'alpha-notes', 'sub'));
  await fs.writeFile(path.join(root, 'alpha-notes', 'sub', 'AGENTS.md'), '# Too deep\n', 'utf8');
  await fs.mkdir(path.join(root, 'dir-entry', 'AGENTS.md'), { recursive: true });

  const withModules = composeAgentRuntimeInstructions(root);
  assert.match(withModules, /<project_modules>/u);
  const alphaIdx = withModules.indexOf('<module path="alpha-notes/AGENTS.md">');
  const zetaIdx = withModules.indexOf('<module path="zeta-writer/AGENTS.md">');
  assert.ok(alphaIdx > 0 && zetaIdx > alphaIdx, 'modules appear in alphabetical order');
  assert.match(withModules, /Track notes\./u);
  assert.match(withModules, /Write concisely\./u);
  assert.doesNotMatch(withModules, /# Hidden|# Ignored|# Too deep/u);

  const fpBefore = projectModuleInstructionsFingerprint(root);
  assert.ok(fpBefore.includes('alpha-notes:') && fpBefore.includes('zeta-writer:'));

  // Deleting a module folder removes it completely without editing any root files.
  await fs.rm(path.join(root, 'zeta-writer'), { recursive: true, force: true });
  const afterDelete = composeAgentRuntimeInstructions(root);
  assert.doesNotMatch(afterDelete, /zeta-writer/u);
  assert.match(afterDelete, /alpha-notes\/AGENTS\.md/u);
  assert.notEqual(projectModuleInstructionsFingerprint(root), fpBefore);
});

test('composeAgentRuntimeInstructions degrades oversized module AGENTS.md files to read-on-demand pointers', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-module-budget-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.mkdir(path.join(root, 'huge-mod'));
  await fs.writeFile(path.join(root, 'huge-mod', 'AGENTS.md'), `${'x'.repeat(5000)}\n`, 'utf8');

  const composed = composeAgentRuntimeInstructions(root);
  assert.match(composed, /<module path="huge-mod\/AGENTS\.md" status="read_on_demand">/u);
  assert.doesNotMatch(composed, /x{100}/u);
});

test('composeAgentRuntimeInstructions injects first-chat setup offer once for registered projects without AGENTS.md', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-first-chat-setup-'));
  const configured = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-configured-setup-'));
  await fs.writeFile(path.join(configured, 'AGENTS.md'), '# Configured\n', 'utf8');
  t.after(async () => {
    await removeRecentAsync(root).catch(() => {});
    await removeRecentAsync(configured).catch(() => {});
    await fs.rm(root, { recursive: true, force: true });
    await fs.rm(configured, { recursive: true, force: true });
  });

  // Unregistered directories never get the first-chat setup offer.
  assert.equal(projectSetupInstructionMode(root), 'none');
  assert.doesNotMatch(composeAgentRuntimeInstructions(root), /<project_first_chat_setup>/u);

  // Registering a folder without AGENTS.md enables the one-time first-chat offer.
  await registerProjectFolderAsync(root);
  assert.equal(projectSetupInstructionMode(root), 'first-chat');
  const firstInstructions = composeAgentRuntimeInstructions(root);
  assert.match(firstInstructions, /<project_first_chat_setup>/u);
  assert.match(firstInstructions, /set up this project/u);
  assert.match(firstInstructions, /AGENTS\.md/u);
  const fpFirst = projectModuleInstructionsFingerprint(root);
  assert.match(fpFirst, /setup:first-chat/u);

  // Registering a folder that already has AGENTS.md never injects setup instructions.
  await registerProjectFolderAsync(configured);
  assert.equal(projectSetupInstructionMode(configured), 'none');
  assert.doesNotMatch(composeAgentRuntimeInstructions(configured), /<project_(first_chat_setup|setup_guide)>/u);

  // Recording the first chat turn switches subsequent chats to the quiet on-demand guide and rotates the fingerprint.
  markProjectFirstChatStarted(root);
  assert.equal(hasProjectFirstChatStarted(root), true);
  assert.equal(projectSetupInstructionMode(root), 'on-demand');
  const laterInstructions = composeAgentRuntimeInstructions(root);
  assert.doesNotMatch(laterInstructions, /<project_first_chat_setup>/u);
  assert.match(laterInstructions, /<project_setup_guide>/u);
  assert.match(laterInstructions, /Do not proactively offer/u);
  assert.notEqual(projectModuleInstructionsFingerprint(root), fpFirst);

  // Creating root AGENTS.md turns off the on-demand setup guide too.
  await fs.writeFile(path.join(root, 'AGENTS.md'), '# Set up\n', 'utf8');
  assert.equal(projectSetupInstructionMode(root), 'none');
  assert.doesNotMatch(composeAgentRuntimeInstructions(root), /<project_(first_chat_setup|setup_guide)>/u);

  // Removing the project forgets its first-chat flag alongside other app-owned project state.
  await removeRecentAsync(root);
  assert.equal(hasProjectFirstChatStarted(root), false);
});

test('composeAgentRuntimeInstructions injects root AGENTS.md only when requested and not already imported by CLAUDE.md', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-root-agents-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));

  await fs.writeFile(path.join(root, 'AGENTS.md'), '\uFEFF# My Project\n\n## Role\nHelp with research.\n', 'utf8');

  // Default (non-Claude) runtimes read root AGENTS.md natively and do not duplicate it.
  const defaultInstructions = composeAgentRuntimeInstructions(root);
  assert.doesNotMatch(defaultInstructions, /<project_instructions path="AGENTS\.md">/u);

  // Claude requests root AGENTS.md injection when no CLAUDE.md exists.
  const claudeWithoutClaudeMd = composeAgentRuntimeInstructions(root, { includeRootAgentsMd: true });
  assert.match(claudeWithoutClaudeMd, /<project_instructions path="AGENTS\.md">/u);
  assert.match(claudeWithoutClaudeMd, /Help with research\./u);

  // If CLAUDE.md exists without `@AGENTS.md`, still inject root AGENTS.md.
  await fs.writeFile(path.join(root, 'CLAUDE.md'), '# Extra Claude notes\n', 'utf8');
  const claudeWithSeparateClaudeMd = composeAgentRuntimeInstructions(root, { includeRootAgentsMd: true });
  assert.match(claudeWithSeparateClaudeMd, /<project_instructions path="AGENTS\.md">/u);

  // If CLAUDE.md already imports `@AGENTS.md`, skip injection to avoid duplicating it.
  await fs.writeFile(path.join(root, 'CLAUDE.md'), '@AGENTS.md\n', 'utf8');
  const claudeWithImport = composeAgentRuntimeInstructions(root, { includeRootAgentsMd: true });
  assert.doesNotMatch(claudeWithImport, /<project_instructions path="AGENTS\.md">/u);

  // Oversized root AGENTS.md degrades to a read-on-demand pointer.
  await fs.rm(path.join(root, 'CLAUDE.md'));
  await fs.writeFile(path.join(root, 'AGENTS.md'), `${'a'.repeat(17 * 1024)}\n`, 'utf8');
  const claudeOversized = composeAgentRuntimeInstructions(root, { includeRootAgentsMd: true });
  assert.match(claudeOversized, /<project_instructions path="AGENTS\.md" status="read_on_demand">/u);
  assert.doesNotMatch(claudeOversized, /a{100}/u);
});
