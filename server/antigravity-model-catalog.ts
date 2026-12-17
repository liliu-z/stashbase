/**
 * Antigravity's model catalog, read directly from `agy acp`.
 *
 * One short-lived ACP session (`initialize` → `session/new` → `session/close`)
 * returns the structured `configOptions` (`model` + `thought_level`) and
 * `models.availableModels` in a single round-trip, avoiding separate CLI
 * subcommands or suffix scraping.
 */
import { spawn } from 'node:child_process';
import os from 'node:os';
import type { AgentModel } from '../shared/agent-protocol.ts';
import { agentCliEnv, commandDir, resolveAgentCli } from './agent-cli.ts';
import { agentCliLaunch } from './agent-cli-launch.ts';
import { ownAgentProcess, retireAgentProcess } from './agent-process.ts';
import { connectAntigravityAcp } from './antigravity-acp-transport.ts';
import {
  antigravityAcpArgs,
  antigravityModelsFromAcp,
  parseAcpSessionResult,
} from './antigravity-protocol.ts';
import { nativeAgentCliSpec } from './native-agents.ts';

export { antigravityModelsFromAcp };

export async function readAntigravityModelCatalog(
  timeoutMs = 30_000,
): Promise<{ models: AgentModel[]; defaultModel?: string }> {
  const executable = resolveAgentCli(nativeAgentCliSpec('antigravity'));
  if (!executable) throw new Error('Antigravity CLI not found.');
  const launch = agentCliLaunch(executable, antigravityAcpArgs());
  const proc = ownAgentProcess(spawn(launch.command, launch.args, {
    cwd: os.tmpdir(),
    detached: process.platform !== 'win32',
    windowsHide: true,
    env: agentCliEnv({}, [commandDir(executable)]),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  }), { runtime: 'antigravity', purpose: 'models' });

  const connection = connectAntigravityAcp(proc, { requestTimeoutMs: timeoutMs });
  let sessionId = '';
  try {
    await connection.initialize(timeoutMs);
    const created = parseAcpSessionResult(
      await connection.rpc.request('session/new', { cwd: os.tmpdir(), mcpServers: [] }, timeoutMs),
    );
    sessionId = created.sessionId;
    if (!created.models.length) {
      throw new Error('Antigravity ACP listed no models.');
    }
    return {
      models: created.models,
      ...(created.currentModel ? { defaultModel: created.currentModel } : {}),
    };
  } finally {
    if (sessionId && !connection.rpc.isClosed()) {
      await connection.rpc.request('session/close', { sessionId }, 2_000).catch(() => {});
    }
    connection.close();
    try { proc.stdin.end(); } catch { /* stdin already closed */ }
    await retireAgentProcess(proc, 'session_closed').catch(() => {});
  }
}
