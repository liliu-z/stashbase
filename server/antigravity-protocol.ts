/**
 * Antigravity CLI wire protocol and tool policy.
 *
 * A chat runs one `agy` process in stream-json mode: each stdin line is a user
 * message, and stdout carries newline-delimited `init`, `step_update` and
 * `result` events. Field spellings follow the CLI's headless documentation;
 * the readers below accept the nested and flat forms the CLI has printed so a
 * cosmetic change cannot drop a turn's outcome.
 *
 * Headless `agy` cannot ask the reader for approval, so StashBase runs it with
 * every tool permitted and gates each call in its `PreToolUse` hook instead
 * (`antigravity-approval.ts`). The policy that hook applies lives here.
 */
import type { AgentAccessMode } from './agent-contract.ts';
import { isOrdinaryProjectRead, isStashbaseWorkspaceEdit } from './agent-file-permissions.ts';
import { resolveWritableUnderAsync } from './file-paths.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';

export type JsonObject = Record<string, unknown>;

/** The permission promises this adapter keeps. Auto is StashBase's own rule
 * set, applied in the approval hook: Antigravity's native Auto decides inside
 * the CLI, where it refuses StashBase's MCP tools and asks no one. */
export const ANTIGRAVITY_ACCESS_MODES = ['default', 'acceptEdits', 'plan', 'auto'] as const satisfies readonly AgentAccessMode[];

export interface AntigravityLaunch {
  mode?: AgentAccessMode;
  model?: string;
  effort?: string;
  conversation?: string;
}

export function antigravityArgs(launch: AntigravityLaunch): string[] {
  const nativeMode = launch.mode === 'plan'
    ? 'plan'
    : launch.mode === 'acceptEdits' || launch.mode === 'auto' ? 'accept-edits' : undefined;
  return [
    '--input-format', 'stream-json',
    '--output-format', 'stream-json',
    // Every call still passes the StashBase approval hook, which denies what
    // the chat's mode does not allow; this only stops headless `agy` from
    // silently refusing what the reader would approve.
    '--dangerously-skip-permissions',
    ...(nativeMode ? ['--mode', nativeMode] : []),
    ...(launch.model ? ['--model', launch.model] : []),
    ...(launch.effort ? ['--effort', launch.effort] : []),
    ...(launch.conversation ? ['--conversation', launch.conversation] : []),
  ];
}

export function antigravityUserMessage(text: string): string {
  return `${JSON.stringify({ event: 'user', message: { role: 'user', content: text } })}\n`;
}

/** The role and routing policy ride ahead of the first message a process
 * sends, because `agy` takes no system prompt from its caller. */
export function antigravityPromptWithInstructions(instructions: string, prompt: string): string {
  return `<stashbase_session_instructions>\n${instructions}\n</stashbase_session_instructions>\n\n${prompt}`;
}

export type AntigravityEvent =
  | { kind: 'init'; conversationId: string; model?: string }
  | AntigravityStep
  | AntigravityResult;

export interface AntigravityStep {
  kind: 'step';
  conversationId: string;
  index: number;
  state: 'active' | 'done' | 'error' | 'unknown';
  type: string;
  textDelta: string;
  tool: { name: string; parameters: JsonObject; output: string; error: string } | null;
}

export interface AntigravityResult {
  kind: 'result';
  conversationId: string;
  status: string;
  response: string;
  error: string;
  finishedReason: string;
  deniedActions: string[];
}

export function parseAntigravityLine(line: string): AntigravityEvent | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let raw: unknown;
  try { raw = JSON.parse(trimmed); } catch { return null; }
  const event = objectValue(raw);
  const name = stringValue(event.event) || stringValue(event.type);
  if (name === 'init') {
    const init = { ...event, ...objectValue(event.init) };
    return {
      kind: 'init',
      conversationId: conversationIdOf(init),
      ...(stringValue(init.model) ? { model: stringValue(init.model) } : {}),
    };
  }
  if (name === 'step_update') {
    const step = { ...event, ...objectValue(event.step_update ?? event.stepUpdate) };
    const info = objectValue(step.tool_info ?? step.toolInfo);
    const type = (stringValue(step.step_type) || stringValue(step.stepType)).toLowerCase();
    const toolName = stringValue(info.name) || stringValue(step.tool_name) || stringValue(step.toolName);
    const isTool = type === 'tool' || (!!toolName && type !== 'agent_response');
    // A tool also ends in ERROR, but only DONE confirms a completed reply.
    const state = (stringValue(step.state) || 'ACTIVE').toUpperCase();
    return {
      kind: 'step',
      conversationId: conversationIdOf(step),
      index: numberValue(step.step_index ?? step.stepIndex),
      state: state === 'ACTIVE' ? 'active' : state === 'DONE' ? 'done' : state === 'ERROR' ? 'error' : 'unknown',
      type,
      textDelta: stringValue(step.text_delta ?? step.textDelta),
      tool: isTool
        ? {
            name: toolName || 'tool',
            parameters: jsonObjectValue(info.parameters ?? info.args ?? info.arguments),
            output: textOf(info.output),
            error: errorText(info.error) || (state === 'ERROR' ? 'The tool failed.' : ''),
          }
        : null,
    };
  }
  if (name === 'result') {
    const result = { ...event, ...objectValue(event.result) };
    const denied = Array.isArray(result.denied_actions) ? result.denied_actions : [];
    return {
      kind: 'result',
      conversationId: conversationIdOf(result),
      status: (stringValue(result.status) || 'SUCCESS').toUpperCase(),
      response: textOf(result.response),
      error: errorText(result.error),
      finishedReason: stringValue(result.finished_reason ?? result.finishedReason).toLowerCase(),
      deniedActions: denied
        .map((item) => stringValue(objectValue(item).display_name) || stringValue(objectValue(item).action) || stringValue(item))
        .filter(Boolean),
    };
  }
  return null;
}

/** The structured `AGY_ERROR: {...}` line the CLI prints on stderr for a model
 * or agent failure, or its stable `error:` line. */
export function antigravityErrorFromStderr(stderr: string): string {
  const lines = stderr.split(/\r?\n/);
  for (const line of [...lines].reverse()) {
    const marker = /AGY_ERROR:\s*(\{.*\})\s*$/.exec(line);
    if (!marker) continue;
    try {
      const detail = objectValue(JSON.parse(marker[1]));
      const message = stringValue(detail.short_error) || stringValue(detail.message) || stringValue(detail.error);
      if (message) return message;
    } catch {
      return marker[1];
    }
  }
  const fatal = [...lines].reverse().find((line) => /^\s*error:\s*\S/i.test(line));
  return fatal ? fatal.replace(/^\s*error:\s*/i, '').trim() : '';
}

// --- Tool presentation ----------------------------------------------------

/** StashBase's own MCP tools, which the routing policy names. */
const STASHBASE_TOOLS = new Set([
  'list_projects', 'list_directory', 'read_file', 'write_file', 'edit_file',
  'move_file', 'delete_file', 'search_project', 'create_project', 'create_interactive_note', 'reindex',
]);
const STASHBASE_READ_TOOLS = new Set(['list_projects', 'list_directory', 'read_file', 'search_project']);
const STASHBASE_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'create_interactive_note']);

/** Native tools that only read the filesystem, report progress, or end the
 * turn. Names as `agy` 1.4.0 lists them in its `init` event. */
const NATIVE_FILE_READ_TOOLS = new Set(['view_file', 'view_file_outline', 'view_code_item', 'view_content_chunk', 'list_dir']);
const NATIVE_UNSCOPED_READ_TOOLS = new Set(['find_by_name', 'grep_search', 'codebase_search', 'code_search', 'read_resource', 'list_resources']);
const NATIVE_FILE_ARGS = ['TargetFile', 'targetFile', 'target_file', 'AbsolutePath', 'absolutePath', 'file_path', 'filePath', 'path', 'File', 'file'];
const NATIVE_READ_TOOLS = new Set([
  'command_status', 'read_terminal',
  'list_permissions', 'list_plugin_accounts',
  'task_boundary', 'notify_user', 'update_plan', 'finish', 'wait', 'wait_5_seconds',
  // Questions to the reader: headless runs answer them without the reader.
  'ask_question', 'ask_permission', 'ask_custom_permission',
]);
const NATIVE_WRITE_TOOLS = new Set([
  'write_to_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit',
]);
const NATIVE_COMMAND_TOOLS = new Set(['run_command', 'send_command_input']);
const NATIVE_NETWORK_TOOLS = new Set(['read_url_content', 'search_web']);

type AntigravityToolKind =
  | 'read'
  | 'file-read'
  | 'unscoped-read'
  | 'stashbase-read'
  | 'stashbase-write'
  | 'stashbase-other'
  | 'maintenance'
  | 'file-write'
  | 'command'
  | 'network'
  | 'other';

export interface AntigravityToolCall {
  name: string;
  args: JsonObject;
}

export interface ClassifiedTool {
  kind: AntigravityToolKind;
  /** The StashBase tool and its own arguments, for an MCP call to StashBase. */
  stashbase?: { tool: string; arguments: JsonObject };
  /** The file a native write targets. */
  path?: string;
  /** The command line a shell tool runs. */
  command?: string;
  cwd?: string;
  /** What a web tool does, and the address it reads. */
  web?: { kind: 'search' | 'url' | 'browser'; url?: string };
}

export function classifyAntigravityTool(call: AntigravityToolCall): ClassifiedTool {
  const stashbase = stashbaseToolCall(call);
  if (stashbase) {
    if (stashbase.tool === 'reindex') return { kind: 'maintenance', stashbase };
    const kind = STASHBASE_READ_TOOLS.has(stashbase.tool)
      ? 'stashbase-read'
      : STASHBASE_WRITE_TOOLS.has(stashbase.tool) ? 'stashbase-write' : 'stashbase-other';
    return { kind, stashbase };
  }
  const name = call.name.toLowerCase();
  if (NATIVE_FILE_READ_TOOLS.has(name)) {
    const targets = [...NATIVE_FILE_ARGS, 'DirectoryPath', 'directory_path', 'directoryPath']
      .map(key => stringValue(call.args[key])).filter(Boolean);
    return { kind: 'file-read', ...(new Set(targets).size === 1 ? { path: targets[0] } : {}) };
  }
  if (NATIVE_UNSCOPED_READ_TOOLS.has(name)) return { kind: 'unscoped-read' };
  if (NATIVE_READ_TOOLS.has(name)) return { kind: 'read' };
  if (NATIVE_WRITE_TOOLS.has(name)) {
    const target = nativeTargetPath(call.args);
    return { kind: 'file-write', ...(target ? { path: target } : {}) };
  }
  if (name === 'run_command') {
    return { kind: 'command', command: stringValue(call.args.CommandLine ?? call.args.commandLine ?? call.args.command),
      cwd: stringValue(call.args.Cwd ?? call.args.cwd) };
  }
  if (NATIVE_COMMAND_TOOLS.has(name)) return { kind: 'command' };
  if (name === 'search_web') return { kind: 'network', web: { kind: 'search' } };
  if (name === 'read_url_content') {
    const url = stringValue(call.args.Url ?? call.args.url ?? call.args.URL);
    return { kind: 'network', web: { kind: 'url', ...(url ? { url } : {}) } };
  }
  if (NATIVE_NETWORK_TOOLS.has(name) || name.startsWith('browser_')) return { kind: 'network', web: { kind: 'browser' } };
  return { kind: 'other' };
}

export type AntigravityHookDecision = 'allow' | 'ask' | 'deny';

/** What the chat's mode lets a tool call do without the reader. Reads always
 * pass; Edit passes ordinary writes inside the bound project; Auto also
 * passes read-only commands, web searches and plain page reads; Plan refuses
 * anything that could change the project; everything else asks. */
export function antigravityToolDecision(
  mode: AgentAccessMode,
  tool: ClassifiedTool,
  cwd: string | null,
): AntigravityHookDecision | Promise<AntigravityHookDecision> {
  const edits = mode === 'acceptEdits' || mode === 'auto';
  switch (tool.kind) {
    case 'read':
    case 'stashbase-read':
      return 'allow';
    case 'maintenance':
      // The project operation owns the confirmation, across all runtimes.
      return mode === 'plan' ? 'deny' : 'allow';
    case 'file-read':
      return isOrdinaryProjectRead(tool.path, cwd).then(allowed => allowed ? 'allow' : 'ask');
    case 'unscoped-read':
      return 'ask';
    case 'network':
      return mode === 'auto' && isRoutineWebRead(tool.web) ? 'allow' : 'ask';
    case 'command':
      if (mode === 'plan') return 'deny';
      return mode === 'auto' && isReadOnlyCommand(tool.command ?? '') ? projectCommandDecision(tool, cwd) : 'ask';
    case 'stashbase-write':
      if (mode === 'plan') return 'deny';
      return edits && isStashbaseWorkspaceEdit(
        { input: { server: 'stashbase', tool: tool.stashbase?.tool, arguments: tool.stashbase?.arguments } },
        cwd,
      ) ? 'allow' : 'ask';
    case 'file-write': {
      if (mode === 'plan') return 'deny';
      if (!tool.path || !cwd) return 'ask';
      return nativeFileDecision(tool.path, cwd, edits);
    }
    default:
      return mode === 'plan' ? 'deny' : 'ask';
  }
}

/** Only formats whose operands can be checked individually are eligible.
 * A recursive search or an unsupported option stays with the approval card. */
async function projectCommandDecision(tool: ClassifiedTool, folder: string | null): Promise<AntigravityHookDecision> {
  const command = tool.command?.trim() ?? '';
  if (!folder) return 'ask';
  if (tool.cwd?.split(/[\\/]/).includes('..')) return 'ask';
  let cwd: string;
  try { cwd = filesystemPath.absolute(tool.cwd || folder, folder); }
  catch { return 'ask'; }
  if (!await isOrdinaryProjectRead(cwd, folder)) return 'ask';
  for (const [index, [program, ...args]] of (commandWords(command) ?? []).entries()) {
    if (program === 'pwd' || program === 'echo' || program === 'date') continue;
    const targets: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if ((program === 'head' || program === 'tail') && (arg === '-n' || arg === '-c') && /^\d+$/.test(args[i + 1] ?? '')) {
        i++;
      } else if (/^(?:head|tail)$/.test(program ?? '') && /^-\d+$/.test(arg)) {
        continue;
      } else if (program === 'ls' && /^-[alh1]+$/.test(arg)) {
        continue;
      } else if (arg.startsWith('-')) {
        return 'ask';
      } else {
        targets.push(arg);
      }
    }
    if (program === 'ls' && !targets.length) targets.push('.');
    if (!['ls', 'cat', 'head', 'tail', 'wc', 'stat', 'nl'].includes(program ?? '') || (!targets.length && index === 0)) return 'ask';
    if (!(await Promise.all(targets.map(target => isOrdinaryProjectRead(target, folder, cwd)))).every(Boolean)) return 'ask';
  }
  return 'allow';
}

async function nativeFileDecision(toolPath: string, cwd: string, edits: boolean): Promise<AntigravityHookDecision> {
  try {
    const target = filesystemPath.absolute(toolPath, cwd);
    const relative = await filesystemPath.relativeAsync(cwd, target);
    if (relative) {
      await resolveWritableUnderAsync(cwd, relative, 'Antigravity write target');
      return edits ? 'allow' : 'ask';
    }
    if (relative === null) {
      const [project, landing] = await Promise.all([realLandingPathAsync(cwd), realLandingPathAsync(target)]);
      const alias = project && landing ? await filesystemPath.relativeAsync(project, landing) : null;
      if (alias) await resolveWritableUnderAsync(cwd, alias, 'Antigravity write target');
    }
    return 'ask';
  } catch {
    return 'deny';
  }
}

/** Programs whose every use below only prints. Anything that can write,
 * install, run other programs, or reach the network is absent. */
const READ_ONLY_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd', 'echo', 'date',
  'which', 'stat', 'du', 'df', 'sort', 'cut', 'nl', 'diff', 'cmp',
  'basename', 'dirname', 'realpath', 'readlink',
]);
/** These programs have options that write or launch other programs. Unknown
 * options ask, including combined short flags and abbreviated long flags. */
const READ_ONLY_OPTIONS: Readonly<Record<string, RegExp>> = {
  find: /^-(?:[HLPXsdx]|depth|maxdepth|mindepth|name|iname|path|ipath|type|size|mtime|mmin|atime|amin|ctime|cmin|newer|empty|print0?|ls|true|false|a|and|o|or|not|prune|quit|regex|iregex|regextype|xdev|mount|\d+)$/,
  sort: /^(?:-[bcdfghinMrsuV]+|-[ktS]\S*|--(?:ignore-leading-blanks|dictionary-order|ignore-case|general-numeric-sort|human-numeric-sort|ignore-nonprinting|month-sort|numeric-sort|reverse|stable|unique|version-sort|check|key|field-separator|buffer-size)(?:=.*)?)$/,
  rg: /^(?:-[0-9A-CEFILNPSUabcdefhilmnopqrsuvwxy]+|--(?:after-context|before-context|context|count|count-matches|files|files-with-matches|files-without-match|fixed-strings|glob|hidden|ignore-case|line-number|multiline|no-heading|no-ignore|only-matching|regexp|smart-case|type|type-not|word-regexp)(?:=.*)?)$/,
};

/** A deliberately small shell subset. Quotes are decoded before checking
 * options, including concatenation such as -"o". Unquoted expansion could
 * supply new options from filenames, so it must go through approval. */
function commandWords(line: string): string[][] | null {
  if (/[;&<>`$(){}\u0000-\u0008\u000a-\u001f\\]/.test(line)) return null;
  const pipeline: string[][] = [[]];
  let word = '';
  let started = false;
  let quote = '';
  const flush = () => {
    if (started) pipeline[pipeline.length - 1]!.push(word);
    word = '';
    started = false;
  };
  for (const char of line) {
    if (quote) {
      if (char === quote) quote = '';
      else word += char;
    } else if (char === "'" || char === '"') {
      quote = char;
      started = true;
    } else if (char === '|') {
      flush();
      pipeline.push([]);
    } else if (/\s/.test(char)) {
      flush();
    } else {
      if (/[*?\[\]~#!]/.test(char)) return null;
      word += char;
      started = true;
    }
  }
  if (quote) return null;
  flush();
  return pipeline;
}

/** Auto runs a shell command unasked only when the line itself shows it reads:
 * known programs, optionally piped into each other, with no chaining,
 * substitution, redirection, escapes, or backgrounding. */
export function isReadOnlyCommand(command: string): boolean {
  // This parser does not establish PowerShell/cmd semantics. Git also asks:
  // even status/diff can invoke helpers configured by the repository.
  if (process.platform === 'win32') return false;
  const pipeline = commandWords(command.trim());
  if (!pipeline) return false;
  return pipeline.every(([program, ...args]) => {
    if (!program || !READ_ONLY_PROGRAMS.has(program)) return false;
    // POSIX date accepts a clock-setting operand; only reading formats pass.
    if (program === 'date') return args.every((arg) => arg === '-u' || arg.startsWith('+'));
    const options = READ_ONLY_OPTIONS[program];
    return !options || args.every((arg) => !arg.startsWith('-') || options.test(arg));
  });
}

/** A web search, or reading a public page whose address carries no query
 * that could take local text out with it. Browsing stays with the reader. */
function isRoutineWebRead(web: ClassifiedTool['web']): boolean {
  if (web?.kind === 'search') return true;
  if (web?.kind !== 'url' || !web.url) return false;
  try {
    const url = new URL(web.url);
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.search && !url.username && !url.password;
  } catch {
    return false;
  }
}

/** How a tool call reads in the transcript and on an approval card. Native
 * names keep their own spelling except the two the renderer already knows how
 * to show; StashBase's MCP tools use the `server:tool` form Codex uses. */
export function antigravityToolDisplay(call: AntigravityToolCall): { name: string; input: JsonObject } {
  const stashbase = stashbaseToolCall(call);
  if (stashbase) {
    return { name: `stashbase:${stashbase.tool}`, input: { server: 'stashbase', tool: stashbase.tool, arguments: stashbase.arguments } };
  }
  const name = call.name.toLowerCase();
  if (name === 'run_command') {
    const command = stringValue(call.args.CommandLine ?? call.args.commandLine ?? call.args.command);
    const cwd = stringValue(call.args.Cwd ?? call.args.cwd);
    return { name: 'Bash', input: { command, ...(cwd ? { cwd } : {}) } };
  }
  if (name === 'write_to_file') {
    const target = nativeTargetPath(call.args);
    const content = stringValue(call.args.CodeContent ?? call.args.codeContent ?? call.args.content);
    return { name: 'Write', input: { ...(target ? { file_path: target } : {}), content } };
  }
  const target = nativeTargetPath(call.args);
  return { name: call.name, input: target ? { ...call.args, file_path: target } : call.args };
}

export function antigravityApprovalTitle(tool: ClassifiedTool, display: { name: string }): string {
  switch (tool.kind) {
    case 'command': return 'Allow Antigravity to run this command?';
    case 'file-read': return 'Allow Antigravity to read this path?';
    case 'unscoped-read': return 'Allow Antigravity to read using this tool?';
    case 'file-write': return 'Allow Antigravity to change this file?';
    case 'stashbase-write': return 'Allow Antigravity to change this document?';
    case 'network': return 'Allow Antigravity to access the web?';
    default: return `Allow Antigravity to use ${display.name}?`;
  }
}

function stashbaseToolCall(call: AntigravityToolCall): { tool: string; arguments: JsonObject } | null {
  const args = call.args;
  const server = stringValue(args.server_name ?? args.serverName ?? args.ServerName ?? args.server).toLowerCase();
  const named = stringValue(args.tool_name ?? args.toolName ?? args.ToolName);
  if (server === 'stashbase' && STASHBASE_TOOLS.has(named)) {
    return { tool: named, arguments: jsonObjectValue(args.arguments ?? args.Arguments ?? args.args ?? args.input) };
  }
  const prefixed = /^(?:mcp(?:__|[_:./-]))?stashbase(?:__|[_:./-])([a-z_]+)$/i.exec(call.name)?.[1];
  const tool = prefixed ?? (STASHBASE_TOOLS.has(call.name) ? call.name : '');
  return tool && STASHBASE_TOOLS.has(tool) ? { tool, arguments: args } : null;
}

function nativeTargetPath(args: JsonObject): string {
  for (const key of NATIVE_FILE_ARGS) {
    const value = stringValue(args[key]);
    if (value) return value;
  }
  return '';
}

// --- Small readers --------------------------------------------------------

export function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function numberValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : -1;
}

function conversationIdOf(value: JsonObject): string {
  return stringValue(value.conversation_id) || stringValue(value.conversationId);
}

/** Tool parameters arrive as an object or as its JSON text. */
function jsonObjectValue(value: unknown): JsonObject {
  if (typeof value === 'string') {
    try { return objectValue(JSON.parse(value)); } catch { return value ? { value } : {}; }
  }
  return objectValue(value);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function errorText(value: unknown): string {
  if (typeof value === 'string') return value;
  const error = objectValue(value);
  return stringValue(error.message) || stringValue(error.short_error) || stringValue(error.type);
}
