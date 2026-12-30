import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  agentCliEnv,
  agentCliSearchDirs,
  agentCliExecutableCandidates,
  agentCliVersion,
  isWindowsLaunchableAgentCliPath,
  parseAgentCliVersion,
  resolveAgentCli,
  resolveAgentCliWithLoginShell,
  resolveNativeAgentCli,
} from '../agent-cli.ts';
import { agentCliLaunch } from '../agent-cli-launch.ts';

test('an isolated validation home cannot discover host CLIs or start a login shell', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-isolated-cli-'));
  const fixtureHome = path.join(root, 'home');
  const hostBin = path.join(root, 'host-bin');
  fs.mkdirSync(hostBin, { recursive: true });
  const name = `stashbase-probe-${process.pid}`;
  const executable = path.join(hostBin, process.platform === 'win32' ? `${name}.exe` : name);
  fs.writeFileSync(executable, 'must never run', { mode: 0o755 });
  t.mock.method(os, 'homedir', () => fixtureHome);
  const keys = ['PATH', 'SHELL', 'STASHBASE_ISOLATED_AGENTS'];
  const previous = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = hostBin;
  process.env.SHELL = executable;
  delete process.env.STASHBASE_ISOLATED_AGENTS;
  const spec = { name, envNames: [], logLabel: 'Fixture' };
  assert.equal(resolveAgentCli(spec), executable, 'the host installation is discoverable normally');
  process.env.STASHBASE_ISOLATED_AGENTS = '1';
  assert.equal(resolveAgentCli(spec), null);
  assert.equal(await resolveAgentCliWithLoginShell(spec), null);
  const local = path.join(fixtureHome, '.local', 'bin', path.basename(executable));
  fs.mkdirSync(path.dirname(local), { recursive: true });
  fs.copyFileSync(executable, local);
  assert.equal(await resolveAgentCliWithLoginShell(spec), local, 'explicit fixture installations still work');
});

test('an agent CLI never inherits the token that grants dropped files', (t) => {
  const previous = process.env.STASHBASE_EXTERNAL_FILE_TOKEN;
  process.env.STASHBASE_EXTERNAL_FILE_TOKEN = 'main-only';
  t.after(() => {
    if (previous === undefined) delete process.env.STASHBASE_EXTERNAL_FILE_TOKEN;
    else process.env.STASHBASE_EXTERNAL_FILE_TOKEN = previous;
  });
  assert.equal(agentCliEnv().STASHBASE_EXTERNAL_FILE_TOKEN, undefined);
  assert.equal(agentCliEnv({ STASHBASE_EXTERNAL_FILE_TOKEN: 'passed' }).STASHBASE_EXTERNAL_FILE_TOKEN, undefined);
});

test('native installations win over npm copies, while explicit executable overrides still win', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cli-choice-'));
  t.mock.method(os, 'homedir', () => root);
  const previous = process.env.STASHBASE_TEST_AGENT_BIN;
  const previousLocalAppData = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
  try {
    for (const name of ['claude', 'codex']) {
      const file = process.platform === 'win32' ? `${name}.exe` : name;
      const native = path.join(root, '.local', 'bin', file);
      const npm = path.join(root, '.npm-global', 'bin', file);
      for (const candidate of [native, npm]) {
        fs.mkdirSync(path.dirname(candidate), { recursive: true });
        fs.writeFileSync(candidate, 'fixture', { mode: 0o755 });
      }
      const spec = { name, envNames: ['STASHBASE_TEST_AGENT_BIN'], logLabel: name };
      delete process.env.STASHBASE_TEST_AGENT_BIN;
      assert.equal(resolveAgentCli(spec), native, 'the native copy must be selected for new sessions');
      process.env.STASHBASE_TEST_AGENT_BIN = npm;
      assert.equal(resolveAgentCli(spec), npm, 'an explicit executable choice must stay authoritative');
      assert.equal(fs.readFileSync(npm, 'utf8'), 'fixture', 'discovery must preserve the npm copy');
    }
  } finally {
    if (previous === undefined) delete process.env.STASHBASE_TEST_AGENT_BIN;
    else process.env.STASHBASE_TEST_AGENT_BIN = previous;
    if (previousLocalAppData === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = previousLocalAppData;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a leftover npm shim in the native bin directory cannot satisfy native install verification', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cli-shim-'));
  t.mock.method(os, 'homedir', () => root);
  const bin = path.join(root, '.local', 'bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  fs.mkdirSync(path.dirname(bin), { recursive: true });
  fs.writeFileSync(bin, '#!/bin/sh\nnode "$basedir/../node_modules/@anthropic-ai/claude-code/cli.js" "$@"\n', { mode: 0o755 });
  try {
    assert.equal(resolveNativeAgentCli('claude'), null);
    assert.equal(fs.existsSync(bin), true, 'the npm shim remains untouched');
    fs.rmSync(bin);
    fs.mkdirSync(bin);
    assert.equal(resolveNativeAgentCli('claude'), null, 'an executable directory is not a launcher');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows agent CLI discovery prefers launchable shims over extensionless npm files', () => {
  assert.deepEqual(agentCliExecutableCandidates('codex', 'win32'), [
    'codex.exe',
    'codex.cmd',
    'codex.bat',
    'codex.com',
    'codex',
  ]);
  assert.equal(isWindowsLaunchableAgentCliPath('C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex'), false);
  assert.equal(isWindowsLaunchableAgentCliPath('C:\\Users\\Alice\\AppData\\Roaming\\npm\\codex.cmd'), true);
});

test('non-Windows agent CLI discovery keeps bare command lookup', () => {
  assert.deepEqual(agentCliExecutableCandidates('codex', 'darwin'), ['codex']);
  assert.ok(agentCliSearchDirs('darwin', {}, '/Users/test').includes('/opt/homebrew/bin'));
  assert.ok(!agentCliSearchDirs('linux', {}, '/home/test').includes('/opt/homebrew/bin'));
});

test('desktop discovery without SHELL consults the login shell for version-managed CLIs', {
  skip: process.platform === 'win32',
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-login-shell-'));
  const shell = path.join(root, 'login-shell');
  const executable = path.join(root, 'version-managed-cli');
  const name = `stashbase-lookup-${process.pid}`;
  const original = { SHELL: process.env.SHELL, STASHBASE_ISOLATED_AGENTS: process.env.STASHBASE_ISOLATED_AGENTS };
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  delete process.env.SHELL;
  delete process.env.STASHBASE_ISOLATED_AGENTS;
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(shell, `#!/bin/sh
[ "$4" = "command -v ${name}" ] || exit 1
echo "\${0%/*}/version-managed-cli"
`, { mode: 0o755 });
  const account = os.userInfo();
  t.mock.method(os, 'userInfo', () => ({ ...account, shell }));
  assert.equal(await resolveAgentCliWithLoginShell({ name, envNames: [], logLabel: 'Fixture' }), executable);
});

test('agent CLI version parsing reads the release number out of either provider format', () => {
  assert.equal(parseAgentCliVersion('2.1.220 (Claude Code)'), '2.1.220');
  assert.equal(parseAgentCliVersion('codex-cli 0.104.0\n'), '0.104.0');
  assert.equal(parseAgentCliVersion('Claude Code'), null);
});

test('version checks are asynchronous and coalesce concurrent readers', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-slow-version-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, '#!/bin/sh\nsleep 0.2\necho "2.1.300 (Claude Code)"\n', { mode: 0o755 });
  let settled = false;
  const version = agentCliVersion(file).then((value) => { settled = true; return value; });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(settled, false, 'the shared server remains responsive during --version');
  assert.equal(await version, '2.1.300');
});

test('agent CLI version is read once per executable change and never for a missing file', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cli-version-'));
  const file = path.join(dir, 'claude');
  fs.writeFileSync(file, '#!/bin/sh\n');
  let reads = 0;
  const read = () => `2.1.${++reads}`;
  try {
    assert.deepEqual(await Promise.all([agentCliVersion(file, read), agentCliVersion(file, read)]), ['2.1.1', '2.1.1']);
    assert.equal(await agentCliVersion(file, read), '2.1.1', 'the listing is polled; the executable is not re-run');
    const later = new Date(Date.now() + 5_000);
    fs.utimesSync(file, later, later);
    assert.equal(await agentCliVersion(file, read), '2.1.2', 'an updater replacing the file in place is seen');
    assert.equal(await agentCliVersion(path.join(dir, 'missing'), read), null);
    assert.equal(reads, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a Windows npm launcher under a profile path with a space starts through cmd.exe intact', () => {
  const shim = 'C:\\Users\\Jane Doe\\AppData\\Roaming\\npm\\codex.cmd';
  assert.deepEqual(agentCliLaunch(shim, ['login', 'status'], 'win32', 'C:\\Windows\\system32\\cmd.exe'), {
    command: 'C:\\Windows\\system32\\cmd.exe',
    args: ['/d', '/s', '/c', '"C:\\Users\\Jane^ Doe\\AppData\\Roaming\\npm\\codex.cmd ^^^"login^^^" ^^^"status^^^""'],
    windowsVerbatimArguments: true,
  });
  // Quotes and cmd metacharacters in an argument survive both cmd passes.
  assert.equal(
    agentCliLaunch('C:\\npm\\claude.CMD', ['{"a":"b & c"}'], 'win32', 'cmd.exe').args[3],
    '"C:\\npm\\claude.CMD ^^^"{\\^^^"a\\^^^":\\^^^"b^^^ ^^^&^^^ c\\^^^"}^^^""',
  );
});

test('executables and POSIX commands start directly with their own arguments', () => {
  assert.deepEqual(agentCliLaunch('C:\\Users\\Jane Doe\\.local\\bin\\claude.exe', ['auth', 'status'], 'win32'), {
    command: 'C:\\Users\\Jane Doe\\.local\\bin\\claude.exe',
    args: ['auth', 'status'],
  });
  assert.deepEqual(agentCliLaunch('/Users/jane doe/.local/bin/codex.cmd', ['login'], 'darwin'), {
    command: '/Users/jane doe/.local/bin/codex.cmd',
    args: ['login'],
  });
});

test('async CLI discovery matches sync precedence without blocking on sync filesystem calls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-async-cli-'));
  const home = path.join(root, 'home');
  const pathBin = path.join(root, 'path-bin');
  fs.mkdirSync(pathBin, { recursive: true });
  const name = 'claude';
  const file = process.platform === 'win32' ? `${name}.exe` : name;
  const nativeShim = path.join(home, '.local', 'bin', file);
  // Global install directories precede PATH and may contain a real Claude.
  const pathSpecName = `stashbase-path-fixture-${process.pid}`;
  const pathCopy = path.join(pathBin, process.platform === 'win32' ? `${pathSpecName}.exe` : pathSpecName);
  fs.mkdirSync(path.dirname(nativeShim), { recursive: true });
  // Place an npm shim in `.local/bin` so native verification skips it and falls through to PATH.
  fs.writeFileSync(nativeShim, '#!/bin/sh\nnode "$basedir/../node_modules/@anthropic-ai/claude-code/cli.js" "$@"\n', { mode: 0o755 });
  fs.writeFileSync(pathCopy, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

  t.mock.method(os, 'homedir', () => home);
  const keys = ['PATH', 'LOCALAPPDATA', 'STASHBASE_ISOLATED_AGENTS', 'STASHBASE_ASYNC_TEST_BIN'] as const;
  const previous = keys.map((key) => [key, process.env[key]] as const);
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = pathBin;
  process.env.LOCALAPPDATA = path.join(root, 'AppData', 'Local');
  delete process.env.STASHBASE_ISOLATED_AGENTS;
  delete process.env.STASHBASE_ASYNC_TEST_BIN;

  const spec = { name, envNames: ['STASHBASE_ASYNC_TEST_BIN'], logLabel: 'Claude' };
  const expected = resolveAgentCli(spec);
  assert.equal(expected, nativeShim, 'PATH fallback finds the shim after native check rejects it as npm');

  const pathSpec = { ...spec, name: pathSpecName };
  assert.equal(resolveAgentCli(pathSpec), pathCopy);

  // Verify both discovery paths avoid synchronous filesystem calls.
  const syncAccess = t.mock.method(fs, 'accessSync', () => { throw new Error('unexpected accessSync'); });
  const syncStat = t.mock.method(fs, 'statSync', () => { throw new Error('unexpected statSync'); });
  const syncRealpath = t.mock.method(fs, 'realpathSync', () => { throw new Error('unexpected realpathSync'); });
  const syncReadFile = t.mock.method(fs, 'readFileSync', () => { throw new Error('unexpected readFileSync'); });

  assert.equal(await resolveAgentCliWithLoginShell(spec), nativeShim);
  assert.equal(await resolveAgentCliWithLoginShell(pathSpec), pathCopy);
  process.env.STASHBASE_ASYNC_TEST_BIN = pathCopy;
  assert.equal(await resolveAgentCliWithLoginShell(spec), pathCopy);
  assert.equal(syncAccess.mock.callCount(), 0);
  assert.equal(syncStat.mock.callCount(), 0);
  assert.equal(syncRealpath.mock.callCount(), 0);
  assert.equal(syncReadFile.mock.callCount(), 0);
});

test('async CLI discovery honors AbortSignal mid-search', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-async-abort-'));
  t.mock.method(os, 'homedir', () => root);
  const previousPath = process.env.PATH;
  const previousIsolated = process.env.STASHBASE_ISOLATED_AGENTS;
  t.after(() => {
    if (previousPath === undefined) delete process.env.PATH; else process.env.PATH = previousPath;
    if (previousIsolated === undefined) delete process.env.STASHBASE_ISOLATED_AGENTS;
    else process.env.STASHBASE_ISOLATED_AGENTS = previousIsolated;
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.PATH = [path.join(root, 'a'), path.join(root, 'b')].join(path.delimiter);
  delete process.env.STASHBASE_ISOLATED_AGENTS;

  const controller = new AbortController();
  const originalAccess = fs.promises.access.bind(fs.promises);
  t.mock.method(fs.promises, 'access', async (...args: Parameters<typeof fs.promises.access>) => {
    controller.abort(new Error('probe cancelled'));
    return originalAccess(...args);
  });

  await assert.rejects(
    resolveAgentCliWithLoginShell({ name: `stashbase-missing-${process.pid}`, envNames: [], logLabel: 'Fixture' }, undefined, controller.signal),
    /probe cancelled/,
  );
});
