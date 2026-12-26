/**
 * Agent adapter registry, live runtime discovery, and WebSocket attachment.
 */
import type { WebSocket } from 'ws';
import { agentCliVersion, agentCliVersionStatus, resolveAgentCli } from './agent-cli.ts';
import type {
  AgentAdapter,
  AgentConnectionOptions,
  AgentId,
  AgentRuntimeDescriptor,
  AgentRuntimeState,
} from './agent-contract.ts';
import { ensureAgentMcp } from './agent-mcp.ts';
import { rememberedCatalogFor } from './agent-model-catalog.ts';
import { agentSupportsInAppUpdate } from './agent-bootstrap-coordinator.ts';
import { agentBootstrapStatus } from './agent-runtime-installer.ts';
import { agentReleases } from './agent-runtime-releases.ts';
import { openAgentSocket } from './agent-socket-continuity.ts';
import { claudeUpgradeOffer } from './claude-model-catalog.ts';
import { attachAgentDiagnostics } from './error-reporting.ts';
import { filesystemPath } from './filesystem-path.ts';
import { isNativeAgentId, NATIVE_AGENTS, nativeAgentCliSpec, nativeAgentInstallHint } from './native-agents.ts';
import { telemetry } from './telemetry.ts';
import { trackAgentTurns } from './turn-changes.ts';
import { socketOfferedProjectSetup } from './agent-session-base.ts';

const adapters = new Map<AgentId, AgentAdapter>();

export function agentExecutableFor(id: Exclude<AgentId, 'stashbase'>): string | null {
  return resolveAgentCli(nativeAgentCliSpec(id), () => {});
}

export function registerAgentAdapter(adapter: AgentAdapter): void {
  adapters.set(adapter.id, adapter);
}

/** Pure descriptor builder used by discovery and its contract tests. */
export function runtimeDescriptorFor(
  adapter: AgentAdapter,
  executable = adapter.id === 'stashbase' ? null : agentExecutableFor(adapter.id),
): AgentRuntimeDescriptor {
  if (adapter.runtime) {
    return {
      id: adapter.id,
      label: adapter.label,
      vendor: adapter.vendor,
      endpoint: '/ws/agent',
      capabilities: adapter.capabilities,
      ...adapter.runtime(),
    };
  }
  if (adapter.id === 'stashbase') throw new Error('Bundled agent adapter must describe its runtime.');
  const spec = NATIVE_AGENTS[adapter.id];
  const installed = executable !== null;
  const state: AgentRuntimeState = installed ? 'available' : 'unavailable';
  return {
    id: adapter.id,
    label: adapter.label,
    vendor: adapter.vendor,
    installHint: nativeAgentInstallHint(adapter.id),
    launchCommand: spec.bin,
    endpoint: '/ws/agent',
    installed,
    source: installed ? 'system' : null,
    version: null,
    updatable: installed && agentSupportsInAppUpdate(adapter.id),
    state,
    bootstrap: agentBootstrapStatus(adapter.id),
    capabilities: adapter.capabilities,
  };
}

export function agentAdapter(id: string): AgentAdapter | null {
  return id === 'stashbase' || isNativeAgentId(id) ? adapters.get(id) ?? null : null;
}

/** Native discovery is performed at request time so a CLI installed or
 * upgraded while StashBase is open is reflected without a bundled-version
 * assumption. */
export async function discoverAgentRuntimes({ waitForVersions = true } = {}): Promise<AgentRuntimeDescriptor[]> {
  return Promise.all([...adapters.values()].map(async (adapter) => {
    const executable = adapter.id === 'stashbase' ? null : agentExecutableFor(adapter.id);
    const descriptor = runtimeDescriptorFor(adapter, executable);
    if (executable && waitForVersions) descriptor.version = await agentCliVersion(executable);
    else if (executable) {
      const { version, pending } = agentCliVersionStatus(executable);
      descriptor.version = version;
      if (pending) descriptor.metadataPending = true;
    }
    const availableVersion = adapter.id !== 'stashbase' && descriptor.updatable && descriptor.version
      ? agentReleases.availableUpdate(adapter.id, descriptor.version)
      : null;
    if (availableVersion) descriptor.availableVersion = availableVersion;
    const catalog = rememberedCatalogFor(descriptor);
    // Claude is the only runtime that reports a model it is too old to run;
    // Codex's catalog simply omits what its app-server does not offer.
    const upgrade = descriptor.id === 'claude' && descriptor.installed ? claudeUpgradeOffer() : undefined;
    return {
      ...descriptor,
      ...(catalog ? { catalog } : {}),
      ...(upgrade ? { upgrade } : {}),
    };
  }));
}

export function attachAgentRuntime(
  id: string,
  transport: WebSocket,
  options: AgentConnectionOptions,
  continuity = false,
): void {
  const adapter = agentAdapter(id);
  if (!adapter) {
    transport.send(JSON.stringify({ t: 'error', message: 'Unsupported agent runtime.' }));
    transport.close();
    return;
  }
  const ws = continuity && options.folder
    ? openAgentSocket(transport, { agent: adapter.id, folder: options.folder, windowId: options.windowId })
    : transport;
  attachAgentDiagnostics(ws, adapter.id, options.telemetryConnectionId, options.windowId);
  const runtime = runtimeDescriptorFor(adapter);
  if (!runtime.installed || runtime.state !== 'available') {
    const message = runtime.error ?? `${adapter.label} is not ready.`;
    telemetry.captureWarning(message, { source: 'agent', operation: 'connection', runtime: adapter.id, context: { connection_id: options.telemetryConnectionId } });
    ws.send(JSON.stringify({ t: 'error', message }));
    ws.close();
    return;
  }
  if (adapter.id !== 'stashbase' && !agentExecutableFor(adapter.id)) {
    telemetry.captureWarning(`${adapter.label} CLI is not available.`, { source: 'agent', operation: 'connection', runtime: adapter.id, context: { connection_id: options.telemetryConnectionId } });
    ws.send(JSON.stringify({ t: 'error', message: `${adapter.label} CLI is not available.` }));
    ws.close();
    return;
  }
  try {
    if (adapter.id !== 'stashbase') ensureAgentMcp(adapter.id);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    telemetry.captureError(error, { source: 'agent', operation: 'mcp-connection', runtime: adapter.id, context: { connection_id: options.telemetryConnectionId } });
    ws.send(JSON.stringify({ t: 'error', message: `Could not connect StashBase MCP: ${message}` }));
    ws.close();
    return;
  }
  // Before the adapter registers its listeners, so its first prompt already
  // waits for the baseline. `server/turn-changes.ts` owns why this is the seam.
  if (options.folder) {
    const folder = options.folder;
    trackAgentTurns(ws, folder, {
      onTurnChanges: (changes, turnId) => {
        if (
          changes.files.some(
            (file) =>
              file.change === 'created' &&
              filesystemPath.relative(folder, file.path) === 'AGENTS.md',
          )
        ) {
          telemetry.capture({
            event: 'project_setup',
            stage: 'completed',
            runtime: adapter.id,
            ...(turnId ? { turn_id: turnId } : {}),
            trigger: socketOfferedProjectSetup(ws) ? 'first_chat' : 'later_chat',
          });
        }
      },
    });
  }
  adapter.attach(ws, options);
}

export function stopAgentRuntime(id: AgentId, windowId?: string): void {
  agentAdapter(id)?.stop(windowId);
}

/** Retire every adapter's sessions before releasing any window binding. */
export function stopAgentRuntimesForFolder(folderAbs: string): void {
  for (const adapter of adapters.values()) adapter.stopFolder(folderAbs);
}
