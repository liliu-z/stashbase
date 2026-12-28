import { spawnSync } from 'node:child_process';
import { logger } from './log.ts';

const log = logger('stale-lock');

export interface PortHolderProcess {
  ppid: number;
  command: string;
}

export interface ReclaimStaleServerPortDeps {
  platform?: NodeJS.Platform;
  selfPid?: number;
  /** Pids currently LISTENing on the port (default: `lsof`). */
  listListenerPids?: (port: number) => number[];
  /** Parent pid + full command line for one pid (default: `ps`). */
  readProcess?: (pid: number) => PortHolderProcess | null;
  kill?: (pid: number) => void;
}

function listListenerPidsViaLsof(port: number): number[] {
  const lsof = spawnSync('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], {
    encoding: 'utf8',
  });
  // Exit 1 = nobody listening; exit 127 = no lsof. Nothing to reclaim either way.
  if (lsof.status !== 0 || !lsof.stdout.trim()) return [];
  return lsof.stdout
    .trim()
    .split('\n')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n > 0);
}

function readProcessViaPs(pid: number): PortHolderProcess | null {
  const ps = spawnSync('ps', ['-p', String(pid), '-o', 'ppid=,command='], { encoding: 'utf8' });
  if (ps.status !== 0 || !ps.stdout.trim()) return null;
  const m = ps.stdout.trim().match(/^(\d+)\s+(.+)$/s);
  if (!m) return null;
  return { ppid: Number(m[1]), command: m[2] };
}

/** True when `command` runs `entryPath` as a whole argument. A plain
 *  substring test also matches another install's copy
 *  (`/Volumes/Backup/Applications/.../index.mjs`) or a renamed backup
 *  (`index.mjs.bak`), and this decides who gets SIGKILL. `ps` prints the
 *  command unquoted, so an argument is bounded by whitespace or the ends
 *  of the line; a path containing spaces still matches whole. */
function runsEntry(command: string, entryPath: string): boolean {
  // An empty/whitespace-only path is not an entry file: '' would loop
  // forever below (`indexOf('', n)` clamps to the end of the command, so
  // `from` stops advancing) or match between two spaces, and ' ' matches
  // the gap between arguments — either could SIGKILL a foreign orphan.
  if (!entryPath.trim()) return false;
  let from = command.indexOf(entryPath);
  while (from !== -1) {
    const before = from === 0 || /\s/u.test(command[from - 1]!);
    const end = from + entryPath.length;
    const after = end === command.length || /\s/u.test(command[end]!);
    if (before && after) return true;
    from = command.indexOf(entryPath, from + 1);
  }
  return false;
}

/** Kill an orphaned sibling server still holding our port — the leftover of
 *  an Electron owner that died without completing its kill ladder (crash,
 *  force quit, OS shutdown). Such an orphan can also be wedged in a native
 *  call, in which case it ignores SIGTERM and never answers `/api/health`,
 *  so the only reliable reclaim is SIGKILL; its SQLite store is crash-safe.
 *
 *  A holder is reclaimed only when BOTH hold: its command line runs this
 *  process's own entry file as a whole argument (same install's server, dev
 *  or packaged), and its parent is gone (reparented to pid 1). A sibling
 *  with a live parent (e.g.
 *  `pnpm dev` in a terminal) or any foreign process is left alone — we'd
 *  rather fail with the port guidance than kill a live owner's server.
 *
 *  Returns the number of processes killed. macOS + Linux only (`lsof`/`ps`);
 *  Windows returns 0. */
export function reclaimStaleServerPort(
  port: number,
  entryPath: string,
  deps: ReclaimStaleServerPortDeps = {},
): number {
  const {
    platform = process.platform,
    selfPid = process.pid,
    listListenerPids = listListenerPidsViaLsof,
    readProcess = readProcessViaPs,
    kill = (pid: number) => process.kill(pid, 'SIGKILL'),
  } = deps;
  if (platform === 'win32') return 0;
  let reclaimed = 0;
  for (const pid of listListenerPids(port)) {
    if (pid === selfPid) continue;
    const proc = readProcess(pid);
    if (!proc) continue;
    if (!runsEntry(proc.command, entryPath)) {
      log.info(`port ${port} is held by pid=${pid} (${proc.command}) — not a StashBase server from this install, leaving alone`);
      continue;
    }
    if (proc.ppid !== 1) {
      log.info(`port ${port} is held by sibling server pid=${pid} with a live parent (ppid=${proc.ppid}) — leaving alone`);
      continue;
    }
    log.warn(`reclaiming port ${port}: killing orphaned sibling server pid=${pid}`);
    try {
      kill(pid);
      reclaimed += 1;
    } catch {
      // Already gone — the port is freeing up either way.
    }
  }
  return reclaimed;
}
