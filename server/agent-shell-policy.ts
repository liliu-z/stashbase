/**
 * Shared shell command classification for Auto mode across runtimes.
 *
 * Auto mode is fail-open on routine shell syntax (variables, subshells, pipes,
 * loops, redirections, `/tmp` scratch work, in-project `mv`, `bash -c`, etc.)
 * and prompts only on four lightweight red lines:
 *   1. Deletion or destructive operations (`rm`, `rmdir`, `git reset --hard`, …).
 *   2. Sensitive credential paths (`.env`, `.ssh`, `id_rsa`, `.aws`, …).
 *   3. Privilege escalation, remote/network CLIs, or package installs.
 *   4. Protected workspace directories (`.git`, `.hg`, `.stashbase`).
 */
import os from 'node:os';
import {
  isOrdinaryProjectRead,
  isOrdinaryTempRead,
  isProtectedProjectWriteTarget,
  isSensitiveAgentReadPath,
} from './agent-file-permissions.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';

export type AutoShellGuardrailReason =
  | 'shell_destructive'
  | 'shell_sensitive'
  | 'shell_privilege'
  | 'shell_network'
  | 'shell_package'
  | 'shell_protected_dir'
  | 'outside_project';

export type AutoShellDecision =
  | { allowed: true }
  | { allowed: false; reason: AutoShellGuardrailReason };

export type ShellSessionBucket = 'destructive' | 'network' | 'package' | 'other';

// --- Pure read-only syntax check (retained for permission telemetry) -------

const POSIX_READ_ONLY_PROGRAMS = new Set([
  'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'echo', 'date', 'which', 'uname', 'git',
]);

const WINDOWS_READ_ONLY_PROGRAMS = new Set([
  'pwd', 'get-location', 'gl', 'dir', 'ls', 'get-childitem', 'gci', 'cat', 'type', 'get-content', 'gc', 'git',
]);

const SAFE_GIT_READ_SUBCOMMANDS = new Set(['status', 'diff', 'log', 'show', 'rev-parse']);
const UNSAFE_GIT_DIFF_FLAG = /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/;
const HEAD_TAIL_OPTION = /^(?:-[nclqv]+|-\d+|--(?:lines|bytes|quiet|silent|verbose)(?:=.*)?)$/;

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

function isSafeReadOnlyGitCommand(args: string[]): boolean {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    if (args[index] !== '--no-pager') return false;
    index += 1;
  }
  const sub = args[index];
  if (!sub || !SAFE_GIT_READ_SUBCOMMANDS.has(sub)) return false;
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
  if (program === 'git') return isSafeReadOnlyGitCommand(args);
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

/** Quick syntactic read-only check without filesystem resolution (used by telemetry). */
export function isReadOnlyShellSyntax(command: string, platform: NodeJS.Platform = process.platform): boolean {
  const windows = platform === 'win32';
  const tokens = tokenizeSimpleCommand(command, windows);
  return tokens !== null && isSafeReadOnlyTokens(tokens, windows);
}

// --- Lightweight fail-open Auto guardrails ---------------------------------

const DESTRUCTIVE_PROGRAMS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'trash-put', 'wipe',
  'truncate', 'dd', 'mkfs', 'fdisk', 'diskutil', 'format',
  'del', 'erase', 'rd', 'remove-item', 'ri', 'clear-content', 'clc',
]);

const HARD_DESTRUCTIVE_PROGRAMS = new Set([
  'dd', 'mkfs', 'fdisk', 'diskutil', 'format', 'shred', 'wipe',
]);

const MOVE_PROGRAMS = new Set([
  'mv', 'move', 'move-item', 'mi', 'rename-item', 'rni', 'ren', 'rename',
]);

const PRIVILEGE_PROGRAMS = new Set([
  'sudo', 'su', 'doas', 'pkexec', 'runas', 'gsudo',
  'chown', 'chgrp', 'takeown', 'icacls',
  'shutdown', 'reboot', 'halt', 'poweroff',
  'launchctl', 'systemctl', 'service', 'crontab', 'at', 'schtasks',
  'mount', 'umount', 'hdiutil', 'reg', 'regedit', 'sc', 'netsh',
  'security', 'codesign', 'csrutil', 'spctl',
]);

const NETWORK_PROGRAMS = new Set([
  'curl', 'wget', 'http', 'https', 'httpie', 'xh', 'aria2c', 'fetch',
  'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'bitsadmin',
  'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'sftp', 'tftp',
  'scp', 'rsync', 'ssh', 'ssh-copy-id', 'rclone', 'ngrok', 'cloudflared',
  'gh', 'glab', 'hub', 'aws', 'gcloud', 'gsutil', 'bq', 'az',
  'kubectl', 'helm', 'terraform', 'tofu', 'pulumi', 'ansible', 'ansible-playbook',
  'fly', 'flyctl', 'vercel', 'netlify', 'wrangler', 'heroku', 'railway',
  'doctl', 'firebase', 'supabase', 'stripe', 'docker', 'podman', 'nerdctl',
]);

const SYSTEM_PACKAGE_MANAGERS = new Set([
  'brew', 'port', 'apt', 'apt-get', 'aptitude', 'dpkg', 'yum', 'dnf', 'rpm',
  'pacman', 'yay', 'paru', 'apk', 'zypper', 'nix-env',
  'choco', 'winget', 'scoop', 'msiexec', 'snap', 'flatpak', 'mas',
  'softwareupdate', 'installer',
]);

const NODE_PKG_MUTATE = new Set(['install', 'i', 'add', 'uninstall', 'remove', 'rm', 'publish', 'link', 'unlink']);
const PYTHON_PKG_MUTATE = new Set(['install', 'uninstall', 'add', 'remove']);
const SUBSHELL_PROGRAMS = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'ksh', 'cmd', 'powershell', 'pwsh']);
const WRAPPER_PROGRAMS = new Set([
  'env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin', 'xargs',
  // Transparent launchers: the guarded program is the one they run.
  'stdbuf', 'setsid', 'ionice', 'taskset', 'flock', 'busybox', 'toybox',
]);
const SHELL_PREFIX_KEYWORDS = new Set(['do', 'then', 'else', 'elif', '!']);
const PROTECTED_DIR_SEGMENT_RE = /^(?:\.git|\.hg|\.stashbase(?:-.*)?)$/i;

function normalizeProgram(raw: string): string {
  const base = raw.split(/[\\/]/).at(-1) ?? '';
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|com|ps1)$/, '');
}

/** The inline-command flag of `env -S` / `flock -c`, in separate
 *  (`-S 'rm …'`), attached (`-S'rm …'`, `--command='rm …'`), and combined
 *  short-flag (`env -iS 'rm …'`, `flock lock -xc 'rm …'`) spellings.
 *  `attached` is the command carried in the same token, if any. */
function inlineLauncherFlag(program: string, arg: string): { attached?: string } | undefined {
  const stripEq = (value: string) => (value.startsWith('=') ? value.slice(1) : value);
  if (program === 'env') {
    if (arg === '--split-string') return {};
    if (arg.startsWith('--split-string=')) return { attached: arg.slice('--split-string='.length) };
    const match = /^-[i0v]*S([\s\S]*)$/.exec(arg);
    if (match) return match[1] ? { attached: stripEq(match[1]) } : {};
  }
  if (program === 'flock') {
    if (arg === '--command') return {};
    if (arg.startsWith('--command=')) return { attached: arg.slice('--command='.length) };
    const match = /^-[sxenouFv]*c([\s\S]*)$/.exec(arg);
    if (match) return match[1] ? { attached: stripEq(match[1]) } : {};
  }
  return undefined;
}

/** The inline command string of an `env -S` / `flock -c` invocation, when the
 *  flag sits in the launcher's own option position (for flock, before the
 *  lock file or right after it). A `-S`/`-c` belonging to the program the
 *  launcher runs (`env echo -S rm`, `flock lock echo -c rm`) is that
 *  program's argument, not an inline command. */
function inlineLauncherCommand(program: string, tokens: string[]): string | undefined {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    const flag = inlineLauncherFlag(program, tok);
    if (flag) return flag.attached ?? tokens[i + 1];
    if (program === 'env') {
      if (tok === '-u' || tok === '--unset' || tok === '-C' || tok === '--chdir') { i += 1; continue; }
      if (tok.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) continue;
      return undefined; // the program env runs; later flags are its own
    }
    // flock: options first, then the lock file, then `-c` or the command.
    if (tok === '-w' || tok === '--timeout' || tok === '-E' || tok === '--conflict-exit-code') { i += 1; continue; }
    if (tok.startsWith('-')) continue;
    const afterLock = tokens[i + 1];
    if (afterLock === undefined) return undefined;
    const lockFlag = inlineLauncherFlag(program, afterLock);
    return lockFlag ? (lockFlag.attached ?? tokens[i + 2]) : undefined;
  }
  return undefined;
}

/** `command -v/-V …` (also combined, e.g. `-pv`) only looks a program up. */
function isCommandLookup(tokens: string[]): boolean {
  for (let i = 1; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (/^-[pvV]+$/.test(tok) && /[vV]/.test(tok)) return true;
    if (!tok.startsWith('-') || tok === '--') return false;
  }
  return false;
}

/** Quote-aware split into top-level command segments (`;`, `&&`, `||`, `|`, `\n`).
 *  Never fails on `$VAR`, `$(...)`, `{...}`, `(...)`, or heredocs. */
function splitCommandSegments(command: string): string[][] {
  const segments: string[][] = [];
  let tokens: string[] = [];
  let word = '';
  let started = false;
  let quote = '';

  const flushWord = () => {
    if (started) tokens.push(word);
    word = '';
    started = false;
  };
  const flushSegment = () => {
    flushWord();
    if (tokens.length > 0) segments.push(tokens);
    tokens = [];
  };

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < command.length) {
        word += command[++i]!;
        continue;
      }
      if (ch === quote) quote = '';
      else word += ch;
      continue;
    }
    if (ch === '\\' && i + 1 < command.length) {
      word += command[++i]!;
      started = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      continue;
    }
    if (ch === '#' && !started) {
      while (i < command.length && command[i] !== '\n') i += 1;
      flushSegment();
      continue;
    }
    if (ch === ';' || ch === '\n' || ch === '\r' || ch === '|' || ch === '&') {
      if ((ch === '|' || ch === '&') && command[i + 1] === ch) i += 1;
      flushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      flushWord();
      continue;
    }
    word += ch;
    started = true;
  }
  flushSegment();
  return segments;
}

/** Unwrap leading `VAR=val` assignments, shell control keywords (`do`, `then`, …),
 *  and transparent wrappers (`env`, `timeout`, `xargs`, …). */
function unwrapSegment(rawTokens: string[]): string[] {
  let tokens = rawTokens;
  for (let depth = 0; depth < 6 && tokens.length > 0; depth += 1) {
    let idx = 0;
    while (idx < tokens.length && (
      /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx]!)
      || SHELL_PREFIX_KEYWORDS.has(tokens[idx]!.toLowerCase())
    )) idx += 1;
    tokens = tokens.slice(idx);
    if (tokens.length === 0) break;
    const program = normalizeProgram(tokens[0]!);
    if (!WRAPPER_PROGRAMS.has(program)) break;
    // `env -S '…'` / `flock lock -c '…'` keep their command in one string;
    // leave those tokens whole for invocationsFromTokens to classify.
    if ((program === 'env' || program === 'flock')
      && inlineLauncherCommand(program, tokens) !== undefined) break;
    let next = 1;
    if (program === 'env') {
      while (next < tokens.length) {
        const tok = tokens[next]!;
        if (tok === '-u' || tok === '--unset' || tok === '-C' || tok === '--chdir') { next += 2; continue; }
        if (tok.startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) { next += 1; continue; }
        break;
      }
    } else if (program === 'timeout') {
      while (next < tokens.length && tokens[next]!.startsWith('-')) {
        const flag = tokens[next]!;
        next += (flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') ? 2 : 1;
      }
      next += 1; // duration
    } else if (program === 'nice' || program === 'xargs') {
      // xargs options that take a separate value: without skipping it, the
      // value (a file, a count) is mistaken for the program and the real
      // one behind it is never classified (`xargs -a list rm`).
      const valueFlags = new Set([
        '-n', '-L', '-P', '-d', '-I', '-J', '-s', '-E', '-a',
        '--arg-file', '--delimiter', '--eof', '--max-args', '--max-chars',
        '--max-lines', '--max-procs', '--replace', '--process-slot-var', '--adjustment',
      ]);
      while (next < tokens.length && tokens[next]!.startsWith('-')) {
        const flag = tokens[next]!;
        next += valueFlags.has(flag) ? 2 : 1;
      }
    } else if (program === 'stdbuf' || program === 'ionice' || program === 'taskset' || program === 'flock') {
      // Per-program value flags: a shared set would eat flock's lock file
      // after its valueless `-n`/`-o` and skip the guarded program behind it.
      const valueFlags = new Set(
        program === 'stdbuf' ? ['-i', '-o', '-e', '--input', '--output', '--error']
          : program === 'ionice' ? ['-c', '-n', '-p', '--class', '--classdata', '--pid']
            : program === 'taskset' ? ['-c', '-p', '--cpu-list', '--pid']
              : ['-w', '-E', '--timeout', '--conflict-exit-code'],
      );
      let cpuListGiven = false;
      while (next < tokens.length && tokens[next]!.startsWith('-')) {
        const flag = tokens[next]!;
        if (flag === '-c' || flag === '--cpu-list' || flag.startsWith('--cpu-list=')) cpuListGiven = true;
        next += valueFlags.has(flag) ? 2 : 1;
      }
      // flock runs its command after the lock file; taskset after a CPU mask
      // when no -c list was given (`taskset 0x1 rm …`).
      if (program === 'flock' && next < tokens.length) next += 1;
      if (program === 'taskset' && !cpuListGiven && next + 1 < tokens.length
        && /^[0-9a-fx][0-9a-fx,.-]*$/i.test(tokens[next]!)) next += 1;
    } else if (program === 'command' && isCommandLookup(tokens)) {
      // `command -v rm` only looks the program up; it does not run it. Only
      // leading flags count: `command rm -v …` runs rm with its own `-v`.
      break;
    } else {
      while (next < tokens.length && tokens[next]!.startsWith('-')) next += 1;
    }
    if (next >= tokens.length) break;
    tokens = tokens.slice(next);
  }
  return tokens;
}

type Invocation = { program: string; args: string[]; opaqueSubshell?: boolean };

/** The inline command of a subshell invocation (`bash -ec '…'`, `cmd /c …`,
 *  `powershell -Command …`), scanning only the shell's own leading flags so
 *  a `-c` belonging to a script argument is not mistaken for one. */
function subshellCommandArg(program: string, args: string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (program === 'cmd') {
      if (/^\/c$/i.test(arg)) return args[i + 1];
      if (!arg.startsWith('/')) return undefined;
      continue;
    }
    if (program === 'powershell' || program === 'pwsh') {
      if (/^-c(?:ommand)?$/i.test(arg)) return args[i + 1];
      if (!arg.startsWith('-')) return undefined;
      continue;
    }
    // POSIX shells combine short flags: `-ec`, `-lc`, `-xc` all carry `-c`.
    if (/^-[a-z]*c[a-z]*$/.test(arg)) return args[i + 1];
    if (/^-[a-z]*o$/.test(arg)) { i += 1; continue; }
    if (arg === '--' || !arg.startsWith('-')) return undefined;
  }
  return undefined;
}

function invocationsFromTokens(tokens: string[], depth: number): Invocation[] {
  if (tokens.length === 0) return [];
  const program = normalizeProgram(tokens[0]!);
  const args = tokens.slice(1);
  if (depth < 2 && (program === 'env' || program === 'flock')) {
    // `env -S 'rm …'` and `flock lock -c 'rm …'` carry the command as one
    // string, so tokenize and recursively classify that string by the
    // program it actually runs instead of classifying the launcher.
    const inline = inlineLauncherCommand(program, tokens);
    if (inline) return collectInvocations(inline, depth + 1);
  }
  if (depth < 2 && SUBSHELL_PROGRAMS.has(program)) {
    if ((program === 'powershell' || program === 'pwsh') && args.some((arg) => /^-(?:e|ec|enc|encodedcommand)$/i.test(arg))) {
      return [{ program, args, opaqueSubshell: true }];
    }
    const inline = subshellCommandArg(program, args);
    if (inline) return collectInvocations(inline, depth + 1);
  }
  const result: Invocation[] = [{ program, args }];
  if (depth < 2 && program === 'find') {
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] !== '-exec' && args[i] !== '-execdir' && args[i] !== '-ok' && args[i] !== '-okdir') continue;
      const nested: string[] = [];
      let j = i + 1;
      for (; j < args.length && args[j] !== ';' && args[j] !== '+'; j += 1) {
        nested.push(args[j]!);
      }
      if (nested.length > 0) result.push(...invocationsFromTokens(unwrapSegment(nested), depth + 1));
      i = j;
    }
  }
  return result;
}

/** Expand top-level segments plus inline subshell `-c` / `/c` / `-Command`,
 *  `find -exec` clauses, and simple `$(...)` substitutions (bounded depth). */
function collectInvocations(command: string, depth = 0): Invocation[] {
  const result: Invocation[] = [];
  if (depth < 2) {
    for (const match of command.matchAll(/\$\(([^()]{1,500})\)/g)) {
      if (match[1]) result.push(...collectInvocations(match[1], depth + 1));
    }
  }
  for (const raw of splitCommandSegments(command)) {
    result.push(...invocationsFromTokens(unwrapSegment(raw), depth));
  }
  return result;
}

function hasProtectedDirMention(command: string): boolean {
  const candidates = command.split(/[\s"'`=;,|&<>()]+/);
  return candidates.some((token) =>
    token.length > 0 && token.replace(/\\/g, '/').split('/').some((seg) => PROTECTED_DIR_SEGMENT_RE.test(seg)),
  );
}

function hasSensitivePathMention(command: string): boolean {
  const candidates = command.split(/[\s"'`=;,|&<>()]+/);
  return candidates.some((token) => token.length > 0 && isSensitiveAgentReadPath(token));
}

const GIT_VALUE_OPTIONS = new Set([
  '-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--config-env',
]);

/** Git subcommand after its global options so `-C <path>` or `-c <k=v>`
 *  is not mistaken for the subcommand. */
function gitSubcommand(args: string[]): { sub: string | undefined; rest: string[] } {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (GIT_VALUE_OPTIONS.has(arg)) { i += 1; continue; }
    if (arg.startsWith('-')) continue;
    return { sub: arg.toLowerCase(), rest: args.slice(i + 1) };
  }
  return { sub: undefined, rest: [] };
}

function isGitForcePush(rest: string[]): boolean {
  return rest.some((arg) => arg === '-f' || arg === '--force' || arg.startsWith('--force-with-lease') || arg.startsWith('+'));
}

function isRecursiveOrForceDelete(program: string, args: string[]): boolean {
  if (HARD_DESTRUCTIVE_PROGRAMS.has(program)) return true;
  if (program === 'rm') {
    return args.some((arg) =>
      arg === '--recursive' || arg === '--force'
      || (/^-[A-Za-z]+$/.test(arg) && /[rRf]/.test(arg)),
    );
  }
  if (program === 'del' || program === 'erase' || program === 'rd' || program === 'rmdir') {
    return args.some((arg) => /^\/[sqf]/i.test(arg));
  }
  if (program === 'remove-item' || program === 'ri') {
    return args.some((arg) => /^-(?:r|rec|recurse|f|force)$/i.test(arg));
  }
  if (program === 'git') {
    const { sub, rest } = gitSubcommand(args);
    if (sub === 'clean') return true;
    if (sub === 'reset' && rest.includes('--hard')) return true;
    if (sub === 'push' && isGitForcePush(rest)) return true;
  }
  return false;
}

function classifyInvocationSync(inv: { program: string; args: string[]; opaqueSubshell?: boolean }): AutoShellGuardrailReason | null {
  const { program, args } = inv;
  if (inv.opaqueSubshell || PRIVILEGE_PROGRAMS.has(program)) return 'shell_privilege';
  if (DESTRUCTIVE_PROGRAMS.has(program)) return 'shell_destructive';
  if (program === 'gio') {
    const sub = args[0]?.toLowerCase();
    if (sub === 'trash' || sub === 'remove') return 'shell_destructive';
  }
  if (program === 'find' && args.includes('-delete')) return 'shell_destructive';
  if (program === 'tar' && args.some((arg) => arg === '--delete' || arg === '--remove-files')) return 'shell_destructive';
  if (program === 'zip' && args.some((arg) => arg === '--delete' || /^-[A-Za-z]*d/.test(arg))) return 'shell_destructive';
  if (program === 'git') {
    const { sub, rest } = gitSubcommand(args);
    if (sub === 'push') return isGitForcePush(rest) ? 'shell_destructive' : 'shell_network';
    if (sub === 'clean' || sub === 'rm') return 'shell_destructive';
    if (sub === 'reset' && rest.includes('--hard')) return 'shell_destructive';
    if (sub === 'branch' && rest.some((arg) => arg === '-D' || arg === '--force')) return 'shell_destructive';
    return null;
  }
  if (NETWORK_PROGRAMS.has(program)) return 'shell_network';
  if (SYSTEM_PACKAGE_MANAGERS.has(program)) return 'shell_package';
  if (program === 'npm' || program === 'pnpm' || program === 'yarn' || program === 'bun') {
    const sub = args.find((arg) => arg && !arg.startsWith('-'))?.toLowerCase();
    if (sub && NODE_PKG_MUTATE.has(sub)) return 'shell_package';
    return null;
  }
  if (program === 'pip' || program === 'pip3' || program === 'uv') {
    const sub = args.find((arg) => arg && !arg.startsWith('-'))?.toLowerCase();
    if (sub && PYTHON_PKG_MUTATE.has(sub)) return 'shell_package';
    return null;
  }
  if (program === 'cargo' || program === 'go') {
    const sub = args.find((arg) => arg && !arg.startsWith('-'))?.toLowerCase();
    if (sub === 'install' || sub === 'publish') return 'shell_package';
    return null;
  }
  return null;
}

async function isMoveOperandOutsideProjectOrTemp(
  operand: string,
  projectFolder: string,
  baseCwd: string,
  windows: boolean,
): Promise<boolean> {
  if (!operand || operand.startsWith('-')) return false;
  if (operand === '~' || operand.startsWith('~/') || operand.startsWith('~\\') || operand.split(/[\\/]/).includes('..')) {
    return true;
  }
  const isAbs = windows
    ? (/^[A-Za-z]:[\\/]/.test(operand) || operand.startsWith('\\\\') || operand.startsWith('//'))
    : operand.startsWith('/');
  if (!isAbs) return false;
  const resolved = filesystemPath.absolute(operand, baseCwd);
  if (await filesystemPath.containsAsync(projectFolder, resolved)) return false;
  const projectReal = await realLandingPathAsync(projectFolder);
  const landing = await realLandingPathAsync(resolved);
  if (projectReal && landing && await filesystemPath.containsAsync(projectReal, landing)) return false;
  const tempRoots = windows ? [os.tmpdir()] : ['/tmp', os.tmpdir()];
  for (const tempRoot of tempRoots) {
    const tempReal = await realLandingPathAsync(tempRoot);
    if (await filesystemPath.containsAsync(tempRoot, resolved)) return false;
    if (tempReal && landing && await filesystemPath.containsAsync(tempReal, landing)) return false;
  }
  return true;
}

/** Extract `{ command, cwd? }` from a normal Bash tool payload. Rejects extra
 *  unknown fields (such as outside-path `directories`) and sandbox-bypass /
 *  background flags so those always route to explicit approval. */
export function autoShellCommandInput(
  input: Record<string, unknown>,
): { command: string; cwd?: string } | undefined {
  if (typeof input.command !== 'string' || !input.command.trim()) return undefined;
  if (input.dangerouslyDisableSandbox === true || input.run_in_background === true) return undefined;
  const keys = Object.keys(input);
  const allowedKeys = new Set([
    'command', 'cwd', 'workdir', 'description', 'timeout',
    'dangerouslyDisableSandbox', 'run_in_background',
  ]);
  if (!keys.every((key) => allowedKeys.has(key))) return undefined;
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd
    : typeof input.workdir === 'string' && input.workdir.trim() ? input.workdir
    : undefined;
  return { command: input.command, ...(cwd ? { cwd } : {}) };
}

/** Lightweight Auto-mode guardrail classification. Returns `{ allowed: true }`
 *  for routine shell commands or `{ allowed: false, reason }` naming the red line. */
export async function classifyAutoProjectCommand(
  command: string,
  projectFolder: string | null,
  commandCwd?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<AutoShellDecision> {
  const trimmed = command.trim();
  if (!trimmed || !projectFolder) return { allowed: false, reason: 'outside_project' };

  if (commandCwd) {
    if (isSensitiveAgentReadPath(commandCwd)) return { allowed: false, reason: 'shell_sensitive' };
    if (await isProtectedProjectWriteTarget(commandCwd, projectFolder, projectFolder)) {
      return { allowed: false, reason: 'shell_protected_dir' };
    }
    const inProject = await isOrdinaryProjectRead(commandCwd, projectFolder);
    const inTemp = !inProject && await isOrdinaryTempRead(commandCwd, projectFolder);
    if (!inProject && !inTemp) return { allowed: false, reason: 'outside_project' };
  }

  if (hasProtectedDirMention(trimmed)) return { allowed: false, reason: 'shell_protected_dir' };
  if (hasSensitivePathMention(trimmed)) return { allowed: false, reason: 'shell_sensitive' };

  const invocations = collectInvocations(trimmed);
  const windows = platform === 'win32';
  const baseCwd = commandCwd ? filesystemPath.absolute(commandCwd, projectFolder) : projectFolder;

  for (const inv of invocations) {
    const reason = classifyInvocationSync(inv);
    if (reason) return { allowed: false, reason };
    if (MOVE_PROGRAMS.has(inv.program)) {
      for (const arg of inv.args) {
        if (await isMoveOperandOutsideProjectOrTemp(arg, projectFolder, baseCwd, windows)) {
          return { allowed: false, reason: 'shell_destructive' };
        }
      }
    }
  }

  return { allowed: true };
}

/** Boolean helper retained for callers/tests that only need allow vs ask. */
export async function isAutoAllowedProjectCommand(
  command: string,
  projectFolder: string | null,
  commandCwd?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return (await classifyAutoProjectCommand(command, projectFolder, commandCwd, platform)).allowed;
}

/** Coarse per-chat approval buckets for shell commands that prompted in Auto mode.
 *  Returns `null` (allow-once only) for high-impact hazards (`.git`/`.stashbase`,
 *  credentials, privilege escalation, recursive/force deletion, hard git resets). */
export function classifyShellSessionBuckets(command: string): ShellSessionBucket[] | null {
  const trimmed = command.trim();
  if (!trimmed) return null;
  if (hasProtectedDirMention(trimmed) || hasSensitivePathMention(trimmed)) return null;

  const invocations = collectInvocations(trimmed);
  if (invocations.length === 0) return null;

  const buckets = new Set<ShellSessionBucket>();
  for (const inv of invocations) {
    if (inv.opaqueSubshell || PRIVILEGE_PROGRAMS.has(inv.program)) return null;
    if (isRecursiveOrForceDelete(inv.program, inv.args)) return null;
    const reason = classifyInvocationSync(inv);
    if (reason === 'shell_destructive') buckets.add('destructive');
    else if (reason === 'shell_network') buckets.add('network');
    else if (reason === 'shell_package') buckets.add('package');
    else if (MOVE_PROGRAMS.has(inv.program)) buckets.add('destructive');
  }

  return buckets.size > 0 ? [...buckets] : ['other'];
}
