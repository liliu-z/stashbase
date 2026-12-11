/**
 * Shared shell command classification for Auto mode across runtimes.
 *
 * Auto mode automatically allows only single, unambiguous read-only commands
 * whose working directory and file operands stay inside the bound project.
 * Compound pipes, redirects, globs, and write/exec tools always prompt once
 * (with per-chat memory or one-click Turbo available on the approval card).
 */
import { isOrdinaryProjectRead, isSensitiveAgentReadPath } from './agent-file-permissions.ts';
import { filesystemPath } from './filesystem-path.ts';

const POSIX_READ_ONLY_PROGRAMS = new Set([
  'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'echo', 'date', 'which', 'uname', 'git',
]);

const WINDOWS_READ_ONLY_PROGRAMS = new Set([
  'pwd', 'get-location', 'gl', 'dir', 'ls', 'get-childitem', 'gci', 'cat', 'type', 'get-content', 'gc', 'git',
]);

const SAFE_GIT_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse']);
const UNSAFE_GIT_DIFF_FLAG = /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/;
const HEAD_TAIL_OPTION = /^(?:-[nclqv]+|-\d+|--(?:lines|bytes|quiet|silent|verbose)(?:=.*)?)$/;

const PATH_BEARING_PROGRAMS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du',
  'dir', 'get-childitem', 'gci', 'type', 'get-content', 'gc',
]);

const DIRECTORY_DEFAULT_PROGRAMS = new Set(['ls', 'dir', 'du', 'get-childitem', 'gci']);

/** Multi-subcommand CLIs whose per-chat approval key keeps the subcommand
 * so allowing `git add` never authorizes `git push`. */
const SUBCOMMAND_PROGRAMS = new Set(['git', 'npm', 'pnpm', 'yarn', 'cargo', 'docker', 'gh']);

/** Tokenize a single simple shell command. Rejects pipes, chains, redirects,
 * substitutions, globs, control chars, and POSIX backslash escapes. */
function tokenizeSimpleCommand(line: string, windows: boolean): string[] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 2_000) return null;
  if (windows ? /[;|&<>`$(){}\u0000-\u001f]/.test(trimmed) : /[;|&<>`$(){}\u0000-\u001f\\]/.test(trimmed)) {
    return null;
  }
  const tokens: string[] = [];
  let word = '';
  let started = false;
  let quote = '';
  const flush = () => {
    if (started) tokens.push(word);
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
  return tokens.length > 0 ? tokens : null;
}

function isSafeGitCommand(args: string[]): boolean {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    if (args[index] !== '--no-pager') return false;
    index += 1;
  }
  const sub = args[index];
  if (!sub || !SAFE_GIT_SUBCOMMANDS.has(sub)) return false;
  const rest = args.slice(index + 1);
  if ((sub === 'diff' || sub === 'show' || sub === 'log') && rest.some((arg) => UNSAFE_GIT_DIFF_FLAG.test(arg))) {
    return false;
  }
  return rest.every((arg) => !arg.split(/[\\/]/).includes('..') && !isSensitiveAgentReadPath(arg));
}

function isSafeReadOnlyTokens(tokens: string[], windows: boolean): boolean {
  const [rawProgram = '', ...args] = tokens;
  const program = windows ? rawProgram.toLowerCase() : rawProgram;
  const allowed = windows ? WINDOWS_READ_ONLY_PROGRAMS : POSIX_READ_ONLY_PROGRAMS;
  if (!allowed.has(program)) return false;
  if (program === 'git') return isSafeGitCommand(args);
  if (windows && args.some((arg) => arg.startsWith('-') && arg.includes(':'))) return false;
  if (program === 'date') return args.every((arg) => arg === '-u' || arg.startsWith('+'));
  if (windows && (program === 'cat' || program === 'type' || program === 'get-content' || program === 'gc')) {
    if (args.some((arg) => /^-w/i.test(arg))) return false;
  }
  if (program === 'head' || program === 'tail') {
    let skipNext = false;
    for (const arg of args) {
      if (skipNext) { skipNext = false; continue; }
      if (!arg.startsWith('-')) continue;
      if (!HEAD_TAIL_OPTION.test(arg)) return false;
      if (arg === '-n' || arg === '-c') skipNext = true;
    }
  }
  return true;
}

function pathOperandsOf(tokens: string[], windows: boolean): string[] | null {
  const [rawProgram = '', ...args] = tokens;
  const program = windows ? rawProgram.toLowerCase() : rawProgram;
  if (!PATH_BEARING_PROGRAMS.has(program)) {
    return args.some((arg) => isSensitiveAgentReadPath(arg)) ? null : [];
  }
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
  return paths.length === 0 && DIRECTORY_DEFAULT_PROGRAMS.has(program) ? ['.'] : paths;
}

function isUnsafeWindowsOperand(operand: string): boolean {
  if (operand.startsWith('\\\\') || operand.startsWith('//')) return true;
  if (operand.includes(':') && (!/^[A-Za-z]:[\\/]/.test(operand) || operand.slice(2).includes(':'))) return true;
  if (operand.includes('\\')) {
    const unescaped = operand.replace(/\\(.)/g, '$1');
    if (unescaped.split(/[\\/]/).includes('..') || isSensitiveAgentReadPath(unescaped)) return true;
  }
  return false;
}

/** Quick syntactic read-only check without filesystem resolution. */
export function isReadOnlyShellSyntax(command: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32';
  const tokens = tokenizeSimpleCommand(command, windows);
  return tokens !== null && isSafeReadOnlyTokens(tokens, windows);
}

/** Full Auto-mode check: simple read-only command AND every working directory
 * and file operand verified inside the bound project with no sensitive paths. */
export async function isSafeProjectReadOnlyCommand(
  command: string,
  projectFolder: string | null,
  commandCwd?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const windows = platform === 'win32';
  const tokens = tokenizeSimpleCommand(command, windows);
  if (!tokens || !isSafeReadOnlyTokens(tokens, windows)) return false;
  if (tokens.length === 1 && /^(?:pwd|get-location|gl)$/i.test(tokens[0]!)) return true;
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
  const operands = pathOperandsOf(tokens, windows);
  if (operands === null) return false;
  for (const operand of operands) {
    if (windows && isUnsafeWindowsOperand(operand)) return false;
    if (!await isOrdinaryProjectRead(operand, projectFolder, cwd)) return false;
  }
  return true;
}

/** Extract normalized command keys for "Allow in chat". Rejects command
 * substitution; preserves subcommands for core multi-action CLIs. */
export function commandApprovalKeys(command: string): string[] | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > 4_000 || /`|\$\(|\$\{/.test(trimmed)) return null;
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
      if (ch === '\\' && quote === '"' && i + 1 < trimmed.length) { word += trimmed[++i]!; }
      else if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < trimmed.length) { word += trimmed[++i]!; started = true; continue; }
    if (ch === "'" || ch === '"') { quote = ch; started = true; continue; }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      flush();
      if ((ch === '|' || ch === '&') && trimmed[i + 1] === ch) i += 1;
      if (segments[segments.length - 1]!.length > 0) segments.push([]);
      continue;
    }
    if (/\s/.test(ch)) { flush(); continue; }
    word += ch;
    started = true;
  }
  if (quote) return null;
  flush();
  const keys = new Set<string>();
  for (const segment of segments) {
    if (segment.length === 0) continue;
    let index = 0;
    while (index < segment.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(segment[index]!)) index += 1;
    const base = segment[index]?.split(/[\\/]/).at(-1)?.toLowerCase() ?? '';
    if (!base || !/^[a-z0-9._+-]+$/.test(base)) return null;
    if (SUBCOMMAND_PROGRAMS.has(base)) {
      const sub = segment.slice(index + 1).find((token) => token && !token.startsWith('-'))?.toLowerCase();
      keys.add(sub && /^[a-z0-9._:-]+$/.test(sub) ? `${base} ${sub}` : base);
    } else {
      keys.add(base);
    }
  }
  return keys.size > 0 ? [...keys] : null;
}
