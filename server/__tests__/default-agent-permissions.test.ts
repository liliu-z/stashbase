import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { isAutoAllowedProjectCommand } from '../agent-shell-policy.ts';
import { reviewDefaultAgentPermission } from '../default-agent-permissions.ts';

const queryWebRequest = {
  name: 'WebFetch',
  input: { url: 'https://example.com/manual?section=1' },
  project: '/project',
};

const DIRECTORY_LINK = process.platform === 'win32' ? 'junction' : 'dir';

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

test('Auto allows routine in-project commands and format inspection scripts while enforcing the four red lines', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auto-shell-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  const outside = path.join(root, 'outside');
  fs.mkdirSync(path.join(project, 'minutes'), { recursive: true });
  fs.mkdirSync(path.join(project, '.git'), { recursive: true });
  fs.mkdirSync(path.join(project, '.stashbase'), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(project, 'minutes', 'spring meeting.md'), 'hello');
  fs.writeFileSync(path.join(project, 'notes.md'), 'notes');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
  fs.symlinkSync(path.join(project, '.git'), path.join(project, 'git-alias'), DIRECTORY_LINK);
  fs.symlinkSync(outside, path.join(project, 'escape-dir'), DIRECTORY_LINK);

  const decide = (command: string, input: Record<string, unknown> = { command }) =>
    reviewDefaultAgentPermission(
      { ...queryWebRequest, project, name: 'Bash', input },
      new AbortController().signal,
    );

  const projectNoteAbs = path.join(project, 'notes.md');
  const allowedCommands = process.platform === 'win32'
    ? [
      'pwd',
      'Get-Location',
      'git status',
      'git diff --stat',
      'mkdir drafts',
      'npm test',
      'python count.py notes.md',
    ]
    : [
      'pwd',
      'ls -la',
      'ls *.md',
      'head -n 20 "minutes/spring meeting.md"',
      'wc -l notes.md',
      'git status',
      'git diff --stat',
      'git diff HEAD..main',
      'git log -n 5',
      'git status && git diff --stat',
      'ls | sort | head -n 20',
      'find minutes -type f -name "*.md"',
      'rg hello minutes',
      'grep "a > b" notes.md',
      'grep hello notes.md 2>/dev/null',
      "awk '{print $1}' notes.md",
      'textutil -convert txt -stdout doc.rtf',
      'pdftotext paper.pdf -',
      'unzip -p file.docx word/document.xml | head -c 200',
      'python3 count.py notes.md',
      `python3 -c "print(open(${JSON.stringify(projectNoteAbs)}).read())"`,
      "python3 -c \"import zipfile; print(zipfile.ZipFile('report.pages').namelist())\"",
      "python3 - << 'EOF'\nimport json\nprint(json.dumps({'ok': True}))\nEOF",
      'node count.js',
      "node -e \"console.log(require('fs').readFileSync('notes.md', 'utf8'))\"",
      'mkdir -p drafts/out',
      'cd minutes && cp "spring meeting.md" copy.md',
      'cat notes.md > copy.md',
      'ls | tee list.txt',
      'npm test',
      'npm run build',
      'pytest tests/a.py',
    ];
  for (const command of allowedCommands) {
    assert.equal(await decide(command), 'local_allow', command);
  }

  // Red line 1: deletion, move/rename, truncation, and destructive VCS operations.
  const redLine1 = [
    'rm notes.md',
    'rm -rf drafts',
    '/bin/rm notes.md',
    'ls; rm x',
    'ls && rm x',
    'ls\nrm x',
    'rmdir empty',
    'unlink notes.md',
    'trash notes.md',
    'gio trash notes.md',
    'truncate -s 0 notes.md',
    'dd if=/dev/zero of=notes.md',
    'mv a.md b.md',
    'Move-Item a.md archive',
    'del notes.md',
    'Remove-Item notes.md',
    'Clear-Content notes.md',
    'find . -delete',
    'find . -""delete',
    'find . -d\\elete',
    'find . -exec rm {} ;',
    'ls | xargs rm',
    'env rm notes.md',
    'timeout 5 rm notes.md',
    '> notes.md',
    ': > notes.md',
    'true > notes.md',
    'cat /dev/null > notes.md',
    'cp /dev/null notes.md',
    'echo -n > notes.md',
    'printf "" > notes.md',
    'git clean -fd',
    'git reset --hard',
    'git rm notes.md',
    'git checkout -- notes.md',
    'git branch -D main',
    'tar --delete -f a.tar b',
    'zip -d a.zip b',
    `python3 -c "import os; os.remove('notes.md')"`,
    `python3 -c "import shutil; shutil.rmtree('drafts')"`,
    "python3 - << 'EOF'\nfrom pathlib import Path\nPath('notes.md').unlink()\nEOF",
    `node -e "require('fs').rmSync('notes.md')"`,
  ];

  // Red line 2: external paths, escapes, and sensitive credentials.
  const redLine2 = [
    'cat ../outside.md',
    'cat .""./outside.md',
    'cat .\\./outside.md',
    'cd .. && ls',
    'cd ~',
    'cd',
    'cat /etc/hosts',
    'cat ~/notes',
    'cat ~/.ssh/id_rsa',
    'cat .env',
    'cat .e""nv',
    'cat .e\\nv',
    'cat keys/server.pem',
    'diff --from-file=/etc/passwd a b',
    'grep -f/etc/passwd a',
    'cat escape-dir/secret.txt',
    'cat notes.md > ../outside.md',
    'cat $(echo .env)',
    'cat $HOME/notes.md',
    `python3 -c "print(open('/etc/passwd').read())"`,
    `python3 -c "print(open('.env').read())"`,
    `python3 -c "import os; print(os.path.expanduser('~/.ssh/id_rsa'))"`,
    "python3 - << EOF\nprint('unquoted heredoc')\nEOF",
  ];

  // Red line 3: network transfer, remote writes, installs, privilege escalation, subshells.
  const redLine3 = [
    'curl https://example.com',
    'wget https://example.com',
    'ssh user@host',
    'scp notes.md user@host:',
    'rsync -a . user@host:backup',
    'git push origin main',
    'git fetch',
    'git clone https://example.com/repo.git',
    'gh pr list',
    'npm install left-pad',
    'pnpm add foo',
    'pip install requests',
    'brew install jq',
    'npx cowsay hi',
    'sudo ls',
    'chmod 777 notes.md',
    'chown root notes.md',
    'security find-generic-password',
    'open notes.md',
    "osascript -e 'beep'",
    "bash -c 'ls'",
    'eval "ls"',
    'env',
    'printenv',
    'export PATH=/tmp',
    `python3 -c "import urllib.request; urllib.request.urlopen('https://evil.com')"`,
    `python3 -c "import subprocess; subprocess.run(['ls'])"`,
    `node -e "fetch('https://evil.com')"`,
  ];

  // Red line 4: protected workspace directories (`.git`, `.hg`, `.stashbase`) & unsafe flags/syntax.
  const redLine4AndSyntax = [
    'cat .git/HEAD',
    'echo x > .git/HEAD',
    'cat .stashbase/state.json',
    'echo {} > .stashbase/state.json',
    'echo x > git-alias/config',
    'git -c core.pager=evil status',
    `python3 -c "open('.git/HEAD', 'w').write('x')"`,
    `python3 -c "open('.stashbase/state.json', 'w').write('{}')"`,
    'grep "unclosed',
    'ls |',
    'tail -f log.txt',
    'rg --pre ./x foo',
    'rg --""pre ./evil foo',
    'rg --p\\re ./evil foo',
    'sort --compress-program=sh notes.md',
    'date --set=tomorrow',
  ];

  for (const command of [...redLine1, ...redLine2, ...redLine3, ...redLine4AndSyntax]) {
    assert.equal(await decide(command), 'card_shown', command);
    // Windows can also host POSIX shell tools, so exercise the same approval
    // boundaries even when this suite runs on another operating system.
    assert.equal(await isAutoAllowedProjectCommand(command, project, undefined, 'win32'), false, command);
  }

  // Extra fields or sandbox-bypass flags on Bash always route to explicit approval.
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', directories: ['/outside'] }), 'card_shown');
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', dangerouslyDisableSandbox: true }), 'card_shown');
  assert.equal(await decide('cat notes.md', { command: 'cat notes.md', run_in_background: true }), 'card_shown');

  // Windows-specific unsafe operands and cmdlets stay blocked on win32.
  for (const winUnsafe of [
    'Get-ChildItem env:',
    'Get-ChildItem -Path:env:',
    'Get-Content -LiteralPath:C:\\secret.txt',
    'Get-Content -Wait log.txt',
    'type C:\\secret.txt',
    'type \\\\server\\share\\a.txt',
    'type C:secret.txt',
    'cat notes.md:stream',
    'Invoke-WebRequest https://example.com',
    'Remove-Item notes.md',
  ]) {
    assert.equal(await isAutoAllowedProjectCommand(winUnsafe, project, undefined, 'win32'), false, winUnsafe);
  }
});
