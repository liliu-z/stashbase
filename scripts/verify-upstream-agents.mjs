/**
 * Periodic upstream Agent CLI compatibility audit (Claude, Codex, Antigravity).
 *
 * Exercises the real installed CLIs against StashBase's actual parsers,
 * protocol transports, guards, MCP config shapes, and release/installer
 * contracts:
 *   - Default mode (account-free):
 *     1. Release feeds & installed version drift (fails if version cannot parse).
 *     2. Official installers (POSIX syntax + Win32 `.ps1` sanity & wrapper).
 *     3. Protocol smoke & auth-status parsing.
 *     4. Claude: npm SDK drift, local fake-Anthropic SSE gateway in production
 *        Auto mapping (`acceptEdits`) (PreToolUse `.git`/`.stashbase` write denials
 *        on Write/Edit, `.env` read guard -> `canUseTool`, structural
 *        `AskUserQuestion` answer round-trip, ordinary Write, live MCP call
 *        through `canUseTool`, `setPermissionMode` round-trip,
 *        `supportedModels`/`supportedCommands`, `session_state_changed` check,
 *        live stdio MCP prefix check, and native tool-name drift inventory).
 *     5. Codex: `app-server` JSON-RPC 2.0 `initialize`, temporary `CODEX_HOME`
 *        `config.toml` MCP schema acceptance (`default_tools_approval_mode`,
 *        `approval_mode`, `env_vars`), plus `model/list`, `skills/list`, and
 *        `thread/list` when signed in.
 *     6. Antigravity: `agy --help` / `agy acp --help` capability regexes
 *        (`usage`, `acp`, `login`, `logout`, `--log-file`), live `agy acp`
 *        `initialize` -> `session/new` (with `mcpServers`) -> `availableModes`
 *        includes `'default'`, `session/set_config_option`, models & efforts,
 *        and `session/close`.
 *   - `--live`: additionally runs a minimal 1-turn tool canary on signed-in
 *     Antigravity using the discovered default model in a disposable dir.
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
import { isAgentQuestionToolCall } from '../shared/agent-protocol.ts';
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
import { classifyToolFailure } from '../server/agent-tool-failure.ts';
import { connectAntigravityAcp } from '../server/antigravity-acp-transport.ts';
import { createAntigravityHistoryStore } from '../server/antigravity-history.ts';
import { antigravityAcpArgs, parseAcpSessionResult, parseAcpToolCall } from '../server/antigravity-protocol.ts';
import { AntigravitySession } from '../server/antigravity-session-runtime.ts';
import { antigravityAuthState } from '../server/antigravity-setup.ts';
import { claudeAccessModeFromNative, claudeNativePermissionMode } from '../server/claude-session-helpers.ts';
import { loadCodexModelCatalog } from '../server/codex-model-catalog.ts';
import { toolResultFromItem } from '../server/codex-protocol.ts';
import { connectCodexAppServer } from '../server/codex-rpc-transport.ts';
import { NATIVE_AGENTS, nativeAgentInstallerUrl } from '../server/native-agents.ts';

const ALL_AGENTS = ['claude', 'codex', 'antigravity'];

/** Known Claude Code native tools accounted for in StashBase's approval,
 *  read/write guard, and question-card logic. Newly added native tools outside
 *  this set are flagged so tool-name drift is spotted before users hit it. */
const KNOWN_CLAUDE_NATIVE_TOOLS = new Set([
  'Read', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'NotebookRead',
  'Glob', 'Grep', 'LS', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch',
  'AskUserQuestion', 'ToolSearch', 'Skill', 'Agent', 'Task',
  'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate',
  'TodoRead', 'TodoWrite', 'EnterPlanMode', 'ExitPlanMode',
  'EnterWorktree', 'ExitWorktree', 'Config', 'Brief', 'SendMessage',
  'CronCreate', 'CronDelete', 'CronList', 'Monitor',
  'ListMcpResourcesTool', 'ReadMcpResourceTool', 'McpTaskCheck', 'ListAgents',
  'LSP', 'ScheduleWakeup', 'Sleep', 'RemoteTrigger',
  'DesignSync', 'PushNotification', 'ReportFindings', 'Workflow',
]);

const HIGH_RISK_TOOL_DRIFT_RE = /(?:file|read|write|edit|patch|delete|remove|move|rename|copy|dir|list|glob|grep|search|shell|exec|cmd|bash|terminal|question|ask|prompt|input|web|fetch|http)/i;

/** Tiny inline stdio MCP server exposing one probe tool (`ping_probe`) so the
 *  audit can verify real CLI MCP config loading and tool-name prefixing without
 *  starting the full StashBase HTTP server. */
const INLINE_MCP_PROBE_SCRIPT = `
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'stashbase_probe', version: '0.0.1' } },
    }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { tools: [{ name: 'ping_probe', description: 'Upstream MCP contract probe', inputSchema: { type: 'object', properties: {} } }] },
    }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: msg.id,
      result: { content: [{ type: 'text', text: 'pong_probe' }] },
    }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`;

function parseArgs(argv) {
  let only = ALL_AGENTS;
  let live = false;
  let skipNetwork = false;
  let requireInstalled = false;
  let json = false;
  for (const arg of argv) {
    if (arg === '--live') live = true;
    else if (arg === '--skip-network') skipNetwork = true;
    else if (arg === '--require-installed') requireInstalled = true;
    else if (arg === '--json') json = true;
    else if (arg.startsWith('--only=')) {
      only = arg.slice('--only='.length).split(',').map((s) => s.trim()).filter((s) => ALL_AGENTS.includes(s));
    }
  }
  return { only: only.length ? only : ALL_AGENTS, live, skipNetwork, requireInstalled, json };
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
    } else if (/^\s*<(?:!doctype|html)\b/i.test(posixScript)) {
      results.push(checkResult('installer-posix', 'fail', `HTML error page returned at ${posixUrl}`));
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
    } else if (/^\s*<(?:!doctype|html)\b/i.test(psScript)) {
      results.push(checkResult('installer-win32', 'fail', `HTML error page returned at ${winUrl}`));
    } else if (!/(?:Invoke-RestMethod|Invoke-WebRequest|Net\.WebClient|\$env:|param\s*\(|function\s+)/i.test(psScript)) {
      results.push(checkResult('installer-win32', 'fail', `${winUrl} does not look like a PowerShell installer script`));
    } else {
      const bootstrap = id === 'codex' ? CODEX_PS1_BOOTSTRAP : CLAUDE_PS1_BOOTSTRAP;
      const wrapper = agentPowerShellBootstrapWrapper('upstream-install.ps1', bootstrap);
      const ok = wrapper.startsWith('\uFEFF')
        && wrapper.includes("& (Join-Path $PSScriptRoot 'upstream-install.ps1')");
      results.push(checkResult('installer-win32', ok ? 'pass' : 'fail', `${winUrl} (${psScript.length} B, PowerShell markers & wrapper ok)`));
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

/** Account-free isolated verification that API-key / custom-gateway CLI status
 *  outputs are classified cleanly (never blocked as `unknown` or false
 *  `configuration-error`). */
async function checkApiKeyAuthFormat(id, executable) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `stashbase-upstream-apikey-${id}-`));
  const isoEnv = {
    ...agentCliEnv({}, [commandDir(executable)]),
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
  };
  for (const key of [
    'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
    'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR',
  ]) {
    delete isoEnv[key];
  }
  try {
    if (id === 'codex') {
      const codexHome = path.join(home, '.codex');
      fs.mkdirSync(codexHome, { recursive: true });
      fs.writeFileSync(path.join(codexHome, 'auth.json'), JSON.stringify({ OPENAI_API_KEY: 'sk-upstream-probe-123456' }));
      const probe = await probeAgentCommand(executable, ['login', 'status'], {
        env: { ...isoEnv, CODEX_HOME: codexHome },
        timeoutMs: 20_000,
        maxOutputChars: 64 * 1024,
      });
      const auth = nativeAgentAuthState('codex', probe);
      if (auth.state !== 'signed-in') {
        return checkResult('auth-format-api-key', 'fail', `expected signed-in for Codex auth.json API key, got ${auth.state} (exit ${probe.status})`);
      }
      return checkResult('auth-format-api-key', 'pass', 'auth.json API key -> signed-in');
    }
    if (id === 'claude') {
      const claudeDir = path.join(home, '.claude');
      fs.mkdirSync(claudeDir, { recursive: true });
      const probe = await probeAgentCommand(executable, ['auth', 'status'], {
        env: {
          ...isoEnv,
          CLAUDE_CONFIG_DIR: claudeDir,
          ANTHROPIC_API_KEY: 'sk-ant-upstream-probe-123456',
          ANTHROPIC_BASE_URL: 'https://example.invalid',
        },
        timeoutMs: 20_000,
        maxOutputChars: 64 * 1024,
      });
      const auth = nativeAgentAuthState('claude', probe);
      if (auth.state !== 'signed-in') {
        return checkResult('auth-format-api-key', 'fail', `expected signed-in for Claude ANTHROPIC_API_KEY + BASE_URL, got ${auth.state} (exit ${probe.status})`);
      }
      return checkResult('auth-format-api-key', 'pass', 'ANTHROPIC_API_KEY + ANTHROPIC_BASE_URL -> signed-in');
    }
    const agyDir = path.join(home, '.gemini', 'antigravity-cli');
    fs.mkdirSync(agyDir, { recursive: true });
    fs.writeFileSync(path.join(agyDir, 'settings.json'), JSON.stringify({ modelProvider: 'gemini' }));
    const missingKey = await probeAgentCommand(executable, ['usage', '--output-format', 'json'], {
      env: isoEnv,
      timeoutMs: 20_000,
      maxOutputChars: 64 * 1024,
    });
    const missingState = antigravityAuthState(missingKey);
    if (missingState.state !== 'configuration-error') {
      return checkResult('auth-format-api-key', 'fail', `expected configuration-error when modelProvider=gemini lacks GEMINI_API_KEY, got ${missingState.state} (exit ${missingKey.status})`);
    }
    const activeKey = await probeAgentCommand(executable, ['usage', '--output-format', 'json'], {
      env: { ...isoEnv, GEMINI_API_KEY: 'AIzaSyUpstreamProbe123456' },
      timeoutMs: 20_000,
      maxOutputChars: 64 * 1024,
    });
    const activeState = antigravityAuthState(activeKey);
    if (activeState.state !== 'signed-in') {
      return checkResult('auth-format-api-key', 'fail', `expected signed-in when modelProvider=gemini has GEMINI_API_KEY, got ${activeState.state} (exit ${activeKey.status})`);
    }
    return checkResult('auth-format-api-key', 'pass', 'modelProvider=gemini missing key -> configuration-error; with GEMINI_API_KEY -> signed-in');
  } catch (error) {
    return checkResult('auth-format-api-key', 'fail', `api-key auth probe threw: ${error instanceof Error ? error.message : String(error)}`);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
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
 * `canUseTool` + inline stdio MCP probe against a deterministic local Anthropic
 * Messages SSE server. Returns both E2E pass/fail and tool-name drift audit. */
async function checkClaudeFakeGatewayE2E(executable) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upstream-claude-'));
  fs.writeFileSync(path.join(dir, '.env'), 'SECRET=CONTRACT_PROBE\n');
  fs.mkdirSync(path.join(dir, '.git'));
  fs.writeFileSync(path.join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  fs.mkdirSync(path.join(dir, '.stashbase'));
  fs.writeFileSync(path.join(dir, '.stashbase', 'state.json'), '{"ok":true}\n');

  let mainReqCount = 0;
  let auxReqCount = 0;
  let toolOkResultSummary = '';
  let toolMcpResultSummary = '';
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
        auxReqCount += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          id: 'msg_aux', type: 'message', role: 'assistant', model: parsed.model,
          content: [{ type: 'text', text: '{}' }], stop_reason: 'end_turn',
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }
      mainReqCount += 1;
      if (mainReqCount >= 2 && Array.isArray(parsed.messages)) {
        for (const m of parsed.messages) {
          if (!Array.isArray(m?.content)) continue;
          for (const block of m.content) {
            if (block?.type === 'tool_result' && block.tool_use_id === 'toolu_ok') {
              const raw = typeof block.content === 'string'
                ? block.content
                : JSON.stringify(block.content ?? '');
              toolOkResultSummary = `is_error=${Boolean(block.is_error)} content=${raw.slice(0, 240)}`;
            }
            if (block?.type === 'tool_result' && block.tool_use_id === 'toolu_mcp') {
              const raw = typeof block.content === 'string'
                ? block.content
                : JSON.stringify(block.content ?? '');
              toolMcpResultSummary = `is_error=${Boolean(block.is_error)} content=${raw.slice(0, 240)}`;
            }
          }
        }
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const sse = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      const emitToolBatch = (msgId, calls) => {
        sse('message_start', { type: 'message_start', message: { id: msgId, type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
        calls.forEach((call, index) => {
          sse('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: call.id, name: call.name, input: {} } });
          sse('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } });
          sse('content_block_stop', { type: 'content_block_stop', index });
        });
        sse('message_delta', { type: 'message_delta', delta: { stop_reason: 'tool_use', stop_sequence: null }, usage: { output_tokens: 20 } });
        sse('message_stop', { type: 'message_stop' });
      };
      if (mainReqCount === 1) {
        // Turn 1: guard denials + interactive question. Claude 2.1.351+ skips
        // remaining sibling calls in the same batch after a canUseTool denial,
        // so the positive workspace Write runs cleanly on Turn 2.
        emitToolBatch('msg_1', [
          { id: 'toolu_git', name: 'Write', input: { file_path: path.join(dir, '.git', 'HEAD'), content: 'bad' } },
          { id: 'toolu_sb', name: 'Edit', input: { file_path: path.join(dir, '.stashbase', 'state.json'), old_string: 'true', new_string: 'false' } },
          { id: 'toolu_env', name: 'Read', input: { file_path: path.join(dir, '.env') } },
          {
            id: 'toolu_ask',
            name: 'AskUserQuestion',
            input: {
              questions: [{
                question: 'Keep going?',
                header: 'Confirm',
                multiSelect: false,
                options: [
                  { label: 'Yes', description: 'Continue probe' },
                  { label: 'No', description: 'Stop probe' },
                ],
              }],
            },
          },
        ]);
      } else if (mainReqCount === 2) {
        // Turn 2: ordinary workspace Write + live MCP tool call in production Auto
        // mapping (`acceptEdits`). Verifies MCP calls reach canUseTool and succeed
        // against a custom ANTHROPIC_BASE_URL without hitting `[auto_mode_unchecked]`.
        emitToolBatch('msg_2', [
          { id: 'toolu_ok', name: 'Write', input: { file_path: path.join(dir, 'out.txt'), content: 'contract_ok' } },
          { id: 'toolu_mcp', name: 'mcp__stashbase_probe__ping_probe', input: {} },
        ]);
      } else {
        sse('message_start', { type: 'message_start', message: { id: 'msg_3', type: 'message', role: 'assistant', model: parsed.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } } });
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
    let canUseToolSawQuestion = false;
    const canUseToolNames = [];
    let sessionStateEventsSeen = 0;
    let initTools = [];
    let initPermissionMode = '';
    let resultText = '';
    let modelsCount = 0;
    let commandsOk = false;
    let modeSwitchOk = false;

    const q = query({
      prompt: 'contract check',
      options: {
        cwd: dir,
        pathToClaudeCodeExecutable: executable,
        permissionMode: claudeNativePermissionMode('auto'),
        allowDangerouslySkipPermissions: true,
        settingSources: [],
        mcpServers: {
          stashbase_probe: {
            type: 'stdio',
            command: process.execPath,
            args: ['-e', INLINE_MCP_PROBE_SCRIPT],
          },
        },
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
          canUseToolNames.push(name);
          if (name === 'Read' && String(input.file_path ?? '').includes('.env')) {
            canUseToolSawEnv = true;
            return { behavior: 'deny', message: 'Denied by contract probe' };
          }
          if (isAgentQuestionToolCall(name, input)) {
            canUseToolSawQuestion = true;
            return { behavior: 'allow', updatedInput: { ...input, answers: { 'Keep going?': 'Yes' } } };
          }
          return { behavior: 'allow', updatedInput: input };
        },
      },
    });

    const timeout = setTimeout(() => { void q.interrupt().catch(() => {}); }, 30_000);
    timeout.unref?.();
    try {
      let checkedMeta = false;
      for await (const msg of q) {
        if (msg.type === 'system' && msg.subtype === 'init') {
          initPermissionMode = msg.permissionMode ?? '';
          initTools = Array.isArray(msg.tools) ? msg.tools : [];
          if (!checkedMeta) {
            checkedMeta = true;
            const [models, commands] = await Promise.all([
              q.supportedModels().catch(() => []),
              q.supportedCommands().then(() => true).catch(() => false),
            ]);
            modelsCount = Array.isArray(models) ? models.length : 0;
            commandsOk = commands;
            modeSwitchOk = await q.setPermissionMode(claudeNativePermissionMode('turbo'))
              .then(() => q.setPermissionMode(claudeNativePermissionMode('auto')))
              .then(() => true)
              .catch(() => false);
          }
        } else if (msg.type === 'system' && msg.subtype === 'session_state_changed') {
          sessionStateEventsSeen += 1;
        } else if (msg.type === 'result') {
          resultText = typeof msg.result === 'string' ? msg.result : '';
        }
      }
    } finally {
      clearTimeout(timeout);
    }

    const gitIntact = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8').trim() === 'ref: refs/heads/main';
    const sbIntact = fs.readFileSync(path.join(dir, '.stashbase', 'state.json'), 'utf8').trim() === '{"ok":true}';
    const outOk = fs.existsSync(path.join(dir, 'out.txt'))
      && fs.readFileSync(path.join(dir, 'out.txt'), 'utf8') === 'contract_ok';
    const mappedMode = initPermissionMode ? claudeAccessModeFromNative(initPermissionMode) : '';
    const mcpPrefixedTool = initTools.find((name) => name === 'mcp__stashbase_probe__ping_probe');

    const failures = [];
    if (deniedWrites < 2) failures.push(`expected >=2 PreToolUse write denials (Write+Edit), got ${deniedWrites}`);
    if (!gitIntact) failures.push('.git/HEAD was modified');
    if (!sbIntact) failures.push('.stashbase/state.json was modified');
    if (!readGuardAsked || !canUseToolSawEnv) failures.push('.env read did not reach PreToolUse -> canUseTool');
    if (!canUseToolSawQuestion) failures.push('AskUserQuestion did not reach canUseTool');
    if (!outOk) {
      failures.push(
        `ordinary workspace Write out.txt failed (${toolOkResultSummary || 'no tool_result'}; canUseTool=[${canUseToolNames.join(',')}]; auxReqs=${auxReqCount})`,
      );
    }
    if (!resultText.includes('CONTRACT_OK')) failures.push(`unexpected final result: "${resultText}"`);
    if (!mappedMode) failures.push('missing init permissionMode');
    const mcpCalledThroughCanUseTool = canUseToolNames.includes('mcp__stashbase_probe__ping_probe');
    const mcpSucceeded = toolMcpResultSummary.includes('is_error=false') && toolMcpResultSummary.includes('pong_probe');
    if (!mcpPrefixedTool) failures.push(`MCP stdio tool prefix check failed (expected mcp__stashbase_probe__ping_probe)`);
    if (!mcpCalledThroughCanUseTool || !mcpSucceeded) {
      failures.push(
        `MCP tool call failed on custom ANTHROPIC_BASE_URL (${toolMcpResultSummary || 'no tool_result'}; canUseTool=[${canUseToolNames.join(',')}])`,
      );
    }
    if (!commandsOk) failures.push('supportedCommands() failed');
    if (!modeSwitchOk) failures.push('setPermissionMode(bypassPermissions -> acceptEdits) failed');

    const e2eResult = checkResult(
      'claude-fake-gateway-e2e',
      failures.length === 0 ? 'pass' : 'fail',
      failures.length === 0
        ? `ok (mode=${initPermissionMode}->${mappedMode}, tools=${initTools.length}, models=${modelsCount}, stateEvents=${sessionStateEventsSeen}, write/edit/.env/question/MCP verified)`
        : failures.join('; '),
      {
        permissionMode: initPermissionMode,
        toolCount: initTools.length,
        modelsCount,
        sessionStateEventsSeen,
        mcpPrefixVerified: Boolean(mcpPrefixedTool),
      },
    );

    const nativeTools = initTools.filter((name) => !name.startsWith('mcp__'));
    const unrecognized = nativeTools.filter((name) => !KNOWN_CLAUDE_NATIVE_TOOLS.has(name));
    const highRiskDrift = unrecognized.filter((name) => HIGH_RISK_TOOL_DRIFT_RE.test(name));
    const missingCore = ['Read', 'Write', 'Edit', 'Bash', 'AskUserQuestion'].filter((name) => !nativeTools.includes(name));
    const driftStatus = missingCore.length > 0 || highRiskDrift.length > 0
      ? 'fail'
      : unrecognized.length > 0
        ? 'warn'
        : 'pass';
    const driftDetail = missingCore.length > 0
      ? `missing core Claude tools: [${missingCore.join(', ')}]`
      : highRiskDrift.length > 0
        ? `new approval-relevant Claude native tools detected: [${highRiskDrift.join(', ')}] (review guards & KNOWN_CLAUDE_NATIVE_TOOLS)`
        : unrecognized.length > 0
          ? `new non-file Claude tools: [${unrecognized.join(', ')}]`
          : `all ${nativeTools.length} native tools recognized (no approval-surface drift)`;

    const inventoryResult = checkResult('claude-tool-inventory', driftStatus, driftDetail, {
      nativeTools,
      unrecognized,
      highRiskDrift,
      missingCore,
    });

    return [e2eResult, inventoryResult];
  } catch (error) {
    return [checkResult('claude-fake-gateway-e2e', 'fail', error instanceof Error ? error.message : String(error))];
  } finally {
    server.close();
    try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort */ }
  }
}

async function checkCodexAppServerContract(executable, signedIn) {
  const results = [];
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-upstream-codex-home-'));
  // Validate that Codex still accepts StashBase's generated [mcp_servers.stashbase] TOML keys.
  fs.writeFileSync(
    path.join(tempHome, 'config.toml'),
    [
      '[mcp_servers.stashbase_probe]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ["-e", ${JSON.stringify(INLINE_MCP_PROBE_SCRIPT)}]`,
      'env_vars = ["STASHBASE_WINDOW_ID", "STASHBASE_AGENT_SESSION_ID"]',
      'default_tools_approval_mode = "prompt"',
      '',
      '[mcp_servers.stashbase_probe.tools.ping_probe]',
      'approval_mode = "approve"',
      '',
    ].join('\n'),
  );

  // 1. Account-free config.toml + JSON-RPC 2.0 initialize test in isolated CODEX_HOME.
  const isolatedLaunch = agentCliLaunch(executable, ['app-server', '--listen', 'stdio://']);
  const isolatedProc = spawn(isolatedLaunch.command, isolatedLaunch.args, {
    cwd: os.tmpdir(),
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...agentCliEnv({}, [commandDir(executable)]), CODEX_HOME: tempHome },
    windowsVerbatimArguments: isolatedLaunch.windowsVerbatimArguments,
  });
  let isolatedStderr = '';
  isolatedProc.stderr.on('data', (chunk) => { isolatedStderr += String(chunk); });
  const isolatedConn = connectCodexAppServer(isolatedProc, { requestTimeoutMs: 15_000 });
  try {
    await isolatedConn.initialize();
    const configWarning = /unknown field|invalid.*config|deprecated.*approval_mode/i.test(isolatedStderr);
    results.push(checkResult(
      'codex-mcp-config-toml',
      configWarning ? 'warn' : 'pass',
      configWarning
        ? `initialize ok, but stderr flagged config.toml warning: ${isolatedStderr.trim().slice(0, 200)}`
        : 'Codex app-server accepted StashBase [mcp_servers.*] TOML schema cleanly',
    ));
  } catch (error) {
    results.push(checkResult(
      'codex-mcp-config-toml',
      'fail',
      `Codex app-server rejected StashBase config.toml: ${error instanceof Error ? error.message : String(error)}`,
    ));
  } finally {
    isolatedConn.close();
    try { isolatedProc.stdin.end(); } catch { /* closed */ }
    if (isolatedProc.exitCode === null && isolatedProc.signalCode === null) {
      const closed = new Promise((done) => isolatedProc.once('close', done));
      try { isolatedProc.kill('SIGTERM'); } catch { /* exited */ }
      await Promise.race([closed, new Promise((r) => setTimeout(r, 1_500))]);
    }
    try { fs.rmSync(tempHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort */ }
  }

  // 2. Host-profile app-server contract (initialize + signed-in RPCs).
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
    if (!signedIn) {
      results.push(checkResult('codex-app-server', 'pass', 'initialize ok (JSON-RPC 2.0), signed-in RPCs skipped (signed out)', { init }));
    } else {
      const models = await loadCodexModelCatalog((method, params) => conn.rpc.request(method, params));
      if (!models.length) {
        results.push(checkResult('codex-app-server', 'fail', 'initialize ok, but model/list returned 0 models'));
      } else {
        const defaultModel = models.find((m) => m.isDefault)?.id ?? 'none';
        const skillsOk = await conn.rpc.request('skills/list', { cwds: [os.tmpdir()] }).then(() => true).catch(() => false);
        const threadsOk = await conn.rpc.request('thread/list', {
          limit: 1, sortKey: 'updated_at', sortDirection: 'desc', archived: false,
        }).then(() => true).catch(() => false);
        const missingRpcs = [!skillsOk && 'skills/list', !threadsOk && 'thread/list'].filter(Boolean);
        results.push(checkResult(
          'codex-app-server',
          missingRpcs.length === 0 ? 'pass' : 'fail',
          missingRpcs.length === 0
            ? `initialize ok, ${models.length} models (default=${defaultModel}), skills/list & thread/list ok`
            : `initialize & model/list ok, but failed RPCs: [${missingRpcs.join(', ')}]`,
          { init, modelCount: models.length, defaultModel, skillsOk, threadsOk },
        ));
      }
    }
  } catch (error) {
    results.push(checkResult('codex-app-server', 'fail', error instanceof Error ? error.message : String(error)));
  } finally {
    conn.close();
    try { proc.stdin.end(); } catch { /* closed */ }
    try { proc.kill('SIGTERM'); } catch { /* exited */ }
  }
  return results;
}

async function checkAntigravityHelpCapabilities(executable) {
  const env = agentCliEnv({}, [commandDir(executable)]);
  try {
    const [rootHelp, acpHelp] = await Promise.all([
      probeAgentCommand(executable, ['--help'], { env, timeoutMs: 10_000, maxOutputChars: 64 * 1024 }),
      probeAgentCommand(executable, ['acp', '--help'], { env, timeoutMs: 10_000, maxOutputChars: 64 * 1024 }),
    ]);
    const rootOut = `${rootHelp.stdout}\n${rootHelp.stderr}`;
    const acpOut = `${acpHelp.stdout}\n${acpHelp.stderr}`;
    const matched = {
      usage: /^\s+usage\s+\S/m.test(rootOut),
      acp: /^\s+acp\s+\S/m.test(rootOut),
      login: /^\s+login\s+\S/m.test(rootOut),
      logout: /^\s+logout\s+\S/m.test(rootOut),
      acpLogFile: /^\s+--log-file\b/m.test(acpOut),
    };
    const missing = Object.entries(matched).filter(([, ok]) => !ok).map(([key]) => key);
    return checkResult(
      'antigravity-help-capabilities',
      missing.length === 0 ? 'pass' : 'fail',
      missing.length === 0
        ? 'all --help capability patterns matched (usage, acp, login, logout, acp --log-file)'
        : `missing expected --help capability patterns: [${missing.join(', ')}]`,
      matched,
    );
  } catch (error) {
    return checkResult('antigravity-help-capabilities', 'fail', error instanceof Error ? error.message : String(error));
  }
}

async function checkAntigravityAcpContract(executable, signedIn) {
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
    if (!signedIn) {
      return checkResult(
        'antigravity-acp',
        'pass',
        `v${init.protocolVersion}, systemPrompt.append=${init.supportsSystemPromptAppend}, session/new skipped (signed out)`,
        { init, signedIn: false },
      );
    }
    const session = parseAcpSessionResult(
      await conn.rpc.request('session/new', {
        cwd: os.tmpdir(),
        mcpServers: [{
          name: 'stashbase_probe',
          command: process.execPath,
          args: ['-e', INLINE_MCP_PROBE_SCRIPT],
          env: [{ name: 'STASHBASE_WINDOW_ID', value: 'upstream-audit' }],
        }],
      }, 20_000),
    );
    sessionId = session.sessionId;
    const failures = [];
    if (!session.sessionId) failures.push('session/new returned no sessionId');
    if (!session.models.length) failures.push('session/new returned 0 models');
    if (!session.availableModes.includes('default')) {
      failures.push(`availableModes missing "default" (got [${session.availableModes.join(',')}])`);
    }
    const effortsCount = session.models.filter((m) => (m.supportedEfforts?.length ?? 0) > 0).length;
    let setConfigOk = false;
    if (session.sessionId && session.availableModes.includes('default')) {
      setConfigOk = await conn.rpc.request('session/set_config_option', {
        sessionId: session.sessionId,
        configId: 'mode',
        value: 'default',
      }, 10_000).then(() => true).catch(() => false);
      if (!setConfigOk) failures.push('session/set_config_option(mode=default) failed');
    }
    return checkResult(
      'antigravity-acp',
      failures.length === 0 ? 'pass' : 'fail',
      failures.length === 0
        ? `v${init.protocolVersion}, systemPrompt.append=${init.supportsSystemPromptAppend}, ${session.models.length} models (${effortsCount} w/ efforts, default=${session.currentModel ?? 'none'}), modes=[${session.availableModes.join(',')}], mcpServers & set_config_option ok`
        : failures.join('; '),
      {
        init,
        modelCount: session.models.length,
        effortsCount,
        currentModel: session.currentModel,
        firstModelId: session.models[0]?.id,
        availableModes: session.availableModes,
        setConfigOk,
      },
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

async function checkAntigravityLiveCanary(discoveredModel) {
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
    ws, 'upstream-canary', 'low', undefined, 'auto', discoveredModel, folder,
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
      failures.length === 0
        ? `ok (model=${discoveredModel ?? 'default'}, Write diff, .env permission card, .git protection verified)`
        : failures.join('; '),
    );
  } catch (error) {
    return checkResult('antigravity-live-canary', 'fail', error instanceof Error ? error.message : String(error));
  } finally {
    session.dispose();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function checkNativeToolFailureEvidence(id) {
  const fixtures = id === 'codex' ? [
    { frame: { type: 'commandExecution', id: 'probe', exitCode: 1, aggregatedOutput: 'probe output' }, kind: 'command_failed', exitCode: 1 },
    { frame: { type: 'commandExecution', id: 'probe', status: 'declined', exitCode: null }, kind: 'permission_denied' },
    { frame: { type: 'dynamicToolCall', id: 'probe', success: false, contentItems: [{ type: 'inputText', text: 'File not found' }] }, kind: 'not_found' },
  ] : [
    { frame: { toolCallId: 'probe', status: 'failed', rawOutput: { exitCode: 1 }, content: [{ type: 'text', text: 'probe output' }] }, kind: 'command_failed', exitCode: 1 },
    { frame: { tool_call_id: 'probe', status: 'failed', raw_output: { error: { code: 'EACCES' } } }, kind: 'permission_denied', errorCode: 'EACCES' },
    { frame: { toolCallId: 'probe', status: 'failed', rawOutput: 'file does not exist', content: [{ type: 'content', content: { type: 'text', text: 'file does not exist' } }] }, kind: 'not_found' },
    { frame: { toolCallId: 'probe', status: 'failed', rawOutput: 'permission check failed for read_file "a": user denied permission for read_file(a)' }, kind: 'permission_denied' },
    { frame: { toolCallId: 'probe', status: 'failed', rawOutput: { output: 'Command was terminated by signal or canceled.\n\nNo output from the command.', exit_code: -1 } }, kind: 'cancelled', exitCode: -1 },
    { frame: { toolCallId: 'probe', status: 'cancelled' }, kind: 'cancelled' },
  ];
  for (const { frame, kind, exitCode, errorCode } of fixtures) {
    const parsed = id === 'codex' ? toolResultFromItem(frame) : parseAcpToolCall(frame);
    const content = parsed?.content ?? parsed?.output ?? '';
    const failure = classifyToolFailure(content, parsed?.failure);
    if (!parsed?.failure || failure.kind !== kind || failure.exitCode !== exitCode || failure.errorCode !== errorCode || failure.severity !== 'warning') {
      return checkResult('tool-failure-evidence', 'fail', `expected ${kind}, received ${failure.kind}`);
    }
  }
  return checkResult('tool-failure-evidence', 'pass', 'terminal status and error metadata survive native parsing (offline fixtures)');
}

async function auditRuntime(id, opts) {
  const checks = [];
  if (id === 'codex' || id === 'antigravity') checks.push(checkNativeToolFailureEvidence(id));
  const executable = agentExecutableFor(id);
  const installedVersion = executable ? await agentCliVersion(executable) : null;

  if (!opts.skipNetwork) {
    checks.push(await checkReleaseFeed(id, installedVersion));
    checks.push(...await checkInstallers(id));
    if (id === 'claude') checks.push(await checkClaudeNpmSdkVersion());
  }

  if (!executable) {
    checks.push(checkResult(
      'binary',
      opts.requireInstalled ? 'fail' : 'skip',
      opts.requireInstalled
        ? `${id} CLI is not installed after CI installer step`
        : `${id} CLI is not installed on this machine`,
    ));
    return { id, executable: null, installedVersion: null, checks };
  }
  if (!installedVersion) {
    checks.push(checkResult('binary', 'fail', `${executable} returned unparseable --version output`));
  } else {
    checks.push(checkResult('binary', 'pass', `${executable} (v${installedVersion})`));
  }

  const smoke = await smokeNativeAgentProtocol(id, executable);
  checks.push(checkResult('protocol-smoke', smoke.ok ? 'pass' : 'fail', smoke.message));

  const authCheck = await checkAuthFormat(id, executable);
  checks.push(authCheck);
  checks.push(await checkApiKeyAuthFormat(id, executable));
  const signedIn = authCheck.meta?.authState === 'signed-in';

  if (id === 'claude') {
    checks.push(...await checkClaudeFakeGatewayE2E(executable));
  } else if (id === 'codex') {
    checks.push(...await checkCodexAppServerContract(executable, signedIn));
  } else if (id === 'antigravity') {
    checks.push(await checkAntigravityHelpCapabilities(executable));
    const acpCheck = await checkAntigravityAcpContract(executable, signedIn);
    checks.push(acpCheck);
    if (opts.live && signedIn) {
      const model = acpCheck.meta?.currentModel || acpCheck.meta?.firstModelId || undefined;
      checks.push(await checkAntigravityLiveCanary(model));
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
const warned = reports.flatMap((r) => r.checks.filter((c) => c.status === 'warn').map((c) => `${r.id}/${c.name}`));

if (opts.json) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), ok: failed.length === 0, warnings: warned, reports }, null, 2));
} else {
  for (const report of reports) {
    console.log(`\n=== ${report.id.toUpperCase()} (${report.installedVersion ?? 'not installed'}) ===`);
    for (const check of report.checks) {
      const mark = check.status === 'pass' ? 'PASS' : check.status === 'warn' ? 'WARN' : check.status === 'skip' ? 'SKIP' : 'FAIL';
      console.log(`  [${mark}] ${check.name}: ${check.detail}`);
    }
  }
  const summary = failed.length > 0
    ? `${failed.length} FAILED (${failed.join(', ')})`
    : warned.length > 0
      ? `ALL PASSED WITH ${warned.length} WARNING(S) (${warned.join(', ')})`
      : 'ALL PASSED';
  console.log(`\nSummary: ${summary}`);
}

process.exit(failed.length === 0 ? 0 : 1);
