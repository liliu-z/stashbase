/**
 * Shared shell command classification for Auto mode across runtimes.
 *
 * Auto mode uses a light-guardrail policy so routine in-project commands
 * (including pipelines, globs, format-reading CLIs, and local Python/Node
 * inspection scripts) run without interrupting the writer, while still
 * prompting whenever a command touches any of four red lines:
 *   1. Deletion, move/rename, truncation, or destructive VCS operations.
 *   2. Paths outside the bound project or sensitive credential paths.
 *   3. Network transfer, remote writes, package installs, or privilege escalation.
 *   4. Protected workspace directories (`.git`, `.hg`, `.stashbase`).
 */
import path from 'node:path';
import {
  isOrdinaryProjectRead,
  isProtectedProjectWriteTarget,
  isSensitiveAgentReadPath,
} from './agent-file-permissions.ts';
import { filesystemPath, realLandingPathAsync } from './filesystem-path.ts';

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

// --- Light-guardrail Auto policy -------------------------------------------

const MAX_AUTO_COMMAND_LENGTH = 16_000;

/** Red line 1: file deletion, move/rename, truncation, and raw disk writers. */
const DESTRUCTIVE_PROGRAMS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'srm', 'trash', 'trash-put', 'wipe',
  'truncate', 'dd', 'mkfs', 'fdisk', 'diskutil', 'format',
  'mv', 'move', 'move-item', 'mi', 'rename-item', 'rni', 'ren', 'rename',
  'del', 'erase', 'rd', 'remove-item', 'ri', 'clear-content', 'clc',
]);

/** Red line 3: network transfer, remote access, cloud/infra CLIs, package managers,
 *  privilege escalation, system control, and subshell/GUI launchers. */
const NETWORK_AND_REMOTE_PROGRAMS = new Set([
  'curl', 'wget', 'http', 'https', 'httpie', 'xh', 'aria2c', 'fetch',
  'lwp-request', 'lynx', 'w3m', 'links',
  'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm',
  'start-bitstransfer', 'bitsadmin', 'certutil',
  'nc', 'ncat', 'netcat', 'socat', 'telnet', 'ftp', 'sftp', 'tftp',
  'scp', 'rsync', 'ssh', 'ssh-keygen', 'ssh-add', 'ssh-agent', 'ssh-copy-id',
  'rsh', 'rlogin', 'mosh', 'slogin', 'rclone', 'tailscale', 'ngrok', 'cloudflared',
  'gh', 'glab', 'hub', 'aws', 'gcloud', 'gsutil', 'bq', 'az',
  'kubectl', 'helm', 'terraform', 'tofu', 'pulumi', 'ansible', 'ansible-playbook',
  'fly', 'flyctl', 'vercel', 'netlify', 'wrangler', 'heroku', 'railway',
  'doctl', 'firebase', 'supabase', 'stripe',
  'docker', 'podman', 'nerdctl', 'colima', 'lima', 'vagrant',
  'mail', 'mailx', 'sendmail', 'mutt', 'msmtp',
  'dig', 'nslookup', 'host', 'ping', 'traceroute', 'whois',
]);

const SYSTEM_PACKAGE_MANAGERS = new Set([
  'brew', 'port', 'apt', 'apt-get', 'aptitude', 'dpkg', 'yum', 'dnf', 'rpm',
  'pacman', 'yay', 'paru', 'apk', 'zypper', 'nix', 'nix-env', 'nix-shell',
  'choco', 'winget', 'scoop', 'msiexec', 'snap', 'flatpak', 'mas',
  'softwareupdate', 'pkg', 'pkgutil', 'installer',
  'npx', 'pnpx', 'bunx', 'pipx', 'conda', 'mamba', 'composer', 'luarocks', 'cpan', 'cpanm',
]);

const PRIVILEGE_AND_SYSTEM_PROGRAMS = new Set([
  'sudo', 'su', 'doas', 'pkexec', 'runas', 'gsudo',
  'chmod', 'chown', 'chgrp', 'chattr', 'chflags', 'setfacl', 'icacls', 'takeown', 'attrib', 'umask',
  'security', 'kill', 'killall', 'pkill', 'xkill',
  'shutdown', 'reboot', 'halt', 'poweroff',
  'launchctl', 'systemctl', 'service', 'crontab', 'at', 'schtasks',
  'mount', 'umount', 'hdiutil', 'reg', 'regedit', 'sc', 'net', 'netsh',
  'defaults', 'scutil', 'networksetup', 'pmset', 'csrutil', 'spctl', 'codesign',
  'open', 'xdg-open', 'start', 'osascript',
  'eval', 'exec', 'source', '.',
  'sh', 'bash', 'zsh', 'fish', 'dash', 'csh', 'tcsh', 'ksh',
  'cmd', 'powershell', 'pwsh', 'wscript', 'cscript', 'mshta',
]);

const BLOCKED_ENV_VARS = new Set([
  'LD_PRELOAD', 'LD_LIBRARY_PATH', 'DYLD_INSERT_LIBRARIES', 'DYLD_LIBRARY_PATH',
  'PATH', 'IFS', 'BASH_ENV', 'ENV', 'NODE_OPTIONS', 'PYTHONSTARTUP', 'PYTHONPATH',
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_SSH_COMMAND', 'GIT_ASKPASS', 'SSH_ASKPASS',
]);

const SAFE_GIT_AUTO_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame',
  'shortlog', 'describe', 'rev-list', 'cat-file', 'ls-tree', 'check-ignore',
  'add', 'commit', 'branch', 'tag', 'stash', 'config',
]);

const NODE_PKG_ALLOWED_SUBCOMMANDS = new Set([
  'test', 't', 'run', 'start', 'build', 'check', 'lint', 'typecheck',
  'list', 'ls', 'why', 'outdated',
]);

const PIP_ALLOWED_SUBCOMMANDS = new Set(['list', 'show', 'freeze', 'check']);
const CARGO_ALLOWED_SUBCOMMANDS = new Set(['test', 'check', 'build', 'clippy', 'fmt', 'doc', 'bench', 'metadata', 'tree']);
const GO_ALLOWED_SUBCOMMANDS = new Set(['test', 'vet', 'build', 'fmt', 'doc', 'list', 'env', 'version']);

const WRAPPER_PROGRAMS = new Set(['env', 'nohup', 'time', 'nice', 'timeout', 'command', 'builtin', 'xargs']);
const SCRIPT_INTERPRETERS = /^(?:python(?:\d+(?:\.\d+)*)?|py|node|nodejs|deno|bun|ruby|perl|php)$/;
const STANDARD_BIN_PREFIXES = ['/bin/', '/usr/bin/', '/usr/local/bin/', '/opt/homebrew/bin/', '/opt/local/bin/'];
const SAFE_VIRTUAL_DEVICES = new Set(['/dev/null', '/dev/stdout', '/dev/stderr', '/dev/stdin', 'nul']);
const PROTECTED_SEGMENT_RE = /^(?:\.git|\.hg|\.stashbase(?:-.*)?)$/i;

const INLINE_SCRIPT_REDLINE_PATTERNS: readonly RegExp[] = [
  // Deletion / truncation
  /\b(?:os|posix)\.(?:remove|unlink|rmdir|removedirs)\b/,
  /\bshutil\.rmtree\b/,
  /\.(?:unlink|rmdir)\s*\(/,
  /\bsend2trash\b/,
  /\b(?:fs|fsPromises|promises)\.(?:rm|rmSync|unlink|unlinkSync|rmdir|rmdirSync|truncate|truncateSync)\b/,
  /\b(?:rmSync|unlinkSync|rmdirSync|truncateSync)\s*\(/,
  /\bFile\.(?:delete|unlink)\b/,
  /\bFileUtils\.rm\b/,
  /\brmtree\b/,
  // Spawning subprocesses from inline scripts
  /\bsubprocess\b/,
  /\bos\.(?:system|popen|exec\w*|spawn\w*)\b/,
  /\bchild_process\b/,
  /\b(?:execSync|spawnSync|execFileSync)\b/,
  /\b(?:Deno\.Command|Bun\.spawn)\b/,
  // Network / exfiltration
  /\b(?:urllib|requests|httpx|aiohttp|http\.client|socket|ftplib|smtplib|paramiko|XMLHttpRequest|WebSocket)\b/,
  /\bfetch\s*\(/,
  /\bhttps?:\/\//i,
  /\bnode:https?\b/,
  /\brequire\s*\(\s*['"]https?['"]\s*\)/,
  // Home directory / env credential reads / parent traversal
  /\bos\.path\.expanduser\b/,
  /\bPath\.home\b/,
  /\bos\.homedir\b/,
  /\b(?:os\.environ|os\.getenv|process\.env)\b/,
  /(?:^|['"`/\\])\.(?:env(?:\.[a-z0-9_-]+)?|ssh|aws|gnupg|kube|docker|netrc|npmrc|pypirc|git-credentials)\b/i,
  /\bid_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?\b/i,
  /(?:^|['"`/\\])\.(?:git|hg|stashbase)(?:['"`/\\]|$)/i,
  /(?:\.\.[/\\]|[/\\]\.\.)/,
];

const EXTERNAL_ROOT_PREFIX_RE = /^\/(?:etc|usr|var|tmp|Users|home|root|Library|System|Applications|Volumes|private|proc|sys|opt|bin|sbin)(?:\/|$)/;

interface ParsedToken {
  value: string;
  quoted: boolean;
}

interface ParsedRedirect {
  op: '>' | '>>' | '<' | '<>';
  target: string;
  isFdDup: boolean;
}

interface ParsedSegment {
  separatorBefore: '' | ';' | '&&' | '||' | '|' | '\n';
  envAssignments: Array<{ name: string; value: string }>;
  tokens: ParsedToken[];
  redirects: ParsedRedirect[];
  heredocBodies: string[];
}

function normalizeProgramName(raw: string, windows: boolean): string {
  const last = raw.split(/[\\/]/).at(-1) ?? '';
  const lower = last.toLowerCase();
  if (windows) return lower.replace(/\.(?:exe|cmd|bat|com|ps1)$/, '');
  return lower;
}

function hasProtectedPathSegment(raw: string): boolean {
  return raw.replace(/\\/g, '/').split('/').some((seg) => seg.length > 0 && PROTECTED_SEGMENT_RE.test(seg));
}

function isUnsafeWindowsOperand(operand: string): boolean {
  if (operand.startsWith('\\\\') || operand.startsWith('//')) return true;
  // PowerShell provider paths (env:, HKLM:, Cert:, etc.), drive-relative (C:foo), or NTFS ADS (file:stream).
  if (operand.includes(':') && (!/^[A-Za-z]:[\\/]/.test(operand) || operand.slice(2).includes(':'))) return true;
  if (operand.includes('\\')) {
    const unescaped = operand.replace(/\\(.)/g, '$1');
    if (unescaped.split(/[\\/]/).includes('..') || isSensitiveAgentReadPath(unescaped) || hasProtectedPathSegment(unescaped)) {
      return true;
    }
  }
  return false;
}

function isSafeVirtualDevice(target: string, windows: boolean): boolean {
  const normalized = windows ? target.toLowerCase() : target;
  return SAFE_VIRTUAL_DEVICES.has(normalized);
}

/** Extract single-quoted heredocs (`<< 'EOF'` / `<<-'EOF'`) before segment lexing
 *  so multi-line inline scripts (e.g. `python3 - << 'EOF'`) are parsed safely.
 *  Returns null if an unquoted/double-quoted heredoc or unterminated heredoc is seen. */
function extractSingleQuotedHeredocs(command: string): { stripped: string; bodies: Map<string, string> } | null {
  if (!command.includes('<<')) return { stripped: command, bodies: new Map() };
  const lines = command.split(/\r?\n/);
  const outLines: string[] = [];
  const bodies = new Map<string, string>();
  let placeholderId = 0;

  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i]!;
    const pending: Array<{ delimiter: string; stripTabs: boolean; key: string }> = [];
    // Scan line outside single/double quotes for `<<` (not `<<<`).
    let quote = '';
    let rebuilt = '';
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j]!;
      if (quote) {
        if (ch === '\\' && quote === '"' && j + 1 < line.length) {
          rebuilt += ch + line[++j]!;
          continue;
        }
        if (ch === quote) quote = '';
        rebuilt += ch;
        continue;
      }
      if (ch === '\\' && j + 1 < line.length) {
        rebuilt += ch + line[++j]!;
        continue;
      }
      if (ch === "'" || ch === '"') {
        quote = ch;
        rebuilt += ch;
        continue;
      }
      if (ch === '<' && line[j + 1] === '<') {
        // Here-string `<<<` is handled by normal lexer (or rejected if unquoted expansion).
        if (line[j + 2] === '<') return null;
        const rest = line.slice(j + 2);
        const match = /^(-?)\s*'([A-Za-z_][A-Za-z0-9_-]*)'/.exec(rest);
        // Reject unquoted or double-quoted heredocs because the shell expands variables inside them.
        if (!match) return null;
        const key = `__SB_HEREDOC_${++placeholderId}__`;
        pending.push({ delimiter: match[2]!, stripTabs: match[1] === '-', key });
        rebuilt += ` ${key}`;
        j += 2 + match[0].length - 1;
        continue;
      }
      rebuilt += ch;
    }
    outLines.push(rebuilt);
    for (const item of pending) {
      const bodyLines: string[] = [];
      let closed = false;
      while (i + 1 < lines.length) {
        i += 1;
        const candidate = item.stripTabs ? lines[i]!.replace(/^\t+/, '') : lines[i]!;
        if (candidate === item.delimiter) {
          closed = true;
          break;
        }
        bodyLines.push(lines[i]!);
      }
      if (!closed) return null;
      bodies.set(item.key, bodyLines.join('\n'));
    }
  }
  return { stripped: outLines.join('\n'), bodies };
}

/** Lex a shell command into pipeline/chain segments while rejecting command
 *  substitutions, unquoted/double-quoted variable expansions, process
 *  substitutions, background `&`, and unterminated quotes. */
function parseShellCommand(command: string, windows: boolean): ParsedSegment[] | null {
  const trimmed = command.trim();
  if (!trimmed || trimmed.length > MAX_AUTO_COMMAND_LENGTH) return null;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(trimmed)) return null;

  const heredocResult = windows ? { stripped: trimmed, bodies: new Map<string, string>() } : extractSingleQuotedHeredocs(trimmed);
  if (!heredocResult) return null;
  const source = heredocResult.stripped;
  const heredocBodies = heredocResult.bodies;

  const segments: ParsedSegment[] = [];
  let current: ParsedSegment = { separatorBefore: '', envAssignments: [], tokens: [], redirects: [], heredocBodies: [] };
  let word = '';
  let started = false;
  let wasQuoted = false;
  let quote = '';
  let pendingRedirect: { op: '>' | '>>' | '<' | '<>'; isFdDup: boolean } | null = null;
  let expectingSegmentAfterOp = false;

  const flushWord = (): boolean => {
    if (!started) return true;
    const value = word;
    const quoted = wasQuoted;
    word = '';
    started = false;
    wasQuoted = false;

    if (heredocBodies.has(value)) {
      current.heredocBodies.push(heredocBodies.get(value)!);
      return true;
    }
    if (pendingRedirect) {
      current.redirects.push({ ...pendingRedirect, target: value });
      pendingRedirect = null;
      return true;
    }
    if (!quoted && current.tokens.length === 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(value)) {
      const eq = value.indexOf('=');
      current.envAssignments.push({ name: value.slice(0, eq), value: value.slice(eq + 1) });
      return true;
    }
    current.tokens.push({ value, quoted });
    return true;
  };

  const endSegment = (nextSep: ParsedSegment['separatorBefore'], requireNext: boolean): boolean => {
    if (!flushWord()) return false;
    if (pendingRedirect) return false;
    if (current.tokens.length > 0 || current.redirects.length > 0 || current.envAssignments.length > 0) {
      segments.push(current);
      current = { separatorBefore: nextSep, envAssignments: [], tokens: [], redirects: [], heredocBodies: [] };
      expectingSegmentAfterOp = requireNext;
    } else if (requireNext) {
      return false;
    }
    return true;
  };

  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote) {
      if (quote === "'" ) {
        if (ch === "'") quote = '';
        else word += ch;
        continue;
      }
      // Double-quoted context
      if (ch === '`') return null;
      if (ch === '$' && (source[i + 1] === '(' || source[i + 1] === '{' || /[A-Za-z0-9_@#?*!-]/.test(source[i + 1] ?? ''))) {
        return null;
      }
      if (!windows && ch === '\\' && i + 1 < source.length) {
        const next = source[i + 1]!;
        if (next === '"' || next === '\\' || next === '$' || next === '`' || next === '\n') {
          i += 1;
          if (next !== '\n') word += next;
          continue;
        }
      }
      if (ch === '"') {
        quote = '';
        continue;
      }
      word += ch;
      continue;
    }

    // Unquoted context
    if (ch === '`' || ch === '(' || ch === ')' || ch === '{' || ch === '}') return null;
    if (ch === '$' && (source[i + 1] === '(' || source[i + 1] === '{' || source[i + 1] === "'" || /[A-Za-z0-9_@#?*!-]/.test(source[i + 1] ?? ''))) {
      return null;
    }
    if (ch === '#' && !started) {
      // Shell comment to end of line.
      while (i < source.length && source[i] !== '\n') i += 1;
      if (i < source.length && !endSegment('\n', false)) return null;
      continue;
    }
    if (!windows && ch === '\\' && i + 1 < source.length) {
      const next = source[++i]!;
      if (next !== '\n') {
        word += next;
        started = true;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
      wasQuoted = true;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (!endSegment('\n', false)) return null;
      continue;
    }
    if (/\s/.test(ch)) {
      if (!flushWord()) return null;
      continue;
    }
    if (ch === ';') {
      if (!endSegment(';', false)) return null;
      continue;
    }
    if (ch === '|') {
      const next = source[i + 1];
      if (next === '|') {
        i += 1;
        if (!endSegment('||', true)) return null;
      } else {
        if (next === '&') i += 1;
        if (!endSegment('|', true)) return null;
      }
      continue;
    }
    if (ch === '&') {
      const next = source[i + 1];
      if (next === '&') {
        i += 1;
        if (!endSegment('&&', true)) return null;
        continue;
      }
      if (next === '>') {
        if (!flushWord()) return null;
        if (pendingRedirect) return null;
        i += 1;
        const append = source[i + 1] === '>';
        if (append) i += 1;
        pendingRedirect = { op: append ? '>>' : '>', isFdDup: false };
        continue;
      }
      // Reject background execution `&`.
      return null;
    }
    if (ch === '>' || ch === '<') {
      // Reject process substitution `<(` / `>(`.
      if (source[i + 1] === '(') return null;
      // Optional leading file descriptor digit like `2>` or `1>&2`.
      if (started && /^\d+$/.test(word) && !wasQuoted) {
        word = '';
        started = false;
      } else if (!flushWord()) {
        return null;
      }
      if (pendingRedirect) return null;
      const next = source[i + 1];
      if (ch === '>' && next === '>') {
        i += 1;
        pendingRedirect = { op: '>>', isFdDup: false };
      } else if (ch === '>' && next === '|') {
        i += 1;
        pendingRedirect = { op: '>', isFdDup: false };
      } else if (ch === '>' && next === '&') {
        i += 1;
        pendingRedirect = { op: '>', isFdDup: true };
      } else if (ch === '<' && next === '>') {
        i += 1;
        pendingRedirect = { op: '<>', isFdDup: false };
      } else if (ch === '<' && next === '&') {
        i += 1;
        pendingRedirect = { op: '<', isFdDup: true };
      } else if (ch === '<' && next === '<') {
        return null;
      } else {
        pendingRedirect = { op: ch, isFdDup: false };
      }
      continue;
    }
    word += ch;
    started = true;
  }

  if (quote) return null;
  if (!endSegment('', false)) return null;
  if (expectingSegmentAfterOp) return null;
  return segments.length > 0 ? segments : null;
}

function looksLikeAbsolutePath(value: string, windows: boolean): boolean {
  if (windows) return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\') || value.startsWith('//');
  return value.startsWith('/');
}

/** Check whether an inline script body (python -c / node -e / heredoc) trips any
 *  obvious deletion, subprocess, network, sensitive-file, or external-path red line. */
async function isInlineScriptSafe(code: string, projectFolder: string, projectReal: string | null, windows: boolean): Promise<boolean> {
  if (INLINE_SCRIPT_REDLINE_PATTERNS.some((pattern) => pattern.test(code))) return false;

  // Check quoted string literals that look like external absolute paths (allowing paths inside projectFolder).
  const quotedLiteralRe = /'([^'\r\n]{1,500})'|"([^"\r\n]{1,500})"|`([^`\r\n]{1,500})`/g;
  for (const match of code.matchAll(quotedLiteralRe)) {
    const candidate = match[1] ?? match[2] ?? match[3] ?? '';
    if (!candidate) continue;
    if (candidate.startsWith('~/') || candidate.startsWith('~\\') || candidate.startsWith('\\\\')) return false;
    if (isSafeVirtualDevice(candidate, windows)) continue;
    if (isSensitiveAgentReadPath(candidate) || hasProtectedPathSegment(candidate)) return false;
    if (/^[A-Za-z]:[\\/]/.test(candidate) || EXTERNAL_ROOT_PREFIX_RE.test(candidate)) {
      if (!await filesystemPath.containsAsync(projectFolder, candidate)) {
        if (!projectReal || !await filesystemPath.containsAsync(projectReal, candidate)) {
          return false;
        }
      }
      if (await isProtectedProjectWriteTarget(candidate, projectFolder, projectFolder)) return false;
    }
  }
  return true;
}

/** Validate a single path-like argument or redirection target against red lines 2 and 4
 *  (no external escape, no sensitive credentials, no `.git`/`.hg`/`.stashbase`). */
async function isSafeProjectOperand(
  operand: string,
  projectFolder: string,
  virtualCwd: string,
  windows: boolean,
): Promise<boolean> {
  if (!operand) return true;
  if (isSafeVirtualDevice(operand, windows)) return true;
  if (operand === '~' || operand.startsWith('~/') || operand.startsWith('~\\') || /^~[A-Za-z0-9._-]+(?:[\\/]|$)/.test(operand)) {
    return false;
  }
  if (operand.split(/[\\/]/).includes('..')) return false;
  if (isSensitiveAgentReadPath(operand) || hasProtectedPathSegment(operand)) return false;
  if (windows && isUnsafeWindowsOperand(operand)) return false;

  // Skip realpath probing for obviously non-path strings (e.g. URLs, regexes, pure punctuation)
  // that don't start with `/` or drive letters, while still checking any path-like value.
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(operand)) {
    // Allow URLs only when not file:// (network CLIs themselves are blocked separately).
    return !/^file:\/\//i.test(operand);
  }
  if (looksLikeAbsolutePath(operand, windows)) {
    if (!await isOrdinaryProjectRead(operand, projectFolder, virtualCwd)) return false;
    if (await isProtectedProjectWriteTarget(operand, projectFolder, virtualCwd)) return false;
    return true;
  }
  // Check relative paths (and globs' directory prefix) against symlink escapes and protected dirs.
  const probe = /[*?\[\]]/.test(operand)
    ? (operand.includes('/') || operand.includes('\\') ? path.dirname(operand) : '.')
    : operand;
  if (!await isOrdinaryProjectRead(probe, projectFolder, virtualCwd)) return false;
  if (await isProtectedProjectWriteTarget(probe, projectFolder, virtualCwd)) return false;
  return true;
}

/** Validate a `--flag=value` or attached short-option path like `-f/etc/passwd` or `-Path:env:`. */
async function isSafeFlagArgument(
  arg: string,
  projectFolder: string,
  virtualCwd: string,
  windows: boolean,
): Promise<boolean> {
  const eq = arg.indexOf('=');
  if (eq > 0) {
    const value = arg.slice(eq + 1);
    return isSafeProjectOperand(value, projectFolder, virtualCwd, windows);
  }
  if (windows && arg.includes(':')) {
    const colon = arg.indexOf(':');
    const value = arg.slice(colon + 1);
    if (value && !await isSafeProjectOperand(value, projectFolder, virtualCwd, windows)) return false;
  }
  // Attached POSIX short flag with a path value, e.g. `-f/etc/passwd` or `-i~/.ssh/id_rsa`.
  if (!windows && /^-[A-Za-z](?:[\/~]|\.\.)/.test(arg)) {
    return isSafeProjectOperand(arg.slice(2), projectFolder, virtualCwd, windows);
  }
  if (isSensitiveAgentReadPath(arg) || hasProtectedPathSegment(arg)) return false;
  return true;
}

function isTruncationCommand(program: string, args: string[], redirects: ParsedRedirect[], windows: boolean): boolean {
  if (program === 'cp' && args.some((arg) => isSafeVirtualDevice(arg, windows))) return true;
  const overwriteTargets = redirects.filter((r) => r.op === '>' && !r.isFdDup && !isSafeVirtualDevice(r.target, windows));
  if (overwriteTargets.length === 0) return false;
  if (!program || program === ':' || program === 'true' || program === 'false') return true;
  if (program === 'cat' && args.some((arg) => isSafeVirtualDevice(arg, windows))) return true;
  if (program === 'echo') {
    const nonFlags = args.filter((arg) => arg !== '-n' && arg !== '-e' && arg !== '-E');
    if (nonFlags.length === 0 || nonFlags.every((arg) => arg === '')) return true;
  }
  if (program === 'printf') {
    if (args.length === 0 || (args.length === 1 && args[0] === '')) return true;
  }
  return false;
}

function isSafeAutoGitCommand(args: string[]): boolean {
  let index = 0;
  while (index < args.length && args[index]!.startsWith('-')) {
    const flag = args[index]!;
    if (flag === '--no-pager' || flag === '--paginate' || flag === '--bare') {
      index += 1;
      continue;
    }
    // Reject `-c`, `-C`, `--git-dir`, `--work-tree`, `--exec-path`, `--config-env`, etc.
    return false;
  }
  const sub = args[index]?.toLowerCase();
  if (!sub || !SAFE_GIT_AUTO_SUBCOMMANDS.has(sub)) return false;
  const rest = args.slice(index + 1);
  if ((sub === 'diff' || sub === 'show' || sub === 'log') && rest.some((arg) => UNSAFE_GIT_DIFF_FLAG.test(arg))) {
    return false;
  }
  if (sub === 'branch') {
    return !rest.some((arg) => /^-(?:[a-z]*[dDmMcC]|-(?:delete|move|copy|force|set-upstream|unset-upstream))/.test(arg));
  }
  if (sub === 'tag') {
    return !rest.some((arg) => arg === '-d' || arg === '--delete' || arg === '-f' || arg === '--force');
  }
  if (sub === 'stash') {
    const action = rest[0]?.toLowerCase();
    return action === 'list' || action === 'show';
  }
  if (sub === 'config') {
    return rest.some((arg) => arg === '--get' || arg === '--get-all' || arg === '--list' || arg === '-l');
  }
  return true;
}

function isSafeSubcommandCli(program: string, args: string[]): boolean {
  const firstSub = args.find((arg) => arg && !arg.startsWith('-'))?.toLowerCase();
  if (program === 'git') return isSafeAutoGitCommand(args);
  if (program === 'npm' || program === 'pnpm' || program === 'yarn' || program === 'bun') {
    if (!firstSub) return args.every((arg) => arg === '-v' || arg === '--version' || arg === '-h' || arg === '--help');
    return NODE_PKG_ALLOWED_SUBCOMMANDS.has(firstSub);
  }
  if (program === 'pip' || program === 'pip3') {
    if (!firstSub) return args.every((arg) => arg === '-V' || arg === '--version');
    return PIP_ALLOWED_SUBCOMMANDS.has(firstSub);
  }
  if (program === 'uv') {
    return !firstSub && args.every((arg) => arg === '-V' || arg === '--version');
  }
  if (program === 'cargo') return !!firstSub && CARGO_ALLOWED_SUBCOMMANDS.has(firstSub);
  if (program === 'go') return !!firstSub && GO_ALLOWED_SUBCOMMANDS.has(firstSub);
  if (program === 'gem' || program === 'poetry' || program === 'dotnet' || program === 'swift') {
    return firstSub === 'list' || firstSub === 'test' || firstSub === 'build' || firstSub === 'check';
  }
  return true;
}

/** Unwrap transparent command wrappers (`env`, `nohup`, `time`, `nice`, `timeout`,
 *  `command`, `builtin`, `xargs`) so `env rm foo` or `xargs rm` cannot bypass red lines. */
function unwrapWrapperTokens(tokens: ParsedToken[], windows: boolean): { tokens: ParsedToken[]; envAssignments: Array<{ name: string; value: string }> } | null {
  let current = tokens;
  const envAssignments: Array<{ name: string; value: string }> = [];
  for (let depth = 0; depth < 6 && current.length > 0; depth += 1) {
    const program = normalizeProgramName(current[0]!.value, windows);
    if (!WRAPPER_PROGRAMS.has(program)) return { tokens: current, envAssignments };
    let idx = 1;
    if (program === 'env') {
      while (idx < current.length) {
        const val = current[idx]!.value;
        if (val === '-i' || val === '-' || val === '-0' || val === '--null') { idx += 1; continue; }
        if (val === '-u' || val === '--unset' || val === '-C' || val === '--chdir' || val === '-S') return null;
        if (val.startsWith('-')) return null;
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(val)) {
          const eq = val.indexOf('=');
          envAssignments.push({ name: val.slice(0, eq), value: val.slice(eq + 1) });
          idx += 1;
          continue;
        }
        break;
      }
      if (idx >= current.length) return { tokens: current, envAssignments }; // plain `env` prints env? Wait: `env` leaks secrets!
      current = current.slice(idx);
      continue;
    }
    if (program === 'timeout') {
      while (idx < current.length && current[idx]!.value.startsWith('-')) {
        const flag = current[idx]!.value;
        idx += (flag === '-k' || flag === '-s' || flag === '--kill-after' || flag === '--signal') ? 2 : 1;
      }
      // Skip duration token.
      idx += 1;
      if (idx >= current.length) return null;
      current = current.slice(idx);
      continue;
    }
    if (program === 'nice') {
      while (idx < current.length && current[idx]!.value.startsWith('-')) {
        idx += current[idx]!.value === '-n' ? 2 : 1;
      }
      if (idx >= current.length) return null;
      current = current.slice(idx);
      continue;
    }
    if (program === 'xargs') {
      while (idx < current.length && current[idx]!.value.startsWith('-')) {
        const flag = current[idx]!.value;
        if (flag === '-n' || flag === '-L' || flag === '-P' || flag === '-d' || flag === '-I' || flag === '-J' || flag === '-s' || flag === '-E') {
          idx += 2;
        } else {
          idx += 1;
        }
      }
      // `xargs` with no explicit command defaults to `echo`.
      if (idx >= current.length) return { tokens: [{ value: 'echo', quoted: false }], envAssignments };
      current = current.slice(idx);
      continue;
    }
    // `nohup`, `time`, `command`, `builtin`
    while (idx < current.length && current[idx]!.value.startsWith('-')) idx += 1;
    if (idx >= current.length) return { tokens: current, envAssignments };
    current = current.slice(idx);
  }
  return null;
}

/** Program-specific flag red lines for otherwise-allowed local utilities. */
function violatesToolFlagRedLines(program: string, args: string[], windows: boolean): boolean {
  if (program === 'find') {
    return args.some((arg) => arg === '-delete' || arg === '-exec' || arg === '-execdir' || arg === '-ok' || arg === '-okdir');
  }
  if (program === 'gio') {
    const sub = args[0]?.toLowerCase();
    return sub === 'trash' || sub === 'remove' || sub === 'move';
  }
  if (program === 'tar') {
    return args.some((arg) => arg === '--delete' || arg === '--remove-files' || arg.startsWith('--to-command') || arg.startsWith('--checkpoint-action'));
  }
  if (program === 'zip') {
    return args.some((arg) => /^-[a-zA-Z]*[dm]/.test(arg) || arg === '--delete' || arg === '--move');
  }
  if (program === 'rg' || program === 'ripgrep') {
    return args.some((arg) => arg === '--pre' || arg.startsWith('--pre=') || arg === '--hostname-bin' || arg.startsWith('--hostname-bin='));
  }
  if (program === 'sort') {
    return args.some((arg) => arg === '--compress-program' || arg.startsWith('--compress-program='));
  }
  if (program === 'date') {
    // Allow read-only date queries; ask if attempting to set system date.
    return args.some((arg) => arg === '-s' || arg.startsWith('--set') || (!arg.startsWith('-') && !arg.startsWith('+')));
  }
  if (program === 'xattr') {
    return args.some((arg) => /^-[a-zA-Z]*[wdc]/.test(arg));
  }
  if (program === 'tail') {
    return args.some((arg) => /^-[a-zA-Z]*[fF]/.test(arg) || arg === '--follow' || arg.startsWith('--follow='));
  }
  if (windows && (program === 'cat' || program === 'type' || program === 'get-content' || program === 'gc')) {
    return args.some((arg) => /^-w/i.test(arg));
  }
  // Bare `env` / `printenv` dumps all environment variables (API keys, tokens).
  if (program === 'env' || program === 'printenv') return true;
  if (program === 'export') {
    return args.some((arg) => {
      const name = arg.split('=')[0]?.toUpperCase() ?? '';
      return BLOCKED_ENV_VARS.has(name);
    });
  }
  return false;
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

/** Extract inline code argument indices for interpreters (`python3 -c "..."`, `node -e "..."`). */
function inlineCodeArgIndices(program: string, args: string[]): Set<number> {
  const indices = new Set<number>();
  if (!SCRIPT_INTERPRETERS.test(program)) return indices;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === '--') break;
    if ((arg === '-c' || arg === '-e' || arg === '--eval' || arg === '-p' || arg === '--print' || arg === '-r') && i + 1 < args.length) {
      indices.add(i + 1);
      i += 1;
    }
  }
  return indices;
}

function hasLexicalOperandViolation(operand: string, windows: boolean): boolean {
  if (!operand || isSafeVirtualDevice(operand, windows)) return false;
  if (operand === '~' || operand.startsWith('~/') || operand.startsWith('~\\') || /^~[A-Za-z0-9._-]+(?:[\\/]|$)/.test(operand)) {
    return true;
  }
  if (operand.split(/[\\/]/).includes('..')) return true;
  if (isSensitiveAgentReadPath(operand) || hasProtectedPathSegment(operand)) return true;
  if (windows && isUnsafeWindowsOperand(operand)) return true;
  if (/^file:\/\//i.test(operand)) return true;
  return false;
}

/** Auto-mode light-guardrail check: allows routine in-project shell commands
 *  while requiring approval on deletion/move/truncation, external or sensitive
 *  paths, network/remote/install/privilege commands, and protected directories. */
export async function isAutoAllowedProjectCommand(
  command: string,
  projectFolder: string | null,
  commandCwd?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  const windows = platform === 'win32';
  const segments = parseShellCommand(command, windows);
  if (!segments || !projectFolder) return false;

  if (commandCwd?.split(/[\\/]/).includes('..')) return false;
  if (windows && commandCwd && isUnsafeWindowsOperand(commandCwd)) return false;

  // Synchronous pass: reject all lexical/program red lines before touching the filesystem.
  const prepared: Array<{
    segment: ParsedSegment;
    rawProgram: string;
    program: string;
    args: string[];
    allEnv: Array<{ name: string; value: string }>;
    inlineIndices: Set<number>;
  }> = [];

  for (const segment of segments) {
    if (segment.tokens.length === 0) return false;
    const unwrapped = unwrapWrapperTokens(segment.tokens, windows);
    if (!unwrapped || unwrapped.tokens.length === 0) return false;
    const allEnv = [...segment.envAssignments, ...unwrapped.envAssignments];
    for (const assign of allEnv) {
      if (BLOCKED_ENV_VARS.has(assign.name.toUpperCase())) return false;
      if (assign.value && hasLexicalOperandViolation(assign.value, windows)) return false;
    }
    const rawProgram = unwrapped.tokens[0]!.value;
    const program = normalizeProgramName(rawProgram, windows);
    const args = unwrapped.tokens.slice(1).map((t) => t.value);
    if (!program
      || DESTRUCTIVE_PROGRAMS.has(program)
      || NETWORK_AND_REMOTE_PROGRAMS.has(program)
      || SYSTEM_PACKAGE_MANAGERS.has(program)
      || PRIVILEGE_AND_SYSTEM_PROGRAMS.has(program)) {
      return false;
    }
    // Windows hosts can also run a POSIX shell. An escaped option name
    // is ambiguous across shells; require approval instead of auto-allowing it.
    if (windows && args.some(arg => arg.startsWith('-') && arg.split('=', 1)[0]!.includes('\\'))) return false;
    if (!isSafeSubcommandCli(program, args)) return false;
    if (violatesToolFlagRedLines(program, args, windows)) return false;
    if (isTruncationCommand(program, args, segment.redirects, windows)) return false;
    if (segment.heredocBodies.length > 0 && !SCRIPT_INTERPRETERS.test(program)) return false;
    for (const body of segment.heredocBodies) {
      if (INLINE_SCRIPT_REDLINE_PATTERNS.some((pattern) => pattern.test(body))) return false;
    }
    const inlineIndices = inlineCodeArgIndices(program, args);
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (inlineIndices.has(i)) {
        if (INLINE_SCRIPT_REDLINE_PATTERNS.some((pattern) => pattern.test(arg))) return false;
        continue;
      }
      if (!arg.startsWith('-') && hasLexicalOperandViolation(arg, windows)) return false;
    }
    for (const redirect of segment.redirects) {
      if (redirect.isFdDup) {
        if (!/^\d+$/.test(redirect.target) && redirect.target !== '-') return false;
      } else if (hasLexicalOperandViolation(redirect.target, windows)) {
        return false;
      }
    }
    prepared.push({ segment, rawProgram, program, args, allEnv, inlineIndices });
  }

  // Fast path for a bare `pwd` with no custom cwd or redirections.
  if (!commandCwd && prepared.length === 1
      && prepared[0]!.args.length === 0
      && prepared[0]!.allEnv.length === 0
      && prepared[0]!.segment.redirects.length === 0
      && /^(?:pwd|get-location|gl)$/i.test(prepared[0]!.program)) {
    return true;
  }

  let virtualCwd: string;
  try {
    virtualCwd = filesystemPath.absolute(commandCwd || projectFolder, projectFolder);
  } catch {
    return false;
  }
  if (!await isOrdinaryProjectRead(virtualCwd, projectFolder)) return false;
  if (await isProtectedProjectWriteTarget(virtualCwd, projectFolder, projectFolder)) return false;
  const projectReal = await realLandingPathAsync(projectFolder);

  for (const { segment, rawProgram, program, args, allEnv, inlineIndices } of prepared) {
    for (const assign of allEnv) {
      if (assign.value && !await isSafeProjectOperand(assign.value, projectFolder, virtualCwd, windows)) {
        return false;
      }
    }

    // Check explicit path to executable (allow standard system bin dirs or in-project executables).
    if (looksLikeAbsolutePath(rawProgram, windows)) {
      const normalizedRaw = rawProgram.replace(/\\/g, '/');
      const isStandardBin = !windows && STANDARD_BIN_PREFIXES.some((prefix) => normalizedRaw.startsWith(prefix));
      if (!isStandardBin && !await isSafeProjectOperand(rawProgram, projectFolder, virtualCwd, windows)) {
        return false;
      }
    } else if (rawProgram.includes('/') || rawProgram.includes('\\')) {
      if (!await isSafeProjectOperand(rawProgram, projectFolder, virtualCwd, windows)) {
        return false;
      }
    }

    // Track `cd` / `Set-Location` inside the bound project for subsequent segments.
    if (program === 'cd' || program === 'pushd' || program === 'popd' || (windows && (program === 'set-location' || program === 'sl'))) {
      if (program === 'popd' || segment.separatorBefore === '||') return false;
      const target = args.find((arg) => !arg.startsWith('-'));
      if (!target || target === '-') return false;
      if (!await isSafeProjectOperand(target, projectFolder, virtualCwd, windows)) return false;
      try {
        virtualCwd = filesystemPath.absolute(target, virtualCwd);
      } catch {
        return false;
      }
      if (!await isOrdinaryProjectRead(virtualCwd, projectFolder)) return false;
      if (await isProtectedProjectWriteTarget(virtualCwd, projectFolder, projectFolder)) return false;
      continue;
    }

    // Validate redirections against red lines 2 & 4.
    for (const redirect of segment.redirects) {
      if (redirect.isFdDup) continue;
      if (!await isSafeProjectOperand(redirect.target, projectFolder, virtualCwd, windows)) {
        return false;
      }
    }

    // Validate inline scripts (`-c` / `-e` and single-quoted heredoc bodies).
    for (const body of segment.heredocBodies) {
      if (!await isInlineScriptSafe(body, projectFolder, projectReal, windows)) return false;
    }

    // Validate every argument token.
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (inlineIndices.has(i)) {
        if (!await isInlineScriptSafe(arg, projectFolder, projectReal, windows)) return false;
        continue;
      }
      if (arg.startsWith('-')) {
        if (!await isSafeFlagArgument(arg, projectFolder, virtualCwd, windows)) return false;
        continue;
      }
      if (!await isSafeProjectOperand(arg, projectFolder, virtualCwd, windows)) {
        return false;
      }
    }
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
