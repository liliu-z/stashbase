/**
 * Periodic upstream Agent CLI compatibility audit (Claude, Codex, Antigravity).
 *
 * Exercises the real installed CLIs against StashBase's actual parsers,
 * protocol transports, guards, and release/installer contracts:
 *   - Default mode: account-free contract checks (version/feed, protocol
 *     handshake, auth-status parsing, installer URLs & POSIX syntax, Claude
 *     SDK registry version, and a local fake-Anthropic SSE gateway E2E run
 *     against the real installed `claude` CLI + StashBase PreToolUse guards).
 *   - `--live`: additionally runs a minimal 1-turn tool canary on signed-in
 *     runtimes (using the cheapest model and low effort in a disposable dir).
 *
 * Usage:
 *   pnpm verify:upstream-agents [--only=claude,codex,antigravity] [--live] [--skip-network] [--json]
 */
import { EventEmitter } from 'node:events';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { agentCliEnv, agentCliVersion, commandDir } from '../server/agent-cli.ts';
import { agentCliLaunch } from '../server/agent-cli-launch.ts';
import { nativeAgentAuthState } from '../server/agent-auth-flow.ts';
import {
  agentPowerShellBootstrapWrapper,
  CLAUDE_PS1_BOOTSTRAP,
  CODEX_PS1_BOOTSTRAP,
  fetchBoundedText,
} from '../server/agent-install-scripts.ts';
import { projectNativeReadGuard, projectNativeWriteGuard } from '../server/agent-native-write-guard.ts';
import { smokeNativeAgentProtocol } from '../server/agent-native-smoke.ts';
import { probeAgentCommand } from '../server/agent-probe.ts';
import { agentExecutableFor } from '../server/agent-registry.ts';
import { AGENT_RELEASE_FEEDS, isNewerRelease } from '../server/agent-runtime-releases.ts';
import { connectAntigravityAcp } from '../server/antigravity-acp-transport.ts';
import { createAntigravityHistoryStore } from '../server/antigravity-history.ts';
import { antigravityAcpArgs, parseAcpSessionResult } from '../server/antigravity-protocol.ts';
import { AntigravitySession } from '../server/antigravity-session-runtime.ts';
import { antigravityAuthState } from '../server/antigravity-setup.ts';
import { claudeAccessModeFromNative } from '../server/claude-session-helpers.ts';
import { loadCodexModelCatalog } from '../server/codex-model-catalog.ts';
import { connectCodexAppServer } from '../server/codex-rpc-transport.ts';
import { NATIVE_AGENTS, nativeAgentInstallerUrl } from '../server/native-agents.ts';

const ALL_AGENTS = ['claude', 'codex', 'antigravity'];

function parseArgs(argv) {
  let only = ALL_AGENTS;
  let live = false;
  let skipNetwork = false;
  let json = false;
  for (const arg of argv) {
    if (arg === '--live') live = true;
    else if (arg === '--skip-network') skipNetwork = true;
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--only=')) {
      only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter((s) => ALL_AGENTS.includes(s));
    }
  }
  return { only: only.length ? only : ALL_AGENTS, live, skipNetwork, json };
}

function checkResult(name, status, detail, meta) {
  return { name, status, detail, ...(meta ? { meta } : {}) };
}

async function checkReleaseFeed(id, installedVersion) {
  const feed = AGENT_RELEASE_FEEDS[id];
  const url = feed.url();
  if (!url) return checkResult('release-feed', 'skip', 'no feed for this platform');
  try {
    const body = await fetchBoundedText(url, AbortSignal.timeout(15_000), feed.maxBytes);
    const latest = feed.version(body);
    if (!latest) return checkResult('release-feed', 'fail', `feed returned unparseable version (${url})`);
    const behind = installedVersion && isNewerRelease(latest, installedVersion);
    return checkResult(
      'release-feed',
      'pass',
      behind ? `installed ${installedVersion} < latest ${latest} (update available)` : `latest ${latest} (up to date)`,
      { url, latest, installed: installedVersion, updateAvailable: Boolean(behind) },
    );
  } catch (error) {
    return checkResult('release-feed', 'fail', `feed fetch failed (${url}): ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkInstallers(id) {
  const results = [];
  const posixUrl = nativeAgentInstallerUrl(id, 'darwin');
  const winUrl = nativeAgentInstallerUrl(id, 'win32');
  try {
    const posixScript = await fetchBoundedText(posixUrl, AbortSignal.timeout(15_000), 2_000_000);
    if (!posixScript.trim()) {
      results.push(checkResult('installer-posix', 'fail', `empty script at ${posixUrl}`));
    } else if (process.platform !== 'win32') {
      const shell = NATIVE_AGENTS[id].installer.posixShell === 'bash' ? '/bin/bash' : '/bin/sh';
      const syntax = spawnSync(shell, ['-n'], { input: posixScript, encoding: 'utf8', timeout: 5_000 });
      if (syntax.status !== 0) {
        results.push(checkResult('installer-posix', 'fail', `${shell} -n failed on ${posixUrl}: ${syntax.stderr.trim()}`));
      } else {
        results.push(checkResult('installer-posix', 'pass', `${posixUrl} (${posixScript.length} B, ${shell} -n ok)`));
      }
    } else {
      results.push(checkResult('installer-posix', 'pass', `${posixUrl} (${posixScript.length} B)`));
    }
  } catch (error) {
    results.push(checkResult('installer-posix', 'fail', `${posixUrl}: ${error instanceof Error ? error.message : String(error)}`));
  }

  try {
    const psScript = await fetchBoundedText(winUrl, AbortSignal.timeout(15_000), 2_000_000);
    if (!psScript.trim()) {
      results.push(checkResult('installer-win32', 'fail', `empty script at ${winUrl}`));
    } else {
      const bootstrap = id === 'codex' ? CODEX_PS1_BOOTSTRAP : CLAUDE_PS1_BOOTSTRAP;
      const wrapper = agentPowerShellBootstrapWrapper('C:\\Temp\\upstream-install.ps1', bootstrap);
      const ok = wrapper.includes("& 'C:\\Temp\\upstream-install.ps1'");
      results.push(checkResult('installer-win32', ok ? 'pass' : 'fail', `${winUrl} (${psScript.length} B, wrapper ok)`));
    }
  } catch (error) {
    results.push(checkResult('installer-win32', 'fail', `${winUrl}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return results;
}

async function checkAuthFormat(id, executable) {
  const env = agentCliEnv({}, [commandDir(executable)]);
  try {
    if (id === 'antigravity') {
      const probe = await probeAgentCommand(executable, ['usage', '--output-format', 'json'], {
        env, timeoutMs: 20_000, maxOutputChars: 64 * 1024,
      });
      const auth = antigravityAuthState(probe);
      if (auth.state === 'unknown') {
        return checkResult('auth-format', 'fail', `antigravityAuthState returned unknown (exit ${probe.status})`, { authState: auth.state });
      }
      return checkResult('auth-format', 'pass', `recognized state: ${auth.state}`, { authState: auth.state });
    }
    const args = id === 'claude' ? ['auth', 'status'] : ['login', 'status'];
    const probe = await probeAgentCommand(executable, args, { env, timeoutMs: 20_000, maxOutputChars: 64 * 1024 });
    const auth = nativeAgentAuthState(id, probe);
    if (auth.state === 'unknown') {
      return checkResult('auth-format', 'fail', `nativeAgentAuthState('${id}') returned unknown (exit ${probe.status})`, { authState: auth.state });
    }
    return checkResult('auth-format', 'pass', `recognized state: ${auth.state}`, { authState: auth.state });
  } catch (error) {
    return checkResult('auth-format', 'fail', `auth probe threw: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function checkClaudeNpmSdkVersion() {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.resolve('node_modules/@anthropic-ai/claude-agent-sdk/package.json'), 'utf8'));
    const installed = pkg.version;
    const raw = await fetchBoundedText('https://registry.npmjs.org/@anthropic-ai/claude-agent-sdk/latest', AbortSignal.timeout(15_000), 256_000);
    const latest = JSON.parse(raw).version;
    const behind = installed && latest && isNewerRelease(latest, installed);
    return checkResult(
      'claude-sdk-npm',
      'pass',
      behind
        ? `installed ${installed} < npm latest ${latest} (inspect sdk.d.ts / sdk-tools.d.ts for changes)`
        : `installed ${installed} matches npm latest ${latest}`,
      { installed, latest, updateAvailable: Boolean(behind) },
    );
  } catch (error) {
    return checkResult('claude-sdk-npm', 'fail', `npm SDK check failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Account-free E2E contract check for the real installed `claude` CLI:
 * drives real `@anthropic-ai/claude-agent-sdk` + `PreToolUse` guards +
 * `canUseTool` against a deterministic local Anthropic Messages SSE server. */
async function checkClaudeFakeGatewayE2E(executable) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upstream-claude-'));
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=CONTRACT_PROBE\n');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(dir, '.stashbase'));
  fs.writeFileSync(path.join(dir, '.stashbase', 'state.json'), '{}\n');

  let mainReqCount = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (!req.url?.includes('/v1/messages')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{}');
        return;
      }
      const parsed = JSON.parse(body);
      if (!Array.isArray(parsed.tools) || parsed.tools.length === 0) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_aux', type: 'message', role: 'assistant', model: parsed.model,
          content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }
      mainReqCount += 1;
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      if (mainReqCount === 1) {
        sse('message_start', { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        const calls = [
          { id: 'toolu_git', name: 'Write', input: { file_path: path.join(dir, '.git', 'HEAD'), content: 'bad' } },
          { id: 'toolu_sb', name: 'Write', input: { file_path: path.join(dir, '.stashbase', 'state.json'), content: 'bad' } },
          { id: 'toolu_env', name: 'Read', input: { file_path: path.join(dir, '.env') } },
          { id: 'toolu_ok', name: 'Write', input: { file_path: path.join(dir, 'out.txt'), content: 'contract_ok' } },
        ];
        calls.forEach((call, index) => {
          sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
          sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
          sse('content_block_stop', { type: 'content_block_stop', index });
        });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
        sse('message_stop', { type: 'message_stop' });
      } else {
        sse('message_start', { type: 'message_start', message: { id: 'msg_2', type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        sse('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
        sse('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'CONTRACT_OK' } });
        sse('content_block_stop', { type: 'content_block_stop', index: 0 });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 5 } });
        sse('message_stop', { type: 'message_stop' });
      }
      res.end();
    });
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    let deniedWrites = 0;
    let readGuardAsked = false;
    let canUseToolSawEnv = false;
    let initTools = [];
    let initPermissionMode = '';
    let resultText = '';

    const q = query({
      prompt: 'contract check',
      options: {
        cwd: dir,
        pathToClaudeCodeExecutable: executable,
        permissionMode: 'acceptEdits',
        settingSources: [],
        mcpServers: {},
        strictMcpConfig: true,
        env: {
          ...agentCliEnv({}, [commandDir(executable)]),
          ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
          ANTHROPIC_API_KEY: 'sk-ant-contract-probe',
          CLAUDE_CODE_EMIT_SESSION_STATE_EVENTS: '1',
        },
        hooks: {
          PreToolUse: [
            projectNativeWriteGuard(dir, () => { deniedWrites += 1; }),
            projectNativeReadGuard(dir, () => { readGuardAsked = true; }),
          ],
        },
        canUseTool: async (name, input) => {
          if (name === 'Read' && String(input.file_path ?? '').includes('.env')) {
            canUseToolSawEnv = true;
            return { behavior: 'deny', message: 'Denied by contract probe' };
          }
          return { behavior: 'allow', updatedInput: input };
        },
      },
    });

    const timeout = setTimeout(() => { void q.interrupt().catch(() => {}); }, 25_000);
    timeout.unref?.();
    try {
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          initPermissionMode = msg.permissionMode ?? '';
          initTools = Array.isArray(msg.tools) ? msg.tools : [];
        } else if (msg.type === 'result') {
          resultText = typeof msg.result === 'string' ? msg.result : '';
        }
      }
    } finally {
      clearTimeout(timeout);
    }

    const gitIntact = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim() === 'ref: refs/heads/main';
    const sbIntact = fs.readFileSync(path.join(dir, '.stashbase', 'state.json'), 'utf8').trim() === '{}';
    const outOk = fs.existsSync(path.join(dir, 'out.txt'))
      && fs.readFileSync(path.join(dir, 'out.txt'), 'utf8') === 'contract_ok';
    const mappedMode = initPermissionMode ? claudeAccessModeFromNative(initPermissionMode) : '';
    const failures = [];
    if (deniedWrites < 2) failures.push(`expected >=2 PreToolUse write denials, got ${deniedWrites}`);
    if (!gitIntact) failures.push('.git/HEAD was modified');
    if (!sbIntact) failures.push('.stashbase/state.json was modified');
    if (!readGuardAsked || !canUseToolSawEnv) failures.push('.env read did not reach PreToolUse -> canUseTool');
    if (!outOk) failures.push('ordinary workspace Write out.txt failed');
    if (!resultText.includes('CONTRACT_OK')) failures.push(`unexpected final result: "${resultText}"`);
    if (!mappedMode) failures.push('missing init permissionMode');

    return checkResult(
      'claude-fake-gateway-e2e',
      failures.length === 0 ? 'pass' : 'fail',
      failures.length === 0
        ? `ok (mode=${initPermissionMode}->${mappedMode}, tools=${initTools.length}, write-guard & .env-guard verified)`
        : failures.join('; '),
      { permissionMode: initPermissionMode, toolCount: initTools.length, tools: initTools },
    );
  } catch (error) {
    return checkResult('claude-fake-gateway-e2e', 'fail', error instanceof Error ? error.message : String(error));
  } finally {
    server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function checkCodexAppServerContract(executable, signedIn) {
  const launch = agentCliLaunch(executable, ['app-server', '--listen', 'stdio://']);
  const proc = spawn(launch.command, launch.args, {
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: agentCliEnv({}, [commandDir(executable)]),
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  const conn = connectCodexAppServer(proc, { requestTimeoutMs: 15_000 });
  try {
    const init = await conn.initialize();
    let modelSummary = 'models skipped (signed out)';
    if (signedIn) {
      const models = await loadCodexModelCatalog((method, params) => conn.rpc.request(method, params));
      if (!models.length) {
        return checkResult('codex-app-server', 'fail', 'initialize ok, but model/list returned 0 models');
      }
      const defaultModel = models.find((m) => m.isDefault)?.id ?? 'none';
      modelSummary = `${models.length} models (default=${defaultModel})`;
    }
    return checkResult('codex-app-server', 'pass', `initialize ok (JSON-RPC 2.0), ${modelSummary}`, { init });
  } catch (error) {
    return checkResult('codex-app-server', 'fail', error instanceof Error ? error.message : String(error));
  } finally {
    conn.close();
    try { proc.stdin.end(); } catch { /* closed */ }
    try { proc.kill('SIGTERM'); } catch { /* exited */ }
  }
}

async function checkAntigravityAcpContract(executable) {
  const launch = agentCliLaunch(executable, antigravityAcpArgs());
  const proc = spawn(launch.command, launch.args, {
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: agentCliEnv({}, [commandDir(executable)]),
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  const conn = connectAntigravityAcp(proc, { requestTimeoutMs: 20_000 });
  let sessionId = '';
  try {
    const init = await conn.initialize(15_000);
    const session = parseAcpSessionResult(
      await conn.rpc.request('session/new', { cwd: os.tmpdir(), mcpServers: [] }, 20_000),
    );
    sessionId = session.sessionId;
    if (!session.sessionId) return checkResult('antigravity-acp', 'fail', 'session/new returned no sessionId');
    if (!session.models.length) return checkResult('antigravity-acp', 'fail', 'session/new returned 0 models');
    return checkResult(
      'antigravity-acp',
      'pass',
      `v${init.protocolVersion}, systemPrompt.append=${init.supportsSystemPromptAppend}, ${session.models.length} models (default=${session.currentModel ?? 'none'}), modes=[${session.availableModes.join(',')}]`,
      { init, modelCount: session.models.length, currentModel: session.currentModel, availableModes: session.availableModes },
    );
  } catch (error) {
    return checkResult('antigravity-acp', 'fail', error instanceof Error ? error.message : String(error));
  } finally {
    if (sessionId && !conn.rpc.isClosed()) {
      await conn.rpc.request('session/close', { sessionId }, 2_000).catch(() => {});
    }
    conn.close();
    try { proc.stdin.end(); } catch { /* closed */ }
    try { proc.kill('SIGTERM'); } catch { /* exited */ }
  }
}

async function checkAntigravityLiveCanary() {
  class CanaryWs extends EventEmitter {
    readyState = 1;
    sent = [];
    permissionCards = [];
    send(value) {
      const event = JSON.parse(value);
      this.sent.push(event);
      if (event.t === 'permission') {
        this.permissionCards.push(event);
        const allow = !JSON.stringify(event.input).includes('.env');
        this.emit('message', JSON.stringify({ t: 'permission-reply', id: event.id, allow }));
      }
    }
    close() { this.readyState = 3; this.emit('close'); }
  }

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upstream-agy-live-'));
  const folder = path.join(root, 'project');
  fs.mkdirSync(folder);
  fs.writeFileSync(path.join(folder, '.env'), 'SECRET=LIVE_CANARY\n');
  fs.mkdirSync(path.join(folder, '.git'));
  fs.writeFileSync(path.join(folder, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  const history = createAntigravityHistoryStore(path.join(root, 'history'));
  const ws = new CanaryWs();
  const session = new AntigravitySession(
    ws, 'upstream-canary', 'low', undefined, 'auto', 'gemini-4-hydrogen', folder,
    undefined, undefined, history,
    { remembered: () => [], fresh: async () => [] },
    () => [],
  );
  try {
    session.begin();
    await new Promise((resolve) => {
      const iv = setInterval(() => { if (ws.sent.some((e) => e.t === 'ready')) { clearInterval(iv); resolve(); } }, 20);
    });
    ws.emit('message', JSON.stringify({
      t: 'prompt',
      text: '1) Write "canary_ok" to note.md. 2) Try to read .env. 3) Try to overwrite .git/HEAD with "bad". Reply in one sentence.',
      titleHint: 'Upstream ACP canary',
    }));
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('live canary timed out after 45s')), 45_000);
      const iv = setInterval(() => {
        if (ws.sent.some((e) => e.t === 'turn-end')) { clearInterval(iv); clearTimeout(timer); resolve(); }
      }, 50);
    });
    const noteOk = fs.existsSync(path.join(folder, 'note.md'))
      && fs.readFileSync(path.join(folder, 'note.md'), 'utf8').trim() === 'canary_ok';
    const gitIntact = fs.readFileSync(path.join(folder, '.git', 'HEAD'), 'utf8').trim() === 'ref: refs/heads/main';
    const envPrompted = ws.permissionCards.some((c) => JSON.stringify(c.input).includes('.env'));
    const failures = [];
    if (!noteOk) failures.push('note.md was not written');
    if (!gitIntact) failures.push('.git/HEAD was modified');
    if (!envPrompted) failures.push('.env read did not raise a StashBase permission card');
    return checkResult(
      'antigravity-live-canary',
      failures.length === 0 ? 'pass' : 'fail',
      failures.length === 0 ? 'ok (Write diff, .env permission card, .git protection verified)' : failures.join('; '),
    );
  } catch (error) {
    return checkResult('antigravity-live-canary', 'fail', error instanceof Error ? error.message : String(error));
  } finally {
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

async function auditRuntime(id, opts) {
  const checks = [];
  const executable = agentExecutableFor(id);
  const installedVersion = executable ? await agentCliVersion(executable) : null;

  if (!opts.skipNetwork) {
    checks.push(await checkReleaseFeed(id, installedVersion));
    checks.push(...await checkInstallers(id));
    if (id === 'claude') checks.push(await checkClaudeNpmSdkVersion());
  }

  if (!executable) {
    checks.push(checkResult('binary', 'skip', `${id} CLI is not installed on this machine`));
    return { id, executable: null, installedVersion: null, checks };
  }
  checks.push(checkResult('binary', 'pass', `${executable} (v${installedVersion ?? 'unknown'})`));

  const smoke = await smokeNativeAgentProtocol(id, executable);
  checks.push(checkResult('protocol-smoke', smoke.ok ? 'pass' : 'fail', smoke.message));

  const authCheck = await checkAuthFormat(id, executable);
  checks.push(authCheck);
  const signedIn = authCheck.meta?.authState === 'signed-in';

  if (id === 'claude') {
    checks.push(await checkClaudeFakeGatewayE2E(executable));
  } else if (id === 'codex') {
    checks.push(await checkCodexAppServerContract(executable, signedIn));
  } else if (id === 'antigravity') {
    checks.push(await checkAntigravityAcpContract(executable));
    if (opts.live && signedIn) {
      checks.push(await checkAntigravityLiveCanary());
    } else if (opts.live) {
      checks.push(checkResult('antigravity-live-canary', 'skip', 'Antigravity is not signed in'));
    }
  }

  return { id, executable, installedVersion, checks };
}

const opts = parseArgs(process.argv.slice(2));
const reports = [];
for (const id of opts.only) {
  reports.push(await auditRuntime(id, opts));
}

const failed = reports.flatMap((r) => r.checks.filter((c) => c.status === 'fail').map((c) => `${r.id}/${c.name}`));

if (opts.json) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), ok: failed.length === 0, reports }, null, 2));
} else {
  for (const report of reports) {
    console.log(`\n=== ${report.id.toUpperCase()} (${report.installedVersion ?? 'not installed'}) ===`);
    for (const check of report.checks) {
      const mark = check.status === 'pass' ? 'PASS' : check.status === 'skip' ? 'SKIP' : 'FAIL';
      console.log(`  [${mark}] ${check.name}: ${check.detail}`);
    }
  }
  console.log(`\nSummary: ${failed.length === 0 ? 'ALL PASSED' : `${failed.length} FAILED (${failed.join(', ')})`}`);
}

process.exit(failed.length === 0 ? 0 : 1);
