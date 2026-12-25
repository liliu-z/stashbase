import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import express from 'express';
import { BUILT_IN_AGENT_ADAPTERS } from '../agent-adapters.ts';
import { agentCliVersion } from '../agent-cli.ts';
import { liveSessionSet } from '../agent-session-registry.ts';
import {
  parseAgentEffort,
  resolveAgentSessionFolder,
  resolveAgentSessionScope,
  resolveSessionBinding,
} from '../agent-contract.ts';
import {
  attachAgentRuntime,
  discoverAgentRuntimes,
  registerAgentAdapter,
  runtimeDescriptorFor,
} from '../agent-registry.ts';
import { smokeNativeAgentCli } from '../agent-native-smoke.ts';
import { mount as mountTerminalRoutes, primesModelCatalog } from '../routes/terminal.ts';

const REQUIRED_SHARED_CAPABILITIES = [
  'connection', 'prompts', 'interrupt', 'transcript', 'approvals', 'history',
] as const;

test('every built-in runtime declares the fundamental Shared Agent Contract behavior', () => {
  assert.deepEqual(BUILT_IN_AGENT_ADAPTERS.map((adapter) => [adapter.id, adapter.label]), [
    ['codex', 'Codex'],
    ['claude', 'Claude Code'],
    ['antigravity', 'Antigravity'],
    ['stashbase', 'StashBase Agent'],
  ]);
  for (const adapter of BUILT_IN_AGENT_ADAPTERS) {
    for (const capability of REQUIRED_SHARED_CAPABILITIES) {
      assert.equal(adapter.capabilities[capability], true, `${adapter.id} must support ${capability}`);
    }
    assert.equal(typeof adapter.attach, 'function');
    assert.equal(typeof adapter.stop, 'function');
    assert.equal(typeof adapter.stopFolder, 'function');
    assert.equal(typeof adapter.history.list, 'function');
    assert.equal(typeof adapter.history.messages, 'function');
    assert.equal(typeof adapter.history.rename, 'function');
    assert.equal(typeof adapter.history.remove, 'function');
  }
});

test('runtime-only capabilities stay adapter-specific', () => {
  const capabilities = Object.fromEntries(BUILT_IN_AGENT_ADAPTERS.map((adapter) => [adapter.id, adapter.capabilities]));
  assert.equal(capabilities.claude!.steering, true);
  assert.equal(capabilities.claude!.titleHint, false);
  assert.equal(capabilities.codex!.steering, true);
  assert.equal(capabilities.codex!.titleHint, true);
  assert.deepEqual(capabilities.stashbase!.modes, ['auto', 'turbo']);
  assert.deepEqual(capabilities.claude!.modes, ['auto', 'turbo']);
  assert.deepEqual(capabilities.codex!.modes, ['auto', 'turbo']);
  assert.deepEqual(capabilities.antigravity!.modes, ['auto', 'turbo']);
  assert.equal(capabilities.stashbase!.models, false);
  assert.equal(capabilities.stashbase!.effort, false);
  assert.equal(capabilities.stashbase!.skills, false);
  assert.equal(capabilities.stashbase!.attachments, true);
  assert.equal(capabilities.claude!.attachments, true);
  assert.equal(capabilities.codex!.attachments, true);
});

test('Agent effort identifiers stay runtime-owned while the URL boundary remains bounded', () => {
  assert.equal(parseAgentEffort('ultra'), 'ultra');
  assert.equal(parseAgentEffort('provider_native-level'), 'provider_native-level');
  assert.equal(parseAgentEffort(''), undefined);
  assert.equal(parseAgentEffort(' ultra '), undefined);
  assert.equal(parseAgentEffort('x'.repeat(65)), undefined);
  assert.equal(parseAgentEffort('high\n'), undefined);
});

test('capability discovery reports installed and unavailable native runtimes without changing adapter metadata', () => {
  const expectedInstallHints = {
    claude: process.platform === 'win32'
      ? 'irm https://claude.ai/install.ps1 | iex'
      : 'curl -fsSL https://claude.ai/install.sh | bash',
    codex: process.platform === 'win32'
      ? 'irm https://chatgpt.com/codex/install.ps1 | iex'
      : 'curl -fsSL https://chatgpt.com/codex/install.sh | sh',
    antigravity: process.platform === 'win32'
      ? 'irm https://antigravity.google/cli/install.ps1 | iex'
      : 'curl -fsSL https://antigravity.google/cli/install.sh | bash',
  } as const;
  for (const adapter of BUILT_IN_AGENT_ADAPTERS) {
    if (adapter.id === 'stashbase') continue;
    const available = runtimeDescriptorFor(adapter, `/native/${adapter.id}`);
    assert.equal(available.state, 'available');
    assert.equal(available.source, 'system');
    assert.equal(available.bootstrap.phase, 'idle');
    assert.equal(available.version, null, 'an executable that cannot report a version is still discovered');
    assert.equal(available.updatable, true, 'every native runtime supports the official native installer');
    const unavailable = runtimeDescriptorFor(adapter, null);
    assert.equal(unavailable.state, 'unavailable');
    assert.equal(unavailable.source, null);
    assert.equal(unavailable.updatable, false);
    assert.equal(unavailable.installHint, expectedInstallHints[adapter.id]);
  }

});

// A signed-out Antigravity's `-p /model` waits about a minute for a sign-in of
// its own, which held every listing while the reader was signing in.
test('the listing reads a model catalog only for a runtime that is ready', () => {
  const antigravity = BUILT_IN_AGENT_ADAPTERS.find((adapter) => adapter.id === 'antigravity');
  assert.ok(antigravity);
  const installed = runtimeDescriptorFor(antigravity, '/native/agy');
  assert.equal(primesModelCatalog(installed), false, 'installed but not signed in');
  assert.equal(primesModelCatalog({ ...installed, bootstrap: { phase: 'ready', progress: 1, message: 'Ready.' } }), true);
  assert.equal(primesModelCatalog({ ...runtimeDescriptorFor(antigravity, null), bootstrap: { phase: 'ready', progress: 1, message: 'Ready.' } }), false);
});

test('capability discovery publishes the registered adapter catalog', async () => {
  for (const adapter of BUILT_IN_AGENT_ADAPTERS) registerAgentAdapter(adapter);
  const discovered = await discoverAgentRuntimes();
  assert.deepEqual(discovered.map((runtime) => runtime.id), ['codex', 'claude', 'antigravity', 'stashbase']);
  for (const runtime of discovered) {
    const adapter = BUILT_IN_AGENT_ADAPTERS.find((candidate) => candidate.id === runtime.id)!;
    assert.equal(runtime.endpoint, '/ws/agent');
    assert.deepEqual(runtime.capabilities, adapter.capabilities);
  }
});

test('setup and chat see a ready Antigravity while version and model metadata are pending', async (t) => {
  const adapter = BUILT_IN_AGENT_ADAPTERS.find((entry) => entry.id === 'antigravity');
  assert.ok(adapter);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-catalog-'));
  const release = path.join(root, 'release-models');
  const releaseVersion = path.join(root, 'release-version');
  const script = path.join(root, 'agy.cjs');
  const cli = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(cli, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(script, `
    const fs = require('node:fs');
    const readline = require('node:readline');
    const args = process.argv.slice(2);
    const version = args.includes('--version');
    const gate = version ? ${JSON.stringify(releaseVersion)} : ${JSON.stringify(release)};
    const whenOpen = (fn) => {
      const wait = setInterval(() => {
        if (!fs.existsSync(gate)) return;
        clearInterval(wait);
        fn();
      }, 20);
      setTimeout(() => process.exit(1), 5000).unref();
    };
    if (version) {
      whenOpen(() => console.log('1.5.32'));
    } else if (args[0] === 'acp') {
      const rl = readline.createInterface({ input: process.stdin });
      rl.on('line', (line) => {
        if (!line.trim()) return;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          whenOpen(() => console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: {} } })));
        } else if (msg.method === 'session/new') {
          console.log(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              sessionId: 'fixture-session',
              configOptions: [{ id: 'model', category: 'model', currentValue: 'fixture-model', options: [{ value: 'fixture-model', name: 'Fixture Model' }] }],
            },
          }));
        } else if (msg.method === 'session/close') {
          console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
        }
      });
    } else {
      process.exit(1);
    }
  `);
  const previous = process.env.STASHBASE_AGY_BIN;
  process.env.STASHBASE_AGY_BIN = cli;
  registerAgentAdapter({ ...adapter, runtime: () => ({
    ...runtimeDescriptorFor(adapter, cli),
    bootstrap: { phase: 'ready', progress: 1, message: 'Antigravity is ready.' },
  }) });
  const app = express();
  mountTerminalRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  t.after(async () => {
    fs.writeFileSync(release, '');
    fs.writeFileSync(releaseVersion, '');
    await new Promise<void>((resolve) => server.close(() => resolve()));
    registerAgentAdapter(adapter);
    if (previous === undefined) delete process.env.STASHBASE_AGY_BIN;
    else process.env.STASHBASE_AGY_BIN = previous;
    fs.rmSync(root, { recursive: true, force: true });
  });
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const url = `http://127.0.0.1:${address.port}/api/terminal/clis`;
  const antigravity = async (suffix = '') => {
    const response = await fetch(url + suffix, { signal: AbortSignal.timeout(4000) });
    assert.equal(response.status, 200);
    return (await response.json() as { clis: Awaited<ReturnType<typeof discoverAgentRuntimes>> }).clis
      .find((entry) => entry.id === 'antigravity');
  };

  const setup = await antigravity('?view=setup');
  assert.equal(setup?.bootstrap.phase, 'ready');
  assert.equal(setup.version, null);
  assert.equal(setup.metadataPending, true);

  const chat = await antigravity('?view=chat');
  assert.equal(chat?.bootstrap.phase, 'ready');
  assert.equal(chat.catalog, undefined);
  fs.writeFileSync(releaseVersion, '');
  assert.equal(await agentCliVersion(cli), '1.5.32');
  assert.equal((await antigravity('?view=setup'))?.metadataPending, undefined);
  assert.equal((await antigravity('?view=chat'))?.metadataPending, true);

  fs.writeFileSync(release, '');
  const full = await antigravity();
  assert.equal(full?.version, '1.5.32');
  assert.equal(full.catalog?.defaultModel, 'fixture-model');
  const settled = await antigravity('?view=chat');
  assert.equal(settled?.catalog?.defaultModel, 'fixture-model');
  assert.equal(settled.metadataPending, undefined);
});

test('an explicit session folder is accepted only when it is a registered project folder', () => {
  const members = ['/Users/me/Documents/StashBase/Notes', '/Users/me/Projects/Research'];

  // Explicit member folder → accepted with the stored member spelling.
  const accepted = resolveAgentSessionFolder('/Users/me/Projects/Research', members);
  assert.deepEqual(accepted, { ok: true, folder: '/Users/me/Projects/Research' });

  // Absent/empty → fall back to the window's current folder (no explicit binding).
  assert.deepEqual(resolveAgentSessionFolder('/Users/me/Projects/Research ', ['/Users/me/Projects/Research ']), { ok: true, folder: '/Users/me/Projects/Research ' });
  assert.equal(resolveAgentSessionFolder('/Users/me/Projects/Research ', members).ok, false);
  assert.deepEqual(resolveAgentSessionFolder(undefined, members), { ok: true });
  assert.deepEqual(resolveAgentSessionFolder(null, members), { ok: true });
  assert.deepEqual(resolveAgentSessionFolder('   ', members), { ok: true });

  // Anything outside membership is rejected — never bound to an agent session.
  assert.equal(resolveAgentSessionFolder('/etc', members).ok, false);
  assert.equal(resolveAgentSessionFolder('/Users/me/Projects/Research/nested', members).ok, false);
  assert.equal(resolveAgentSessionFolder('relative/path', members).ok, false);
  assert.equal(resolveAgentSessionFolder(['/Users/me/Projects/Research'], members).ok, false);
  assert.equal(resolveAgentSessionFolder('/anything', []).ok, false);
});

test('folder-bound teardown ends only the sessions bound to the removed folder', () => {
  const makeSession = (bound: string | null) => {
    const session = {
      windowId: 'test-window',
      disposed: false,
      termination: null as null | { kind: 'scope-removed'; folder: string },
      boundFolder: () => bound,
      dispose(termination?: { kind: 'scope-removed'; folder: string }) {
        session.disposed = true;
        session.termination = termination ?? null;
      },
    };
    return session;
  };
  const removedA = makeSession('/Users/me/Projects/Research');
  // Equivalent spelling still matches — comparison is filesystem identity.
  const removedB = makeSession('/Users/me/Projects/Research/');
  const otherFolder = makeSession('/Users/me/Documents/StashBase/Notes');
  const unstarted = makeSession(null);
  const sessions = liveSessionSet<ReturnType<typeof makeSession>>();
  for (const session of [removedA, removedB, otherFolder, unstarted]) sessions.add(session);

  sessions.killFolder('/Users/me/Projects/Research');

  assert.equal(removedA.disposed, true);
  assert.equal(removedB.disposed, true);
  assert.deepEqual(removedA.termination, {
    kind: 'scope-removed',
    folder: '/Users/me/Projects/Research',
  });
  assert.deepEqual(removedB.termination, removedA.termination);
  assert.equal(otherFolder.disposed, false);
  assert.equal(otherFolder.termination, null);
  assert.equal(unstarted.disposed, false);

  // Removed sessions left the set; the survivors are still tracked.
  removedA.disposed = false;
  sessions.killWindow();
  assert.equal(removedA.disposed, false);
  assert.equal(otherFolder.disposed, true);
  assert.equal(unstarted.disposed, true);
});

test('unsupported runtime connections return a contract error and close cleanly', () => {
  const sent: string[] = [];
  let closed = false;
  const ws = { send: (message: string) => sent.push(message), close: () => { closed = true; } };
  attachAgentRuntime('unsupported', ws as never, { windowId: 'test-window' });
  assert.deepEqual(sent, [JSON.stringify({ t: 'error', message: 'Unsupported agent runtime.' })]);
  assert.equal(closed, true);
});

test('native CLI smoke checks report protocol incompatibility with an actionable error', () => {
  const codex = smokeNativeAgentCli('codex', '/native/codex', () => ({ status: 0, stdout: 'usage: codex', stderr: '' }));
  assert.equal(codex.ok, false);
  assert.match(codex.message, /app-server/);

  const claude = smokeNativeAgentCli('claude', '/native/claude', () => ({ status: 1, stdout: '', stderr: 'bad flag' }));
  assert.equal(claude.ok, false);
  assert.match(claude.message, /exit code 1/);
});

test('session requests require an explicit registered project and reject unbound or aggregate scope', () => {
 const project = '/work/project';
 for (const scope of ['unbound', 'all', '', []]) assert.equal(resolveAgentSessionScope(scope, project, [project]).ok, false);
 for (const folder of [undefined, '', '/outside']) assert.equal(resolveAgentSessionScope(undefined, folder, [project]).ok, false);
 assert.deepEqual(resolveAgentSessionScope(undefined, project, [project]), { ok: true, scope: { kind: 'folder', path: project } });
 assert.throws(() => resolveSessionBinding({ currentFolder: null }), /Open a project/);
 assert.deepEqual(resolveSessionBinding({ folder: project, currentFolder: '/other' }), { cwd: project });
});
