import './isolated-home.ts';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  antigravityAuthState,
  antigravityIsAuthenticated,
  authorizationPage,
  clearAntigravityModelProvider,
  loginToAntigravity,
} from '../antigravity-setup.ts';
import { AgentAccountRefusedError, AgentBrowserSignInUnsupportedError } from '../agent-setup-diagnostic.ts';
import { AgentBootstrapCoordinator } from '../agent-bootstrap-coordinator.ts';
import { updateAntigravity, verifyAgentExecutable } from '../agent-install-scripts.ts';
import { antigravityCurrentModel, antigravityModelsFromListing, withCurrentModel } from '../antigravity-model-catalog.ts';
import { antigravityErrorFromStderr, parseAntigravityLine } from '../antigravity-protocol.ts';
import { isReadOnlyShellSyntax } from '../agent-shell-policy.ts';
import { antigravityHookCommand, antigravityHookLauncher, ensureAgentMcp } from '../agent-mcp.ts';

const geminiConfigurationFailure = 'modelProvider is set to "gemini" in settings.json, but the GEMINI_API_KEY environment variable is not set. Set GEMINI_API_KEY to your Gemini API key, or remove "modelProvider" from settings.json to use the default backend.';

test('a CLI with a usage subcommand checks the sign-out without starting headless login', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-usage-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'usage.cjs');
  fs.writeFileSync(script, `
const args = process.argv.slice(2);
if (args[0] === '--help') console.log('Available subcommands:\\n  usage    Show account quota usage');
else if (args[0] === 'usage') { console.error('Error: Please sign in to view account usage.'); process.exitCode = 1; }
else { console.error('Unexpected headless login request: ' + args.join(' ')); process.exitCode = 42; }
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@node "%~dp0usage.cjs" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  assert.equal(await antigravityIsAuthenticated(executable), false);
});

test('an explicit Antigravity backend configuration failure rechecks without opening sign-in', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy configuration '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const repaired = path.join(root, 'repaired');
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, `const fs = require('node:fs');
if (process.argv.includes('--version')) console.log('1.4.0');
else if (fs.existsSync(${JSON.stringify(repaired)})) console.log('{"status":"SUCCESS"}');
else { console.error(${JSON.stringify(geminiConfigurationFailure)}); process.exit(1); }
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  let browsers = 0;
  let configured = 0;
  const coordinator = new AgentBootstrapCoordinator({
    resolveExecutable: () => executable,
    resolveNativeExecutable: () => executable,
    installRuntime: async () => { throw new Error('Configuration recovery must not reinstall a working CLI.'); },
    verifyExecutable: (_id, selected, signal) => verifyAgentExecutable(selected, 'Antigravity', process.env, 1000, signal),
    isAuthenticated: (_id, selected, signal) => antigravityIsAuthenticated(selected, signal),
    login: (_id, selected, signal) => loginToAntigravity(selected, signal, { onSignInStarted: () => { browsers++; } }),
    configureMcp: () => { configured++; },
    consumeFailure: () => false,
  });
  coordinator.connectIfInstalled('antigravity');
  const failure = (await coordinator.wait('antigravity')).failure;
  assert.equal(failure?.code, 'authentication-check-failed');
  assert.equal(failure?.retryAction, 'reset-provider');
  assert.match(failure?.message ?? '', /settings\.json/);
  assert.match(failure?.message ?? '', /default backend/i);
  assert.ok(failure?.message.includes(`Remove "modelProvider" from ${path.join(os.homedir(), '.gemini', 'antigravity-cli', 'settings.json')}`));
  assert.doesNotMatch(failure?.message ?? '', /GEMINI_API_KEY/);
  coordinator.login('antigravity');
  const login = await coordinator.wait('antigravity');
  assert.equal(login.failure?.code, 'authentication-check-failed');
  assert.equal(login.failure?.retryAction, 'reset-provider');
  assert.equal(browsers, 0);
  assert.equal(configured, 0);
  fs.writeFileSync(repaired, '');
  coordinator.begin('antigravity');
  assert.equal((await coordinator.wait('antigravity')).phase, 'ready');
  assert.equal(configured, 1);
});

test('explicit provider reset removes only modelProvider from settings.json while preserving other keys and malformed files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-settings-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const settings = path.join(root, 'settings.json');
  fs.writeFileSync(settings, '\uFEFF{\n  "modelProvider": "gemini",\n  "theme": "light",\n  "auth": { "type": "oauth-personal" }\n}\n');
  assert.equal(await clearAntigravityModelProvider(settings), true);
  const updated = fs.readFileSync(settings, 'utf8');
  assert.ok(updated.startsWith('\uFEFF'), 'BOM should be preserved');
  assert.deepEqual(JSON.parse(updated.slice(1)), { theme: 'light', auth: { type: 'oauth-personal' } });
  // Second call is a clean no-op.
  assert.equal(await clearAntigravityModelProvider(settings), false);
  // Malformed JSON is rejected without corrupting the file.
  const broken = path.join(root, 'broken.json');
  fs.writeFileSync(broken, '{ bad json');
  await assert.rejects(clearAntigravityModelProvider(broken), /Could not parse/);
  assert.equal(fs.readFileSync(broken, 'utf8'), '{ bad json');
});

test('the sign-in check tells signed out, refused, and unknown apart', () => {
  for (const result of [
    { status: 1, stdout: '', stderr: geminiConfigurationFailure },
    { status: 0, stdout: JSON.stringify({ status: 'ERROR', error: geminiConfigurationFailure }), stderr: '' },
    { status: 2, stdout: '', stderr: "error: usage is not available with a Gemini API key; see https://aistudio.google.com/usage for the key's usage" },
  ]) assert.equal(antigravityAuthState(result).state, 'configuration-error');
  assert.deepEqual(antigravityAuthState({ status: 0, stdout: '{"status":"SUCCESS","command":{"name":"usage"}}', stderr: '' }), { state: 'signed-in' });
  assert.deepEqual(antigravityAuthState({ status: 0, stdout: '{"status":"SUCCESS"}', stderr: 'Not signed in' }), { state: 'signed-in' });
  assert.deepEqual(antigravityAuthState({ status: 1, stdout: '', stderr: 'error: authentication required' }), { state: 'signed-out' });
  assert.deepEqual(antigravityAuthState({ status: 0, stdout: '{"status":"ERROR","error":"Not signed in"}', stderr: '' }), { state: 'signed-out' });
  assert.deepEqual(antigravityAuthState({ status: 3, stdout: '', stderr: 'AGY_ERROR: {"short_error":"deadline exceeded"}' }), { state: 'unknown' });
  assert.deepEqual(antigravityAuthState({ status: 0, stdout: '{"status":"ERROR","error":"backend unavailable"}', stderr: '' }), { state: 'unknown' });
  for (const ambiguous of [
    { status: 0, stdout: '', stderr: '' },
    { status: 0, stdout: 'Antigravity IDE 1.9.0\n', stderr: '' },
    { status: 0, stdout: '{}', stderr: '' },
  ]) assert.deepEqual(antigravityAuthState(ambiguous), { state: 'unknown' });
  // Recorded from agy 1.4.0 for a signed-in account outside the available regions.
  const refusal = 'Your current account is not eligible for Gemini Code Assist for individuals because it is not currently available in your location.';
  const chain = `/usage failed: retrieving quota summary: failed to retrieve user quota summary: PERMISSION_DENIED (code 403): ${refusal}`;
  assert.deepEqual(antigravityAuthState({
    status: 1,
    stdout: JSON.stringify({ conversation_id: '', status: 'ERROR', response: '', error: chain }),
    stderr: `error: ${chain}`,
  }), { state: 'refused', reason: refusal });
});

test('exit-0 non-JSON launcher output never fakes Antigravity sign-in and routes IDE shims to Update', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-ide-shim-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const installedNative = path.join(root, 'native-installed');
  const script = path.join(root, 'shim.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('1.9.0'); process.exit(0); }
if (!fs.existsSync(${JSON.stringify(installedNative)})) {
  if (args[0] === '--help') { console.log('Antigravity IDE launcher\\n  --new-window   Open a new window'); process.exit(0); }
  // IDE launchers ignore unknown CLI flags and exit 0 with no JSON envelope.
  process.exit(0);
}
if (args[0] === '--help') { console.log('Available subcommands:\\n  acp    Start the ACP server\\n  usage  Show account quota usage'); process.exit(0); }
if (args[0] === 'usage') { console.error('Error: Please sign in to view account usage.'); process.exit(1); }
process.exit(1);
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  let configured = 0;
  let installed = 0;
  const coordinator = new AgentBootstrapCoordinator({
    resolveExecutable: () => executable,
    resolveNativeExecutable: () => executable,
    installRuntime: async () => {
      installed++;
      fs.writeFileSync(installedNative, '');
    },
    verifyExecutable: (_id, selected, signal) => verifyAgentExecutable(selected, 'Antigravity', process.env, 5000, signal),
    isAuthenticated: (_id, selected, signal) => antigravityIsAuthenticated(selected, signal),
    login: (_id, selected, signal, options) => loginToAntigravity(selected, signal, options),
    configureMcp: () => { configured++; },
    consumeFailure: () => false,
  });

  coordinator.begin('antigravity');
  const first = await coordinator.wait('antigravity');
  assert.equal(first.phase, 'failed');
  assert.equal(first.failure?.stage, 'authentication');
  assert.equal(first.failure?.code, 'authentication-check-failed');
  assert.equal(first.failure?.retryAction, 'update');
  assert.equal(configured, 0, 'MCP must never be configured after a false exit-0 probe');

  coordinator.update('antigravity');
  const updated = await coordinator.wait('antigravity');
  assert.equal(installed, 1);
  assert.equal(updated.phase, 'failed');
  assert.equal(updated.failure?.code, 'authentication-required');
  assert.equal(updated.failure?.retryAction, 'login');
  assert.equal(configured, 0);
});

test('large signed-in JSON envelopes survive probe capture while empty exit-0 CLI output fails closed', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-probe-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const modeFile = path.join(root, 'mode');
  const script = path.join(root, 'probe.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--help') { console.log('Available subcommands:\\n  acp    Start the ACP server\\n  usage  Show account quota usage'); process.exit(0); }
const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
if (mode === 'large') {
  console.log(JSON.stringify({ status: 'SUCCESS', command: { name: 'usage' }, response: 'x'.repeat(5500) }));
  process.exit(0);
}
if (mode === 'empty') {
  process.exit(0);
}
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });

  fs.writeFileSync(modeFile, 'large');
  assert.equal(await antigravityIsAuthenticated(executable), true);

  fs.writeFileSync(modeFile, 'empty');
  await assert.rejects(antigravityIsAuthenticated(executable), /Could not check Antigravity sign-in/);
});

test('Antigravity browser sign-in lets the ACP process exit cleanly on stdin EOF before forcing termination', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-grace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const flushed = path.join(root, 'credentials-flushed');
  const executable = browserSignInFixture(t, `
    reply(request.id, {result:{}});
    process.stdin.on('end', () => {
      setTimeout(() => {
        require('node:fs').writeFileSync(${JSON.stringify(flushed)}, 'ok');
        process.exit(0);
      }, 80);
    });
  `);
  await loginToAntigravity(executable, new AbortController().signal, { reauthenticate: true });
  assert.equal(fs.readFileSync(flushed, 'utf8'), 'ok');
});

test('a refused account fails setup as refused, not as a failed sign-in check', async () => {
  const coordinator = new AgentBootstrapCoordinator({
    resolveExecutable: () => '/native/agy',
    resolveNativeExecutable: () => '/native/agy',
    installRuntime: async () => {},
    verifyExecutable: async () => {},
    isAuthenticated: () => { throw new AgentAccountRefusedError('Antigravity is signed in, but Google refused this account: not available in your location.'); },
    login: async () => {},
    configureMcp: () => {},
    consumeFailure: () => false,
  });
  coordinator.begin('antigravity');
  const status = await coordinator.wait('antigravity');
  assert.equal(status.failure?.stage, 'authentication');
  assert.equal(status.failure?.code, 'account-refused');
  assert.match(status.failure?.message ?? '', /Google refused this account: not available in your location\./);
});

test('sign-in reuses a signed-in account without requesting browser authorization', async () => {
  const result = await loginToAntigravity('/native/agy', new AbortController().signal, {
    onSignInStarted: () => { throw new Error('An existing sign-in must not ask for the browser.'); },
  }, { isAuthenticated: async () => true });
  assert.equal(result, 'verified');
});

function browserSignInFixture(t: { after(cleanup: () => void): void }, authenticate: string, {
  help = '  acp   Start the ACP server',
  methodId = 'oauth-personal',
  offeredMethods = ['oauth-personal', 'oauth-business'],
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy browser '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'fixture.cjs');
  fs.writeFileSync(script, `
const assert = require('node:assert/strict');
const args = process.argv.slice(2);
if (args[0] === '--help') { console.log(${JSON.stringify(help)}); process.exit(0); }
assert.deepEqual(args, ['acp']);
assert.ok(!process.stdin.isTTY);
assert.ok(!process.stdout.isTTY);
const reply = (id, body) => console.log(JSON.stringify({jsonrpc:'2.0', id, ...body}));
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  assert.equal(request.jsonrpc, '2.0');
  if (request.method === 'initialize') {
    reply(request.id, {result:{protocolVersion:1, authMethods:${JSON.stringify(offeredMethods.map((id) => ({ id })))}}});
    return;
  }
  assert.equal(request.method, 'authenticate');
  assert.deepEqual(request.params, {methodId:${JSON.stringify(methodId)}});
  ${authenticate}
});
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@node "%~dp0fixture.cjs" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  return executable;
}

const googleSignInPage = 'https://accounts.google.com/o/oauth2/v2/auth?response_type=code&state=private-attempt&redirect_uri=http%3A%2F%2Flocalhost%3A45790%2Fauth%2Fcallback';
const signInPrefix = 'Open the following link to authenticate the ACP server: ';

test('Antigravity requests provider-owned browser sign-in through ACP and checks readiness before configuring MCP', async (t) => {
  const executable = browserSignInFixture(t, `
    console.error(${JSON.stringify(signInPrefix + 'https://untrusted.example/sign-in')});
    console.error(${JSON.stringify(signInPrefix + googleSignInPage)});
    reply(request.id, {result:{}});
  `);
  const pages: string[] = [];
  let readinessChecks = 0;
  const coordinator = new AgentBootstrapCoordinator({
    resolveExecutable: () => executable,
    resolveNativeExecutable: () => executable,
    installRuntime: async () => assert.fail('Login must not reinstall the CLI'),
    verifyExecutable: async () => {},
    isAuthenticated: () => {
      readinessChecks++;
      assert.match(coordinator.status('antigravity').message ?? '', /Browser sign-in complete/);
      throw new AgentAccountRefusedError('Google refused this account.');
    },
    login: (_id, selected, signal, options) => loginToAntigravity(selected, signal, {
      ...options,
      onSignInUrl: (page) => {
        options.onSignInUrl?.(page);
        pages.push(page);
      },
    }, { isAuthenticated: async () => false }),
    configureMcp: () => assert.fail('A refused account must not reach MCP setup'),
    consumeFailure: () => false,
  });
  coordinator.login('antigravity');
  const status = await coordinator.wait('antigravity');
  assert.equal(status.failure?.code, 'account-refused');
  assert.equal(readinessChecks, 1);
  assert.deepEqual(pages, [googleSignInPage]);
});

test('Antigravity 1.5.30+ captures its loopback onboarding sign-in URL from the ACP log file and ignores untrusted hosts', async (t) => {
  assert.equal(
    authorizationPage('I1214 22:17:47.157765 84 manager.go:1201] Opening browser for Google sign-in: http://127.0.0.1:57855/onboarding?login=true&acpOnboarding=1'),
    'http://127.0.0.1:57855/onboarding?login=true&acpOnboarding=1&useWebSocket=false',
  );
  assert.equal(
    authorizationPage('I1214 22:17:47.157765 84 manager.go:1201] Opening browser for Google sign-in: http://127.0.0.1:57855/onboarding?login=true&acpOnboarding=1&useWebSocket=true'),
    'http://127.0.0.1:57855/onboarding?login=true&acpOnboarding=1&useWebSocket=true',
  );
  assert.equal(
    authorizationPage('I1214 22:17:47.157765 84 manager.go:1201] Opening browser for Google sign-in: http://untrusted.example:57855/onboarding?login=true'),
    undefined,
  );
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-log-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const script = path.join(root, 'fixture.cjs');
  const onboardingUrl = 'http://127.0.0.1:57855/onboarding?login=true&acpOnboarding=1';
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--help') { console.log('  acp   Start the ACP server'); process.exit(0); }
if (args[0] === 'acp' && args[1] === '--help') { console.log('  --log-file   Override ACP log file path'); process.exit(0); }
const logIdx = args.indexOf('--log-file');
const logFile = logIdx !== -1 ? args[logIdx + 1] : null;
const reply = (id, body) => console.log(JSON.stringify({jsonrpc:'2.0', id, ...body}));
require('node:readline').createInterface({input: process.stdin}).on('line', line => {
  const request = JSON.parse(line);
  if (request.method === 'initialize') {
    reply(request.id, {result:{protocolVersion:1, authMethods:[{id:'oauth-personal'}]}});
    return;
  }
  if (request.method === 'authenticate' && logFile) {
    fs.writeFileSync(logFile, 'I1214 22:17:47.157765 84 manager.go:1201] Opening browser for Google sign-in: ${onboardingUrl}\\n');
    setTimeout(() => reply(request.id, {result:{}}), 400);
  }
});
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  const pages: string[] = [];
  await loginToAntigravity(executable, new AbortController().signal, {
    reauthenticate: true,
    onSignInUrl: (url) => pages.push(url),
  }, { isAuthenticated: async () => false });
  assert.deepEqual(pages, [`${onboardingUrl}&useWebSocket=false`]);
});

test('modern Antigravity prefers direct `agy login` OAuth over ACP onboarding, supports cancel and reauth logout', async (t) => {
  assert.equal(authorizationPage(`  ${googleSignInPage}  `), googleSignInPage);
  assert.equal(authorizationPage('  https://untrusted.example/o/oauth2/auth?response_type=code&state=1&redirect_uri=http%3A%2F%2Flocalhost%3A1234%2Fcb  '), undefined);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-direct-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const loggedOut = path.join(root, 'logged-out');
  const modeFile = path.join(root, 'mode');
  const script = path.join(root, 'fixture.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('Available subcommands:\\n  acp     Start the ACP server\\n  login   Sign in to your account\\n  logout  Sign out and clear saved credentials');
  process.exit(0);
}
if (args[0] === 'acp') {
  console.error('ACP must not be used for personal sign-in when agy login is available');
  process.exit(42);
}
if (args[0] === 'logout') {
  fs.writeFileSync(${JSON.stringify(loggedOut)}, '1');
  process.exit(0);
}
if (args[0] === 'login') {
  const mode = fs.readFileSync(${JSON.stringify(modeFile)}, 'utf8').trim();
  if (mode === 'reauth' && !fs.existsSync(${JSON.stringify(loggedOut)})) {
    console.log('Already signed in as old@example.com.');
    process.exit(0);
  }
  console.log('Opening your browser to sign in with Google...');
  console.log('If the browser does not open automatically, visit:');
  console.log('');
  console.log('  ' + ${JSON.stringify(googleSignInPage)});
  if (mode === 'wait') {
    setInterval(() => {}, 1000);
    return;
  }
  console.log('Waiting for sign-in to complete...');
  process.exit(0);
}
process.exit(1);
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });

  // 1. Direct sign-in succeeds without touching ACP and exposes the Google OAuth URL.
  fs.writeFileSync(modeFile, 'direct');
  const pages: string[] = [];
  let started = 0;
  await loginToAntigravity(executable, new AbortController().signal, {
    onSignInStarted: () => { started++; },
    onSignInUrl: (url) => pages.push(url),
  }, { isAuthenticated: async () => false });
  assert.equal(started, 1);
  assert.deepEqual(pages, [googleSignInPage]);

  // 2. Reauthenticate clears stale credentials via `agy logout` if `agy login` reports already signed in.
  fs.writeFileSync(modeFile, 'reauth');
  const reauthPages: string[] = [];
  await loginToAntigravity(executable, new AbortController().signal, {
    reauthenticate: true,
    onSignInUrl: (url) => reauthPages.push(url),
  }, { isAuthenticated: async () => false });
  assert.equal(fs.existsSync(loggedOut), true);
  assert.deepEqual(reauthPages, [googleSignInPage]);

  // 3. Cancellation terminates the waiting `agy login` process cleanly.
  fs.writeFileSync(modeFile, 'wait');
  const cancel = new AbortController();
  const reason = new Error('cancelled direct login');
  await assert.rejects(loginToAntigravity(executable, cancel.signal, {
    onSignInUrl: () => cancel.abort(reason),
  }, { isAuthenticated: async () => false }), (err) => err === reason);
});

test('direct `agy login` finishes automatically when external sign-in completes via `agy login --status`', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-external-login-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const marker = path.join(root, 'signed-in');
  const script = path.join(root, 'fixture.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === '--help') {
  console.log('Available subcommands:\\n  login   Sign in to your account');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--help') {
  console.log('Flags:\\n  --status  Check current authentication status and exit');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--status') {
  if (fs.existsSync(${JSON.stringify(marker)})) {
    console.log('Signed in as reader@example.com (Google OAuth).');
    process.exit(0);
  }
  console.log('Not signed in.');
  process.exit(1);
}
if (args[0] === 'login') {
  console.log('  ' + ${JSON.stringify(googleSignInPage)});
  setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, '1'), 60);
  setInterval(() => {}, 1000);
  return;
}
process.exit(1);
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@"${process.execPath}" "${script}" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });

  const started = Date.now();
  await loginToAntigravity(executable, new AbortController().signal, {}, {
    isAuthenticated: async () => false,
    pollMs: 25,
    exitGraceMs: 40,
  });
  assert.ok(Date.now() - started < 10_000);

  // Reauthentication must not short-circuit on the existing `--status` marker.
  const cancel = new AbortController();
  const reason = new Error('stopped reauth');
  await assert.rejects(loginToAntigravity(executable, cancel.signal, {
    reauthenticate: true,
    onSignInUrl: () => {
      setTimeout(() => cancel.abort(reason), 120);
    },
  }, { isAuthenticated: async () => false, pollMs: 20, exitGraceMs: 20 }), (err) => err === reason);
});

test('Antigravity stops an in-progress browser wait and keeps OAuth parameters out of failed diagnostics', async (t) => {
  const failed = browserSignInFixture(t, `
    console.error(${JSON.stringify(signInPrefix + googleSignInPage)});
    reply(request.id, {error:{code:-32603, message:'Provider refused browser sign-in.'}});
  `);
  await assert.rejects(loginToAntigravity(failed, new AbortController().signal, { reauthenticate: true }), (error: Error) => {
    assert.match(error.message, /Provider refused browser sign-in/);
    assert.doesNotMatch(error.message, /private-attempt/);
    return true;
  });
  const waiting = browserSignInFixture(t, `console.error(${JSON.stringify(signInPrefix + googleSignInPage)});`);
  const cancel = new AbortController();
  const reason = new Error('stopped waiting');
  await assert.rejects(loginToAntigravity(waiting, cancel.signal, {
    reauthenticate: true, onSignInUrl: () => cancel.abort(reason),
  }), (error) => error === reason);
});

test('Antigravity can start Gemini Enterprise browser sign-in on a fresh profile', async (t) => {
  const executable = browserSignInFixture(t, 'reply(request.id, {result:{}});', {
    methodId: 'oauth-business',
  });
  let started = false;
  await loginToAntigravity(executable, new AbortController().signal, {
    enterprise: true,
    onSignInStarted: () => { started = true; },
  }, { isAuthenticated: async () => true });
  assert.ok(started);
});

test('Antigravity reports an unavailable account method without retrying the same updater', async (t) => {
  const executable = browserSignInFixture(t, '', { offeredMethods: ['oauth-personal'] });
  await assert.rejects(
    loginToAntigravity(executable, new AbortController().signal, {
      enterprise: true,
      onSignInStarted: () => assert.fail('The browser flow was not advertised'),
    }, { isAuthenticated: async () => false }),
    (error: Error) => !(error instanceof AgentBrowserSignInUnsupportedError) &&
      error.message.includes('does not offer Gemini Enterprise browser sign-in'),
  );
});

test('an older Antigravity asks for an update instead of starting an interactive terminal', async (t) => {
  const executable = browserSignInFixture(t, '', { help: 'Available subcommands:' });
  await assert.rejects(loginToAntigravity(executable, new AbortController().signal, {
    reauthenticate: true,
    onSignInStarted: () => { throw new Error('An older runtime cannot start browser sign-in.'); },
  }), AgentBrowserSignInUnsupportedError);
});

test('Antigravity update uses the managed CLI and checks it supports browser sign-in afterward', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy update '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const upgradeAvailable = path.join(root, 'upgrade-available');
  const updated = path.join(root, 'updated');
  const script = path.join(root, 'fixture.cjs');
  fs.writeFileSync(script, `
const fs = require('node:fs');
const upgraded = fs.existsSync(${JSON.stringify(updated)});
switch (process.argv[2]) {
  case 'update':
    if (fs.existsSync(${JSON.stringify(upgradeAvailable)})) fs.writeFileSync(${JSON.stringify(updated)}, '');
    break;
  case '--version':
    console.log(upgraded ? '1.5.25' : '1.4.0');
    break;
  case '--help':
    if (upgraded) console.log('  acp  Start the ACP server');
    break;
  default:
    process.exitCode = 1;
}
`);
  const executable = path.join(root, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  fs.writeFileSync(executable, process.platform === 'win32'
    ? `@node "%~dp0fixture.cjs" %*\r\n`
    : `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`, { mode: 0o755 });
  const signal = new AbortController().signal;
  await assert.rejects(updateAntigravity(executable, signal), /does not support browser sign-in/);
  fs.writeFileSync(upgradeAvailable, '');
  await updateAntigravity(executable, signal);
  assert.ok(fs.existsSync(updated));
});

test('model variants that differ only by effort become one model with those efforts', () => {
  const listing = JSON.stringify({
    status: 'SUCCESS',
    command: { name: 'models', data: { models: [
      { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
      { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
      { id: 'gemini-4-pro', label: 'Gemini 4 Pro', default: true },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'tiny-max', label: 'Tiny Max' },
    ] } },
  });
  assert.deepEqual(antigravityModelsFromListing(listing), {
    models: [
      { id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', supportedEfforts: ['low', 'high'] },
      { id: 'gemini-4-pro', label: 'Gemini 4 Pro', isDefault: true },
      { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5' },
      { id: 'tiny-max', label: 'Tiny Max' },
    ],
    defaultModel: 'gemini-4-pro',
  });
  assert.deepEqual(antigravityModelsFromListing('not json').models, []);
});

test('Auto runs a command unasked only when the line itself shows it only reads', () => {
  const allowedCommands = process.platform === 'win32'
    ? ['ls -la', 'Get-Location', 'Get-ChildItem minutes', 'type notes.md', 'cat "notes with spaces.md"', 'git log --oneline -5']
    : ['ls -la', 'head -20 notes.md', 'wc -l notes.md', 'date -u +%Y', 'cat "notes with spaces.md"', 'git log --oneline -5'];
  for (const command of allowedCommands) {
    assert.equal(isReadOnlyShellSyntax(command), true, command);
  }
  for (const command of ['rm -rf drafts', 'ls; rm x', 'ls && rm x', 'ls && pwd', 'cat notes.md | head -20', 'ls > out.txt', 'echo $(whoami)', 'find . -delete',
    'git push', 'git -C . status', 'git -c core.pager=sh log', 'sort -o x y', 'rg --pre=sh x', 'npm install', 'python script.py', '',
    'sort "-o" output.txt input.txt', "sort '-o' output.txt input.txt", 'sort -"o" output.txt input.txt',
    'sort -fo output.txt input.txt', 'sort --compress-program=sh input.txt', 'sort --out=output.txt input.txt',
    "find . '-delete'", 'find . -"exec" touch out +', 'find . "-fprint" out',
    "rg '--pre=sh' x", 'rg --hostname-bin=sh x', 'rg -z x', 'date 112412002026', 'date --set=tomorrow',
    'sort *', 'find . -name *.md', 'cat notes[12].md', 'ls || pwd', 'ls |', 'ls "unterminated', 'ls\nrm x']) {
    assert.equal(isReadOnlyShellSyntax(command), false, command);
  }
});

test('the model agy runs unchosen is the catalog default, with its effort', () => {
  // Recorded from agy 1.4.0: `--output-format json models` and `-p /model`.
  const listing = antigravityModelsFromListing(JSON.stringify({ status: 'SUCCESS', command: { name: 'models', data: { models: [
    { id: 'gemini-3.8-flash-high', label: 'Gemini 3.8 Flash (High)' },
    { id: 'gemini-3.8-flash-medium', label: 'Gemini 3.8 Flash (Medium)' },
    { id: 'gemini-3.8-flash-low', label: 'Gemini 3.8 Flash (Low)' },
    { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6 (Thinking)' },
    { id: 'gpt-oss-120b-medium', label: 'GPT-OSS 120B (Medium)' },
  ] } } }));
  assert.equal(listing.defaultModel, undefined, 'the listing alone names no default');
  const current = antigravityCurrentModel('{"status":"SUCCESS","command":{"name":"model","data":{"id":"gemini-3.8-flash-high","label":"Gemini 3.8 Flash (High)","effort":"high","is_default":false}}}');
  assert.deepEqual(current, { id: 'gemini-3.8-flash-high', effort: 'high' });
  const reading = withCurrentModel(listing, current);
  assert.equal(reading.defaultModel, 'gemini-3.8-flash');
  assert.deepEqual(reading.models[0], {
    id: 'gemini-3.8-flash', label: 'Gemini 3.8 Flash', supportedEfforts: ['low', 'medium', 'high'], isDefault: true, defaultEffort: 'high',
  });
  assert.equal(reading.models.filter((model) => model.isDefault).length, 1);
  assert.deepEqual(withCurrentModel(listing, { id: 'retired-model' }), listing, 'an unlisted current model is not invented');
  assert.deepEqual(withCurrentModel(listing, null), listing);
});

test('stream-json events read in their nested and flat forms, and failures carry the CLI\'s own words', () => {
  assert.deepEqual(parseAntigravityLine('{"event":"step_update","conversation_id":"c","step_index":2,"state":"DONE","step_type":"TOOL","tool_name":"view_file","tool_info":{"parameters":"{\\"AbsolutePath\\":\\"/a\\"}","output":"text"}}'), {
    kind: 'step', conversationId: 'c', index: 2, state: 'done', type: 'tool', textDelta: '',
    tool: { name: 'view_file', parameters: { AbsolutePath: '/a' }, output: 'text', error: '' },
  });
  assert.deepEqual(parseAntigravityLine('{"event":"result","result":{"status":"error","error":{"message":"bad model"},"denied_actions":[{"action":"command","display_name":"Run rm"}]}}'), {
    kind: 'result', conversationId: '', status: 'ERROR', response: '', error: 'bad model', finishedReason: '', deniedActions: ['Run rm'],
  });
  assert.equal(parseAntigravityLine('jetski: no output produced'), null);
  // Recorded from agy 1.4.0: a refused tool ends in ERROR, not DONE.
  const failed = parseAntigravityLine(JSON.stringify({ event: 'step_update', step_update: {
    conversation_id: 'c', step_index: 2, state: 'ERROR', step_type: 'tool', tool_name: 'call_mcp_tool',
    tool_info: { name: 'call_mcp_tool', parameters: { Arguments: {}, ServerName: 'stashbase', ToolName: 'list_projects' }, error: { type: 'TOOL_ERROR', message: 'permission check failed' } },
  } }));
  assert.equal(failed?.kind === 'step' && failed.state, 'error');
  assert.equal(failed?.kind === 'step' && failed.tool?.error, 'permission check failed');
  assert.equal(antigravityErrorFromStderr('noise\nAGY_ERROR: {"short_error":"429 rate limited","retryable":true}\n'), '429 rate limited');
  assert.equal(antigravityErrorFromStderr('error: unknown model "x"'), 'unknown model "x"');
});

test('Antigravity setup adds StashBase beside the reader\'s own MCP servers and hooks, and refuses a broken file', () => {
  const config = path.join(os.homedir(), '.gemini', 'config');
  fs.mkdirSync(config, { recursive: true });
  const mcp = path.join(config, 'mcp_config.json');
  const hooks = path.join(config, 'hooks.json');
  fs.writeFileSync(mcp, JSON.stringify({ mcpServers: { linter: { command: 'lint-mcp' }, stashbase: { command: 'old' } } }));
  const ownHook = { PreToolUse: [{ matcher: 'run_command', hooks: [{ command: '/my/guard' }] }] };
  fs.writeFileSync(hooks, JSON.stringify({ guard: ownHook }));
  ensureAgentMcp('antigravity');
  const binDir = path.join(os.homedir(), '.stashbase', 'bin');
  const expectedMcpLauncher = path.join(binDir, process.platform === 'win32' ? 'stashbase-mcp.cmd' : 'stashbase-mcp');
  const expectedHookLauncher = path.join(binDir, process.platform === 'win32' ? 'stashbase-antigravity-hook.cmd' : 'stashbase-antigravity-hook');
  const servers = JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers;
  assert.deepEqual(servers.linter, { command: 'lint-mcp' });
  assert.equal(servers.stashbase.command, expectedMcpLauncher);
  const written = JSON.parse(fs.readFileSync(hooks, 'utf8'));
  assert.deepEqual(written.guard, ownHook);
  const [entry] = written.stashbase.PreToolUse;
  assert.equal(entry.matcher, '*');
  assert.equal(entry.hooks[0].command, antigravityHookCommand(expectedHookLauncher));
  assert.ok(fs.existsSync(expectedHookLauncher), 'the hook launcher exists');
  if (process.platform !== 'win32') {
    assert.ok(fs.statSync(expectedHookLauncher).mode & 0o100, 'the hook launcher is executable');
  }

  fs.writeFileSync(hooks, '{ "guard": ');
  assert.throws(() => ensureAgentMcp('antigravity'), /leaving it untouched/);
  assert.equal(fs.readFileSync(hooks, 'utf8'), '{ "guard": ');

  // An empty file left by an earlier install holds nothing to keep; a BOM is not content.
  fs.writeFileSync(mcp, '');
  fs.writeFileSync(hooks, '\uFEFF{"guard":' + JSON.stringify(ownHook) + '}');
  ensureAgentMcp('antigravity');
  assert.equal(JSON.parse(fs.readFileSync(mcp, 'utf8')).mcpServers.stashbase.command, expectedMcpLauncher);
  assert.deepEqual(JSON.parse(fs.readFileSync(hooks, 'utf8')).guard, ownHook);
  fs.rmSync(config, { recursive: true, force: true });
});

test('the hook launcher is neutral outside StashBase, asks the host inside, and denies when the host is gone', { skip: process.platform === 'win32' }, async (t) => {
  const received: Array<{ session: string | undefined; body: string }> = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      received.push({ session: req.headers['x-stashbase-agent-session-id'] as string | undefined, body });
      res.setHeader('content-type', 'application/json');
      res.end('{"decision":"deny","reason":"declined"}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-hook-'));
  t.after(() => { server.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const launcher = path.join(root, 'hook');
  fs.writeFileSync(launcher, antigravityHookLauncher(port, process.platform), { mode: 0o755 });
  const payload = '{"conversationId":"c1","toolCall":{"name":"run_command","args":{}}}';
  const run = (env: NodeJS.ProcessEnv) => new Promise<string>((resolve, reject) => {
    const child = spawn(launcher, [], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    child.stdout.on('data', (chunk) => { out += chunk; });
    child.once('error', reject);
    // Outside StashBase the launcher exits without reading stdin. Its decision
    // is still asserted below, even when it closes the pipe before this write.
    child.stdin.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code !== 'EPIPE') reject(error);
    });
    child.once('close', () => resolve(out.trim()));
    child.stdin.end(payload);
  });
  const { STASHBASE_AGENT_SESSION_ID: _ignored, ...outside } = process.env;
  assert.equal(await run(outside), '{"decision":"allow"}');
  assert.equal(received.length, 0, 'a run outside StashBase never reaches the host');
  assert.equal(await run({ ...outside, STASHBASE_AGENT_SESSION_ID: 'session-1' }), '{"decision":"deny","reason":"declined"}');
  assert.deepEqual(received, [{ session: 'session-1', body: payload }]);
  server.close();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.match(await run({ ...outside, STASHBASE_AGENT_SESSION_ID: 'session-1' }), /"decision":"deny"/);
  assert.equal(spawnSync('sh', ['-n', launcher]).status, 0);
});

test('antigravityHookCommand escapes Windows cmd metacharacters and leaves non-Windows paths unchanged', () => {
  assert.equal(
    antigravityHookCommand('C:\\Users\\Jane Doe\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\Jane^ Doe\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  assert.equal(
    antigravityHookCommand('C:\\Users\\Jane (Work)\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\Jane^ ^(Work^)\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  assert.equal(
    antigravityHookCommand('C:\\Users\\Tom & Jerry\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\Tom^ ^&^ Jerry\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  assert.equal(
    antigravityHookCommand('C:\\Users\\100% Real\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\100^%^ Real\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  assert.equal(
    antigravityHookCommand('C:\\Users\\%TEMP%\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\^%TEMP^%\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  assert.equal(
    antigravityHookCommand('C:\\Users\\Plain\\.stashbase\\bin\\stashbase-antigravity-hook.cmd', 'win32'),
    'C:\\Users\\Plain\\.stashbase\\bin\\stashbase-antigravity-hook.cmd',
  );
  for (const platform of ['darwin', 'linux'] as const) {
    const unixPath = '/Users/jane doe/.stashbase/bin/stashbase-antigravity-hook';
    assert.equal(antigravityHookCommand(unixPath, platform), unixPath);
  }
});

test('MCP configs keep raw executable paths while Windows hook setup runs through cmd.exe under special characters', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-agy-meta-'));
  const home = path.join(root, 'Jane (Work) & %TEMP%');
  fs.mkdirSync(home, { recursive: true });
  const prevHome = process.env.HOME;
  const prevProfile = process.env.USERPROFILE;
  const prevCodex = process.env.CODEX_HOME;
  const prevClaude = process.env.CLAUDE_CONFIG_DIR;
  t.after(() => {
    for (const [key, val] of [
      ['HOME', prevHome],
      ['USERPROFILE', prevProfile],
      ['CODEX_HOME', prevCodex],
      ['CLAUDE_CONFIG_DIR', prevClaude],
    ] as const) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CODEX_HOME = path.join(home, '.codex');
  process.env.CLAUDE_CONFIG_DIR = home;

  ensureAgentMcp('antigravity');
  ensureAgentMcp('claude');
  ensureAgentMcp('codex');

  const expectedMcp = path.join(home, '.stashbase', 'bin', process.platform === 'win32' ? 'stashbase-mcp.cmd' : 'stashbase-mcp');
  const expectedHook = path.join(home, '.stashbase', 'bin', process.platform === 'win32' ? 'stashbase-antigravity-hook.cmd' : 'stashbase-antigravity-hook');

  const agyMcp = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'mcp_config.json'), 'utf8'));
  const claudeMcp = JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));
  const codexToml = fs.readFileSync(path.join(home, '.codex', 'config.toml'), 'utf8');
  assert.equal(agyMcp.mcpServers.stashbase.command, expectedMcp);
  assert.equal(claudeMcp.mcpServers.stashbase.command, expectedMcp);
  assert.ok(codexToml.includes(`command = ${JSON.stringify(expectedMcp)}`));

  const hooksJson = JSON.parse(fs.readFileSync(path.join(home, '.gemini', 'config', 'hooks.json'), 'utf8'));
  const hookCommand = hooksJson.stashbase.PreToolUse[0].hooks[0].command as string;
  assert.equal(hookCommand, antigravityHookCommand(expectedHook));

  if (process.platform !== 'win32') return;
  const mcpWrapperBody = fs.readFileSync(expectedMcp, 'utf8');
  assert.match(mcpWrapperBody, /^set "STASHBASE_APP_ROOT=.*"/m);
  assert.match(mcpWrapperBody, /^"[^"]+" "[^"]+" %\* --port=\d+$/m);

  const { STASHBASE_AGENT_SESSION_ID: _ignored, ...outside } = process.env;
  for (const args of [
    ['/c', hookCommand],
    ['/d', '/s', '/c', `"${hookCommand}"`],
  ]) {
    const result = spawnSync('cmd.exe', args, {
      env: outside,
      input: '{"conversationId":"c1"}',
      encoding: 'utf8',
      windowsVerbatimArguments: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), '{"decision":"allow"}');
  }
});
