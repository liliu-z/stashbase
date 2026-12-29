import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAllowedAgentFileRead, isOrdinaryTempRead } from '../agent-file-permissions.ts';
import {
  classifyAutoProjectCommand,
  isAutoAllowedProjectCommand,
  type AutoShellGuardrailReason,
} from '../agent-shell-policy.ts';
import { reviewDefaultAgentPermission } from '../default-agent-permissions.ts';

const queryWebRequest = {
  name: 'WebFetch',
  input: { url: 'https://example.com/manual?section=1' },
  project: '/project',
};

test('Auto allows query-free web fetches locally and shows approval cards for query-bearing, destructive, or unknown actions', async () => {
  assert.equal(
    await reviewDefaultAgentPermission(
      { ...queryWebRequest, input: { url: 'https://example.com/manual' } },
      new AbortController().signal,
    ),
    'local_allow',
  );
  for (const action of [
    queryWebRequest,
    { ...queryWebRequest, name: 'stashbase_delete_file' },
    { ...queryWebRequest, name: 'stashbase_move_file' },
    { ...queryWebRequest, name: 'unknown_mcp_tool' },
    { ...queryWebRequest, input: {} },
  ]) {
    assert.equal(
      await reviewDefaultAgentPermission(action, new AbortController().signal),
      'card_shown',
    );
  }
});

test('Auto allows routine shell idioms (vars, loops, subshells, in-project mv, /tmp) while enforcing the four red lines', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auto-shell-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(path.join(project, 'minutes'), { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(project, '.stashbase'), { recursive: true });
  fs.writeFileSync(path.join(project, 'minutes', 'spring meeting.md'), 'hello');
  fs.writeFileSync(path.join(project, 'notes.md'), 'notes');

  const decide = (command: string, input: Record<string, unknown> = { command }) =>
    reviewDefaultAgentPermission(
      { ...queryWebRequest, project, name: 'Bash', input },
      new AbortController().signal,
    );

  const allowedCommands = [
    'pwd',
    'ls -la',
    'ls *.md',
    'head -n 20 "minutes/spring meeting.md"',
    'git status && git diff --stat',
    'git fetch',
    'git checkout -b draft',
    'ls | sort | head -n 20',
    'find minutes -type f -name "*.md"',
    'rg hello minutes',
    'grep hello notes.md 2>/dev/null',
    "awk '{print $1}' notes.md",
    'python3 count.py notes.md',
    "python3 - << EOF\nimport os, subprocess\nprint(os.getcwd())\nEOF",
    'node count.js',
    'mkdir -p drafts/out',
    'mv a.md b.md',
    'mv a.md /tmp/a.md',
    'cp notes.md copy.md',
    'cat notes.md > copy.md',
    'ls | tee list.txt',
    'chmod +x scripts/check.sh',
    'env -u ELECTRON_RUN_AS_NODE pnpm test',
    'npm test',
    'npm run build',
    'uv run pytest tests/a.py',
    'for f in *.md; do wc -l "$f"; done',
    'echo "today=$(date +%F)"',
    'bash -c "for f in *.md; do echo $f; done"',
    'bash -e scripts/check.sh',
    'cat .gitignore',
    'cat .github/workflows/ci.yml',
    'find minutes -type f -exec wc -l {} +',
    'git -C minutes status',
    'git -C clean status',
    'bash -ec "ls minutes"',
    'bash scripts/check.sh -c "rm -rf drafts"',
    'command -v rm',
    'command -V rm',
    'command -pv rm',
    "flock /tmp/stashbase.lock -c 'ls minutes'",
    "env -S 'ls minutes'",
    'stdbuf -oL ls minutes',
    'flock /tmp/stashbase.lock ls minutes',
    // A `-c`/`-S` belonging to the program a launcher runs is its argument,
    // not an inline command.
    'flock /tmp/stashbase.lock echo -c rm',
    'env echo -S rm',
  ];
  for (const command of allowedCommands) {
    assert.equal(await decide(command), 'local_allow', command);
  }

  const guardedCases: Array<[string, AutoShellGuardrailReason]> = [
    // Red line 1: deletion & destructive VCS / external move.
    ['rm notes.md', 'shell_destructive'],
    ['rm -rf drafts', 'shell_destructive'],
    ['/bin/rm notes.md', 'shell_destructive'],
    ['ls && rm x', 'shell_destructive'],
    ['ls | xargs rm', 'shell_destructive'],
    ['env rm notes.md', 'shell_destructive'],
    ['timeout 5 rm notes.md', 'shell_destructive'],
    ['for f in *.md; do rm "$f"; done', 'shell_destructive'],
    ['bash -c "rm -rf drafts"', 'shell_destructive'],
    ['echo $(rm -rf drafts)', 'shell_destructive'],
    ['rmdir empty', 'shell_destructive'],
    ['unlink notes.md', 'shell_destructive'],
    ['trash notes.md', 'shell_destructive'],
    ['gio trash notes.md', 'shell_destructive'],
    ['truncate -s 0 notes.md', 'shell_destructive'],
    ['dd if=/dev/zero of=notes.md', 'shell_destructive'],
    ['del notes.md', 'shell_destructive'],
    ['Remove-Item notes.md', 'shell_destructive'],
    ['find . -delete', 'shell_destructive'],
    ['git clean -fd', 'shell_destructive'],
    ['git reset --hard', 'shell_destructive'],
    ['git rm notes.md', 'shell_destructive'],
    ['git branch -D main', 'shell_destructive'],
    ['git push --force', 'shell_destructive'],
    ['tar --delete -f a.tar b', 'shell_destructive'],
    ['zip -d a.zip b', 'shell_destructive'],
    ['mv a.md ../outside.md', 'shell_destructive'],
    ['mv a.md ~/Desktop/a.md', 'shell_destructive'],
    ['find . -exec rm {} +', 'shell_destructive'],
    ['find . -execdir rm {} \\;', 'shell_destructive'],
    ['find . -ok rm {} \\;', 'shell_destructive'],
    ['find . -exec sh -c "rm notes.md" \\;', 'shell_destructive'],
    ['find . -exec mv {} ../outside/ \\;', 'shell_destructive'],
    ['git -C minutes clean -fd', 'shell_destructive'],
    ['git -c core.hooksPath=/dev/null reset --hard', 'shell_destructive'],
    ['git -C minutes push --force', 'shell_destructive'],
    ['bash -ec "rm -rf drafts"', 'shell_destructive'],
    ['bash -euo pipefail -c "rm -rf drafts"', 'shell_destructive'],
    // Guarded programs behind transparent launchers are still guarded.
    ['stdbuf -oL rm notes.md', 'shell_destructive'],
    ['stdbuf --output=L rm notes.md', 'shell_destructive'],
    ['setsid rm notes.md', 'shell_destructive'],
    ['ionice -c 3 rm notes.md', 'shell_destructive'],
    ['taskset -c 0 rm notes.md', 'shell_destructive'],
    ['taskset 0x1 rm notes.md', 'shell_destructive'],
    ['flock /tmp/stashbase.lock rm notes.md', 'shell_destructive'],
    ['flock -w 5 /tmp/stashbase.lock -c "rm notes.md"', 'shell_destructive'],
    ['busybox rm notes.md', 'shell_destructive'],
    ['ls | xargs -a list.txt rm', 'shell_destructive'],
    ['ls | xargs --arg-file list.txt rm', 'shell_destructive'],
    ['env -S "rm notes.md"', 'shell_destructive'],
    ['flock /tmp/stashbase.lock --command="rm notes.md"', 'shell_destructive'],
    // Inline strings are classified by the program they run, in separate,
    // attached, and combined-flag spellings alike.
    ["flock -c 'rm -rf x'", 'shell_destructive'],
    ["flock /tmp/stashbase.lock -c 'rm -rf x'", 'shell_destructive'],
    ["flock /tmp/stashbase.lock -xc 'rm -rf x'", 'shell_destructive'],
    ["flock /tmp/stashbase.lock -c'rm -rf x'", 'shell_destructive'],
    ["env -S 'rm -rf x'", 'shell_destructive'],
    ["env -iS 'rm -rf x'", 'shell_destructive'],
    ["env -S'rm -rf x'", 'shell_destructive'],
    ["env --split-string='rm -rf x'", 'shell_destructive'],
    ["flock /tmp/stashbase.lock --command 'rm -rf x'", 'shell_destructive'],
    // flock's valueless `-n`/`-o` must not eat the lock file and skip `rm`.
    ['flock -n /tmp/stashbase.lock rm notes.md', 'shell_destructive'],
    ['flock -o /tmp/stashbase.lock rm notes.md', 'shell_destructive'],
    // `command -v` only looks up; plain `command` still runs its program,
    // and a `-v` after the program is that program's own flag.
    ['command rm notes.md', 'shell_destructive'],
    ['command rm -v notes.md', 'shell_destructive'],
    ['stdbuf -oL curl https://example.com', 'shell_network'],

    // Red line 2: sensitive credential paths.
    ['cat .env', 'shell_sensitive'],
    ['cat .env.local', 'shell_sensitive'],
    ['cat ~/.ssh/id_rsa', 'shell_sensitive'],
    ['cat keys/server.pem', 'shell_sensitive'],
    ['python3 -c "print(open(\'.env\').read())"', 'shell_sensitive'],

    // Red line 3: privilege escalation, remote/network CLIs, package installs.
    ['sudo ls', 'shell_privilege'],
    ['bash -c "sudo ls"', 'shell_privilege'],
    ['chown root notes.md', 'shell_privilege'],
    ['security find-generic-password', 'shell_privilege'],
    ['powershell -EncodedCommand abc', 'shell_privilege'],
    ['curl https://example.com', 'shell_network'],
    ['find . -exec curl https://example.com \\;', 'shell_network'],
    ['git -C minutes push origin main', 'shell_network'],
    ['sh -xc "curl https://example.com"', 'shell_network'],
    ['wget https://example.com', 'shell_network'],
    ['Invoke-WebRequest https://example.com', 'shell_network'],
    ['ssh user@host', 'shell_network'],
    ['scp notes.md user@host:', 'shell_network'],
    ['rsync -a . user@host:backup', 'shell_network'],
    ['git push origin main', 'shell_network'],
    ['gh pr list', 'shell_network'],
    ['npm install left-pad', 'shell_package'],
    ['pnpm add foo', 'shell_package'],
    ['pip install requests', 'shell_package'],
    ['uv add ruff', 'shell_package'],
    ['brew install jq', 'shell_package'],

    // Red line 4: protected workspace directories (`.git`, `.hg`, `.stashbase`).
    ['cat .git/HEAD', 'shell_protected_dir'],
    ['echo x > .git/HEAD', 'shell_protected_dir'],
    ['cat .stashbase/state.json', 'shell_protected_dir'],
    ['python3 -c "open(\'.stashbase/state.json\', \'w\').write(\'{}\')"', 'shell_protected_dir'],
  ];

  for (const [command, expectedReason] of guardedCases) {
    assert.equal(await decide(command), 'card_shown', command);
    const detail = await classifyAutoProjectCommand(command, project);
    assert.deepEqual(detail, { allowed: false, reason: expectedReason }, command);
    assert.equal(await isAutoAllowedProjectCommand(command, project, undefined, 'win32'), false, command);
  }

  // Extra fields or sandbox-bypass flags on Bash always route to explicit approval.
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', directories: ['/outside'] }), 'card_shown');
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', dangerouslyDisableSandbox: true }), 'card_shown');
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', run_in_background: true }), 'card_shown');
});

test('isOrdinaryTempRead allows non-sensitive scratch reads in /tmp while blocking sensitive names and sibling temp projects', async (t) => {
  if (process.platform === 'win32') return;
  const scratchDir = fs.mkdtempSync(path.join('/tmp', 'stashbase-temp-read-'));
  t.after(() => fs.rmSync(scratchDir, { recursive: true, force: true }));
  const scratchFile = path.join(scratchDir, 'notes.txt');
  const sensitiveFile = path.join(scratchDir, '.env');
  fs.writeFileSync(scratchFile, 'scratch');
  fs.writeFileSync(sensitiveFile, 'SECRET=1');

  // Using the repo checkout as a non-temp project allows `/tmp` scratch reads.
  const nonTempProject = process.cwd();
  assert.equal(await isOrdinaryTempRead(scratchFile, nonTempProject), true);
  assert.equal(await isAllowedAgentFileRead(scratchFile, nonTempProject), true);
  assert.equal(await isOrdinaryTempRead(sensitiveFile, nonTempProject), false);
  assert.equal(await isAllowedAgentFileRead(sensitiveFile, nonTempProject), false);

  // When a project itself lives inside `/tmp`, sibling `/tmp` directories stay gated.
  const tempProject = fs.mkdtempSync(path.join('/tmp', 'stashbase-temp-proj-'));
  t.after(() => fs.rmSync(tempProject, { recursive: true, force: true }));
  assert.equal(await isOrdinaryTempRead(scratchFile, tempProject), false);
});
