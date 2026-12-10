/** Plain-language summary for a shell command awaiting approval.
 *  Classification is strictly deterministic from the command string itself:
 *  only commands whose every segment is verified read-only with no
 *  redirections, substitutions, or unsafe flags are labeled read-only. */
import { basePathName } from '@/shared/utils/file-path';

export type AgentSummaryPart = { key: string; kind: 'text' | 'path'; value: string };

export interface AgentCommandSummary {
  title: string;
  parts: readonly AgentSummaryPart[];
  command: string;
  cwd?: string | undefined;
}

const words = (list: string) => new Set(list.split(' '));
const LIST_PROGS = words('ls dir tree gci get-childitem');
const SEARCH_PROGS = words('grep rg select-string sls');
const READ_PROGS = words(
  'cat head tail wc stat file du diff cmp nl realpath readlink type get-content gc',
);
const INFO_PROGS = words('df sort uniq cut tr pwd echo date which basename dirname uname');
const SAFE_GIT = words(
  'status diff log show branch rev-parse ls-files ls-tree describe shortlog blame tag',
);
const UNSAFE_GIT_GLOBAL =
  /^(?:-[cC]|--(?:config-env|exec-path|git-dir|work-tree|namespace|super-prefix|literal-pathspecs|glob-pathspecs|noglob-pathspecs|icase-pathspecs))(?:=|$)/u;
const UNSAFE_GIT_MUT: Record<string, RegExp> = {
  branch:
    /^(?:-[dDmMcCf]|--(?:delete|move|copy|force|edit-description|set-upstream-to|unset-upstream|create-reflog))(?:=|$)/u,
  diff: /^(?:--output(?:=|$)|--ext-diff$|--textconv$)/u,
  tag: /^(?:-[dfsauv]|--(?:delete|force|sign|annotate|local-user|message|file))(?:=|$)/u,
};
const SAFE_FIND =
  /^-(?:[HLPXsdx]|depth|maxdepth|mindepth|name|iname|path|ipath|type|size|mtime|mmin|atime|amin|ctime|cmin|newer|empty|print0?|ls|true|false|a|and|o|or|not|prune|quit|regex|iregex|regextype|xdev|mount|\d+)$/u;
const FIND_VAL = words(
  '-depth -maxdepth -mindepth -name -iname -path -ipath -type -size -mtime -mmin -atime -amin -ctime -cmin -newer -regex -iregex -regextype',
);
const DELETE_PROGS = words('rm rmdir unlink');
const WRITE_PROGS = words('cp mkdir touch chmod chown');
const NET_PROGS = words('curl wget http ssh scp rsync');
const PKG_MANAGERS = words('npm pnpm yarn bun pip pip3 uv brew cargo apt apt-get');
const PKG_MUTS = words('install i add update upgrade uninstall remove rm publish');
const RUNNERS = words('python python3 node tsx ts-node bash sh zsh ruby');
const UNSAFE_SHELL = /[<>`$(){}\\]/u;

const text = (value: string, key = `text:${value}`): AgentSummaryPart => ({
  key,
  kind: 'text',
  value,
});
const pathPart = (value: string): AgentSummaryPart => ({
  key: `path:${value}`,
  kind: 'path',
  value,
});

function hasControlChar(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (s.charCodeAt(i) < 0x20) return true;
  return false;
}

function programName(token: string): string {
  const norm = token.replaceAll('\\', '/');
  return norm
    .slice(norm.lastIndexOf('/') + 1)
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/u, '');
}

function tokenizeSegments(line: string): string[][] | null {
  const trimmed = line.trim();
  if (!trimmed || trimmed.length > 4_000 || UNSAFE_SHELL.test(trimmed) || hasControlChar(trimmed)) {
    return null;
  }
  const segments: string[][] = [[]];
  let word = '';
  let started = false;
  let quote = '';
  const flush = () => {
    if (started) segments.at(-1)?.push(word);
    word = '';
    started = false;
  };
  const next = () => {
    flush();
    if ((segments.at(-1)?.length ?? 0) > 0) segments.push([]);
  };
  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i] ?? '';
    if (quote) {
      if (ch === quote) quote = '';
      else word += ch;
    } else if (ch === "'" || ch === '"') {
      quote = ch;
      started = true;
    } else if (ch === ';') {
      next();
    } else if (ch === '|') {
      if (trimmed[i + 1] === '|') return null;
      next();
    } else if (ch === '&') {
      if (trimmed[i + 1] !== '&') return null;
      next();
      i += 1;
    } else if (/\s/u.test(ch)) {
      flush();
    } else {
      word += ch;
      started = true;
    }
  }
  if (quote) return null;
  flush();
  const out = segments.filter((s) => s.length > 0);
  return out.length > 0 ? out : null;
}

function isSafeGitRead(args: readonly string[]): boolean {
  let i = 0;
  while (i < args.length) {
    const t = args[i] ?? '';
    if (UNSAFE_GIT_GLOBAL.test(t)) return false;
    if (!t.startsWith('-')) break;
    i += 1;
  }
  const sub = args[i];
  if (!sub || !SAFE_GIT.has(sub)) return false;
  const mut = UNSAFE_GIT_MUT[sub];
  return !mut || !args.slice(i + 1).some((t) => mut.test(t));
}

function isSafeFind(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i] ?? '';
    if (!t.startsWith('-')) continue;
    if (!SAFE_FIND.test(t)) return false;
    if (FIND_VAL.has(t)) i += 1;
  }
  return true;
}

function extractPaths(program: string, args: readonly string[]): string[] {
  const paths: string[] = [];
  if (program === 'find') {
    for (const t of args) {
      if (t.startsWith('-') || t === '!' || t === '(') break;
      paths.push(t);
    }
    return paths;
  }
  let skipPattern = SEARCH_PROGS.has(program);
  let afterDash = false;
  for (let i = 0; i < args.length; i += 1) {
    const t = args[i] ?? '';
    if (!afterDash && t === '--') {
      afterDash = true;
    } else if (!afterDash && t.startsWith('-')) {
      if (SEARCH_PROGS.has(program) && (t === '-e' || t === '-f')) {
        skipPattern = false;
        i += 1;
      }
    } else if (skipPattern) {
      skipPattern = false;
    } else {
      paths.push(t);
    }
  }
  return paths;
}

function isOutside(
  rawPath: string,
  projectPathFor?: ((path: string) => string | null) | undefined,
): boolean {
  const t = rawPath.trim();
  if (!t || t === '.' || t === './') return false;
  if (t === '..' || t.startsWith('../') || t.startsWith('..\\') || t.startsWith('~')) return true;
  if (!(t.startsWith('/') || /^[A-Za-z]:[\\/]/u.test(t))) return false;
  return projectPathFor ? projectPathFor(t) === null : true;
}

function shortPath(
  rawPath: string,
  projectPathFor?: ((path: string) => string | null) | undefined,
  folder = false,
): string {
  const trimmed = rawPath.trim().replace(/[\\/]+$/u, '');
  if (!trimmed || trimmed === '.' || trimmed === './') return 'this project';
  const rel = projectPathFor?.(trimmed);
  const slash = folder ? '/' : '';
  if (rel) return `${rel.replace(/\/+$/u, '')}${slash}`;
  const parts = trimmed.replaceAll('\\', '/').split('/').filter(Boolean);
  const last = parts.at(-1) ?? trimmed;
  if ((parts[0] === 'Users' || parts[0] === 'home') && parts.length === 3) {
    return `~/${last}${slash}`;
  }
  const parent = parts.at(-2);
  const shown = parent && parent !== 'Users' && parent !== 'home' ? `${parent}/${last}` : last;
  return `${shown}${slash}`;
}

function phraseWithPaths(
  prefix: string,
  items: readonly string[],
  suffix = '',
): AgentSummaryPart[] {
  const unique = [...new Set(items.filter(Boolean))];
  if (unique.length === 0) return [text(`${prefix}${suffix}`.trim())];
  const parts: AgentSummaryPart[] = [text(prefix, 'prefix')];
  const shown = unique.slice(0, 3);
  shown.forEach((item, index) => {
    if (index > 0) {
      const sep = shown.length === 2 ? ' and ' : index === shown.length - 1 ? ', and ' : ', ';
      parts.push(text(sep, `sep:${index}`));
    }
    parts.push(item === 'this project' ? text(item, 'project') : pathPart(item));
  });
  if (unique.length > 3) parts.push(text(` (+${unique.length - 3} more)`, 'more'));
  if (suffix) parts.push(text(suffix, 'suffix'));
  return parts;
}

type ReadKind = 'list' | 'find' | 'search' | 'read' | 'info' | 'git';

function readKind(program: string, args: readonly string[]): ReadKind | null {
  if (LIST_PROGS.has(program)) return 'list';
  if (program === 'find') return isSafeFind(args) ? 'find' : null;
  if (SEARCH_PROGS.has(program)) return 'search';
  if (program === 'git') return isSafeGitRead(args) ? 'git' : null;
  if (READ_PROGS.has(program)) return 'read';
  if (INFO_PROGS.has(program)) return 'info';
  return null;
}

function cleanDesc(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim().replace(/\s+/gu, ' ');
  return s && s.length <= 140 ? s.replace(/\.$/u, '') : null;
}

export function agentCommandSummaryText(summary: AgentCommandSummary): string {
  return summary.parts.map((part) => part.value).join('');
}

export function agentCommandSummary(
  input: Record<string, unknown>,
  projectPathFor?: ((path: string) => string | null) | undefined,
): AgentCommandSummary | null {
  const raw = input.command;
  if (typeof raw !== 'string' || !raw.trim()) return null;
  const command = raw.trim();
  const cwd = typeof input.cwd === 'string' && input.cwd.trim() ? input.cwd.trim() : undefined;
  const desc = cleanDesc(input.description);
  const make = (title: string, parts: AgentSummaryPart[]): AgentCommandSummary => ({
    command,
    cwd,
    parts,
    title,
  });

  const segments = tokenizeSegments(command);
  if (!segments) {
    return make('Run this command?', [
      text(desc ? `${desc} (may change files)` : 'May change files or access the network'),
    ]);
  }
  const parsed = segments.map((tokens) => ({
    args: tokens.slice(1),
    program: programName(tokens[0] ?? ''),
    tokens,
  }));

  const kinds = parsed.map((seg) => readKind(seg.program, seg.args));
  if (kinds.every((k): k is ReadKind => k !== null)) {
    const rawPaths = parsed.flatMap((s) =>
      INFO_PROGS.has(s.program) ? [] : extractPaths(s.program, s.args),
    );
    const outside = rawPaths.some((p) => isOutside(p, projectPathFor));
    const unique = new Set(kinds);
    const only = unique.size === 1 ? kinds[0] : null;
    const targets = rawPaths.map((p) => shortPath(p, projectPathFor, only === 'list'));
    const fallback = [text('Read-only — won’t change files')];

    if (only === 'info') return make('Run this command?', fallback);
    if (only === 'git') return make('Inspect Git history?', fallback);
    if (only === 'list') {
      const title = outside
        ? new Set(targets).size > 1
          ? 'View folders outside this project?'
          : 'View folder outside this project?'
        : 'View project folders?';
      return make(
        title,
        targets.length ? phraseWithPaths('Checks ', targets, ' (read-only)') : fallback,
      );
    }
    if (only === 'search') {
      return make(
        outside ? 'Search files outside this project?' : 'Search files?',
        targets.length ? phraseWithPaths('Searches inside ', targets, ' (read-only)') : fallback,
      );
    }
    if (only === 'read') {
      return make(
        outside ? 'Read files outside this project?' : 'Read files?',
        targets.length ? phraseWithPaths('Reads ', targets, ' (read-only)') : fallback,
      );
    }
    return make(
      outside ? 'Inspect files outside this project?' : 'Inspect files?',
      targets.length ? phraseWithPaths('Inspects ', targets, ' (read-only)') : fallback,
    );
  }

  const pathsOf = (segs: typeof parsed) =>
    segs.flatMap((s) => extractPaths(s.program, s.args).map((p) => shortPath(p, projectPathFor)));

  const delSegs = parsed.filter((s) => DELETE_PROGS.has(s.program));
  if (delSegs.length) {
    const targets = pathsOf(delSegs);
    return make(
      'Delete files?',
      targets.length
        ? phraseWithPaths('Removes ', targets, ' — cannot be undone')
        : [text('Cannot be undone')],
    );
  }
  const mvSegs = parsed.filter((s) => s.program === 'mv');
  if (mvSegs.length) {
    const targets = pathsOf(mvSegs);
    return make(
      'Move or rename files?',
      targets.length
        ? phraseWithPaths('Moves or renames ', targets)
        : [text('Moves or renames files')],
    );
  }
  const pkgSeg = parsed.find(
    (s) => PKG_MANAGERS.has(s.program) && s.args.some((a) => !a.startsWith('-') && PKG_MUTS.has(a)),
  );
  if (pkgSeg) {
    const sub = pkgSeg.args.find((a) => !a.startsWith('-')) ?? 'install';
    return make('Install or update packages?', [
      text('Runs '),
      pathPart(`${pkgSeg.program} ${sub}`),
      text(' — may download packages and change files'),
    ]);
  }
  const netSeg = parsed.find((s) => NET_PROGS.has(s.program));
  if (netSeg) {
    const hosts = netSeg.tokens
      .map((t) => /https?:\/\/([^/\s:'"]+)/iu.exec(t)?.[1] ?? '')
      .filter(Boolean);
    return make(
      'Connect to the internet?',
      hosts.length
        ? phraseWithPaths('Connects to ', hosts, ' — may send or download data')
        : [text('May send or download data')],
    );
  }
  const gitSeg = parsed.find((s) => s.program === 'git');
  if (gitSeg) {
    const sub = gitSeg.args.find((a) => !a.startsWith('-')) ?? '';
    const title =
      sub === 'push'
        ? 'Push changes to Git?'
        : sub === 'pull' || sub === 'fetch' || sub === 'clone'
          ? 'Sync with Git?'
          : 'Update Git repository?';
    return make(
      title,
      sub ? [text('Runs '), pathPart(`git ${sub}`)] : [text('Modifies Git state')],
    );
  }
  const writeSegs = parsed.filter((s) => WRITE_PROGS.has(s.program));
  if (writeSegs.length && writeSegs.length === parsed.length) {
    const targets = pathsOf(writeSegs);
    return make(
      'Create or update files?',
      targets.length ? phraseWithPaths('Updates ', targets) : [text('Modifies files')],
    );
  }
  if (parsed.length === 1 && parsed[0] && RUNNERS.has(parsed[0].program)) {
    const script = parsed[0].args.find((a) => !a.startsWith('-'));
    if (script && /\.[a-z0-9]+$/iu.test(script)) {
      return make(`Run ${basePathName(script)}?`, [
        text(desc ? `${desc} (may change files)` : 'May change files'),
      ]);
    }
  }
  return make('Run this command?', [
    text(desc ? `${desc} (may change files)` : 'May change files'),
  ]);
}
