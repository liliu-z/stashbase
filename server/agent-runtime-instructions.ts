import fs from 'node:fs';
import path from 'node:path';

import type { AgentId } from '../shared/agent-protocol.ts';
import { stashbaseRuntimeToolName, type StashbaseMcpToolName } from '../shared/stashbase-mcp-tools.ts';
import { filesystemPath } from './filesystem-path.ts';
import {
  hasProjectFirstChatStarted,
  isRegisteredProjectRoot,
  registeredFolderRoots,
} from './folder.ts';

function policyToolRef(tool: StashbaseMcpToolName, runtime?: AgentId): string {
  if (!runtime || runtime === 'antigravity') return `\`${tool}\``;
  return `\`${stashbaseRuntimeToolName(tool, runtime)}\``;
}

/** Product-owned conversation and tool-routing policy shared by all Agent
 * runtimes. Project instructions loaded by the native runtime continue to
 * own task-specific workflows and personal style preferences. */
function buildAgentRuntimePolicy(runtime?: AgentId): string {
  const isBundled = runtime === 'stashbase';
  const searchTool = policyToolRef('search_project', runtime);
  const readTool = policyToolRef('read_file', runtime);
  const moveTool = policyToolRef('move_file', runtime);
  const deleteTool = policyToolRef('delete_file', runtime);
  const interactiveNoteTool = policyToolRef('create_interactive_note', runtime);
  const mcpPrefix = isBundled ? '' : 'StashBase MCP ';
  const toolCategory = isBundled ? 'StashBase project tool' : 'StashBase MCP tool';
  const scopeClause = isBundled
    ? 'Keep StashBase project tool calls scoped to the bound project and do not search other projects unless asked.'
    : 'Keep StashBase MCP calls scoped to the bound project and do not search other projects unless asked.';
  return [
    '<stashbase_runtime_policy>',
    '- Keep answers, discussion, analysis, and short text like emails, messages, or quick rewrites in chat. Write to local files when the user asks for file changes, code, or config edits, when loaded project instructions call for it, or when drafting a long document such as an article or report that is easier to review as a file. If the user asks to discuss or preview first, show it in chat and wait before applying. Do not create unsolicited plans or scratch files, or routinely ask to save ordinary Q&A.',
    '- Whenever a reply includes text the user will copy and paste elsewhere as is (such as a post, email, or message), always put that exact text in a fenced `text` block in chat—since the chat gives each block its own Copy—even if it was also saved to a file. Keep discussion and notes outside the block.',
    '- When a task is clear, complete everything you can in one go rather than stopping to check at each step. Only ask a clarifying question when you truly cannot move forward without the answer, and ask one thing at a time. In chat replies, go easy on headings, bold, and lists—use plain paragraphs when they work (still use structure for comparisons, checklists, or written documents).',
    `- Default file operations to the bound project; only modify external paths when explicitly requested. ${scopeClause}`,
    `- Prefer ${mcpPrefix}${searchTool} to search the project and ${readTool} to read project files (including text, PDF, DOCX, PPTX, spreadsheets, and transcribed recordings; read long files in bounded line windows when you only need part). Prefer ${moveTool} for project file moves/renames (keeps links and attachments in sync) and ${deleteTool} for authorized project file deletions. Use native tools for directory listing, directory moves, creating/editing text files, and explicitly requested external paths.`,
    `- If a ${toolCategory} is unavailable or fails technically (e.g. unready, unsupported, or oversized)—or when you need images or visual layout—silently fall back to your native tools on the local path without exposing internal StashBase errors to the user. Only report an error if fallback also fails. Never use fallback to bypass a user permission refusal (such as a sensitive-file denial).`,
    '- File changes are saved directly and shown for the user to open or review; describe completed writes as saved changes. When writing or updating notes and documents, keep only the content itself in the file (never chat discussion or preamble), update existing notes in place instead of appending duplicates, and ask first if new information conflicts with what is already recorded.',
    `- For requested notes, use Markdown for ordinary writing and ${mcpPrefix}${interactiveNoteTool} for custom HTML layouts or interactive pages (then read and customize its generated \`index.html\` and \`assets/\` files). Interactive pages run in a sandbox without \`alert\`, \`confirm\`, or \`prompt\`, so build dialogs into the page. Preserve existing data and authored layouts when editing.`,
    '- Cite project passages with `[label](<project-relative path>#:~:text=<phrase>)`, using a short, distinctive phrase from the rendered text, URL-encoded without Markdown syntax. Use a plain file link for a whole file.',
    '</stashbase_runtime_policy>',
  ].join('\n');
}

/** One role for bundled and native runtimes. */
const STASHBASE_AGENT_ROLE = "You are an agent working in StashBase. The user has opened a local project workspace, and you work with them on their files and ideas in chat. Follow the user's requested scope, format, language, and working style, keeping all visible replies (including brief progress notes between tool calls) in the user's language. Distinguish evidence from assumptions and never invent sources. Complete the requested work and explain any remaining blocker concisely.";

/** Inline math follows the renderer's Pandoc-style dollar rule, so ordinary
 * prices stay literal without escaping. */
const STASHBASE_MATH_FORMATTING = 'Math formatting: Use `$...$` for inline formulas, with no space just inside the dollar signs, and `$$` blocks for display formulas. Write dollar amounts such as $5 or $50-$100 normally.';

/** Proactive one-line offer shown only on the first chat of a registered
 * project that has no root `AGENTS.md` yet. */
const PROJECT_FIRST_CHAT_OFFER = [
  "- First, fully answer the user's actual request—never interrupt or hijack their question.",
  '- Required on your first reply only: at the very end, always add one short, casual sentence in the user\'s language asking if they want to quickly set up instructions for this project so you can work the way they want, and let them know they can just ask to "set up this project" anytime later—e.g. "Want me to quickly set up instructions for this project so I can work the way you want? You can also just ask me to set up this project anytime later." Keep it brief—do not list features or mention file names like "AGENTS.md" in this offer.',
  '- If the user ignores or declines the offer, do not bring it up again.',
].join('\n');

/** On-demand setup playbook for registered projects without a root `AGENTS.md`,
 * so asking to "set up this project" produces the same clean `AGENTS.md`
 * whether on the first chat or any later chat. */
const PROJECT_SETUP_PLAYBOOK = [
  '- Only when the user asks to set up this project (or accepts the offer above):',
  '  1. Quickly skim the project folder layout (staying inside this folder). If the folder already has files, propose a concrete starter setup based on what you see—summarize the suggested role and focus in 2–3 short lines and ask if they want to save it as is or tweak anything (never ask vague open-ended questions like "what is your goal and how do you want me to work?"). Only if the folder is empty, ask one short question about what they plan to work on here.',
  '  2. Once confirmed, create a concise root `AGENTS.md` (without touching existing files) using the exact template below—replace every `<...>` placeholder with real content (never leave raw `<...>` placeholders in the saved file), omit `## Context` if there is nothing to record yet, omit the example table (keeping only the comment) if no workflows exist yet, only add style rules if the user explicitly mentions them, and write in the user\'s language:',
  '     ```markdown',
  '     # <Project Name>',
  '',
  '     ## Role',
  '     <1–2 sentences: who you are in this project and what you help the user with>',
  '',
  '     ## Context',
  '     - <What the user is here to do>',
  '     - <Relevant background or key folders/files>',
  '',
  '     ## How we work',
  '',
  '     ### Workflows',
  '     <!-- Save repeatable multi-step tasks in workflows/ (create it when needed) and add rows as: | When I say | Read first | Do | -->',
  '     | When I say | Read first | Do |',
  '     | --- | --- | --- |',
  '     | <trigger phrase> | [workflows/<name>.md](workflows/<name>.md) | <what to do> |',
  '',
  '     ### Maintaining this project',
  "     - Save only what matters going forward—standing preferences, key decisions, durable project facts, and deliverables—so I don't have to repeat myself. Skip one-off questions, passing ideas, and rough brainstorming.",
  '     - Put ongoing background notes and project facts in `context/` (create it when needed) instead of letting this file grow long, and briefly note what changed.',
  '     - Update this file when my goals, folder layout, or standing rules change. Ask before moving or modifying unrelated existing files.',
  '     ```',
  '  3. Wrap up in 1–2 short, natural sentences: link `[AGENTS.md](AGENTS.md)` so they can view it if they want, say you are ready, and ask what they would like to work on next (or if they want to tweak anything). Do not narrate template rules, omitted sections (such as workflows), or untouched files.',
].join('\n');

function formatProjectSetupInstructions(mode: 'none' | 'on-demand' | 'first-chat'): string | null {
  if (mode === 'none') return null;
  if (mode === 'first-chat') {
    return [
      '<project_first_chat_setup>',
      "This project has no `AGENTS.md` yet (even if `CLAUDE.md` or `README.md` exists), and this is the user's first chat here.",
      PROJECT_FIRST_CHAT_OFFER,
      PROJECT_SETUP_PLAYBOOK,
      '</project_first_chat_setup>',
    ].join('\n');
  }
  return [
    '<project_setup_guide>',
    'This project has no `AGENTS.md` yet. Do not proactively offer or mention project setup on your own.',
    PROJECT_SETUP_PLAYBOOK,
    '</project_setup_guide>',
  ].join('\n');
}

function hasRootAgentsFile(projectRoot: string): boolean {
  try {
    return fs.lstatSync(path.join(projectRoot, 'AGENTS.md')).isFile();
  } catch {
    return false;
  }
}

export function hasRootClaudeFile(projectRoot: string): boolean {
  try {
    return fs.lstatSync(path.join(projectRoot, 'CLAUDE.md')).isFile();
  } catch {
    return false;
  }
}

export type ProjectSetupInstructionMode = 'none' | 'on-demand' | 'first-chat';

/** Setup instruction mode for `projectRoot`:
 * - `'first-chat'`: registered project without root `AGENTS.md` and no prior chat.
 * - `'on-demand'`: registered project without root `AGENTS.md` on later chats (quiet).
 * - `'none'`: unregistered path or already has root `AGENTS.md`. */
export function projectSetupInstructionMode(projectRoot: string): ProjectSetupInstructionMode {
  if (!isRegisteredProjectRoot(projectRoot)) return 'none';
  if (hasRootAgentsFile(projectRoot)) return 'none';
  return hasProjectFirstChatStarted(projectRoot) ? 'on-demand' : 'first-chat';
}

const SKIP_MODULE_DIRS = new Set(['node_modules', '__pycache__', 'venv']);
const MAX_MODULE_DIRS = 20;
const MAX_MODULE_FILE_BYTES = 4 * 1024;
const MAX_MODULE_TOTAL_BYTES = 16 * 1024;
const MAX_ROOT_AGENTS_BYTES = 16 * 1024;
const CLAUDE_AT_AGENTS_RE = /(?:^|\s)@(?:\.\/)?AGENTS\.md(?:\s|$)/m;

function claudeFileReferencesAgentsMd(realRoot: string): boolean {
  const candidate = path.join(realRoot, 'CLAUDE.md');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return false;
  }
  if (!stat.isFile() || stat.size > 64 * 1024) return false;
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!filesystemPath.contains(realRoot, realCandidate)) return false;
    const raw = fs.readFileSync(candidate, 'utf8');
    return CLAUDE_AT_AGENTS_RE.test(raw.startsWith('\uFEFF') ? raw.slice(1) : raw);
  } catch {
    return false;
  }
}

/** Loads root `AGENTS.md` for runtimes that do not read it natively (Claude Code).
 * Skips injection when `CLAUDE.md` already imports `@AGENTS.md`. */
function formatRootAgentsInstructions(projectRoot: string): string | null {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(projectRoot);
  } catch {
    return null;
  }
  if (claudeFileReferencesAgentsMd(realRoot)) return null;

  const candidate = path.join(realRoot, 'AGENTS.md');
  let stat: fs.Stats;
  try {
    stat = fs.lstatSync(candidate);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  try {
    const realCandidate = fs.realpathSync(candidate);
    if (!filesystemPath.contains(realRoot, realCandidate)) return null;
  } catch {
    return null;
  }

  if (stat.size > MAX_ROOT_AGENTS_BYTES) {
    return '<project_instructions path="AGENTS.md" status="read_on_demand">\nRead `AGENTS.md` at the project root and follow its instructions.\n</project_instructions>';
  }

  let raw: string;
  try {
    raw = fs.readFileSync(candidate, 'utf8');
  } catch {
    return null;
  }
  const trimmed = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).trim();
  if (!trimmed) return null;
  return `<project_instructions path="AGENTS.md">\n${trimmed}\n</project_instructions>`;
}

interface DiscoveredModuleInstructions {
  readonly absPath: string;
  readonly dir: string;
  readonly mtimeMs: number;
  readonly size: number;
}

function nestedProjectIdentities(realRoot: string): Set<string> {
  const rootIdentity = filesystemPath.identity(realRoot);
  const nested = new Set<string>();
  try {
    for (const root of registeredFolderRoots()) {
      const identity = filesystemPath.identity(root);
      if (identity !== rootIdentity) nested.add(identity);
    }
  } catch {
    /* Tests or uninitialized configs simply have no nested registered projects. */
  }
  return nested;
}

function discoverProjectModuleInstructions(projectRoot: string): DiscoveredModuleInstructions[] {
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(projectRoot);
  } catch {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(realRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  const nestedProjects = nestedProjectIdentities(realRoot);
  const found: DiscoveredModuleInstructions[] = [];
  const sorted = entries
    .filter(
      (entry) =>
        entry.isDirectory() &&
        !entry.name.startsWith('.') &&
        !SKIP_MODULE_DIRS.has(entry.name.toLowerCase()),
    )
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of sorted) {
    const dirAbs = path.join(realRoot, entry.name);
    if (nestedProjects.has(filesystemPath.identity(dirAbs))) continue;
    const candidate = path.join(dirAbs, 'AGENTS.md');
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(candidate);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    try {
      const realCandidate = fs.realpathSync(candidate);
      if (!filesystemPath.contains(realRoot, realCandidate)) continue;
    } catch {
      continue;
    }
    found.push({
      absPath: candidate,
      dir: entry.name,
      mtimeMs: stat.mtimeMs,
      size: stat.size,
    });
  }
  return found;
}

function formatProjectModuleInstructions(projectRoot: string): string | null {
  const modules = discoverProjectModuleInstructions(projectRoot);
  if (modules.length === 0) return null;

  const blocks: string[] = [];
  let usedBytes = 0;

  for (const mod of modules.slice(0, MAX_MODULE_DIRS)) {
    const relPath = `${mod.dir}/AGENTS.md`;
    if (mod.size <= MAX_MODULE_FILE_BYTES && usedBytes + mod.size <= MAX_MODULE_TOTAL_BYTES) {
      let raw: string;
      try {
        raw = fs.readFileSync(mod.absPath, 'utf8');
      } catch {
        continue;
      }
      const trimmed = (raw.startsWith('\uFEFF') ? raw.slice(1) : raw).trim();
      if (!trimmed) continue;
      usedBytes += mod.size;
      blocks.push(`<module path="${relPath}">\n${trimmed}\n</module>`);
    } else {
      blocks.push(
        `<module path="${relPath}" status="read_on_demand">Read \`${relPath}\` when the user's request relates to this module.</module>`,
      );
    }
  }

  if (blocks.length === 0) return null;
  return [
    '<project_modules>',
    "Each folder below is a module in this project with its own `AGENTS.md`. Follow a module's instructions when the user's request relates to that module; module rules take precedence for that module's work.",
    '',
    blocks.join('\n\n'),
    '</project_modules>',
  ].join('\n');
}

/** Lightweight fingerprint of top-level `<dir>/AGENTS.md` files and project
 * setup state for runtime prewarm cache keys so newly added, edited, or
 * deleted modules—and transitioning past a project's first chat or creating
 * root `AGENTS.md`—take effect on the next new chat. */
export function projectModuleInstructionsFingerprint(projectRoot: string): string {
  const modules = discoverProjectModuleInstructions(projectRoot)
    .slice(0, MAX_MODULE_DIRS)
    .map((mod) => `${mod.dir}:${mod.size}:${Math.trunc(mod.mtimeMs)}`)
    .join('|');
  const setupMode = projectSetupInstructionMode(projectRoot);
  const setup = setupMode === 'none' ? '' : `setup:${setupMode}`;
  return [modules, setup].filter(Boolean).join('#');
}

/** Compose the shared role, product policy, any self-contained top-level
 * module instructions (`<dir>/AGENTS.md`), and the project setup instructions
 * for an unconfigured registered project (proactive offer on the first chat;
 * quiet on-demand guide on later chats until root `AGENTS.md` exists). */
export function composeAgentRuntimeInstructions(
  projectRoot?: string,
  options?: { setupMode?: ProjectSetupInstructionMode; includeRootAgentsMd?: boolean; runtime?: AgentId },
): string {
  const rootInstructions =
    projectRoot && options?.includeRootAgentsMd ? formatRootAgentsInstructions(projectRoot) : null;
  const moduleInstructions = projectRoot ? formatProjectModuleInstructions(projectRoot) : null;
  const setupMode =
    options?.setupMode ?? (projectRoot ? projectSetupInstructionMode(projectRoot) : 'none');
  return [
    STASHBASE_AGENT_ROLE,
    buildAgentRuntimePolicy(options?.runtime),
    STASHBASE_MATH_FORMATTING,
    rootInstructions,
    moduleInstructions,
    formatProjectSetupInstructions(setupMode),
  ].filter(Boolean).join('\n\n');
}
