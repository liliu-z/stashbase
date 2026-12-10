/**
 * Shared shell command classification for Auto mode across runtimes.
 *
 * One owner decides both:
 * - which commands are strictly read-only inside the bound project and can run
 *   without prompting in Auto mode, and
 * - how a user-approved command is grouped into reusable per-chat keys when
 *   the user chooses "Allow for this chat".
 */
import { isOrdinaryProjectRead, isSensitiveAgentReadPath } from './agent-file-permissions.ts';
import { filesystemPath } from './filesystem-path.ts';

/** Programs whose uses below only inspect state or format piped text.
 * Anything that writes, installs, runs arbitrary code, prints environment
 * secrets, or reaches the network is absent. */
const POSIX_READ_ONLY_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pwd', 'echo', 'date',
  'which', 'stat', 'file', 'du', 'df', 'sort', 'cut', 'uniq', 'tr', 'nl', 'diff', 'cmp',
  'basename', 'dirname', 'realpath', 'readlink', 'tree', 'uname', 'git',
]);

const WINDOWS_READ_ONLY_PROGRAMS = new Set([
  'pwd', 'get-location', 'gl', 'dir', 'ls', 'get-childitem', 'gci', 'get-item', 'gi',
  'test-path', 'resolve-path', 'select-string', 'sls', 'measure-object',
  'cat', 'type', 'get-content', 'gc', 'git',
]);

/** Safe read-only Git subcommands. Global options that inject config or
 * external helpers (`-c`, `--config-env`, `--exec-path`, `--git-dir`, etc.)
 * are rejected before inspecting the subcommand. */
const SAFE_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'branch', 'rev-parse',
  'ls-files', 'ls-tree', 'describe', 'shortlog', 'blame', 'tag',
]);

const UNSAFE_GIT_GLOBAL_FLAG = /^(?:-[cC]|--(?:config-env|exec-path|git-dir|work-tree|namespace|super-prefix|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs))(?:=|$)/;
const UNSAFE_GIT_BRANCH_FLAG = /^(?:-[dDmMcCf]|--(?:delete|move|copy|force|edit-description|set-upstream-to|unset-upstream|create-reflog))(?:=|$)/;
const UNSAFE_GIT_TAG_FLAG = /^(?:-[dfsauv]|--(?:delete|force|sign|annotate|local-user|message|file))(?:=|$)/;
const UNSAFE_GIT_DIFF_FLAG = /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/;

/** Strict allowlists for programs with options that can write or execute. */
const READ_ONLY_OPTIONS: Readonly<Record<string, RegExp>> = {
  find: /^-(?:[HLPXsdx]|depth|maxdepth|mindepth|name|iname|path|ipath|type|size|mtime|mmin|atime|amin|ctime|cmin|newer|empty|print0?|ls|true|false|a|and|o|or|not|prune|quit|regex|iregex|regextype|xdev|mount|\d+)$/,
  sort: /^(?:-[bcdfghinMrsuV]+|-[ktS]\S*|--(?:ignore-leading-blanks|dictionary-order|ignore-case|general-numeric-sort|human-numeric-sort|ignore-nonprinting|month-sort|numeric-sort|reverse|stable|unique|version-sort|check|key|field-separator|buffer-size)(?:=.*)?)$/,
  rg: /^(?:-[0-9A-CEFILNPSUabcdefhilmnopqrsuvwxy]+|--(?:after-context|before-context|context|count|count-matches|files|files-with-matches|files-without-match|fixed-strings|glob|hidden|ignore-case|line-number|multiline|no-heading|no-ignore|only-matching|regexp|smart-case|type|type-not|word-regexp)(?:=.*)?)$/,
  tail: /^(?:-[nclqv]+|-\d+|--(?:lines|bytes|quiet|silent|verbose)(?:=.*)?)$/,
  head: /^(?:-[nclqv]+|-\d+|--(?:lines|bytes|quiet|silent|verbose)(?:=.*)?)$/,
  diff: /^(?:-[uUcCrqsibBwNEy]+|-U\d+|--(?:unified(?:=\d+)?|brief|report-identical-files|ignore-case|ignore-space-change|ignore-all-space|ignore-blank-lines|side-by-side|new-file|color(?:=\w+)?|no-dereference))$/,
};

/** Programs whose operands are file/directory paths checked against the project. */
const PATH_BEARING_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'nl', 'diff', 'cmp', 'tree',
  'realpath', 'readlink', 'dir', 'get-childitem', 'gci', 'get-item', 'gi',
  'test-path', 'resolve-path', 'type', 'get-content', 'gc',
]);

/** Programs that take a pattern before optional path operands. */
const PATTERN_THEN_PATH_PROGRAMS = new Set(['grep', 'rg', 'select-string', 'sls']);

/** Multi-subcommand CLIs whose per-chat approval key includes the subcommand
 * so allowing `git add` does not also allow `git push`. */
const SUBCOMMAND_PROGRAMS = new Set([
  'git', 'npm', 'pnpm', 'yarn', 'bun', 'cargo', 'go', 'docker', 'podman',
  'gh', 'brew', 'pip', 'pip3', 'uv', 'poetry', 'kubectl', 'helm', 'terraform',
  'aws', 'gcloud', 'az', 'apt', 'apt-get', 'winget', 'choco', 'systemctl',
]);

/** Tokenize a restricted shell line into segments split by `|` or `&&`.
 * Rejects redirections, substitutions, backgrounding, subshells, newlines,
 * backslashes (on POSIX), and unquoted globs so hidden side effects stay with
 * explicit approval. */
function tokenizeReadOnlySegments(line: string, windows: boolean): string[][] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 2_000) return null;
  if (windows) {
    if (/[;<>`$(){}\u0000-\u001f]/.test(trimmed)) return null;
  } else {
    if (/[;<>`$(){}\u0000-\u001f\\]/.test(trimmed)) return null;
  }
  const segments: string[][] = [[]];
  let word = '';
  let started = false;
  let quote = '';
  const flush = () => {
    if (started) segments[segments.length - 1]!.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '|') {
      if (trimmed[i + 1] === '|') return null; // Reject `||` conditional fallbacks
      flush();
      if (segments[segments.length - 1]!.length === 0) return null;
      segments.push([]);
      continue;
    }
    if (ch === '&') {
      if (trimmed[i + 1] !== '&') return null; // Reject backgrounding `&`
      flush();
      if (segments[segments.length - 1]!.length === 0) return null;
      segments.push([]);
      i += 1;
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (/[*?\[\]~#!]/.test(ch)) return null;
    word += ch;
    started = true;
  }
  if (quote) return null;
  flush();
  return segments.every((segment) => segment.length > 0) ? segments : null;
}

function isSafeGitSegment(args: string[]): boolean {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    const flag = args[index]!;
    if (UNSAFE_GIT_GLOBAL_FLAG.test(flag)) return false;
    if (flag === '--no-pager' || flag === '--paginate' || flag === '--bare') {
      index += 1;
      continue;
    }
    return false;
  }
  const sub = args[index];
  if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
  const rest = args.slice(index + 1);
  if (sub === 'branch') {
    // `git branch <name>` creates a branch; allow only option-only listing or `-l`/`--list`.
    const positional = rest.filter((arg) => !arg.startsWith('-'));
    if (positional.length > 0 && !rest.some((arg) => arg === '-l' || arg === '--list')) return false;
    if (rest.some((arg) => UNSAFE_GIT_BRANCH_FLAG.test(arg))) return false;
  }
  if (sub === 'tag') {
    const positional = rest.filter((arg) => !arg.startsWith('-'));
    if (positional.length > 0 && !rest.some((arg) => arg === '-l' || arg === '--list')) return false;
    if (rest.some((arg) => UNSAFE_GIT_TAG_FLAG.test(arg))) return false;
  }
  if (sub === 'diff' || sub === 'show' || sub === 'log') {
    if (rest.some((arg) => UNSAFE_GIT_DIFF_FLAG.test(arg))) return false;
  }
  // Never inspect sensitive paths or parent traversal through git arguments.
  return rest.every((arg) => !arg.split(/[\\/]/).includes('..') && !isSensitiveAgentReadPath(arg));
}

function isSafeReadOnlySegment(segment: string[], windows: boolean): boolean {
  const [rawProgram = '', ...args] = segment;
  const program = windows ? rawProgram.toLowerCase() : rawProgram;
  const allowed = windows ? WINDOWS_READ_ONLY_PROGRAMS : POSIX_READ_ONLY_PROGRAMS;
  if (!allowed.has(program)) return false;
  if (program === 'git') return isSafeGitSegment(args);
  if (windows && args.some((arg) => arg.startsWith('-') && arg.includes(':'))) return false;
  if (program === 'date') return args.every((arg) => arg === '-u' || arg.startsWith('+'));
  if (windows && (program === 'cat' || program === 'type' || program === 'get-content' || program === 'gc')) {
    if (args.some((arg) => /^-w/i.test(arg))) return false;
  }
  const options = READ_ONLY_OPTIONS[program];
  if (options) {
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) { skipNext = false; continue; }
      if (!arg.startsWith('-')) continue;
      if (!options.test(arg)) return false;
      if (
        (program === 'head' || program === 'tail') && (arg === '-n' || arg === '-c')
        || (program === 'find' && /^-(?:name|iname|path|ipath|type|size|maxdepth|mindepth|mtime|mmin|atime|amin|ctime|cmin|newer|regex|iregex|regextype)$/.test(arg))
        || (program === 'rg' && /^-(?:e|f|g|t|T|A|B|C|m|M|d)$/.test(arg))
        || (program === 'sort' && /^-(?:k|t|S)$/.test(arg))
      ) {
        skipNext = true;
      }
    }
  }
  if (program === 'grep' && args.some((arg) => /^-[^-]*f/.test(arg) || arg === '--file' || arg.startsWith('--file='))) return false;
  if (program === 'rg' && args.some((arg) => arg === '--pre' || arg.startsWith('--pre=') || /^-[^-]*f/.test(arg) || arg === '--file' || arg.startsWith('--file='))) return false;
  return true;
}

/** Extract candidate filesystem operands from one read-only segment. */
function segmentPathOperands(segment: string[], windows: boolean): string[] | null {
  const [rawProgram = '', ...args] = segment;
  const program = windows ? rawProgram.toLowerCase() : rawProgram;
  if (program === 'pwd' || program === 'get-location' || program === 'gl' || program === 'echo'
    || program === 'date' || program === 'which' || program === 'uname'
    || program === 'sort' || program === 'cut' || program === 'uniq' || program === 'tr'
    || program === 'basename' || program === 'dirname' || program === 'git') {
    // Reject obvious sensitive paths even in non-file helpers.
    return args.some((arg) => isSensitiveAgentReadPath(arg)) ? null : [];
  }
  if (program === 'find') {
    const roots: string[] = [];
    for (const arg of args) {
      if (arg.startsWith('-') || arg === '!' || arg === '(' || arg === ')') break;
      roots.push(arg);
    }
    return roots.length ? roots : ['.'];
  }
  if (PATTERN_THEN_PATH_PROGRAMS.has(program)) {
    const positional: string[] = [];
    let hasExplicitPattern = false;
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) { skipNext = false; continue; }
      if (arg === '-e' || arg === '--regexp') { hasExplicitPattern = true; skipNext = true; continue; }
      if (/^-(?:A|B|C|m|g|t|T|M|d)$/.test(arg) || /^--(?:glob|type|type-not|after-context|before-context|context|max-count|max-depth)$/.test(arg)) {
        skipNext = true;
        continue;
      }
      if (arg.startsWith('-')) continue;
      positional.push(arg);
    }
    const paths = hasExplicitPattern ? positional : positional.slice(1);
    return paths.length ? paths : ['.'];
  }
  if (PATH_BEARING_PROGRAMS.has(program)) {
    const paths: string[] = [];
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) { skipNext = false; continue; }
      if ((program === 'head' || program === 'tail') && (arg === '-n' || arg === '-c')) {
        skipNext = true;
        continue;
      }
      if (arg.startsWith('-')) continue;
      paths.push(arg);
    }
    if (program === 'ls' || program === 'dir' || program === 'tree' || program === 'du' || program === 'df'
      || program === 'get-childitem' || program === 'gci') {
      return paths.length ? paths : ['.'];
    }
    return paths;
  }
  return null;
}

/** Syntactic read-only check without filesystem resolution (useful for quick
 * unit checks and telemetry). */
export function isReadOnlyShellSyntax(command: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32';
  const segments = tokenizeReadOnlySegments(command, windows);
  if (!segments) return false;
  return segments.every((segment) => isSafeReadOnlySegment(segment, windows));
}

/** Reject Windows PowerShell PSDrives (`env:`, `hkcu:`, etc.), drive-relative
 * paths (`C:foo`), NTFS alternate data streams (`file:stream`), UNC paths, and
 * backslash escapes that hide parent traversal or sensitive names under Git Bash. */
function isUnsafeWindowsOperand(operand: string): boolean {
  if (operand.startsWith('\\\\') || operand.startsWith('//')) return true;
  if (operand.includes(':')) {
    if (!/^[A-Za-z]:[\\/]/.test(operand) || operand.slice(2).includes(':')) return true;
  }
  if (operand.includes('\\')) {
    const unescaped = operand.replace(/\\(.)/g, '$1');
    if (unescaped.split(/[\\/]/).includes('..') || isSensitiveAgentReadPath(unescaped)) return true;
  }
  return false;
}

/** Full Auto-mode read-only command check: safe read-only syntax AND every
 * working directory and file operand verified inside the bound project with
 * no sensitive paths or parent traversal. */
export async function isSafeProjectReadOnlyCommand(
  command: string,
  projectFolder: string | null,
  commandCwd?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const windows = platform === 'win32';
  const segments = tokenizeReadOnlySegments(command, windows);
  if (!segments || !segments.every((segment) => isSafeReadOnlySegment(segment, windows))) return false;
  // Pure location queries (`pwd` / `Get-Location`) need no filesystem checks.
  if (segments.length === 1 && segments[0]!.length === 1 && /^(?:pwd|get-location|gl)$/i.test(segments[0]![0]!)) {
    return true;
  }
  if (!projectFolder) return false;
  if (commandCwd?.split(/[\\/]/).includes('..')) return false;
  if (windows && commandCwd && isUnsafeWindowsOperand(commandCwd)) return false;
  let cwd: string;
  try {
    cwd = filesystemPath.absolute(commandCwd || projectFolder, projectFolder);
  } catch {
    return false;
  }
  if (!await isOrdinaryProjectRead(cwd, projectFolder)) return false;
  for (const segment of segments) {
    const operands = segmentPathOperands(segment, windows);
    if (operands === null) return false;
    for (const operand of operands) {
      if (windows && isUnsafeWindowsOperand(operand)) return false;
      if (!await isOrdinaryProjectRead(operand, projectFolder, cwd)) return false;
    }
  }
  return true;
}

/** Extract normalized command keys for "Allow similar for this chat".
 * Every command segment in a compound line produces one key (e.g. `git commit`,
 * `pnpm test`, `python3`). Later commands match only when every one of their
 * segments is in the approved set. Returns null when a command cannot be
 * cleanly summarized (e.g. command substitution or empty input). */
export function commandApprovalKeys(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4_000) return null;
  // Do not generalize commands containing subshell/command substitution.
  if (/`|\$\(|\$\{/.test(trimmed)) return null;
  const segments: string[][] = [[]];
  let word = '';
  let started = false;
  let quote = '';
  const flush = () => {
    if (started) segments[segments.length - 1]!.push(word);
    word = '';
    started = false;
  };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i]!;
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) {
        word += trimmed[i + 1]!;
        i += 1;
      } else if (ch === quote) {
        quote = '';
      } else {
        word += ch;
      }
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length) {
      word += trimmed[i + 1]!;
      started = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r') {
      flush();
      if (segments[segments.length - 1]!.length > 0) segments.push([]);
      continue;
    }
    if (ch === '|' || ch === '&') {
      flush();
      if (trimmed[i + 1] === ch) i += 1;
      if (segments[segments.length - 1]!.length > 0) segments.push([]);
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    word += ch;
    started = true;
  }
  if (quote) return null;
  flush();
  const keys = new Set<string>();
  for (const segment of segments) {
    if (segment.length === 0) continue;
    // Skip leading `VAR=val` env assignments.
    let index = 0;
    while (index < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[index]!)) index += 1;
    const raw = segment[index];
    if (!raw) return null;
    const base = raw.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
    if (!base || !/^[a-z0-9._+-]+$/.test(base)) return null;
    if (SUBCOMMAND_PROGRAMS.has(base)) {
      // Find first non-flag subcommand token.
      const sub = segment.slice(index + 1).find((token) => token && !token.startsWith('-'))?.toLowerCase();
      keys.add(sub && /^[a-z0-9._:-]+$/.test(sub) ? `${base} ${sub}` : base);
    } else {
      keys.add(base);
    }
  }
  return keys.size > 0 ? [...keys] : null;
}
