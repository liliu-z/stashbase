import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { mock } from 'node:test';
import { agentCliSearchDirs, resolveAgentCli, resolveAgentCliWithLoginShell } from '../agent-cli.ts';
import { AgentAuthenticationRequiredError } from '../agent-setup-diagnostic.ts';
import {
  AgentBootstrapCoordinator,
  AgentSetupBusyError,
  agentSupportsInAppUpdate,
  type AgentBootstrapDependencies,
} from '../agent-bootstrap-coordinator.ts';
import {
  agentIsAuthenticated,
  agentSignInUrl,
  claudeBrowserOpenerContent,
  inspectCapturedSignInUrl,
  loginToAgent,
  nativeAgentAuthState,
  validatedCapturedSignInUrl,
} from '../agent-auth-flow.ts';
import {
  agentPowerShellBootstrapWrapper,
  CLAUDE_PS1_BOOTSTRAP,
  CODEX_PS1_BOOTSTRAP,
  installClaude,
  installCodex,
  resolveClaudeInstallerShell,
  resolveCodexInstallerShell,
  verifyAgentExecutable,
  windowsUserPathRepairScript,
} from '../agent-install-scripts.ts';
import {
  agentBootstrapCoordinator,
  updateAgentBootstrap,
} from '../agent-runtime-installer.ts';
import {
  consumeAgentSetupFailure,
  consumeAgentTurnFailure,
  getAgentRuntimeDebugState,
  agentInstallerTempRoot,
  setAgentRuntimeDebugState,
  simulatedTurnFailureScript,
  type AgentTurnFailureSimulation,
} from '../agent-runtime-paths.ts';

function fakeDependencies(overrides: Partial<AgentBootstrapDependencies> = {}) {
  let installed = false;
  let authenticated = true;
  let configured = 0;
  const dependencies: AgentBootstrapDependencies = {
    resolveExecutable: () => installed ? '/managed/codex' : null,
    resolveNativeExecutable: () => installed ? '/managed/codex' : null,
    installRuntime: async (_id, update) => {
      update({ progress: 0.5, message: 'Downloading… 50%' });
      await Promise.resolve();
      installed = true;
    },
    verifyExecutable: async () => {},
    isAuthenticated: () => authenticated,
    login: async () => { authenticated = true; },
    configureMcp: () => { configured += 1; },
    consumeFailure: () => false,
    ...overrides,
  };
  return {
    dependencies,
    configured: () => configured,
  };
}

async function prepare(coordinator: AgentBootstrapCoordinator, id: 'codex' | 'claude') {
  coordinator.begin(id);
  return coordinator.wait(id);
}

async function connect(coordinator: AgentBootstrapCoordinator, id: 'codex' | 'claude', options?: { probeLoginShell?: boolean; source?: 'startup' }) {
  coordinator.connectIfInstalled(id, options);
  return coordinator.wait(id);
}

test('a concurrent Update cannot be acknowledged by an unrelated login', async () => {
  let complete!: () => void;
  let installs = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/old/codex',
    resolveNativeExecutable: () => '/old/codex',
    login: () => new Promise<void>((resolve) => { complete = resolve; }),
    installRuntime: async () => { installs++; },
  }).dependencies);
  coordinator.login('codex');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.throws(() => coordinator.update('codex'), /already.*signing in/i);
  complete();
  await coordinator.wait('codex');
  coordinator.update('codex');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
  assert.equal(installs, 1);
});

test('a timed out installer is retired before Retry starts a new installation', async () => {
  let installs = 0;
  let retired = false;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/native/claude',
    resolveNativeExecutable: () => '/native/claude',
    installRuntime: async (_id, _update, signal) => {
      if (++installs > 1) { assert.equal(retired, true); return; }
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      retired = true;
      signal.throwIfAborted();
    },
  }).dependencies, { installationTimeoutMs: 20 });
  coordinator.update('claude');
  const failed = await coordinator.wait('claude');
  assert.match(failed.failure?.message ?? '', /timed out/i);
  assert.equal(failed.failure?.retryAction, 'update');
  coordinator.update('claude');
  assert.equal((await coordinator.wait('claude')).phase, 'ready');
  assert.equal(installs, 2);
});

test('Claude sign-in checks and browser login use the selected CLI and keep readiness gated',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-claude-auth-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const executable = path.join(root, 'claude');
    fs.writeFileSync(executable, `#!/bin/sh
if [ "$1 $2" = 'auth status' ]; then
  if [ -f '${root}/signed-in' ]; then echo '{"loggedIn":true}'; else echo '{"loggedIn":false}'; exit 1; fi
elif [ "$1 $2" = 'auth login' ]; then touch '${root}/signed-in'
else exit 42; fi
`, { mode: 0o755 });
    const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
      resolveExecutable: () => executable,
      isAuthenticated: agentIsAuthenticated,
      login: loginToAgent,
    }).dependencies);
    assert.equal((await prepare(coordinator, 'claude')).failure?.code, 'authentication-required');
    coordinator.login('claude');
    assert.equal((await coordinator.wait('claude')).phase, 'ready');
  });

test('native credential rejection requires a new login even when a later status reads cached sign-in',
  { skip: process.platform === 'win32' }, async (t) => {
    for (const id of ['claude', 'codex'] as const) {
      for (const mixedSignedOut of [false, true]) {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-refused-'));
        t.after(() => fs.rmSync(root, { recursive: true, force: true }));
        const executable = path.join(root, id);
        const statusCommand = id === 'claude' ? 'auth status' : 'login status';
        const loginCommand = id === 'claude' ? 'auth login' : 'login ';
        const signedOut = mixedSignedOut ? (id === 'claude' ? '{"loggedIn":false}' : 'Not logged in') : '';
        const signedIn = id === 'claude' ? `echo '{"loggedIn":true}'` : `echo 'Logged in using ChatGPT' >&2`;
        fs.writeFileSync(executable, `#!/bin/sh
if [ "$1 $2" = '${statusCommand}' ]; then
  if [ -f '${root}/cached-sign-in' ]; then ${signedIn}; exit 0; fi
  echo '${signedOut}'
  echo 'API Error: 401 {"error":{"type":"authentication_error","message":"OAuth access token is invalid"}}' >&2
  exit 1
elif [ "$1 $2" = '${loginCommand}' ]; then touch '${root}/login-ran'
else exit 42; fi
`, { mode: 0o755 });
        const fixture = fakeDependencies({
          resolveExecutable: () => executable,
          isAuthenticated: agentIsAuthenticated,
          login: loginToAgent,
        });
        const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
        const refused = await connect(coordinator, id, { source: 'startup' });
        assert.equal(refused.failure?.code, 'authentication-required');
        assert.equal(refused.failure?.retryAction, 'login');
        assert.match(refused.failure?.message ?? '', /401.*OAuth access token is invalid/);
        assert.equal(coordinator.isExpectedSignOut(id, refused), false, 'an explicit refusal is not ordinary signed-out startup');
        assert.equal(fs.existsSync(path.join(root, 'login-ran')), false, 'a status check never launches login');
        fs.writeFileSync(path.join(root, 'cached-sign-in'), '');
        assert.equal((await prepare(coordinator, id)).failure?.code, 'authentication-required');
        assert.equal(fixture.configured(), 0, 'a cached sign-in cannot erase the provider refusal');
        coordinator.login(id);
        assert.equal((await coordinator.wait(id)).phase, 'ready');
        assert.equal(fs.existsSync(path.join(root, 'login-ran')), true, 'explicit sign-in must run the browser login');
        assert.equal(fixture.configured(), 1);
        assert.equal((await connect(coordinator, id)).phase, 'ready');
      }
    }
  });

test('unanswered native sign-in checks retain check recovery instead of requesting a new login',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-auth-check-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    // A path's digits are not provider output and cannot establish an HTTP 401.
    const executable = path.join(root, 'claude-401');
    for (const message of ['fetch failed: ECONNRESET', 'OAuth service unavailable: 503', 'unknown command: auth status']) {
      fs.writeFileSync(executable, `#!/bin/sh\necho '${message}' >&2\nexit 1\n`, { mode: 0o755 });
      const fixture = fakeDependencies({ resolveExecutable: () => executable, isAuthenticated: agentIsAuthenticated });
      const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
      const failed = await connect(coordinator, 'claude');
      assert.equal(failed.failure?.code, 'authentication-check-failed');
      assert.equal(failed.failure?.retryAction, 'bootstrap');
      assert.ok(failed.failure?.message.includes(message));
      assert.equal(fixture.configured(), 0);
    }

    // A CLI terminated by a signal (e.g. SIGILL on an unsupported CPU) reports
    // the signal name instead of a generic "exit unknown".
    fs.writeFileSync(executable, '#!/bin/sh\nkill -TERM $$\n', { mode: 0o755 });
    const signaledFixture = fakeDependencies({ resolveExecutable: () => executable, isAuthenticated: agentIsAuthenticated });
    const signaled = await connect(new AgentBootstrapCoordinator(signaledFixture.dependencies), 'claude');
    assert.equal(signaled.failure?.code, 'authentication-check-failed');
    assert.match(signaled.failure?.message ?? '', /signal SIGTERM/);
  });

test('installer failures retain stdout and network cause diagnostics', { skip: process.platform === 'win32' }, async (t) => {
  for (const install of [installClaude, installCodex]) {
    t.mock.method(globalThis, 'fetch', async () => new Response("echo 'EACCES: cannot write native launcher'\nexit 13\n"));
    await assert.rejects(install(() => {}, new AbortController().signal), /EACCES.*native launcher/);
    t.mock.restoreAll();
    t.mock.method(globalThis, 'fetch', async () => {
      throw new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo failed'), { code: 'ENOTFOUND' }) });
    });
    await assert.rejects(install(() => {}, new AbortController().signal), /Download.*(?:claude.ai|chatgpt.com).*ENOTFOUND/s);
    t.mock.restoreAll();
  }
});

test('the production installer process is killed on deadline before Retry', { skip: process.platform === 'win32' }, async (t) => {
  let attempts = 0;
  let pid = 0;
  t.mock.method(globalThis, 'fetch', async () => new Response(++attempts === 1
    ? 'echo $$\nwhile :; do sleep 1; done\n' : 'exit 0\n'));
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/native/codex',
    resolveNativeExecutable: () => '/native/codex',
    installRuntime: (_id, update, signal) => installCodex((next) => {
      if (/^\d+$/.test(next.message ?? '')) pid = Number(next.message);
      update(next);
    }, signal, { resolveInstalledExecutable: () => '/native/codex', verifyExecutable: () => {} }),
  }).dependencies, { installationTimeoutMs: 250 });
  coordinator.update('codex');
  assert.match((await coordinator.wait('codex')).failure?.message ?? '', /timed out/);
  assert.ok(pid > 0);
  assert.throws(() => process.kill(-pid, 0), { code: 'ESRCH' });
  coordinator.update('codex');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
  assert.equal(attempts, 2);
});

test('missing runtime moves through install and MCP configuration to ready', async () => {
  const fake = fakeDependencies();
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  assert.equal(coordinator.begin('codex').phase, 'configuring');
  const settled = await coordinator.wait('codex');

  assert.equal(settled.phase, 'ready');
  assert.equal(settled.progress, 1);
  assert.equal(fake.configured(), 1);
});

test('existing runtime skips download but still ensures MCP configuration', async () => {
  let installs = 0;
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => '/system/claude',
    installRuntime: async () => { installs += 1; },
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  assert.equal((await prepare(coordinator, 'claude')).phase, 'ready');
  assert.equal(installs, 0);
  assert.equal(configured, 1);
});

test('Update installs the native runtime over an npm or native selection and reconnects using that copy', async () => {
  for (const id of ['claude', 'codex'] as const) {
    for (const source of ['npm', 'native']) {
      let executable = `/${source}/${id}`;
      let installs = 0;
      let configured = 0;
      const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
        resolveExecutable: () => executable,
        resolveNativeExecutable: () => executable.startsWith('/native/') ? executable : null,
        installRuntime: async (installedId) => {
          assert.equal(installedId, id);
          installs++;
          executable = `/native/${id}`;
        },
        isAuthenticated: (_id, selected) => { assert.equal(selected, `/native/${id}`); return true; },
        configureMcp: () => { configured++; },
      }).dependencies);
      coordinator.update(id);
      assert.equal((await coordinator.wait(id)).phase, 'ready');
      assert.equal(installs, 1);
      assert.equal(configured, 1);
    }
  }
});

test('a failed native update retries installation instead of silently reconnecting the old runtime', async () => {
  let installs = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/npm/claude',
    installRuntime: async () => { installs++; throw new Error('Download failed'); },
  }).dependencies);
  for (let attempt = 1; attempt <= 2; attempt++) {
    coordinator.update('claude');
    const status = await coordinator.wait('claude');
    assert.equal(status.failure?.retryAction, 'update');
    assert.match(status.failure?.message ?? '', /Download failed/);
    assert.equal(installs, attempt);
  }
});

test('retrying a failed first install reruns the installer when the partial executable cannot run', async () => {
  let executable: string | null = null;
  let installs = 0;
  let configured = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => executable,
    resolveNativeExecutable: () => executable,
    installRuntime: async () => {
      executable = '/native/claude';
      if (++installs === 1) throw new Error('Downloaded executable did not pass verification');
    },
    verifyExecutable: async () => {
      if (installs === 1) throw new Error('partial copy');
    },
    configureMcp: () => { configured++; },
  }).dependencies);
  coordinator.begin('claude');
  assert.equal((await coordinator.wait('claude')).failure?.retryAction, 'bootstrap');
  assert.equal(configured, 0);
  coordinator.begin('claude');
  assert.equal((await coordinator.wait('claude')).phase, 'ready');
  assert.equal(installs, 2);
  assert.equal(configured, 1);
});

test('retrying a failed install uses an executable that runs instead of downloading again', async () => {
  let executable: string | null = null;
  let installs = 0;
  const verified: string[] = [];
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => executable,
    resolveNativeExecutable: () => null,
    installRuntime: async () => {
      installs++;
      throw new Error('installation timed out after 8 minutes');
    },
    verifyExecutable: async (_id, candidate) => { verified.push(candidate); },
  }).dependencies);
  coordinator.begin('codex');
  assert.equal((await coordinator.wait('codex')).failure?.stage, 'installation');
  // Installed meanwhile through npm, outside StashBase.
  executable = '/npm/codex';
  coordinator.begin('codex');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
  assert.equal(installs, 1);
  assert.deepEqual(verified, ['/npm/codex']);
});

test('the first explicit connection repairs a broken discovered CLI, with or without an earlier startup check', async () => {
  for (const id of ['claude', 'codex', 'antigravity'] as const) {
    for (const checkedAtStartup of [false, true]) {
      let native: string | null = null;
      let installs = 0;
      const old = `/npm/${id}`;
      const verified: string[] = [];
      const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
        resolveExecutable: () => native ?? old,
        resolveNativeExecutable: () => native,
        installRuntime: async () => { installs++; native = `/home/.local/bin/${id}`; },
        verifyExecutable: async (_id, candidate) => {
          verified.push(candidate);
          if (candidate !== native) throw new Error('The launcher has no platform binary.');
        },
        isAuthenticated: (_id, candidate) => {
          if (candidate !== native) throw new Error('Cannot run the discovered CLI.');
          return true;
        },
      }).dependencies);
      if (checkedAtStartup) {
        coordinator.connectIfInstalled(id);
        assert.equal((await coordinator.wait(id)).failure?.retryAction, 'bootstrap',
          'a broken CLI must offer repair, not another login');
      }
      assert.equal(installs, 0, 'discovery alone never authorizes installation');
      coordinator.begin(id);
      assert.equal((await coordinator.wait(id)).phase, 'ready', `${id}: startup=${checkedAtStartup}`);
      assert.equal(installs, 1, 'the first explicit Connect repairs the installation');
      assert.deepEqual(verified, checkedAtStartup && id === 'antigravity' ? [old, old] : [old]);
    }
  }
});

test('native installation cannot report success while discovery still selects the npm copy', async () => {
  let configured = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/npm/claude',
    resolveNativeExecutable: () => '/native/claude',
    installRuntime: async () => {},
    configureMcp: () => { configured++; },
  }).dependencies);
  coordinator.update('claude');
  const status = await coordinator.wait('claude');
  assert.equal(status.phase, 'failed');
  assert.equal(status.failure?.stage, 'installation');
  assert.equal(status.failure?.retryAction, 'update');
  assert.equal(configured, 0);
});

test('native update cancellation keeps the old runtime and prevents MCP configuration', async () => {
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  let configured = false;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/npm/claude',
    installRuntime: async (_id, _update, signal) => {
      entered();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
    configureMcp: () => { configured = true; },
  }).dependencies);
  coordinator.update('claude');
  await started;
  assert.deepEqual(await coordinator.cancelAll(), ['claude']);
  assert.equal(coordinator.status('claude').phase, 'failed');
  assert.equal(configured, false);
});

test('production first connection and update run installer scripts, select native output, and preserve broken npm copies',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-native-update-'));
    t.mock.method(os, 'homedir', () => root);
    const keys = ['HOME', 'STASHBASE_LOCAL_DATA_ROOT', 'STASHBASE_CLAUDE_BIN', 'CLAUDE_CODE_BIN',
      'STASHBASE_CODEX_BIN', 'CODEX_CLI_BIN', 'CODEX_CLI_PATH'];
    const previous = new Map(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) delete process.env[key];
    process.env.HOME = root;
    process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'app-data');
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
      requests.push(url);
      const id = url === 'https://claude.ai/install.sh' ? 'claude' : 'codex';
      const statusCommand = id === 'claude' ? 'auth status' : 'login status';
      const signedInLine = id === 'claude' ? `echo '{"loggedIn":true}'` : `echo 'Logged in using ChatGPT' >&2`;
      return new Response(`#!/bin/sh
set -eu
mkdir -p "$HOME/.local/bin"
cat > "$HOME/.local/bin/${id}" <<'CLI'
#!/bin/sh
if [ "$1 $2" = '${statusCommand}' ]; then ${signedInLine}; exit 0; fi
echo '9.9.9'
CLI
chmod +x "$HOME/.local/bin/${id}"
`);
    });
    try {
      for (const id of ['claude', 'codex'] as const) {
        const old = path.join(root, '.npm-global', 'bin', id);
        fs.mkdirSync(path.dirname(old), { recursive: true });
        const original = '#!/bin/sh\necho "npm copy must not run during update" >&2\nexit 71\n';
        fs.writeFileSync(old, original, { mode: 0o755 });
        for (const action of ['bootstrap', 'update']) {
          fs.rmSync(path.join(root, '.local/bin', id), { force: true });
          if (action === 'bootstrap') agentBootstrapCoordinator.begin(id);
          else updateAgentBootstrap(id);
          const status = await agentBootstrapCoordinator.wait(id);
          assert.equal(status.phase, 'ready', `${id} ${action}: ${JSON.stringify(status)}`);
          assert.equal(resolveAgentCli({ name: id, envNames: [], logLabel: id }), path.join(root, '.local/bin', id));
          assert.equal(fs.readFileSync(old, 'utf8'), original);
        }
      }
      assert.deepEqual(requests, [
        'https://claude.ai/install.sh', 'https://claude.ai/install.sh',
        'https://chatgpt.com/codex/install.sh', 'https://chatgpt.com/codex/install.sh',
      ]);
      assert.match(fs.readFileSync(path.join(root, '.claude.json'), 'utf8'), /stashbase/);
      assert.match(fs.readFileSync(path.join(root, '.codex/config.toml'), 'utf8'), /stashbase/);
      process.env.STASHBASE_CLAUDE_BIN = path.join(root, '.npm-global/bin/claude');
      assert.equal(agentSupportsInAppUpdate('claude'), false);
      assert.throws(() => updateAgentBootstrap('claude'), /executable override/);
      assert.equal(requests.length, 4, 'an explicit override is not silently bypassed by another installation');
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

test('installed Codex stops at a distinct authentication failure before MCP configuration', async () => {
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    isAuthenticated: () => false,
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  const status = await prepare(coordinator, 'codex');

  assert.equal(status.phase, 'failed');
  assert.equal(status.failure?.stage, 'authentication');
  assert.equal(status.failure?.code, 'authentication-required');
  assert.equal(status.failure?.manualRecovery, undefined);
  assert.match(status.failure?.message ?? '', /installed.*not signed in/i);
  assert.equal(configured, 0);
});

test('Codex browser login uses the discovered executable and resumes MCP preparation', async () => {
  let authenticated = false;
  let configured = 0;
  let loginExecutable = '';
  let completeLogin!: () => void;
  const fake = fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    isAuthenticated: () => authenticated,
    login: async (_id, executable) => {
      loginExecutable = executable;
      await new Promise<void>((resolve) => { completeLogin = resolve; });
      authenticated = true;
    },
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);
  assert.equal((await prepare(coordinator, 'codex')).failure?.stage, 'authentication');

  // StashBase's own check comes first; only the browser step is the reader's.
  assert.equal(coordinator.login('codex').phase, 'configuring');
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loginExecutable, '/managed/codex');
  completeLogin();
  const settled = await coordinator.wait('codex');

  assert.equal(settled.phase, 'ready');
  assert.equal(configured, 1);
});

test('Codex authentication commands use the selected executable', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-auth-test-'));
  const executable = path.join(root, 'codex');
  fs.writeFileSync(executable, [
    '#!/bin/sh',
    'if [ "$1 $2" = "login status" ]; then echo "Not logged in" >&2; exit 1; fi',
    'if [ "$1" = "login" ]; then exit 0; fi',
    'exit 9',
    '',
  ].join('\n'));
  fs.chmodSync(executable, 0o755);
  try {
    assert.equal(await agentIsAuthenticated('codex', executable), false);
    await loginToAgent('codex', executable, new AbortController().signal);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** A POSIX stand-in for a CLI whose `login status` reads a marker file and
 * whose `login` runs the given body. */
function fakeLoginCli(t: { after(fn: () => void): void }, login: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const executable = path.join(root, 'codex');
  fs.writeFileSync(executable, [
    '#!/bin/sh',
    `if [ "$1 $2" = "login status" ]; then if [ -f '${root}/signed-in' ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi; echo "Not logged in" >&2; exit 1; fi`,
    `if [ "$1" = "login" ]; then touch '${root}/login-ran'; ${login}; fi`,
    'exit 9',
    '',
  ].join('\n'), { mode: 0o755 });
  return {
    executable,
    signIn: () => fs.writeFileSync(path.join(root, 'signed-in'), ''),
    loginRan: () => fs.existsSync(path.join(root, 'login-ran')),
  };
}

test('sign-in finishes when the CLI reads signed in although its login keeps waiting',
  { skip: process.platform === 'win32' }, async (t) => {
    const cli = fakeLoginCli(t, `touch "$(dirname "$0")/signed-in"; sleep 30`);
    const started = Date.now();
    await loginToAgent('codex', cli.executable, new AbortController().signal, {}, { pollMs: 20, exitGraceMs: 40 });
    assert.ok(cli.loginRan());
    assert.ok(Date.now() - started < 10_000);
  });

test('sign-in opens no browser for a CLI that is already signed in, unless the provider refused it',
  { skip: process.platform === 'win32' }, async (t) => {
    const cli = fakeLoginCli(t, 'exit 0');
    cli.signIn();
    await loginToAgent('codex', cli.executable, new AbortController().signal);
    assert.equal(cli.loginRan(), false);
    await loginToAgent('codex', cli.executable, new AbortController().signal, { reauthenticate: true });
    assert.equal(cli.loginRan(), true);
  });

test('a timed out sign-in offers the printed page and keeps its output without the attempt state',
  { skip: process.platform === 'win32' }, async (t) => {
    const cli = fakeLoginCli(t, `echo 'If your browser did not open, visit: https://auth.example.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback&state=secret-state'; sleep 30`);
    const urls: string[] = [];
    await assert.rejects(
      loginToAgent('codex', cli.executable, new AbortController().signal, {
        onSignInUrl: (url) => urls.push(url),
      }, { pollMs: 20, timeoutMs: 400 }),
      (error: Error & { stderr?: string }) => {
        assert.match(error.message, /timed out.*auth\.example\.com/s);
        assert.match(error.message, /Last output: .*visit: https:\/\/auth\.example\.com\/oauth\/authorize/);
        assert.doesNotMatch(`${error.message}${error.stderr}`, /secret-state/);
        return true;
      },
    );
    assert.deepEqual(urls, ['https://auth.example.com/oauth/authorize?redirect_uri=http%3A%2F%2Flocalhost%3A1%2Fcallback&state=secret-state']);
  });

test('only a printed page that finishes sign-in on this machine is offered, once it has fully arrived', () => {
  // Shapes the real CLIs print (Claude 2.1.280 and 2.1.351, Codex 0.160.0), attempt state elided.
  const claude = 'Opening browser to sign in…\nIf the browser didn\'t open, visit: https://claude.com/cai/oauth/authorize?code=true&client_id=c&response_type=code&redirect_uri=https%3A%2F%2Fplatform.claude.com%2Foauth%2Fcode%2Fcallback&state=s\nPaste code here if prompted > ';
  const codex = 'Starting local login server on http://localhost:1455.\nIf your browser did not open, navigate to this URL to authenticate:\n\nhttps://auth.openai.com/oauth/authorize?response_type=code&client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s\n';
  assert.equal(agentSignInUrl(claude), undefined);
  assert.equal(agentSignInUrl('If the browser didn\'t open, visit:\nhttps://claude.ai/oauth/authorize?opaque-attempt\nPaste code here if prompted > '), undefined);
  assert.equal(
    agentSignInUrl(codex),
    'https://auth.openai.com/oauth/authorize?response_type=code&client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback&state=s',
  );
  assert.equal(agentSignInUrl(codex.slice(0, codex.indexOf('&redirect_uri'))), undefined);

  // Captured BROWSER URLs classify complete loopback OAuth links, truncated `&`-split links,
  // opaque HTTPS links (which stay openable so upstream short links never wedge sign-in),
  // and invalid inputs.
  const fullClaudeUrl = 'https://claude.ai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Fcallback&state=s';
  assert.equal(validatedCapturedSignInUrl(`  ${fullClaudeUrl}  \r\n`), fullClaudeUrl);
  assert.deepEqual(inspectCapturedSignInUrl(fullClaudeUrl), { status: 'complete', url: fullClaudeUrl });
  assert.deepEqual(
    inspectCapturedSignInUrl('https://claude.com/cai/oauth/authorize?code=true'),
    { status: 'truncated', url: 'https://claude.com/cai/oauth/authorize?code=true' },
  );
  assert.deepEqual(
    inspectCapturedSignInUrl('https://claude.ai/login/short-code'),
    { status: 'opaque', url: 'https://claude.ai/login/short-code' },
  );
  assert.deepEqual(inspectCapturedSignInUrl('   '), { status: 'empty' });
  assert.deepEqual(inspectCapturedSignInUrl('http://localhost:4321/callback'), { status: 'invalid' });
  assert.equal(validatedCapturedSignInUrl('http://localhost:4321/callback'), undefined);
  assert.equal(validatedCapturedSignInUrl('https://user:pass@claude.ai/oauth/authorize'), undefined);
  assert.equal(validatedCapturedSignInUrl('https://claude.ai/oauth/authorize#frag'), undefined);
  assert.equal(validatedCapturedSignInUrl('https://claude.ai/oauth/authorize with space'), undefined);

  // Platform launcher scripts quote URLs safely, atomically record STASHBASE_SIGN_IN_URL_FILE,
  // honor STASHBASE_SIGN_IN_CAPTURE_ONLY=1, and reject non-HTTP(S) schemes before opening.
  const winScript = claudeBrowserOpenerContent('win32');
  assert.match(winScript, /setlocal DisableDelayedExpansion/);
  assert.match(winScript, /set "STASHBASE_URL=%~1"/);
  assert.match(winScript, /setlocal EnableDelayedExpansion/);
  assert.match(winScript, /STASHBASE_SIGN_IN_URL_FILE/);
  assert.match(winScript, /STASHBASE_SIGN_IN_CAPTURE_ONLY/);
  assert.match(winScript, /if \/i not "!STASHBASE_URL:~0,8!"=="https:\/\/"/);
  assert.match(winScript, /start "" "!STASHBASE_URL!"/);
  const macScript = claudeBrowserOpenerContent('darwin');
  assert.match(macScript, /STASHBASE_SIGN_IN_CAPTURE_ONLY/);
  assert.match(macScript, /https:\/\/\*\|http:\/\/\*\)/);
  assert.match(macScript, /exec open "\$1"/);
  const linuxScript = claudeBrowserOpenerContent('linux');
  assert.match(linuxScript, /STASHBASE_SIGN_IN_CAPTURE_ONLY/);
  assert.match(linuxScript, /exec xdg-open "\$1"/);
});

test('Claude sign-in captures its browser-callback URL through the BROWSER launcher and cleans up',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-claude-browser-'));
    const ownBrowser = process.env.BROWSER;
    const ownPath = process.env.PATH;
    t.after(() => {
      if (ownBrowser === undefined) delete process.env.BROWSER;
      else process.env.BROWSER = ownBrowser;
      if (ownPath === undefined) delete process.env.PATH;
      else process.env.PATH = ownPath;
      fs.rmSync(root, { recursive: true, force: true });
    });

    // Place `executable` beside stubbed `open`/`xdg-open` so `commandDir(executable)`
    // comes before `/usr/bin` in `agentCliPath` and never opens a real browser.
    const fakeBin = path.join(root, 'bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const openedLog = path.join(root, 'opened.txt');
    for (const cmd of ['open', 'xdg-open']) {
      const stub = path.join(fakeBin, cmd);
      fs.writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$1" >> ${JSON.stringify(openedLog)}\n`, { mode: 0o755 });
    }
    process.env.PATH = `${fakeBin}${path.delimiter}${ownPath ?? ''}`;

    const authUrl = 'https://claude.ai/oauth/authorize?code=true&client_id=c&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=a!b';
    const captureMeta = path.join(root, 'meta.txt');
    const executable = path.join(fakeBin, 'cli');
    fs.writeFileSync(executable, [
      '#!/bin/sh',
      `printf '%s\\n%s\\n' "\${BROWSER:-}" "\${STASHBASE_SIGN_IN_URL_FILE:-}" > ${JSON.stringify(captureMeta)}`,
      `if [ -n "\${BROWSER:-}" ] && [ -x "\${BROWSER}" ]; then "$BROWSER" ${JSON.stringify(authUrl)}; fi`,
      'sleep 0.35',
      'exit 0',
      '',
    ].join('\n'), { mode: 0o755 });

    delete process.env.BROWSER;
    const capturedUrls: string[] = [];
    const telemetrySnapshots: unknown[] = [];
    const startedEvents: unknown[] = [];
    await loginToAgent('claude', executable, new AbortController().signal, {
      onSignInStarted: (info) => startedEvents.push(info),
      onSignInUrl: (url) => capturedUrls.push(url),
      onSignInTelemetry: (summary) => telemetrySnapshots.push(summary),
    }, { isAuthenticated: async () => false, pollMs: 500 });

    const [seenBrowser, seenCaptureFile] = fs.readFileSync(captureMeta, 'utf8').split('\n');
    const expectedOpener = path.join(os.homedir(), '.stashbase', 'bin', 'stashbase-open-browser');
    assert.equal(seenBrowser, expectedOpener);
    assert.ok(seenCaptureFile && seenCaptureFile.endsWith('url.txt'));
    assert.equal(fs.existsSync(path.dirname(seenCaptureFile)), false, 'capture directory should be cleaned up on exit');
    assert.deepEqual(capturedUrls, [authUrl]);
    assert.equal(fs.readFileSync(openedLog, 'utf8').trim(), authUrl);
    assert.deepEqual(startedEvents, [undefined]);
    assert.equal((telemetrySnapshots.at(-1) as { browser_mode: string }).browser_mode, 'launcher_script');
    assert.equal((telemetrySnapshots.at(-1) as { url_capture: string }).url_capture, 'complete');
    assert.equal((telemetrySnapshots.at(-1) as { url_source: string }).url_source, 'launcher');

    // Desktop client handoff captures the URL without invoking open/xdg-open.
    fs.rmSync(openedLog, { force: true });
    capturedUrls.length = 0;
    telemetrySnapshots.length = 0;
    const clientStartedEvents: unknown[] = [];
    await loginToAgent('claude', executable, new AbortController().signal, {
      browserHandoff: 'client',
      onSignInStarted: (info) => clientStartedEvents.push(info),
      onSignInUrl: (url) => capturedUrls.push(url),
      onSignInTelemetry: (summary) => telemetrySnapshots.push(summary),
    }, { isAuthenticated: async () => false, pollMs: 500 });
    assert.deepEqual(capturedUrls, [authUrl]);
    assert.equal(fs.existsSync(openedLog), false, 'capture-only handoff must not invoke open/xdg-open');
    assert.deepEqual(clientStartedEvents, [{ clientOpensBrowser: true }]);
    assert.equal((telemetrySnapshots.at(-1) as { browser_mode: string }).browser_mode, 'client_handoff');
    assert.equal((telemetrySnapshots.at(-1) as { url_capture: string }).url_capture, 'complete');

    // Repeating login skips rewriting an unchanged launcher file.
    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(expectedOpener, pastTime, pastTime);
    const beforeMtime = fs.statSync(expectedOpener).mtimeMs;
    process.env.BROWSER = '   ';
    await loginToAgent('claude', executable, new AbortController().signal, {}, {
      isAuthenticated: async () => false, pollMs: 500,
    });
    assert.equal(fs.statSync(expectedOpener).mtimeMs, beforeMtime, 'unchanged launcher should not be rewritten');

    // Codex does not receive our BROWSER launcher; user-set BROWSER still wins for Claude.
    delete process.env.BROWSER;
    await loginToAgent('codex', executable, new AbortController().signal, {}, {
      isAuthenticated: async () => false, pollMs: 500,
    });
    assert.equal(fs.readFileSync(captureMeta, 'utf8').split('\n')[0], '');

    process.env.BROWSER = '/custom/browser';
    await loginToAgent('claude', executable, new AbortController().signal, {}, {
      isAuthenticated: async () => false, pollMs: 500,
    });
    assert.equal(fs.readFileSync(captureMeta, 'utf8').split('\n')[0], '/custom/browser');

    // Unwritable launcher path degrades gracefully instead of aborting login.
    delete process.env.BROWSER;
    const binDir = path.join(os.homedir(), '.stashbase', 'bin');
    fs.rmSync(binDir, { recursive: true, force: true });
    fs.writeFileSync(binDir, 'blocked');
    t.after(() => fs.rmSync(binDir, { recursive: true, force: true }));
    await loginToAgent('claude', executable, new AbortController().signal, {}, {
      isAuthenticated: async () => false, pollMs: 500,
    });
    assert.equal(fs.readFileSync(captureMeta, 'utf8').split('\n')[0], '');
  });

test('Claude sign-in on Windows opens its page through a launcher that shows the browser window',
  { skip: process.platform !== 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase login & test-'));
    const own = process.env.BROWSER;
    t.after(() => {
      if (own === undefined) delete process.env.BROWSER;
      else process.env.BROWSER = own;
      fs.rmSync(root, { recursive: true, force: true });
    });
    const executable = path.join(root, 'claude.cmd');
    fs.writeFileSync(executable, [
      '@echo off',
      '>"%~dp0browser.txt" echo "%BROWSER%"',
      '>"%~dp0urlfile.txt" echo "%STASHBASE_SIGN_IN_URL_FILE%"',
      'exit /b 0',
      '',
    ].join('\r\n'));
    const browserSeenByLogin = async (id: 'claude' | 'codex') => {
      await loginToAgent(id, executable, new AbortController().signal, {}, { isAuthenticated: async () => false });
      return fs.readFileSync(path.join(root, 'browser.txt'), 'utf8').trim().slice(1, -1);
    };
    delete process.env.BROWSER;
    const opener = await browserSeenByLogin('claude');
    assert.equal(opener, path.join(os.homedir(), '.stashbase', 'bin', 'stashbase-open-browser.cmd'));
    assert.equal(fs.readFileSync(opener, 'utf8'), claudeBrowserOpenerContent('win32'));
    const capturedFile = fs.readFileSync(path.join(root, 'urlfile.txt'), 'utf8').trim().slice(1, -1);
    assert.ok(capturedFile.endsWith('url.txt'));
    assert.equal(fs.existsSync(path.dirname(capturedFile)), false, 'capture directory should be cleaned up');
    // Whitespace-only BROWSER does not suppress the launcher.
    process.env.BROWSER = '   ';
    assert.equal(await browserSeenByLogin('claude'), opener);
    // Codex already shows its window.
    delete process.env.BROWSER;
    assert.equal(await browserSeenByLogin('codex'), '');
    process.env.BROWSER = 'C:\\their own\\browser.exe';
    assert.equal(await browserSeenByLogin('claude'), 'C:\\their own\\browser.exe');

    // Execute the generated Windows launcher directly in capture-only mode with
    // special OAuth characters (&, %, !) and spaces/& in the output path.
    const urlOut = path.join(root, 'captured url.txt');
    const fullUrl = 'https://claude.com/cai/oauth/authorize?code=true&client_id=cid&redirect_uri=http%3A%2F%2Flocalhost%3A54321%2Fcallback&state=a!b';
    // Expand the fixture values once, inside quotes, with delayed expansion off
    // so cmd does not interpret the OAuth query's &, % or ! before the launcher.
    const run = spawnSync('cmd.exe', [
      '/d', '/v:off', '/s', '/c', '""%STASHBASE_TEST_OPENER%" "%STASHBASE_TEST_URL%""',
    ], {
      env: {
        ...process.env,
        STASHBASE_TEST_OPENER: opener,
        STASHBASE_TEST_URL: fullUrl,
        STASHBASE_SIGN_IN_URL_FILE: urlOut,
        STASHBASE_SIGN_IN_CAPTURE_ONLY: '1',
      },
      windowsHide: true,
      windowsVerbatimArguments: true,
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.error?.message ?? run.stderr);
    assert.equal(fs.readFileSync(urlOut, 'utf8').trim(), fullUrl);
  });

test('a provider refusal makes the next sign-in reauthenticate until the runtime is ready again', async () => {
  const requests: boolean[] = [];
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    login: async (_id, _executable, _signal, options) => { requests.push(options.reauthenticate === true); },
  }).dependencies);
  coordinator.requireSignIn('codex', 'Your access token could not be refreshed.');
  coordinator.login('codex');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
  coordinator.login('codex');
  await coordinator.wait('codex');
  assert.deepEqual(requests, [true, false]);
});

test('a provider refusal survives an in-flight local status check and later rechecks until sign-in', async () => {
  let answer!: (authenticated: boolean) => void;
  let gate = new Promise<boolean>((resolve) => { answer = resolve; });
  const fixture = fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    isAuthenticated: () => gate,
  });
  const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
  coordinator.connectIfInstalled('codex');
  await new Promise<void>((resolve) => setImmediate(resolve));
  coordinator.requireSignIn('codex', 'workspace routing discovery unauthorized (401)');
  assert.equal(coordinator.status('codex').phase, 'configuring', 'keep the running check visible until it settles');
  answer(true);
  const refused = await coordinator.wait('codex');
  assert.equal(refused.failure?.code, 'authentication-required');
  assert.match(refused.failure?.message ?? '', /unauthorized \(401\)/);
  assert.equal(fixture.configured(), 0);
  gate = Promise.resolve(true);
  assert.equal((await connect(coordinator, 'codex')).failure?.code, 'authentication-required');
  coordinator.login('codex');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
});

test('the printed sign-in page reaches the status while the browser step runs', async () => {
  let finish!: () => void;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    login: async (_id, _executable, _signal, options) => {
      options.onSignInUrl?.('https://auth.example.com/oauth/authorize?state=1');
      await new Promise<void>((resolve) => { finish = resolve; });
    },
  }).dependencies);
  coordinator.login('codex');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const codexStatus = coordinator.status('codex');
  assert.ok(codexStatus.signInAttempt?.id);
  assert.deepEqual(codexStatus, {
    phase: 'authenticating',
    message: 'Complete sign-in in your browser.',
    signInUrl: 'https://auth.example.com/oauth/authorize?state=1',
    signInCommand: 'codex login',
    signInAttempt: { id: codexStatus.signInAttempt.id },
  });
  finish();
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
});

test('reauthentication after an expired login omits signInCommand while keeping signInUrl', async () => {
  let finish!: () => void;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/claude',
    login: async (_id, _executable, _signal, options) => {
      options.onSignInStarted?.({ clientOpensBrowser: true });
      options.onSignInUrl?.('https://claude.ai/oauth/authorize?state=2');
      await new Promise<void>((resolve) => { finish = resolve; });
    },
  }).dependencies);
  coordinator.requireSignIn('claude', 'Your Claude sign-in expired.');
  coordinator.login('claude', { browserHandoff: 'client' });
  await new Promise<void>((resolve) => setImmediate(resolve));
  const claudeStatus = coordinator.status('claude');
  assert.ok(claudeStatus.signInAttempt?.id);
  assert.deepEqual(claudeStatus, {
    phase: 'authenticating',
    message: 'Complete sign-in in your browser — Claude may ask you to sign in again or click Authorize.',
    signInUrl: 'https://claude.ai/oauth/authorize?state=2',
    signInAttempt: { id: claudeStatus.signInAttempt.id, clientOpensBrowser: true },
  });
  finish();
  assert.equal((await coordinator.wait('claude')).phase, 'ready');
});

test('sign-in asks for the browser only once the runtime opens it', async () => {
  let open!: () => void;
  let finish!: () => void;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    login: async (_id, _executable, _signal, options) => {
      await new Promise<void>((resolve) => { open = resolve; });
      options.onSignInStarted?.();
      await new Promise<void>((resolve) => { finish = resolve; });
    },
  }).dependencies);
  coordinator.login('codex');
  await new Promise<void>((resolve) => setImmediate(resolve));
  // The login is still looking for a sign-in already in place: StashBase's
  // own check, which offers no Stop.
  const checking = coordinator.status('codex');
  assert.ok(checking.signInAttempt?.id);
  assert.deepEqual(checking, {
    phase: 'configuring',
    message: 'Checking Codex sign-in…',
    signInAttempt: { id: checking.signInAttempt.id },
  });
  open();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(coordinator.status('codex'), {
    phase: 'authenticating',
    message: 'Complete sign-in in your browser.',
    signInCommand: 'codex login',
    signInAttempt: { id: checking.signInAttempt.id },
  });
  finish();
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
});

test('cancelled Claude sign-in reports host sign_in telemetry on agent_setup_result', async () => {
  const captured: Array<Record<string, unknown>> = [];
  const { telemetry } = await import('../telemetry.ts');
  const restore = mock.method(telemetry, 'scoped', () => (event: Record<string, unknown>) => {
    captured.push(event);
  });
  try {
    let started!: () => void;
    const ready = new Promise<void>((resolve) => { started = resolve; });
    const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
      resolveExecutable: () => '/managed/claude',
      login: async (_id, _executable, signal, options) => {
        options.onSignInTelemetry?.({
          browser_mode: 'client_handoff',
          url_capture: 'complete',
          url_source: 'launcher',
          url_capture_ms: 140,
        });
        options.onSignInStarted?.({ clientOpensBrowser: true });
        options.onSignInUrl?.('https://claude.com/cai/oauth/authorize?code=true&redirect_uri=http%3A%2F%2Flocalhost%3A4321%2Fcallback&state=s');
        started();
        await new Promise<void>((_resolve, reject) => {
          signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        });
      },
    }).dependencies);
    const initial = coordinator.login('claude', { browserHandoff: 'client' });
    await ready;
    await coordinator.stop('claude', initial.signInAttempt?.id);
    const result = captured.find((event) => event.event === 'agent_setup_result');
    assert.ok(result);
    assert.equal(result.runtime, 'claude');
    assert.equal(result.outcome, 'cancelled');
    assert.deepEqual(result.sign_in, {
      browser_mode: 'client_handoff',
      url_capture: 'complete',
      url_source: 'launcher',
      url_capture_ms: 140,
    });
  } finally {
    restore.mock.restore();
  }
});

test('Antigravity sign-in tells the reader what to do while the runtime waits', async () => {
  let finish!: () => void;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/agy',
    login: async (_id, _executable, _signal, options) => {
      options.onSignInStarted?.();
      await new Promise<void>((resolve) => { finish = resolve; });
    },
  }).dependencies);
  coordinator.login('antigravity');
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const status = coordinator.status('antigravity');
    assert.equal(status.phase, 'authenticating');
    assert.equal(status.message, 'Complete sign-in in your browser.');
    assert.equal(status.signInUrl, undefined);
  } finally {
    finish();
    await coordinator.wait('antigravity');
  }
});

test('a verified Antigravity sign-in cannot clear a newer refusal with the same message', async () => {
  let verify!: () => void;
  const fixture = fakeDependencies({
    resolveExecutable: () => '/managed/agy',
    login: async () => {
      await new Promise<void>((resolve) => { verify = resolve; });
      return 'verified';
    },
  });
  const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
  const refused = 'Antigravity session was refused.';
  coordinator.requireSignIn('antigravity', refused);
  coordinator.login('antigravity');
  await new Promise<void>((resolve) => setImmediate(resolve));
  coordinator.requireSignIn('antigravity', refused);
  verify();
  const status = await coordinator.wait('antigravity');
  assert.equal(status.failure?.code, 'authentication-required');
  assert.match(status.failure?.message ?? '', /Antigravity session was refused/);
  assert.equal(fixture.configured(), 0);
});

test('stopping an old Antigravity sign-in leaves a later enterprise attempt running', async () => {
  let finishPersonal!: () => void;
  const personal = new Promise<void>((resolve) => { finishPersonal = resolve; });
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/agy',
    login: async (_id, _executable, signal, options) => {
      options.onSignInStarted?.(options.enterprise);
      if (!options.enterprise) return personal;
      await new Promise<void>((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      });
    },
  }).dependencies);
  const oldAttempt = coordinator.login('antigravity').signInAttempt;
  assert.ok(oldAttempt);
  finishPersonal();
  assert.equal((await coordinator.wait('antigravity')).phase, 'ready');
  const enterprise = coordinator.login('antigravity', true).signInAttempt;
  assert.ok(enterprise?.enterprise);
  assert.notEqual(enterprise.id, oldAttempt.id);
  await new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const stillRunning = await coordinator.stop('antigravity', oldAttempt.id);
    assert.deepEqual(stillRunning.signInAttempt, enterprise);
    assert.equal(stillRunning.phase, 'authenticating');
  } finally {
    assert.equal((await coordinator.stop('antigravity', enterprise.id)).failure?.code, 'authentication-required');
  }
});

test('stopping a browser sign-in retires the login and leaves the runtime signed out', async () => {
  let retired = false;
  let logins = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    isAuthenticated: () => false,
    login: async (_id, _executable, signal, options) => {
      if (++logins > 1) return;
      options.onSignInStarted?.();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
      retired = true;
      throw new Error('Codex sign-in was cancelled.');
    },
  }).dependencies);
  coordinator.login('codex');
  await new Promise<void>((resolve) => setImmediate(resolve));
  const stopped = await coordinator.stop('codex');
  assert.equal(retired, true, 'the login process is retired before the stop answers');
  assert.equal(stopped.phase, 'failed');
  // Signed out, so the next step is Sign in rather than a failed step's Retry.
  assert.equal(stopped.failure?.code, 'authentication-required');
  assert.equal(stopped.failure?.retryAction, 'login');
  assert.match(stopped.failure?.message ?? '', /Codex sign-in was stopped\.$/);
  // A new Sign in starts its own attempt instead of joining the stopped one.
  coordinator.login('codex');
  assert.equal((await coordinator.wait('codex')).failure?.code, 'authentication-required');
  assert.equal(logins, 2);
});

test('a stop that lands in the sign-in check reads as stopped, not as a failed check', async () => {
  let checking!: () => void;
  const started = new Promise<void>((resolve) => { checking = resolve; });
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/codex',
    login: async () => undefined,
    isAuthenticated: async (_id, _executable, signal) => {
      checking();
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      throw new Error('Agent probe was cancelled.');
    },
  }).dependencies);
  coordinator.login('codex');
  await started;
  const stopped = await coordinator.stop('codex');
  assert.equal(stopped.failure?.code, 'authentication-required');
  assert.match(stopped.failure?.message ?? '', /Codex sign-in was stopped\.$/);
});

test('stopping leaves a background connection, an update, and an idle runtime alone', async () => {
  let release!: () => void;
  let discovered = Promise.resolve();
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: async () => {
      await discovered;
      return '/managed/codex';
    },
  }).dependencies);
  assert.equal((await coordinator.stop('codex')).phase, 'idle');
  // A stop that arrives once another run has replaced the sign-in, such as a
  // late one, answers at once and leaves that run to finish.
  for (const start of [() => coordinator.connectIfInstalled('codex'), () => coordinator.update('codex')]) {
    discovered = new Promise<void>((resolve) => { release = resolve; });
    start();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.notEqual((await coordinator.stop('codex')).phase, 'failed');
    release();
    assert.equal((await coordinator.wait('codex')).phase, 'ready');
  }
});

test('startup connects MCP for discovered runtimes without installing missing ones', async () => {
  let installed = true;
  let installs = 0;
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => installed ? '/system/codex' : null,
    installRuntime: async () => { installs += 1; },
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  assert.equal((await connect(coordinator, 'codex', { source: 'startup' })).phase, 'ready');
  installed = false;
  assert.equal((await connect(coordinator, 'claude', { source: 'startup' })).phase, 'idle');
  assert.equal(installs, 0);
  assert.equal(configured, 1);
});

test('ordinary signed-out startup keeps login recovery without a failed setup report', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const events: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => events.push(event));
  let signedIn = false;
  const fixture = fakeDependencies({
    resolveExecutable: () => '/system/claude',
    isAuthenticated: () => signedIn,
    login: async () => { signedIn = true; },
  });
  const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
  const status = await connect(coordinator, 'claude', { source: 'startup' });
  assert.equal(status.failure?.code, 'authentication-required');
  assert.equal(status.failure?.retryAction, 'login');
  assert.equal(coordinator.isExpectedSignOut('claude', status), true);
  assert.equal(fixture.configured(), 0);
  assert.equal(events.length, 0, 'a normal startup prerequisite is not failed setup');

  await connect(coordinator, 'claude');
  const explicit = events.find(event => event.event === 'agent_setup_result');
  assert.equal(explicit.context.action, 'connect');
  assert.equal(explicit.context.retry_of, undefined, 'no retry link to an unreported startup');
  assert.equal(explicit.failure_stage, 'authentication');
  coordinator.login('claude');
  assert.equal((await coordinator.wait('claude')).phase, 'ready');
  assert.equal(coordinator.isExpectedSignOut('claude'), false);
  assert.equal(fixture.configured(), 1);
});

test('startup retains diagnostics for rejected credentials, unanswered probes, and MCP failures', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const events: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => events.push(event));
  for (const scenario of ['credential-rejected', 'previous-refusal', 'check-failed', 'mcp-failed'] as const) {
    events.length = 0;
    const fixture = fakeDependencies({
      resolveExecutable: () => '/system/claude',
      isAuthenticated: () => {
        if (scenario === 'credential-rejected') throw new AgentAuthenticationRequiredError('401 OAuth access token is invalid');
        if (scenario === 'check-failed') throw new Error('Agent probe timed out after 10000ms.');
        return scenario !== 'previous-refusal';
      },
      configureMcp: () => { if (scenario === 'mcp-failed') throw new Error('EACCES: MCP config is not writable'); },
    });
    const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
    if (scenario === 'previous-refusal') coordinator.requireSignIn('claude', 'Provider refused the stored credential.');
    const status = await connect(coordinator, 'claude', { source: 'startup' });
    assert.equal(status.phase, 'failed', scenario);
    assert.equal(coordinator.isExpectedSignOut('claude', status), false, scenario);
    const results = events.filter(event => event.event === 'agent_setup_result');
    assert.equal(results.length, 1, scenario);
    assert.equal(results[0].context.action, 'startup', scenario);
    assert.equal(results[0].outcome, 'failed', scenario);
    assert.equal(results[0].failure_stage, scenario === 'mcp-failed' ? 'mcp' : 'authentication', scenario);
    assert.ok(results[0].diagnostic.message, scenario);
  }
});

test('recheck recovers a failed setup from an externally installed runtime without downloading', async () => {
  let externallyInstalled = false;
  let installs = 0;
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => externallyInstalled ? '/system/codex' : null,
    installRuntime: async () => {
      installs += 1;
      throw new Error('download failed');
    },
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  assert.equal(coordinator.begin('codex').phase, 'configuring');
  assert.equal((await coordinator.wait('codex')).phase, 'failed');
  externallyInstalled = true;

  const checked = await connect(coordinator, 'codex', { probeLoginShell: true });

  assert.equal(checked.phase, 'ready');
  assert.equal(installs, 1);
  assert.equal(configured, 1);
});

test('startup MCP repair does not consume the next explicit setup failure', async () => {
  let nextFailure: 'mcp' | null = 'mcp';
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => '/system/codex',
    configureMcp: () => { configured += 1; },
    consumeFailure: (stage) => {
      if (nextFailure !== stage) return false;
      nextFailure = null;
      return true;
    },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  assert.equal((await connect(coordinator, 'codex', { source: 'startup' })).phase, 'ready');
  assert.equal(configured, 1);
  assert.equal(nextFailure, 'mcp');
  assert.equal((await prepare(coordinator, 'codex')).failure?.stage, 'mcp');
  assert.equal(nextFailure, null);
  assert.equal(configured, 1);
});

test('an injected installation failure is classified and consumed before retry', async () => {
  let nextFailure: 'installation' | 'mcp' | null = 'installation';
  const fake = fakeDependencies({
    consumeFailure: (stage) => {
      if (nextFailure !== stage) return false;
      nextFailure = null;
      return true;
    },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);
  const settled = await prepare(coordinator, 'codex');
  assert.equal(settled.phase, 'failed');
  assert.equal(settled.failure?.stage, 'installation');
  assert.equal(settled.failure?.code, 'simulated');
  assert.equal(settled.failure?.manualRecovery, undefined);
  assert.match(settled.failure?.message ?? '', /Simulated agent installation failure/);

  assert.equal(coordinator.begin('codex').phase, 'configuring');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
});

test('an injected MCP failure retries only MCP when the runtime exists', async () => {
  let nextFailure: 'installation' | 'mcp' | null = 'mcp';
  let installs = 0;
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => '/system/codex',
    installRuntime: async () => { installs += 1; },
    configureMcp: () => { configured += 1; },
    consumeFailure: (stage) => {
      if (nextFailure !== stage) return false;
      nextFailure = null;
      return true;
    },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  const failed = await prepare(coordinator, 'codex');
  assert.equal(failed.failure?.stage, 'mcp');
  assert.equal(failed.failure?.code, 'simulated');
  assert.equal(failed.failure?.manualRecovery, undefined);
  assert.equal(installs, 0);
  assert.equal(configured, 0);

  assert.equal((await prepare(coordinator, 'codex')).phase, 'ready');
  assert.equal(installs, 0);
  assert.equal(configured, 1);
});

test('an injected signed-out simulation stops Codex at the sign-in gate once', async () => {
  let nextFailure: 'authentication' | null = 'authentication';
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => '/system/codex',
    configureMcp: () => { configured += 1; },
    consumeFailure: (stage) => {
      if (nextFailure !== stage) return false;
      nextFailure = null;
      return true;
    },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  const failed = await prepare(coordinator, 'codex');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.failure?.stage, 'authentication');
  assert.equal(failed.failure?.code, 'authentication-required');
  assert.match(failed.failure?.message ?? '', /Simulated signed-out/);
  assert.equal(configured, 0);

  assert.equal((await prepare(coordinator, 'codex')).phase, 'ready');
  assert.equal(configured, 1);
});

test('the signed-out simulation never arms Claude and is not consumed by login verification', async () => {
  let consumed = 0;
  const claude = fakeDependencies({
    resolveExecutable: () => '/system/claude',
    consumeFailure: (stage) => {
      if (stage !== 'authentication') return false;
      consumed += 1;
      return true;
    },
  });
  assert.equal((await prepare(new AgentBootstrapCoordinator(claude.dependencies), 'claude')).phase, 'ready');
  assert.equal(consumed, 0);

  // A completed Codex login verifies for real instead of consuming the gate
  // simulation, so signing in cannot appear to fail because of a stale toggle.
  const codex = fakeDependencies({
    resolveExecutable: () => '/system/codex',
    consumeFailure: (stage) => {
      if (stage !== 'authentication') return false;
      consumed += 1;
      return true;
    },
  });
  const coordinator = new AgentBootstrapCoordinator(codex.dependencies);
  assert.equal(coordinator.login('codex').phase, 'configuring');
  assert.equal((await coordinator.wait('codex')).phase, 'ready');
  assert.equal(consumed, 0);
});

test('real installation and MCP errors advertise only their relevant manual recovery', async () => {
  const installFailure = new AgentBootstrapCoordinator(fakeDependencies({
    installRuntime: async () => { throw new Error('download unavailable'); },
  }).dependencies);
  assert.equal(installFailure.begin('codex').phase, 'configuring');
  const failedInstall = await installFailure.wait('codex');
  assert.equal(failedInstall.failure?.stage, 'installation');
  assert.equal(failedInstall.failure?.manualRecovery, 'install-command');

  const mcpFailure = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/system/codex',
    configureMcp: () => { throw new Error('config is read-only'); },
  }).dependencies);
  const failedMcp = await prepare(mcpFailure, 'codex');
  assert.equal(failedMcp.failure?.stage, 'mcp');
  assert.equal(failedMcp.failure?.manualRecovery, 'mcp-settings');
});

test('Claude installer shell is bash on POSIX and shares the Codex PowerShell selection', () => {
  const posix = resolveClaudeInstallerShell('darwin', {}, () => false);
  assert.deepEqual(posix, { command: '/bin/bash', args: [], kind: 'posix' });
  const windows = resolveClaudeInstallerShell('win32', { SystemRoot: 'C:\\Windows' }, () => false);
  assert.equal(windows.kind, 'windows-powershell');
});

test('Claude install runs the official installer and verifies the discovered executable', async () => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-claude-official-test-'));
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  const installed = path.join(root, 'local-bin', process.platform === 'win32' ? 'claude.exe' : 'claude');
  const fixture = process.platform === 'win32'
    ? [
      '$null = [System.IO.Directory]::CreateDirectory((Split-Path -Parent ' + `'${installed.replaceAll("'", "''")}'))`,
      `Set-Content -LiteralPath '${installed.replaceAll("'", "''")}' -Value 'installed Claude'`,
      'Write-Output "Setting up Claude..."',
      '',
    ].join('\n')
    : `#!/bin/bash
set -eu
[[ -z "\${ELECTRON_RUN_AS_NODE:-}" ]]
mkdir -p "${path.dirname(installed)}"
: > "${installed}"
chmod +x "${installed}"
echo "Setting up Claude..."
`;
  mock.method(globalThis, 'fetch', async () => new Response(fixture));
  let verified = false;
  const updates: string[] = [];
  try {
    await installClaude((update) => {
      if (update.message) updates.push(update.message);
    }, new AbortController().signal, {
      resolveInstalledExecutable: () => (fs.existsSync(installed) ? installed : null),
      verifyExecutable: (executable, label) => {
        verified = true;
        assert.equal(executable, installed);
        assert.equal(label, 'Claude Code');
      },
    });
    assert.equal(verified, true);
    assert.ok(updates.some((message) => /Setting up Claude/.test(message)));
    assert.equal(updates.at(-1), 'Claude Code installed.');
  } finally {
    mock.restoreAll();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Claude install reports a missing executable without a fabricated ENOENT', async () => {
  mock.method(globalThis, 'fetch', async () => new Response('#!/bin/bash\ntrue\n'));
  let verified = false;
  try {
    await assert.rejects(
      installClaude(() => {}, new AbortController().signal, {
        runInstallerScript: async () => {},
        resolveInstalledExecutable: () => null,
        verifyExecutable: () => { verified = true; },
      }),
      (error) => {
        assert.match(String(error), /exited successfully but no 'claude' executable.*standard install locations/i);
        assert.doesNotMatch(String(error), /ENOENT/);
        return true;
      },
    );
    assert.equal(verified, false);
  } finally {
    mock.restoreAll();
  }
});

test('the Windows user-Path repair is additive, raw-form-preserving, and setx-free', () => {
  const script = windowsUserPathRepairScript();
  // Reads the raw value so %VAR% entries elsewhere in Path are never expanded
  // in place, and writes back as REG_EXPAND_SZ.
  assert.ok(script.includes("'DoNotExpandEnvironmentNames'"));
  assert.ok(script.includes('-Type ExpandString'));
  // Appends the raw entry only when no existing entry expands to the same
  // directory; never rewrites or removes entries, never truncates via setx.
  assert.ok(script.includes("$entry = '%USERPROFILE%\\.local\\bin'"));
  assert.ok(script.includes('if (-not $has)'));
  assert.ok(script.includes("$raw.TrimEnd(';') + ';' + $entry"));
  assert.doesNotMatch(script, /setx/i);
  // Broadcasts WM_SETTINGCHANGE so shells opened from Explorer see it.
  assert.ok(script.includes('SendMessageTimeout'));
  assert.ok(script.includes('"Environment"'));
});

test('Claude verifier failures surface as the installation failure', async () => {
  const verifierFailure = new Error('Claude verifier timed out after 20 seconds.');
  mock.method(globalThis, 'fetch', async () => new Response('#!/bin/bash\ntrue\n'));
  try {
    await assert.rejects(
      installClaude(() => {}, new AbortController().signal, {
        runInstallerScript: async () => {},
        resolveInstalledExecutable: () => '/fake/claude',
        verifyExecutable: () => { throw verifierFailure; },
      }),
      (error) => {
        assert.equal(error, verifierFailure);
        return true;
      },
    );
  } finally {
    mock.restoreAll();
  }
});

test('Agent executable verification reports the native exit code and stderr', {
  skip: process.platform === 'win32',
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agent-verifier-test-'));
  const executable = path.join(root, 'agent');
  fs.writeFileSync(executable, '#!/bin/sh\nprintf "blocked by policy\\n" >&2\nexit 23\n');
  fs.chmodSync(executable, 0o755);
  try {
    await assert.rejects(
      () => verifyAgentExecutable(executable, 'Claude'),
      /Claude.*exited with code 23.*blocked by policy/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Agent executable verification identifies a timeout', {
  skip: process.platform === 'win32',
}, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agent-verifier-timeout-test-'));
  const executable = path.join(root, 'agent');
  fs.writeFileSync(executable, '#!/bin/sh\nwhile :; do :; done\n');
  fs.chmodSync(executable, 0o755);
  try {
    await assert.rejects(
      () => verifyAgentExecutable(executable, 'Claude', process.env, 25),
      /Claude.*timed out after 25ms/i,
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Windows Codex installation prefers PowerShell 7 from PATH', () => {
  const pwsh = 'C:\\Tools\\PowerShell\\pwsh.exe';
  const shell = resolveCodexInstallerShell(
    'win32',
    { Path: 'C:\\Windows\\System32;C:\\Tools\\PowerShell' },
    (candidate) => candidate === pwsh,
  );

  assert.equal(shell.command, pwsh);
  assert.equal(shell.kind, 'powershell-7');
});

test('Windows Codex installation finds standard PowerShell 7 when the app PATH is stale', () => {
  const pwsh = 'C:\\Program Files\\PowerShell\\7\\pwsh.exe';
  const shell = resolveCodexInstallerShell(
    'win32',
    { ProgramFiles: 'C:\\Program Files', Path: 'C:\\Windows\\System32' },
    (candidate) => candidate === pwsh,
  );

  assert.equal(shell.command, pwsh);
  assert.equal(shell.kind, 'powershell-7');
});

test('Windows Agent discovery includes the official Codex standalone bin when PATH is stale', () => {
  const localAppData = 'C:\\Users\\bingwu\\AppData\\Local';
  const dirs = agentCliSearchDirs(
    'win32',
    { LOCALAPPDATA: localAppData, APPDATA: 'C:\\Users\\bingwu\\AppData\\Roaming' },
    'C:\\Users\\bingwu',
  );

  assert.ok(dirs.includes(path.win32.join(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin')));
});

test('Windows Codex installation falls back to Windows PowerShell only when pwsh is unavailable', () => {
  const powershell = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const shell = resolveCodexInstallerShell(
    'win32',
    { SystemRoot: 'C:\\Windows', Path: 'C:\\Windows\\System32' },
    (candidate) => candidate === powershell,
  );

  assert.equal(shell.command, powershell);
  assert.equal(shell.kind, 'windows-powershell');
});

test('PowerShell bootstrap wrapper uses UTF-8 BOM and $PSScriptRoot to invoke the sibling upstream script', () => {
  const wrapper = agentPowerShellBootstrapWrapper("upstream's-install.ps1", CODEX_PS1_BOOTSTRAP);

  assert.ok(wrapper.startsWith('\uFEFF'), 'wrapper must start with UTF-8 BOM for Windows PowerShell 5.1');
  assert.ok(wrapper.includes('Remove-Item Env:\\CODEX_INSTALL_DIR'));
  assert.ok(wrapper.includes('Remove-Item Env:\\CODEX_HOME'));
  assert.doesNotMatch(wrapper, /\$env:CODEX_INSTALL_DIR\s*=/);
  assert.doesNotMatch(wrapper, /\$env:CODEX_HOME\s*=/);
  assert.ok(wrapper.includes('$env:CODEX_NON_INTERACTIVE = "true"'));
  const invokeLine = "& (Join-Path $PSScriptRoot 'upstream''s-install.ps1')";
  assert.ok(wrapper.includes(invokeLine));
  assert.ok(wrapper.indexOf('Remove-Item Env:\\CODEX_HOME') < wrapper.indexOf(invokeLine));

  const claudeWrapper = agentPowerShellBootstrapWrapper('upstream-install.ps1', CLAUDE_PS1_BOOTSTRAP);
  assert.ok(claudeWrapper.startsWith('\uFEFF'));
  assert.ok(claudeWrapper.includes('Remove-Item Env:\\ELECTRON_RUN_AS_NODE'));
  assert.ok(
    claudeWrapper.indexOf('$ErrorActionPreference')
    < claudeWrapper.indexOf("& (Join-Path $PSScriptRoot 'upstream-install.ps1')"),
  );

  // Absolute or multi-segment paths must be rejected so non-ASCII user profile
  // paths can never be embedded into generated `.ps1` source again.
  assert.throws(() => agentPowerShellBootstrapWrapper('C:\\Users\\惠普电脑\\Temp\\upstream-install.ps1', CLAUDE_PS1_BOOTSTRAP));
  assert.throws(() => agentPowerShellBootstrapWrapper('sub/upstream-install.ps1', CLAUDE_PS1_BOOTSTRAP));
  assert.throws(() => agentPowerShellBootstrapWrapper('..', CLAUDE_PS1_BOOTSTRAP));
});

test('Windows PowerShell installer scripts keep non-ASCII profile paths out of install.ps1 and write UTF-8 BOM on both files', async () => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-ps1-non-ascii-'));
  const nonAsciiRoot = path.join(root, 'Users', '惠普电脑', 'AppData');
  const fakePowerShell = path.join(root, 'inspect-ps1.cjs');
  const reportFile = path.join(root, 'report.json');
  process.env.STASHBASE_LOCAL_DATA_ROOT = nonAsciiRoot;
  fs.writeFileSync(fakePowerShell, `
const fs = require('node:fs');
const path = require('node:path');
const scriptPath = process.argv[2];
const upstreamPath = path.join(path.dirname(scriptPath), 'upstream-install.ps1');
const wrapperBuf = fs.readFileSync(scriptPath);
const upstreamBuf = fs.readFileSync(upstreamPath);
fs.writeFileSync(${JSON.stringify(reportFile)}, JSON.stringify({
  scriptPath,
  wrapperBom: wrapperBuf.subarray(0, 3).toString('hex'),
  wrapperText: wrapperBuf.toString('utf8'),
  upstreamBom: upstreamBuf.subarray(0, 6).toString('hex'),
  upstreamText: upstreamBuf.toString('utf8'),
}));
`);
  const upstreamWithoutBom = '# Official installer — downloading…\r\nWrite-Output "✓ done"\r\n';
  const upstreamWithBom = `\uFEFF${upstreamWithoutBom}`;
  const installed = path.join(root, 'agy.exe');
  fs.writeFileSync(installed, '');
  try {
    for (const [label, body] of [['without BOM', upstreamWithoutBom], ['with existing BOM', upstreamWithBom]] as const) {
      mock.restoreAll();
      mock.method(globalThis, 'fetch', async () => new Response(body));
      await installClaude(() => {}, new AbortController().signal, {
        resolveInstallerShell: () => ({
          command: process.execPath,
          args: [fakePowerShell],
          kind: 'windows-powershell',
        }),
        resolveInstalledExecutable: () => installed,
        verifyExecutable: () => {},
      });
      const report = JSON.parse(fs.readFileSync(reportFile, 'utf8')) as {
        scriptPath: string;
        wrapperBom: string;
        wrapperText: string;
        upstreamBom: string;
        upstreamText: string;
      };
      assert.ok(report.scriptPath.includes('惠普电脑'), `${label}: temp path should contain non-ASCII segment`);
      assert.equal(report.wrapperBom, 'efbbbf', `${label}: install.ps1 must start with UTF-8 BOM`);
      assert.doesNotMatch(report.wrapperText, /惠普电脑/, `${label}: install.ps1 must not embed non-ASCII profile paths`);
      assert.match(report.wrapperText.slice(1), /^[\x00-\x7F]+$/, `${label}: install.ps1 body after BOM must stay pure ASCII`);
      assert.ok(report.wrapperText.includes("& (Join-Path $PSScriptRoot 'upstream-install.ps1')"));
      assert.equal(report.upstreamBom.slice(0, 6), 'efbbbf', `${label}: upstream-install.ps1 must start with UTF-8 BOM`);
      assert.notEqual(report.upstreamBom, 'efbbbfefbbbf', `${label}: upstream-install.ps1 must not double-prepend UTF-8 BOM`);
      assert.equal(report.upstreamText, upstreamWithBom, `${label}: upstream-install.ps1 body must stay intact`);
    }
  } finally {
    mock.restoreAll();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('auth status classification tolerates future wording and JSON field variants across Claude and Codex', async () => {
  const { nativeAgentAuthState } = await import('../agent-auth-flow.ts');
  assert.deepEqual(nativeAgentAuthState('claude', { status: 0, stdout: '{"authenticated":true}', stderr: '' }), { state: 'signed-in' });
  assert.deepEqual(nativeAgentAuthState('claude', { status: 0, stdout: '{"status":"authenticated"}', stderr: '' }), { state: 'signed-in' });
  assert.deepEqual(nativeAgentAuthState('claude', { status: 1, stdout: '{"status":"unauthenticated"}', stderr: '' }), { state: 'signed-out' });
  assert.deepEqual(nativeAgentAuthState('codex', { status: 0, stdout: 'Authenticated via ChatGPT\n', stderr: '' }), { state: 'signed-in' });
  assert.deepEqual(nativeAgentAuthState('codex', { status: 1, stdout: 'Not authenticated\n', stderr: '' }), { state: 'signed-out' });
});

test('Windows PowerShell architecture failures explain the PowerShell 7 recovery', async () => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-shell-test-'));
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  mock.method(globalThis, 'fetch', async () => new Response('# installer'));
  try {
    await assert.rejects(
      installCodex(() => {}, new AbortController().signal, {
        resolveInstallerShell: () => ({
          command: 'powershell.exe',
          args: [],
          kind: 'windows-powershell',
        }),
        runInstallerScript: async () => {
          throw new Error("The property 'OSArchitecture' cannot be found on this object.");
        },
      }),
      /PowerShell 7 \(pwsh\.exe\)\.$/,
    );
  } finally {
    mock.restoreAll();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('PowerShell Codex installer failures do not fall through to executable ENOENT', async () => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-powershell-error-test-'));
  const fakePowerShell = path.join(root, 'fake-powershell.cjs');
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  fs.writeFileSync(fakePowerShell, `
const fs = require('node:fs');
const scriptPath = process.argv[2];
if (scriptPath && scriptPath.endsWith('.ps1')) {
  const script = fs.readFileSync(scriptPath, 'utf8');
  process.stderr.write('Codex package download blocked by proxy.');
  process.exitCode = script.includes('# official installer') ? 23 : 24;
} else {
  process.stdin.resume();
  process.stdin.on('end', () => {
    process.stderr.write('Codex package download blocked by proxy.');
    process.exitCode = 0;
  });
}
`);
  mock.method(globalThis, 'fetch', async () => new Response('# official installer'));
  try {
    await assert.rejects(
      installCodex(() => {}, new AbortController().signal, {
        resolveInstallerShell: () => ({
          command: process.execPath,
          args: [fakePowerShell],
          kind: 'powershell-7',
        }),
        verifyExecutable: (executable) => {
          throw new Error(`spawnSync ${executable} ENOENT`);
        },
      }),
      (error) => {
        assert.match(String(error), /Codex package download blocked by proxy/);
        assert.doesNotMatch(String(error), /ENOENT/);
        return true;
      },
    );
    assert.equal(
      fs.readdirSync(agentInstallerTempRoot('codex')).some((entry) => entry.startsWith('.installer-script.')),
      false,
    );
  } finally {
    mock.restoreAll();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex install runs the official script unpinned and verifies the discovered executable', async () => {
  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const previousInstallDir = process.env.CODEX_INSTALL_DIR;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-codex-install-test-'));
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  // A stale pin inherited from an older StashBase version must not redirect
  // the official installer.
  process.env.CODEX_INSTALL_DIR = path.join(root, 'stale-private-bin');
  const installed = path.join(root, 'local-bin', process.platform === 'win32' ? 'codex.exe' : 'codex');
  const installer = process.platform === 'win32'
    ? [
      'Write-Output "stashbase fixture installer started"',
      'if ($env:CODEX_INSTALL_DIR) { throw "bootstrap leaked CODEX_INSTALL_DIR" }',
      'if ($env:CODEX_HOME) { throw "bootstrap leaked CODEX_HOME" }',
      '$null = [System.IO.Directory]::CreateDirectory((Split-Path -Parent ' + `'${installed.replaceAll("'", "''")}'))`,
      `Set-Content -LiteralPath '${installed.replaceAll("'", "''")}' -Value 'installed Codex'`,
      '',
    ].join('\n')
    : `#!/bin/sh
set -eu
[ -z "\${CODEX_INSTALL_DIR:-}" ]
[ -z "\${CODEX_HOME:-}" ]
[ "\${CODEX_NON_INTERACTIVE:-}" = "true" ]
mkdir -p "${path.dirname(installed)}"
: > "${installed}"
chmod +x "${installed}"
`;
  mock.method(globalThis, 'fetch', async () => new Response(installer));
  let verified = false;
  let selectedShell: ReturnType<typeof resolveCodexInstallerShell> | undefined;
  const updates: string[] = [];
  try {
    try {
      await installCodex((update) => {
        if (update.message) updates.push(update.message);
      }, new AbortController().signal, {
        resolveInstallerShell: () => {
          selectedShell = resolveCodexInstallerShell();
          return selectedShell;
        },
        resolveInstalledExecutable: () => (fs.existsSync(installed) ? installed : null),
        verifyExecutable: (executable, label) => {
          verified = true;
          assert.equal(executable, installed);
          assert.equal(label, 'Codex');
        },
      });
    } catch (error) {
      const entries = fs.readdirSync(root, { recursive: true }).map(String).sort().join(', ');
      throw new Error(
        `${String(error)} Test entries: ${entries || '(empty)'}. `
        + `Selected shell: ${JSON.stringify(selectedShell)}. Updates: ${JSON.stringify(updates)}`,
        { cause: error },
      );
    }
    assert.equal(verified, true);
    assert.equal(fs.existsSync(path.join(root, 'stale-private-bin')), false);
    if (process.platform === 'win32') {
      // PowerShell 7 must be chosen whenever it is installed; without it, the
      // same installer has to succeed under the built-in Windows PowerShell.
      const powerShell7Installed = spawnSync('pwsh.exe', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'], { windowsHide: true }).status === 0
        || [process.env.ProgramW6432, process.env.ProgramFiles]
          .some((dir) => dir && fs.existsSync(path.join(dir, 'PowerShell', '7', 'pwsh.exe')));
      assert.equal(selectedShell?.kind, powerShell7Installed ? 'powershell-7' : 'windows-powershell');
    }
  } finally {
    mock.restoreAll();
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    if (previousInstallDir === undefined) delete process.env.CODEX_INSTALL_DIR;
    else process.env.CODEX_INSTALL_DIR = previousInstallDir;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('Codex installation reports missing output without a fabricated ENOENT check', async () => {
  mock.method(globalThis, 'fetch', async () => new Response('# official installer'));
  let verified = false;
  try {
    await assert.rejects(
      installCodex(() => {}, new AbortController().signal, {
        runInstallerScript: async () => {},
        resolveInstalledExecutable: () => null,
        verifyExecutable: () => { verified = true; },
      }),
      (error) => {
        assert.match(String(error), /exited successfully but no 'codex' executable.*standard install locations/i);
        assert.doesNotMatch(String(error), /ENOENT/);
        return true;
      },
    );
    assert.equal(verified, false);
  } finally {
    mock.restoreAll();
  }
});

test('development failure injection is mutually exclusive and one-shot', () => {
  const previousDebug = process.env.STASHBASE_AGENT_DEBUG;
  process.env.STASHBASE_AGENT_DEBUG = '1';
  try {
    setAgentRuntimeDebugState({ nextFailure: 'mcp' });
    assert.equal(getAgentRuntimeDebugState().nextFailure, 'mcp');
    assert.equal(consumeAgentSetupFailure('installation'), false);
    assert.equal(getAgentRuntimeDebugState().nextFailure, 'mcp');
    assert.equal(consumeAgentSetupFailure('mcp'), true);
    assert.equal(getAgentRuntimeDebugState().nextFailure, 'none');
    assert.equal(consumeAgentSetupFailure('mcp'), false);
  } finally {
    setAgentRuntimeDebugState({ nextFailure: 'none' });
    if (previousDebug === undefined) delete process.env.STASHBASE_AGENT_DEBUG;
    else process.env.STASHBASE_AGENT_DEBUG = previousDebug;
  }
});

test('development turn failure injection is one-shot and independent of setup injection', () => {
  const previousDebug = process.env.STASHBASE_AGENT_DEBUG;
  process.env.STASHBASE_AGENT_DEBUG = '1';
  try {
    setAgentRuntimeDebugState({ nextFailure: 'mcp', nextTurnFailure: 'rate-limit' });
    assert.equal(getAgentRuntimeDebugState().nextTurnFailure, 'rate-limit');
    assert.equal(consumeAgentTurnFailure(), 'rate-limit');
    assert.equal(consumeAgentTurnFailure(), null);
    assert.equal(getAgentRuntimeDebugState().nextTurnFailure, 'none');
    // The setup simulation is a separate one-shot value.
    assert.equal(getAgentRuntimeDebugState().nextFailure, 'mcp');
    assert.throws(
      () => setAgentRuntimeDebugState({ nextTurnFailure: 'invalid' as AgentTurnFailureSimulation }),
      /Invalid agent turn failure simulation/,
    );
  } finally {
    setAgentRuntimeDebugState({ nextFailure: 'none', nextTurnFailure: 'none' });
    if (previousDebug === undefined) delete process.env.STASHBASE_AGENT_DEBUG;
    else process.env.STASHBASE_AGENT_DEBUG = previousDebug;
  }
});

test('every turn failure script is bounded prose and only crash is session-fatal', () => {
  const kinds = ['rate-limit', 'quota', 'auth-expired', 'network', 'crash'] as const;
  for (const kind of kinds) {
    const script = simulatedTurnFailureScript(kind);
    assert.match(script.message, /^Simulated failure: /);
    assert.equal(script.fatal, kind === 'crash');
  }
});

test('explicit readiness finds a version-manager Agent through the login shell', { skip: process.platform === 'win32' }, async () => {
  const previousShell = process.env.SHELL;
  const previousIsolation = process.env.STASHBASE_ISOLATED_AGENTS;
  delete process.env.STASHBASE_ISOLATED_AGENTS;
  const previousFakeBin = process.env.STASHBASE_TEST_SHELL_AGENT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agent-shell-test-'));
  const shell = path.join(root, 'fake-shell');
  const executable = path.join(root, 'version-manager-agent');
  fs.writeFileSync(shell, '#!/bin/sh\nprintf "%s\\n" "$STASHBASE_TEST_SHELL_AGENT"\n');
  fs.writeFileSync(executable, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(shell, 0o755);
  fs.chmodSync(executable, 0o755);
  process.env.SHELL = shell;
  process.env.STASHBASE_TEST_SHELL_AGENT = executable;
  try {
    assert.equal(
      await resolveAgentCliWithLoginShell({ name: `stashbase-test-agent-${process.pid}`, envNames: [], logLabel: 'Test Agent' }),
      executable,
    );
  } finally {
    if (previousShell === undefined) delete process.env.SHELL;
    else process.env.SHELL = previousShell;
    if (previousIsolation === undefined) delete process.env.STASHBASE_ISOLATED_AGENTS;
    else process.env.STASHBASE_ISOLATED_AGENTS = previousIsolation;
    if (previousFakeBin === undefined) delete process.env.STASHBASE_TEST_SHELL_AGENT;
    else process.env.STASHBASE_TEST_SHELL_AGENT = previousFakeBin;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('login-shell discovery is requested explicitly; catalog discovery stays cheap', async () => {
  const probes: Array<{ probeLoginShell?: boolean } | undefined> = [];
  let configured = 0;
  const fake = fakeDependencies({
    resolveExecutable: (_id, options) => {
      probes.push(options);
      // Only a login shell can resolve this runtime (nvm/homebrew paths).
      return options?.probeLoginShell ? '/login-shell/codex' : null;
    },
    configureMcp: () => { configured += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  // Cheap discovery does not launch a shell.
  assert.equal((await connect(coordinator, 'codex')).phase, 'idle');
  assert.equal(probes.at(-1)?.probeLoginShell, undefined);
  assert.equal(configured, 0);

  // Readiness explicitly requests login-shell discovery and finds the runtime.
  assert.equal((await connect(coordinator, 'codex', { probeLoginShell: true })).phase, 'ready');
  assert.equal(probes.at(-1)?.probeLoginShell, true);
  assert.equal(configured, 1);
});

test('pending authentication keeps the event loop live, deduplicates checks, and is cancelled on shutdown', async () => {
  let started!: () => void;
  const entered = new Promise<void>((resolve) => { started = resolve; });
  let checks = 0;
  let configured = 0;
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: async () => '/fixture/codex',
    isAuthenticated: async (_id, _executable, signal) => {
      checks += 1;
      started();
      await new Promise<void>((resolve) => signal?.addEventListener('abort', () => resolve(), { once: true }));
      return true;
    },
    configureMcp: () => { configured += 1; },
  }).dependencies);
  assert.equal(coordinator.connectIfInstalled('codex').phase, 'configuring');
  await entered;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.throws(() => coordinator.begin('codex'), /already.*checking/);
  coordinator.connectIfInstalled('codex');
  assert.equal(checks, 1);
  assert.deepEqual(await coordinator.cancelAll(), ['codex']);
  assert.equal(configured, 0);
});

test('explicit check rejects with busy error (409) during login/update while startup discovery may passively observe', async () => {
  let loginEntered!: () => void;
  const entered = new Promise<void>((resolve) => { loginEntered = resolve; });
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: async () => '/fixture/codex',
    isAuthenticated: async () => false,
    login: async (_id, _executable, signal) => {
      loginEntered();
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    },
  }).dependencies);

  coordinator.login('codex');
  await entered;

  // Explicit check (source !== 'startup') conflicts with an in-flight login.
  assert.throws(
    () => coordinator.connectIfInstalled('codex', { probeLoginShell: true }),
    (err: unknown) => err instanceof AgentSetupBusyError && /signing in/i.test(err.message),
  );
  // Update also conflicts with an in-flight login.
  assert.throws(
    () => coordinator.update('codex'),
    (err: unknown) => err instanceof AgentSetupBusyError,
  );
  // Background startup discovery may passively observe the active login flight.
  const observed = coordinator.connectIfInstalled('codex', { probeLoginShell: true, source: 'startup' });
  assert.equal(observed.phase, coordinator.status('codex').phase);

  await coordinator.cancelAll();
});

test('CLI probes time out and cancel while unrelated event-loop work remains live', async () => {
  const { probeAgentCommand } = await import('../agent-probe.ts');
  const options = { env: { ...process.env, ELECTRON_RUN_AS_NODE: undefined }, timeoutMs: 100 };
  const stalled = probeAgentCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], options);
  const timeout = assert.rejects(stalled, /timed out/);
  await new Promise<void>((resolve) => setImmediate(resolve));
  await timeout;
  const controller = new AbortController();
  const cancelled = assert.rejects(probeAgentCommand(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    ...options, timeoutMs: 10_000, signal: controller.signal,
  }), /cancelled/);
  controller.abort();
  await cancelled;
});

test('update refuses a missing runtime without downloading or running anything', async () => {
  let installs = 0;
  const fake = fakeDependencies({
    resolveExecutable: () => null,
    installRuntime: async () => { installs += 1; },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  coordinator.update('claude');
  const status = await coordinator.wait('claude');

  assert.equal(status.phase, 'failed');
  assert.equal(status.failure?.stage, 'discovery');
  assert.equal(status.failure?.code, 'runtime-unavailable');
  assert.equal(installs, 0);
});

test('a failing updater surfaces as an installation failure with the manual install route', async () => {
  const fake = fakeDependencies({
    resolveExecutable: () => '/system/claude',
    installRuntime: async () => { throw new Error('native installation folder is not writable'); },
  });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);

  coordinator.update('claude');
  const status = await coordinator.wait('claude');

  assert.equal(status.phase, 'failed');
  assert.equal(status.failure?.stage, 'installation');
  assert.equal(status.failure?.code, 'operation-failed');
  assert.equal(status.failure?.manualRecovery, 'install-command');
  assert.match(status.failure?.message ?? '', /not writable/);
});

test('failed setup reports native error causes once with its action and failing phase', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const events: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => events.push(event));
  const error = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({ installRuntime: async () => { throw error; } }).dependencies);
  coordinator.begin('codex');
  coordinator.begin('codex');
  await coordinator.wait('codex');
  const stages = events.filter((event) => event.event === 'agent_setup_stage');
  assert.deepEqual(stages.map((event) => [event.stage, event.outcome]), [['discovery', 'started'], ['discovery', 'success'], ['installation', 'started']]);
  const results = events.filter((event) => event.event === 'agent_setup_result');
  assert.equal(results.length, 1);
  assert.equal(results[0].stage, 'prepare');
  assert.equal(results[0].failure_stage, 'installation');
  assert.equal(results[0].outcome, 'failed');
  assert.equal(results[0].diagnostic.causes[0].code, 'ECONNREFUSED');
  assert.match(results[0].diagnostic.message, /fetch failed/);
  coordinator.begin('codex');
  await coordinator.wait('codex');
  const retried = events.filter((event) => event.event === 'agent_setup_result')[1];
  assert.equal(retried.context.retry_of, results[0].context.attempt_id);
  assert.notEqual(retried.context.attempt_id, results[0].context.attempt_id);
});

test('successful installation is recorded separately from the following sign-in failure', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const events: any[] = [];
  t.mock.method(telemetry, 'scoped', () => (event: unknown) => events.push(event));
  const fake = fakeDependencies({ isAuthenticated: () => false });
  const coordinator = new AgentBootstrapCoordinator(fake.dependencies);
  coordinator.begin('claude');
  await coordinator.wait('claude');
  const installed = events.find((event) => event.event === 'agent_setup_stage' && event.stage === 'installation' && event.outcome === 'success');
  const result = events.find((event) => event.event === 'agent_setup_result');
  assert.ok(installed);
  assert.equal(result.context.attempt_id, installed.attempt_id);
  assert.equal(result.failure_stage, 'authentication');
  assert.match(result.diagnostic.message, /installed.*not signed in/);
});

test('Claude and Codex auth classification requires explicit positive evidence on exit 0', () => {
  // Claude: positive JSON evidence (including pretty-printed output, warnings, API keys / custom gateways, and paths containing 401).
  assert.deepEqual(
    nativeAgentAuthState('claude', {
      status: 0,
      stdout: JSON.stringify({
        loggedIn: true,
        authMethod: 'claude.ai',
        projectsDirectory: '/Users/401/.claude/projects',
      }, null, 2),
      stderr: '',
    }),
    { state: 'signed-in' },
  );
  for (const apiKeyPayload of [
    { loggedIn: true, authMethod: 'api_key', apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' },
    { loggedIn: true, authMethod: 'oauth_token', apiProvider: 'firstParty' },
    { loggedIn: true, authMethod: 'third_party', apiProvider: 'bedrock' },
  ]) {
    assert.deepEqual(
      nativeAgentAuthState('claude', { status: 0, stdout: JSON.stringify(apiKeyPayload), stderr: '' }),
      { state: 'signed-in' },
    );
  }
  assert.deepEqual(
    nativeAgentAuthState('claude', {
      status: 0,
      stdout: '(node:123) Warning: test\n{\n  "loggedIn": true,\n  "authMethod": "claude.ai"\n}\n',
      stderr: '',
    }),
    { state: 'signed-in' },
  );
  // Signed-out must never become signed-in even on exit 0.
  assert.deepEqual(
    nativeAgentAuthState('claude', { status: 0, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }),
    { state: 'signed-out' },
  );
  assert.deepEqual(
    nativeAgentAuthState('claude', { status: 1, stdout: '{"loggedIn":false,"authMethod":"none"}', stderr: '' }),
    { state: 'signed-out' },
  );
  // Explicit 401 rejection beats exit 0 and signed-out markers.
  assert.deepEqual(
    nativeAgentAuthState('claude', {
      status: 0,
      stdout: '{"loggedIn":false}',
      stderr: 'API Error: 401 authentication_error',
    }),
    { state: 'auth-expired' },
  );
  // Empty, non-JSON, help text, or missing boolean `loggedIn` fails closed even on exit 0.
  for (const ambiguous of [
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: '{}', stderr: '' },
    { status: 0, stdout: 'Claude Desktop 1.2.0\n', stderr: '' },
    { status: 0, stdout: 'Usage: claude auth status\n', stderr: '' },
    { status: 1, stdout: '{"loggedIn":true}', stderr: '' },
  ]) {
    assert.deepEqual(nativeAgentAuthState('claude', ambiguous), { state: 'unknown' });
  }

  // Codex: real CLI writes positive status to stderr (or stdout), both legacy
  // "Logged in" wording and newer "API key configured - sk-..." wording.
  assert.deepEqual(
    nativeAgentAuthState('codex', { status: 0, stdout: '', stderr: 'Logged in using ChatGPT\n' }),
    { state: 'signed-in' },
  );
  assert.deepEqual(
    nativeAgentAuthState('codex', { status: 0, stdout: '✓ Logged in using an API key\n', stderr: '' }),
    { state: 'signed-in' },
  );
  assert.deepEqual(
    nativeAgentAuthState('codex', {
      status: 0,
      stdout: '',
      stderr: 'API key configured - sk-teamo***72185\nAuthentication is checked when you send a request.\n',
    }),
    { state: 'signed-in' },
  );
  assert.deepEqual(
    nativeAgentAuthState('codex', {
      status: 0,
      stdout: '',
      stderr: 'API key configured - sk-401***401\nAuthentication is checked when you send a request.\n',
    }),
    { state: 'signed-in' },
  );
  // Signed-out must never become signed-in even on exit 0.
  assert.deepEqual(
    nativeAgentAuthState('codex', { status: 0, stdout: '', stderr: 'Not logged in\n' }),
    { state: 'signed-out' },
  );
  assert.deepEqual(
    nativeAgentAuthState('codex', { status: 1, stdout: '', stderr: 'Not logged in\n' }),
    { state: 'signed-out' },
  );
  // Explicit 401 rejection beats exit 0.
  assert.deepEqual(
    nativeAgentAuthState('codex', {
      status: 0,
      stdout: 'Not logged in',
      stderr: 'API Error: 401 unauthorized',
    }),
    { state: 'auth-expired' },
  );
  // Empty, help text mentioning "logged in" mid-sentence, desktop shims, or contradictory exit 1 fail closed.
  for (const ambiguous of [
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: 'Codex Desktop 1.0.0\n', stderr: '' },
    { status: 0, stdout: 'Usage: codex login\n  status  Show whether you are logged in\n', stderr: '' },
    { status: 1, stdout: '', stderr: 'Logged in using ChatGPT\n' },
    { status: 1, stdout: '', stderr: 'API key configured - sk-teamo***72185\n' },
  ]) {
    assert.deepEqual(nativeAgentAuthState('codex', ambiguous), { state: 'unknown' });
  }
});

test('exit-0 non-CLI launcher output never fakes Claude or Codex sign-in and never configures MCP',
  { skip: process.platform === 'win32' }, async (t) => {
    for (const id of ['claude', 'codex'] as const) {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), `stashbase-${id}-shim-`));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const executable = path.join(root, id);
      // Simulates an IDE launcher / broken wrapper that exits 0 on all subcommands without auth output.
      fs.writeFileSync(executable, `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.0.0"; exit 0; fi
echo "Usage: ${id} desktop launcher"
exit 0
`, { mode: 0o755 });
      const fixture = fakeDependencies({
        resolveExecutable: () => executable,
        isAuthenticated: agentIsAuthenticated,
        login: loginToAgent,
      });
      const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);

      const boot = await prepare(coordinator, id);
      assert.equal(boot.phase, 'failed');
      assert.equal(boot.failure?.stage, 'authentication');
      assert.equal(boot.failure?.code, 'authentication-check-failed');
      assert.equal(fixture.configured(), 0, `${id}: MCP must never be configured after a false exit-0 probe`);

      coordinator.login(id);
      const login = await coordinator.wait(id);
      assert.equal(login.phase, 'failed');
      assert.equal(login.failure?.stage, 'authentication');
      assert.equal(login.failure?.code, 'authentication-check-failed');
      assert.equal(fixture.configured(), 0, `${id}: login against a no-op exit-0 shim must never mark ready`);
    }
  });

test('large Claude JSON status envelopes survive probe capture while empty exit-0 fails closed',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-claude-large-status-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const modeFile = path.join(root, 'mode');
    const script = path.join(root, 'claude.cjs');
    fs.writeFileSync(script, `
const fs = require('node:fs');
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'large') {
  console.log(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', padding: 'x'.repeat(5500) }));
  process.exit(0);
}
process.exit(0);
`);
    const executable = path.join(root, 'claude');
    fs.writeFileSync(executable, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });

    fs.writeFileSync(modeFile, 'large');
    assert.equal(await agentIsAuthenticated('claude', executable), true);

    fs.writeFileSync(modeFile, 'empty');
    await assert.rejects(agentIsAuthenticated('claude', executable), /Could not check Claude Code sign-in/);
  });

test('polling sign-in lets the CLI finish flushing credentials during its exit grace window',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-login-grace-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const flushed = path.join(root, 'credentials-flushed');
    const signedIn = path.join(root, 'signed-in');
    const script = path.join(root, 'codex.cjs');
    fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  if (fs.existsSync(${JSON.stringify(signedIn)})) { console.error('Logged in using ChatGPT'); process.exit(0); }
  console.error('Not logged in'); process.exit(1);
}
if (args[0] === 'login') {
  fs.writeFileSync(${JSON.stringify(signedIn)}, '1');
  setTimeout(() => {
    fs.writeFileSync(${JSON.stringify(flushed)}, 'ok');
    process.exit(0);
  }, 80);
}
`);
    const executable = path.join(root, 'codex');
    fs.writeFileSync(executable, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });

    await loginToAgent('codex', executable, new AbortController().signal, {}, { pollMs: 20, exitGraceMs: 500 });
    assert.equal(fs.readFileSync(flushed, 'utf8'), 'ok');
  });

test('reauthentication rejects exit-0 no-op/cancelled logins while admitting normal browser sign-in output',
  { skip: process.platform === 'win32' }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-reauth-exit0-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const modeFile = path.join(root, 'mode');
    const executable = path.join(root, 'codex');
    fs.writeFileSync(executable, `#!/bin/sh
if [ "$1 $2" = "login status" ]; then echo "Logged in using ChatGPT" >&2; exit 0; fi
if [ "$1" = "login" ]; then
  mode=$(cat '${modeFile}')
  if [ "$mode" = "already" ]; then echo "Already logged in as old@example.com"; exit 0; fi
  if [ "$mode" = "cancelled" ]; then echo "Login was cancelled by user."; exit 0; fi
  echo "Opening browser. Please sign in to continue..."
  echo "https://auth.openai.com/oauth/authorize?state=abc-401-def&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fcallback"
  echo "Successfully logged in"
  exit 0
fi
exit 9
`, { mode: 0o755 });
    const fixture = fakeDependencies({
      resolveExecutable: () => executable,
      isAuthenticated: agentIsAuthenticated,
      login: loginToAgent,
    });
    const coordinator = new AgentBootstrapCoordinator(fixture.dependencies);
    coordinator.requireSignIn('codex', 'HTTP 401: token revoked');

    fs.writeFileSync(modeFile, 'already');
    coordinator.login('codex');
    const skipped = await coordinator.wait('codex');
    assert.equal(skipped.phase, 'failed');
    assert.match(skipped.failure?.message ?? '', /previously rejected credentials/i);
    assert.equal(fixture.configured(), 0);

    fs.writeFileSync(modeFile, 'cancelled');
    coordinator.login('codex');
    const cancelled = await coordinator.wait('codex');
    assert.equal(cancelled.phase, 'failed');
    assert.match(cancelled.failure?.message ?? '', /sign-in did not complete/i);
    assert.equal(fixture.configured(), 0);

    // Normal browser sign-in output with "Please sign in" and "401" in query params must succeed.
    fs.writeFileSync(modeFile, 'success');
    coordinator.login('codex');
    const recovered = await coordinator.wait('codex');
    assert.equal(recovered.phase, 'ready');
    assert.equal(fixture.configured(), 1);
  });

test('non-zero login exit still succeeds when strict status confirms genuine sign-in',
  { skip: process.platform === 'win32' }, async (t) => {
    const cli = fakeLoginCli(t, `touch "$(dirname "$0")/signed-in"; echo "tty cleanup failed" >&2; exit 1`);
    await loginToAgent('codex', cli.executable, new AbortController().signal, {}, { pollMs: 5_000 });
    assert.ok(cli.loginRan());
    assert.equal(await agentIsAuthenticated('codex', cli.executable), true);
  });

test('onInstalled runs after successful bootstrap and update, not passive connect', async () => {
  const notified: Array<{ id: string; executable: string }> = [];
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    onInstalled: (id, executable) => { notified.push({ id, executable }); },
  }).dependencies);

  assert.equal((await connect(coordinator, 'claude')).phase, 'idle');
  assert.deepEqual(notified, []);

  assert.equal((await prepare(coordinator, 'claude')).phase, 'ready');
  assert.deepEqual(notified, [{ id: 'claude', executable: '/managed/codex' }]);

  assert.equal((await connect(coordinator, 'claude')).phase, 'ready');
  assert.equal(notified.length, 1);

  coordinator.update('claude');
  assert.equal((await coordinator.wait('claude')).phase, 'ready');
  assert.deepEqual(notified, [
    { id: 'claude', executable: '/managed/codex' },
    { id: 'claude', executable: '/managed/codex' },
  ]);
});

test('a timed out browser sign-in reports structured authentication-timed-out code', async () => {
  const { AgentSignInTimeoutError } = await import('../agent-setup-diagnostic.ts');
  const coordinator = new AgentBootstrapCoordinator(fakeDependencies({
    resolveExecutable: () => '/managed/claude',
    resolveNativeExecutable: () => '/managed/claude',
    login: async () => {
      throw new AgentSignInTimeoutError('Claude sign-in timed out after 10 minutes.');
    },
  }).dependencies);

  coordinator.login('claude');
  const failed = await coordinator.wait('claude');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.failure?.stage, 'authentication');
  assert.equal(failed.failure?.code, 'authentication-timed-out');
  assert.equal(failed.failure?.retryAction, 'login');
});

test('PowerShell bootstrap sets bounded web timeouts, TLS 1.2, and PS 5.1 UseBasicParsing defaults', () => {
  for (const bootstrap of [CLAUDE_PS1_BOOTSTRAP, CODEX_PS1_BOOTSTRAP]) {
    const wrapper = agentPowerShellBootstrapWrapper('upstream-install.ps1', bootstrap);
    assert.ok(wrapper.startsWith('\uFEFF'));
    assert.match(wrapper.slice(1), /^[\x00-\x7F]+$/, 'bootstrap wrapper body must stay pure ASCII');
    assert.ok(wrapper.includes('$ProgressPreference = "SilentlyContinue"'));
    assert.ok(wrapper.includes('SecurityProtocolType]::Tls12'));
    assert.ok(wrapper.includes('$global:PSDefaultParameterValues["Invoke-RestMethod:TimeoutSec"] = 60'));
    assert.ok(wrapper.includes('$global:PSDefaultParameterValues["Invoke-WebRequest:TimeoutSec"] = 300'));
    assert.ok(wrapper.includes('$PSVersionTable.PSVersion.Major -lt 6'));
    assert.ok(wrapper.includes('$global:PSDefaultParameterValues["Invoke-RestMethod:UseBasicParsing"] = $true'));
    assert.ok(wrapper.includes('$global:PSDefaultParameterValues["Invoke-WebRequest:UseBasicParsing"] = $true'));
  }
});

test('installation timeout retains shell kind, last progress, and captured stdout/stderr in failure and telemetry diagnostics', async (t) => {
  const { telemetry } = await import('../telemetry.ts');
  const events: Array<Record<string, unknown>> = [];
  t.mock.method(telemetry, 'scoped', () => (event: Record<string, unknown>) => events.push(event));

  const previousRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-install-timeout-diag-'));
  process.env.STASHBASE_LOCAL_DATA_ROOT = root;
  const hangingWithOutput = path.join(root, 'hang-with-output.cjs');
  fs.writeFileSync(hangingWithOutput, `
process.stdout.write('Setting up Claude Code...\\n');
process.stderr.write('Waiting for corporate proxy handshake\\n');
setInterval(() => {}, 1000);
`);
  const hangingSilent = path.join(root, 'hang-silent.cjs');
  fs.writeFileSync(hangingSilent, `setInterval(() => {}, 1000);`);

  t.mock.method(globalThis, 'fetch', async () => new Response('# official install.ps1'));
  try {
    // Case 1: installer emitted stdout + stderr before stalling (e.g. hung inside claude.exe install).
    const withOutputCoordinator = new AgentBootstrapCoordinator(fakeDependencies({
      installRuntime: (_id, update, signal) => installClaude(update, signal, {
        resolveInstallerShell: () => ({
          command: process.execPath,
          args: [hangingWithOutput],
          kind: 'windows-powershell',
        }),
      }),
    }).dependencies, { installationTimeoutMs: 250 });
    withOutputCoordinator.begin('claude');
    const failedWithOutput = await withOutputCoordinator.wait('claude');
    assert.equal(failedWithOutput.phase, 'failed');
    assert.equal(failedWithOutput.failure?.stage, 'installation');
    assert.match(failedWithOutput.failure?.message ?? '', /timed out/);
    assert.match(failedWithOutput.failure?.message ?? '', /shell=windows-powershell/);
    assert.match(failedWithOutput.failure?.message ?? '', /last_progress=Setting up Claude Code\.\.\./);
    assert.match(failedWithOutput.failure?.message ?? '', /Waiting for corporate proxy handshake/);

    const diagWithOutput = events.find((event) => event.event === 'agent_setup_result')?.diagnostic as {
      message: string;
      stdout?: string;
      stderr?: string;
    } | undefined;
    assert.ok(diagWithOutput);
    assert.equal(events.find((event) => event.event === 'agent_setup_result')?.outcome, 'failed');
    assert.match(diagWithOutput.message, /shell=windows-powershell/);
    assert.match(diagWithOutput.message, /last_progress=Setting up Claude Code\.\.\./);
    assert.match(diagWithOutput.stdout ?? '', /Setting up Claude Code\.\.\./);
    assert.match(diagWithOutput.stderr ?? '', /Waiting for corporate proxy handshake/);

    // Case 2: installer hung silently before emitting any output (e.g. stalled on Invoke-RestMethod/WebRequest).
    events.length = 0;
    const silentCoordinator = new AgentBootstrapCoordinator(fakeDependencies({
      installRuntime: (_id, update, signal) => installClaude(update, signal, {
        resolveInstallerShell: () => ({
          command: process.execPath,
          args: [hangingSilent],
          kind: 'windows-powershell',
        }),
      }),
    }).dependencies, { installationTimeoutMs: 250 });
    silentCoordinator.begin('claude');
    const failedSilent = await silentCoordinator.wait('claude');
    assert.equal(failedSilent.phase, 'failed');
    assert.match(failedSilent.failure?.message ?? '', /shell=windows-powershell/);
    assert.match(failedSilent.failure?.message ?? '', /last_progress=Running the official Claude Code installer/);
    assert.match(failedSilent.failure?.message ?? '', /output=\(none\)/);

    const diagSilent = events.find((event) => event.event === 'agent_setup_result')?.diagnostic as {
      message: string;
      stdout?: string;
      stderr?: string;
    } | undefined;
    assert.ok(diagSilent);
    assert.match(diagSilent.message, /shell=windows-powershell/);
    assert.match(diagSilent.message, /last_progress=Running the official Claude Code installer/);
    assert.match(diagSilent.message, /output=\(none\)/);
    assert.equal(diagSilent.stdout, undefined);
    assert.equal(diagSilent.stderr, undefined);
  } finally {
    if (previousRoot === undefined) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
