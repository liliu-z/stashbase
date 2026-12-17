/** StashBase Agent's Auto local permission rules. Verified read-only project
 * shell commands and routine query-free web reads are automatic; everything
 * else goes straight to the reader with per-chat memory available. */
import { isReadOnlyShellSyntax, isSafeProjectReadOnlyCommand } from './agent-shell-policy.ts';

/** The command of a native shell ask. An outside-path ask for the same call also
 * arrives as Bash with extra fields, so only `{ command }` (with optional `cwd`
 * or `workdir`) counts as a normal shell invocation. */
function shellCommandOf(name: string, input: Record<string, unknown>): { command: string; cwd?: string } | undefined {
  if (name !== 'Bash' || typeof input.command !== 'string') return undefined;
  const keys = Object.keys(input);
  if (!keys.every((key) => key === 'command' || key === 'cwd' || key === 'workdir' || key === 'description')) {
    return undefined;
  }
  const cwd = typeof input.cwd === 'string' ? input.cwd
    : typeof input.workdir === 'string' ? input.workdir
    : undefined;
  return { command: input.command, ...(cwd ? { cwd } : {}) };
}

/** Public HTTP(S) URL without query parameters or embedded credentials. */
export function isRoutineWebUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  try {
    const url = new URL(raw);
    return (url.protocol === 'https:' || url.protocol === 'http:')
      && !url.search
      && !url.username
      && !url.password;
  } catch {
    return false;
  }
}

const SHELL_WRITES = new Set([
  'rm', 'rmdir', 'mv', 'cp', 'mkdir', 'touch', 'chmod', 'chown', 'ln', 'dd', 'truncate', 'tee', 'unlink', 'rsync', 'sudo',
  'remove-item', 'ri', 'del', 'erase', 'rd', 'move-item', 'mi', 'move', 'copy-item', 'cpi', 'copy', 'rename-item', 'rni',
  'ren', 'rename', 'new-item', 'ni', 'md', 'set-content', 'sc', 'add-content', 'ac', 'out-file', 'clear-content', 'clc',
]);
const INSTALLERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3', 'brew', 'apt', 'apt-get', 'choco', 'winget', 'gem', 'cargo', 'go']);

/** Classify a shell command for permission telemetry. */
export function shellOperation(command: string | undefined): 'shell_location' | 'shell_file_change' | 'shell_package_change' | 'shell_other' {
  if (command === undefined) return 'shell_other';
  if (isReadOnlyShellSyntax(command)) return 'shell_location';
  const syntax = command.replace(/\\.|"(?:\\.|[^"\\])*"|'[^']*'/g, ' quoted ');
  if (/(?:^|\s)\d*>{1,2}(?![&|=>])\s*[^\s&|;>]/u.test(syntax)) return 'shell_file_change';
  for (const segment of syntax.split(/[;&|\r\n]+/)) {
    const [name = '', sub = '', ...args] = segment.trim().toLowerCase().split(/\s+/);
    if (INSTALLERS.has(name) && ['install', 'i', 'add', 'uninstall', 'remove'].includes(sub)) return 'shell_package_change';
    if (SHELL_WRITES.has(name)
      || (name === 'find' && [sub, ...args].some(arg => ['-delete', '-exec', '-execdir', '-ok', '-okdir'].includes(arg)))
      || (name === 'sort' && [sub, ...args].some(arg => arg === '-o' || /^--output(?:=|$)/.test(arg)))) {
      return 'shell_file_change';
    }
  }
  return 'shell_other';
}

type PermissionReview = 'local_allow' | 'card_shown' | 'cancelled';

export async function reviewDefaultAgentPermission(
  request: { name: string; input: Record<string, unknown>; project: string },
  signal: AbortSignal,
): Promise<PermissionReview> {
  if (signal.aborted) return 'cancelled';
  if (Object.keys(request.input).length === 0) return 'card_shown';
  if (request.name === 'Bash') {
    const shell = shellCommandOf(request.name, request.input);
    if (shell && await isSafeProjectReadOnlyCommand(shell.command, request.project || null, shell.cwd)) {
      return signal.aborted ? 'cancelled' : 'local_allow';
    }
    return 'card_shown';
  }
  if (request.name === 'WebFetch' && isRoutineWebUrl(request.input.url ?? request.input.URL)) {
    return 'local_allow';
  }
  return 'card_shown';
}
