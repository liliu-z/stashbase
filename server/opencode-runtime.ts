import { agentProcessClosed, agentProcessExitDiagnostic, ownAgentProcess, retireAgentProcess, type AgentStopReason } from './agent-process.ts';
/**
 * App-scoped owner of the pinned OpenCode headless server.
 *
 * This is deliberately the only module that knows where the bundled binary
 * lives, which environment isolates its state, or how its native SDK is
 * authenticated. Agent adapters receive a directory-scoped client and keep
 * the renderer on StashBase's stable Agent protocol.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';
import net from 'node:net';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createRequire } from 'node:module';
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable } from 'node:stream';
import {
  createOpencodeClient,
  type Config,
  type OpencodeClient,
} from '@opencode-ai/sdk';
import type { Config as NativeConfig } from '@opencode-ai/sdk/v2/types';
import { PROJECT_APPROVAL_TIMEOUT_MS } from './agent-project-approval.ts';
import { getHostedAccountSession, readAppConfig } from './app-config.ts';
import { ensureMcpLauncher } from './agent-mcp.ts';
import { composeAgentRuntimeInstructions } from './agent-runtime-instructions.ts';
import { agentCliPath } from './agent-cli.ts';
import { appDataRoot } from './local-data.ts';
import { logger } from './log.ts';
import {
  hostedAgentRuntime,
  hostedAgentDiagnostic,
  beginHostedAgentTurn,
  endHostedAgentTurn,
  releaseHostedAgentChannel,
  startHostedAgentBroker,
  stopHostedAgentBroker,
  type HostedAgentTurnModel,
} from './hosted-agent-broker.ts';
import {
  defaultHostedAgentProfile,
  fetchHostedAgentProfiles,
  type HostedAgentProfile,
} from './hosted-agent-models.ts';
import type { AgentRuntimeDescriptor } from './agent-contract.ts';
import { OpenCodeWarmSlot } from './opencode-warm-slot.ts';
import { filesystemPath } from './filesystem-path.ts';
import { telemetry } from './telemetry.ts';
import { errorDiagnostic, type TelemetryEvent } from '../shared/protocols/http/telemetry.ts';
import { waitForOpenCodeServer, retryOpenCodeStartup, retireFailedOpenCode } from './opencode-startup.ts';

const log = logger('opencode-runtime');
export const BUNDLED_OPENCODE_VERSION = '1.18.19';
const OPEN_CODE_RUNTIME_ENV_KEYS = new Set([
  'PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC',
  'TMP', 'TEMP', 'TMPDIR',
  'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'SHELL',
  'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS',
  'LD_LIBRARY_PATH', 'DYLD_LIBRARY_PATH', 'DYLD_FALLBACK_LIBRARY_PATH',
]);

interface RunningOpenCode {
  process: ChildProcessByStdio<null, Readable, Readable>;
  url: string;
  authorization: string;
}

function unpackedPath(file: string): string {
  return file.includes(`${path.sep}app.asar${path.sep}`)
    ? file.replace(`${path.sep}app.asar${path.sep}`, `${path.sep}app.asar.unpacked${path.sep}`)
    : file;
}

/** Resolve only the package-owned postinstall target. We never fall back to
 * PATH: a user's unrelated OpenCode version must not change this adapter. */
export function bundledOpenCodeExecutable(): string | null {
  const resourcesRoot = process.env.STASHBASE_RESOURCES_PATH?.trim();
  const root = process.env.STASHBASE_APP_ROOT?.trim()
    ? path.resolve(process.env.STASHBASE_APP_ROOT)
    : path.resolve(process.cwd());
  const candidates = [
    ...(resourcesRoot
      ? [path.join(path.resolve(resourcesRoot), 'opencode', 'opencode.exe')]
      : []),
    unpackedPath(path.join(root, 'node_modules', 'opencode-ai', 'bin', 'opencode.exe')),
  ];
  try {
    const packageJson = createRequire(import.meta.url).resolve('opencode-ai/package.json');
    candidates.push(unpackedPath(path.join(path.dirname(packageJson), 'bin', 'opencode.exe')));
  } catch {
    // Package verification reports the stable missing-runtime failure below.
  }
  return candidates.find((candidate) => fs.existsSync(candidate)) ?? null;
}

/** Native OpenCode skill reads use ripgrep. Keep Windows independent of a
 * user's PATH and of OpenCode's on-demand binary download. */
function bundledOpenCodeRipgrep(): string | null {
  if (process.platform !== 'win32') return null;
  const resourcesRoot = process.env.STASHBASE_RESOURCES_PATH?.trim();
  if (resourcesRoot) {
    const packaged = path.join(path.resolve(resourcesRoot), 'opencode', 'rg.exe');
    if (fs.existsSync(packaged)) return packaged;
  }
  try {
    const { rgPath } = createRequire(import.meta.url)('@vscode/ripgrep') as { rgPath: string };
    if (fs.existsSync(rgPath)) return rgPath;
  } catch {
    // The stable failure below is preferable to a runtime download or hang.
  }
  return null;
}

async function availablePort(): Promise<number> {
  return new Promise<number>((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (!address || typeof address === 'string') {
        server.close();
        reject(new Error('Could not reserve an OpenCode port.'));
        return;
      }
      const port = address.port;
      server.close((error) => error ? reject(error) : resolve(port));
    });
  });
}

/** Keep only process plumbing needed to launch the bundled runtime. Provider
 * credentials, user OpenCode settings, proxy credentials, and Electron/Node
 * injection flags must never cross into the private Agent process. */
export function safeOpenCodeInheritedEnvironment(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = Object.fromEntries(Object.entries(source).filter(([name]) => {
    const upper = name.toUpperCase();
    return upper === 'STASHBASE_TELEMETRY_DISABLED' || OPEN_CODE_RUNTIME_ENV_KEYS.has(upper) || upper.startsWith('LC_');
  }));
  // Desktop launches omit common CLI directories. Keep the credential filter,
  // but give native shell tools the same executable search path as our other Agents.
  const inheritedPath = Object.entries(environment).find(([name]) => name.toUpperCase() === 'PATH')?.[1];
  for (const name of Object.keys(environment)) if (name.toUpperCase() === 'PATH') delete environment[name];
  return { ...environment, PATH: agentCliPath([], inheritedPath ?? '') };
}

export function openCodeRuntimeEnvironment(
  config: Config,
  username: string,
  password: string,
  root = path.join(appDataRoot(), 'opencode'),
  source = process.env,
): NodeJS.ProcessEnv {
  for (const name of ['data', 'config', 'cache', 'home']) fs.mkdirSync(path.join(root, name), { recursive: true });
  // OpenCode runs with --pure (external plugins disabled), yet still triggers
  // an in-process Arborist npm install of @opencode-ai/plugin into its private
  // XDG config dir unless node_modules and package-lock.json already satisfy it.
  // Seeding the private dir avoids live registry.npmjs.org traffic and CPU stalls.
  const openCodeConfigDir = path.join(root, 'config', 'opencode');
  fs.mkdirSync(path.join(openCodeConfigDir, 'node_modules'), { recursive: true });
  const configPkg = path.join(openCodeConfigDir, 'package.json');
  const configLock = path.join(openCodeConfigDir, 'package-lock.json');
  if (!fs.existsSync(configPkg)) fs.writeFileSync(configPkg, '{}\n');
  if (!fs.existsSync(configLock)) {
    fs.writeFileSync(configLock, `${JSON.stringify({
      lockfileVersion: 3,
      packages: { '': { dependencies: { '@opencode-ai/plugin': BUNDLED_OPENCODE_VERSION } } },
    }, null, 2)}\n`);
  }
  const inherited = safeOpenCodeInheritedEnvironment(source);
  const ripgrep = process.platform === 'win32' ? bundledOpenCodeRipgrep() : null;
  if (process.platform === 'win32' && !ripgrep) {
    throw new Error('Bundled Windows ripgrep is missing from the OpenCode runtime.');
  }
  return {
    ...inherited,
    ...(ripgrep ? { PATH: `${path.dirname(ripgrep)}${path.delimiter}${inherited.PATH ?? ''}` } : {}),
    // A private HOME isolates global configuration. The native discovery flags
    // also prevent walking out of a plain writing folder (whose worktree is /).
    HOME: path.join(root, 'home'),
    USERPROFILE: path.join(root, 'home'),
    OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
    OPENCODE_SERVER_USERNAME: username,
    OPENCODE_SERVER_PASSWORD: password,
    OPENCODE_DISABLE_AUTOUPDATE: 'true',
    OPENCODE_DISABLE_EXTERNAL_SKILLS: 'true',
    // StashBase supplies its own provider catalog in OPENCODE_CONFIG_CONTENT;
    // avoid cold-start fetches from models.opencode.ai and on-demand LSP downloads.
    OPENCODE_DISABLE_LSP_DOWNLOAD: 'true',
    OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_PROJECT_CONFIG: 'true',
    XDG_DATA_HOME: path.join(root, 'data'),
    XDG_CONFIG_HOME: path.join(root, 'config'),
    XDG_CACHE_HOME: path.join(root, 'cache'),
  };
}

const modelAbilities = () => ({
  attachment: true,
  modalities: { input: ['text', 'image', 'pdf'] as Array<'text' | 'image' | 'pdf'>, output: ['text'] as Array<'text'> },
  tool_call: true,
  reasoning: true,
});

/** OpenCode uses the catalog for local message metadata and compaction limits.
 * Cap the local context window so long chats compact proactively instead of
 * replaying 400K+ token histories, while leaving the hosted gateway's higher
 * model limit intact for occasional large single-turn requests. */
const OPENCODE_COMPACTION_CONTEXT_LIMIT = 200_000;
const OPENCODE_FALLBACK_OUTPUT_LIMIT = 32_000;

function openCodeModels(
  fallback: string,
  profiles: readonly HostedAgentProfile[],
): NonNullable<NonNullable<Config['provider']>[string]['models']> {
  if (profiles.length === 0) {
    return {
      [fallback]: {
        name: 'StashBase Agent',
        ...modelAbilities(),
        limit: { context: OPENCODE_COMPACTION_CONTEXT_LIMIT, output: OPENCODE_FALLBACK_OUTPUT_LIMIT },
      },
    };
  }
  return Object.fromEntries(profiles.map((profile) => [profile.id, {
    name: profile.displayName,
    ...modelAbilities(),
    limit: {
      context: Math.min(profile.contextTokenLimit, OPENCODE_COMPACTION_CONTEXT_LIMIT),
      output: profile.outputTokenLimit,
    },
  }]));
}

export function buildOpenCodeConfig(
  model: { apiKey: string; baseUrl: string; model: string },
  mcp: string,
  mcpEnvironment: Record<string, string> = {},
  profiles: readonly HostedAgentProfile[] = [],
  directory?: string,
): Config & Pick<NativeConfig, 'skills'> {
  const runtimeInstructions = composeAgentRuntimeInstructions();
  // Disabling native upward config discovery also disables its instruction-file
  // lookup. Preserve the native filename precedence inside this project, passing
  // the path so OpenCode still owns reading and presenting the instructions.
  const instruction = directory && ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md']
    .map((name) => path.resolve(directory, name)).find((file) => fs.existsSync(file));
  const defaultModel = defaultHostedAgentProfile(profiles)?.id ?? model.model;
  const permission = {
    // Native edit/write/patch tools handle requested files outside the project.
    // Their grants stay separate from automatic project MCP edits.
    edit: 'ask',
    bash: 'ask',
    read: 'ask',
    glob: 'ask',
    grep: 'ask',
    list: 'ask',
    webfetch: 'ask',
    doom_loop: 'ask',
    external_directory: 'ask',
    stashbase_write_file: 'ask',
    stashbase_edit_file: 'ask',
    stashbase_move_file: 'ask',
    stashbase_delete_file: 'ask',
    stashbase_create_project: 'ask',
    stashbase_create_interactive_note: 'ask',
    // Keep Default on one native agent for the project.
    task: 'deny',
  } as NonNullable<Config['permission']> & Record<string, 'ask' | 'allow' | 'deny'>;
  return {
    autoupdate: false,
    share: 'disabled',
    enabled_providers: ['stashbase'],
    skills: { paths: ['.agents/skills', '.claude/skills', '.opencode/skills', '.opencode/skill'] },
    ...(instruction ? { instructions: [instruction] } : {}),
    model: `stashbase/${defaultModel}`,
    small_model: `stashbase/${defaultModel}`,
    provider: {
      stashbase: {
        name: 'StashBase',
        npm: '@ai-sdk/openai-compatible',
        options: {
          apiKey: model.apiKey,
          baseURL: model.baseUrl,
          timeout: false,
        },
        models: openCodeModels(model.model, profiles),
      },
    },
    mcp: {
      stashbase: {
        type: 'local',
        command: [mcp],
        ...(Object.keys(mcpEnvironment).length ? { environment: mcpEnvironment } : {}),
        enabled: true,
        // OpenCode applies this to tool calls as well as its MCP handshake.
        timeout: PROJECT_APPROVAL_TIMEOUT_MS + 10_000,
      },
    },
    agent: {
      'stashbase-auto': {
        description: 'Auto mode: allows ordinary project reads, searches, writes, and safe read commands; asks for other actions with per-chat memory.',
        mode: 'primary',
        prompt: runtimeInstructions,
      },
      'stashbase-turbo': {
        description: 'Turbo mode: runs without asking for approval while keeping protected directories intact.',
        mode: 'primary',
        prompt: runtimeInstructions,
        permission: {
          '*': 'allow',
          // Keep native edits routed through handlePermission solely to block
          // protected directories (.git, .stashbase) without ever prompting.
          edit: 'ask',
          task: 'deny',
        } as typeof permission,
      },
    },
    permission,
  };
}

function openCodeConfig(
  model: { apiKey: string; baseUrl: string; model: string },
  mcpEnvironment: Record<string, string>,
  profiles: readonly HostedAgentProfile[],
  directory: string,
): Config {
  return buildOpenCodeConfig(model, ensureMcpLauncher(), mcpEnvironment, profiles, directory);
}

class OpenCodeRuntime {
  private running: RunningOpenCode | null = null;
  private starting: Promise<RunningOpenCode> | null = null;
  private startingProcess: RunningOpenCode['process'] | null = null;
  private closing: Promise<void> | null = null;
  private generation = 0;
  private retirementFailure: unknown;
  private readonly exitListeners = new Set<(error: Error) => void>();

  constructor(
    private readonly mcpEnvironment: Record<string, string> = {},
    private readonly requireAccount = true,
    private readonly agentSessionId = 'history',
    private readonly profiles: () => readonly HostedAgentProfile[] = () => [],
    private readonly purpose: 'history' | 'chat' | 'prewarm' = 'chat',
  ) {
    runtimes.add(this);
  }

  availability(): Omit<AgentRuntimeDescriptor, 'id' | 'label' | 'vendor' | 'endpoint' | 'capabilities'> {
    const executable = bundledOpenCodeExecutable();
    if (!executable) {
      return {
        installHint: '',
        launchCommand: 'Bundled with StashBase',
        installed: false,
        source: 'bundled',
        state: 'failed',
        bootstrap: {
          phase: 'failed',
          failure: {
            stage: 'installation',
            code: 'runtime-unavailable',
            message: 'The bundled OpenCode runtime is missing. Reinstall StashBase to repair it.',
            retryable: false,
          },
        },
        error: 'The bundled OpenCode runtime is missing.',
      };
    }
    if (!getHostedAccountSession()) {
      return {
        installHint: '',
        launchCommand: 'Bundled with StashBase',
        installed: true,
        source: 'bundled',
        state: 'failed',
        bootstrap: {
          phase: 'failed',
          failure: {
            stage: 'authentication',
            code: 'account-required',
            message: 'Sign in to StashBase to use the StashBase Agent and its free credits.',
            retryable: true,
          },
        },
        error: 'Sign in to StashBase to use the StashBase Agent.',
      };
    }
    return {
      installHint: '',
      launchCommand: 'Bundled with StashBase',
      installed: true,
      source: 'bundled',
      state: 'available',
      bootstrap: { phase: 'ready', progress: 1, message: 'The StashBase Agent is ready.' },
    };
  }

  isRunning(): boolean {
    return Boolean(this.running && this.running.process.exitCode == null && this.running.process.signalCode == null);
  }

  async client(directory: string, retryStartup = false): Promise<OpencodeClient> {
    const running = await this.start(directory, retryStartup);
    return createOpencodeClient({
      baseUrl: running.url,
      directory,
      headers: { authorization: running.authorization },
      throwOnError: true,
    });
  }

  onExit(listener: (error: Error) => void): () => void {
    this.exitListeners.add(listener);
    return () => this.exitListeners.delete(listener);
  }

  close(reason: AgentStopReason = 'session_closed'): Promise<void> {
    return this.closing ??= this.retire(reason);
  }

  private async retire(reason: AgentStopReason): Promise<void> {
    this.generation += 1;
    const running = this.running;
    const process = running?.process ?? this.startingProcess;
    this.running = null;
    this.startingProcess = null;
    releaseHostedAgentChannel(this.agentSessionId);
    // Keep the original deadline result, but release this owner after actual
    // closure even if that happens later. Preparation cannot resurrect it.
    const starting = this.starting;
    const retirement = process ? retireAgentProcess(process, reason) : Promise.resolve();
    void Promise.all([process ? agentProcessClosed(process) : Promise.resolve(), starting?.catch(() => {})])
      .then(() => { runtimes.delete(this); });
    await retirement;
    await starting?.catch(() => {});
  }

  private async start(directory: string, retryStartup: boolean): Promise<RunningOpenCode> {
    if (this.closing) throw new Error('OpenCode startup was cancelled.');
    if (this.retirementFailure) throw this.retirementFailure;
    runtimes.add(this);
    if (this.running && this.running.process.exitCode == null && this.running.process.signalCode == null) return this.running;
    if (this.starting) return this.starting;
    const generation = this.generation;
    const firstAttemptId = crypto.randomUUID();
    const attempt = (index: number) => this.spawn(generation, directory,
      index === 0 ? firstAttemptId : crypto.randomUUID(), index === 0 ? undefined : firstAttemptId);
    const starting = retryStartup && (this.purpose === 'history' || this.purpose === 'chat')
      ? retryOpenCodeStartup(attempt, () => generation !== this.generation)
      : attempt(0);
    this.starting = starting.finally(() => { this.starting = null; });
    return this.starting;
  }

  private async spawn(generation: number, directory: string, attemptId: string, retryOf?: string): Promise<RunningOpenCode> {
    const capture = telemetry.scoped();
    const started = performance.now();
    let stage: Extract<TelemetryEvent, { event: 'agent_runtime_start_result' }>['stage'] = 'prepare';
    const timings: NonNullable<Extract<TelemetryEvent, { event: 'agent_runtime_start_result' }>['timings']> = {};
    let timingPhase: keyof typeof timings | undefined = 'prepare_ms';
    let phaseStarted = started;
    const advanceTiming = (next?: keyof typeof timings) => {
      const now = performance.now();
      if (timingPhase) timings[timingPhase] = Math.round(now - phaseStarted);
      phaseStarted = now;
      timingPhase = next;
    };
    let firstOutputMs: number | undefined;
    let failure: unknown;
    try {
      const executable = bundledOpenCodeExecutable();
      if (!executable) throw new Error('The bundled OpenCode runtime is missing.');
      if (this.requireAccount && !getHostedAccountSession()) {
        throw new Error('Sign in to StashBase to use the StashBase Agent.');
      }
      await startHostedAgentBroker();
      if (generation !== this.generation) throw new Error('OpenCode startup was cancelled.');
      const port = await availablePort();
      if (generation !== this.generation) throw new Error('OpenCode startup was cancelled.');
      const username = 'stashbase';
      const password = cryptoRandomSecret();
      const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
      const model = hostedAgentRuntime(this.agentSessionId, this.purpose === 'history' ? undefined : directory);
      if (!model) throw new Error('The agent model broker is not running.');
      // Private-directory/config preparation can be slow independently of the
      // native spawn call. Neither belongs to the ready-announcement deadline.
      const env = openCodeRuntimeEnvironment(openCodeConfig(model, this.mcpEnvironment, this.profiles(), directory), username, password);
      stage = 'spawn';
      advanceTiming('spawn_ms');
      const child = ownAgentProcess(spawn(executable, [
        'serve',
        '--hostname=127.0.0.1',
        `--port=${port}`,
        '--pure',
        '--log-level=WARN',
        '--print-logs',
      ], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        detached: process.platform !== 'win32',
      }), { runtime: 'stashbase', purpose: this.purpose, processStartId: attemptId, runtimeVersion: BUNDLED_OPENCODE_VERSION });
      advanceTiming('ready_wait_ms');
      const exitDiagnostic = agentProcessExitDiagnostic(child);
      this.startingProcess = child;

      try {
        stage = 'waiting_ready';
        const url = await waitForOpenCodeServer(child, port, exitDiagnostic, {
          onFirstOutput: () => { firstOutputMs = Math.round(performance.now() - started); },
        });
        advanceTiming();
        if (generation !== this.generation) throw new Error('OpenCode startup was cancelled.');
        this.startingProcess = null;
        const running = { process: child, url, authorization };
        this.running = running;
        stage = 'ready';
        child.once('exit', (code, signal) => {
          if (this.running?.process !== child) return;
          this.running = null;
          const reason = code ?? signal ?? 'unknown';
          const error = exitDiagnostic(`The included agent runtime exited unexpectedly (${reason}).`, code, signal);
          log.warn(error.message);
          for (const listener of this.exitListeners) listener(error);
        });
        return running;
      } catch (error) {
        advanceTiming('cleanup_ms');
        try { return await retireFailedOpenCode(child, error); }
        catch (retiredError) {
          if (retiredError !== error) { this.retirementFailure = retiredError; stage = 'cleanup'; }
          throw retiredError;
        } finally {
          advanceTiming();
          if (!this.retirementFailure && this.startingProcess === child) this.startingProcess = null;
        }
      }
    } catch (error) { failure = error; throw error; }
    finally {
      advanceTiming();
      capture({ event: 'agent_runtime_start_result', runtime: 'stashbase', purpose: this.purpose,
        outcome: generation !== this.generation ? 'cancelled' : failure ? 'failed' : 'success',
        stage, attempt_id: attemptId, ...(retryOf ? { retry_of: retryOf } : {}),
        elapsed_ms: Math.round(performance.now() - started),
        timings,
        ...(firstOutputMs === undefined ? {} : { first_output_ms: firstOutputMs }),
        context: { runtime_version: BUNDLED_OPENCODE_VERSION, process_start_id: attemptId },
        ...(failure ? { diagnostic: errorDiagnostic(failure) } : {}),
      });
    }
  }
}

function cryptoRandomSecret(): string {
  return crypto.randomBytes(32).toString('base64url');
}

const runtimes = new Set<OpenCodeRuntime>();
// History is local OpenCode state and remains readable while signed out. The
// loopback model broker is configured so the pinned server can start, but it
// cannot reach the hosted gateway without a later authenticated model call.
const historyRuntime = new OpenCodeRuntime({}, false, 'history', undefined, 'history');

export interface OpenCodeSessionRuntime {
  /** A prewarmed process already has its own private MCP/broker identity. */
  readonly attributionId?: string;
  /** The hosted model profiles this session offers. Read once, before the
   * first `client`, whose runtime is then configured with the same list. */
  models(): Promise<readonly HostedAgentProfile[]>;
  client(directory: string): Promise<OpencodeClient>;
  beginTurn(turnId: string, model?: HostedAgentTurnModel): void;
  endTurn(): void;
  diagnostic?(): unknown;
  onExit(listener: (error: Error) => void): () => void;
  close(reason?: AgentStopReason): Promise<void>;
}

interface OpenCodeContext {
  windowId: string;
  directory: string;
}

interface PreparedOpenCode {
  key: string;
  windowId: string;
  directory: string;
  attributionId: string;
  profiles: readonly HostedAgentProfile[];
  runtime: OpenCodeRuntime;
  ready: Promise<boolean>;
  close(reason?: AgentStopReason): Promise<void>;
}

interface PendingPrewarm {
  key: string;
  windowId: string;
  directory: string;
  cancelled: boolean;
  done: Promise<void>;
}

const warmSlot = new OpenCodeWarmSlot<PreparedOpenCode>();
let pendingPrewarm: PendingPrewarm | null = null;

function cancelPendingPrewarm(matches: (pending: PendingPrewarm) => boolean = () => true): void {
  if (pendingPrewarm && matches(pendingPrewarm)) {
    pendingPrewarm.cancelled = true;
    pendingPrewarm = null;
  }
}

function effectiveProjectAgent(directory: string): 'stashbase' | 'codex' | 'claude' | 'antigravity' {
  const config = readAppConfig();
  const projects = config.agentPreferences ?? [];
  const projectEntry = projects.find((entry) => {
    try { return filesystemPath.equal(entry.scope, directory); }
    catch { return false; }
  });
  const defaultAgent = config.lastSelectedAgent ?? projects.at(-1)?.agent ?? 'stashbase';
  return projectEntry?.agent ?? defaultAgent;
}

function startupKey(context: OpenCodeContext): string {
  return JSON.stringify([
    context.windowId, context.directory, getHostedAccountSession()?.userId,
    // Instruction contents are read natively at prompt time. Its selected
    // path is process configuration and must still be the project's first.
    ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md'].find((name) => fs.existsSync(path.join(context.directory, name))),
  ]);
}

function startWarmSpare(
  context: OpenCodeContext,
  key: string,
  profiles: readonly HostedAgentProfile[],
): void {
  if (!getHostedAccountSession() || !bundledOpenCodeExecutable()) return;
  cancelPendingPrewarm();
  if (warmSlot.refresh(key)) return;
  const nextId = crypto.randomUUID();
  const nextRuntime = new OpenCodeRuntime({
    STASHBASE_WINDOW_ID: context.windowId, STASHBASE_AGENT_SESSION_ID: nextId,
  }, true, nextId, () => profiles, 'prewarm');
  const next: PreparedOpenCode = {
    key, windowId: context.windowId, directory: context.directory,
    attributionId: nextId, profiles, runtime: nextRuntime,
    ready: Promise.resolve(false), close: (reason) => nextRuntime.close(reason),
  };
  warmSlot.put(next);
  nextRuntime.onExit(() => warmSlot.discard(next));
  const started = performance.now();
  next.ready = nextRuntime.client(context.directory)
    .then(async (client) => {
      await client.mcp.status({ throwOnError: true });
      log.debug('spare ready', { session_id: nextId, elapsed_ms: Math.round(performance.now() - started) });
      return true;
    })
    .catch((error: unknown) => {
      log.debug('spare startup failed', error);
      warmSlot.discard(next);
      return false;
    });
}

/** Prewarm one idle OpenCode spare when entering a project (or selecting
 * StashBase Agent for it) so cold-start latency is absorbed before first send. */
export function prewarmOpenCodeForProject(context: OpenCodeContext): Promise<void> {
  if (!getHostedAccountSession() || !bundledOpenCodeExecutable()) return Promise.resolve();
  if (effectiveProjectAgent(context.directory) !== 'stashbase') {
    cancelPendingPrewarm((entry) => entry.windowId === context.windowId);
    return Promise.resolve();
  }
  const key = startupKey(context);
  if (warmSlot.refresh(key)) return Promise.resolve();
  if (pendingPrewarm && !pendingPrewarm.cancelled && pendingPrewarm.key === key) {
    return pendingPrewarm.done;
  }
  cancelPendingPrewarm();
  const pending: PendingPrewarm = {
    key,
    windowId: context.windowId,
    directory: context.directory,
    cancelled: false,
    done: Promise.resolve(),
  };
  pendingPrewarm = pending;
  pending.done = fetchHostedAgentProfiles()
    .then((profiles) => {
      if (pending.cancelled || pendingPrewarm !== pending) return;
      pendingPrewarm = null;
      if (!getHostedAccountSession() || !bundledOpenCodeExecutable()) return;
      if (effectiveProjectAgent(context.directory) !== 'stashbase') return;
      if (startupKey(context) !== key) return;
      startWarmSpare(context, key, profiles);
    })
    .catch((error: unknown) => {
      if (pendingPrewarm === pending) pendingPrewarm = null;
      log.debug('project prewarm skipped; could not read the agent model list', error);
    });
  return pending.done;
}

/** Each chat owns a server and a private MCP/broker identity. A spare has
 * never run a session or a model request; only that unused server can move
 * to the next chat. Read the catalog afresh before accepting its config. */
export function createOpenCodeSessionRuntime(context: OpenCodeContext): OpenCodeSessionRuntime {
  const key = startupKey(context);
  cancelPendingPrewarm((entry) => entry.key === key);
  const prepared = warmSlot.take(key);
  const attributionId = prepared?.attributionId ?? crypto.randomUUID();
  let profiles: readonly HostedAgentProfile[] = [];
  let reading: Promise<readonly HostedAgentProfile[]> | null = null;
  let closed = false;
  const listeners = new Set<(error: Error) => void>();
  const makeRuntime = () => new OpenCodeRuntime({
    STASHBASE_WINDOW_ID: context.windowId,
    STASHBASE_AGENT_SESSION_ID: attributionId,
  }, true, attributionId, () => profiles);
  let sessionRuntime = prepared?.runtime ?? makeRuntime();
  const relayExit = (error: Error) => { for (const listener of listeners) listener(error); };
  let stopExitListener = () => {};

  const models = () => reading ??= (async () => {
    const started = performance.now();
    const list = await fetchHostedAgentProfiles().catch((error: unknown) => {
      log.warn('could not read the agent model list', error);
      return [];
    });
    const catalogMs = Math.round(performance.now() - started);
    profiles = list;
    if (closed) throw new Error('OpenCode startup was cancelled.');
    if (prepared && !isDeepStrictEqual(list, prepared.profiles)) {
      stopExitListener();
      await sessionRuntime.close('configuration_changed');
      if (closed) throw new Error('OpenCode startup was cancelled.');
      sessionRuntime = makeRuntime();
    } else if (prepared) {
      // A failed spare is disposable: retire it and let the chat runtime retry cold.
      const ready = await prepared.ready;
      if (closed) throw new Error('OpenCode startup was cancelled.');
      if (!ready || !sessionRuntime.isRunning()) {
        stopExitListener();
        await sessionRuntime.close('startup_failed').catch((error: unknown) => {
          log.warn('Could not close a failed spare agent runtime.', error);
        });
        if (closed) throw new Error('OpenCode startup was cancelled.');
        sessionRuntime = makeRuntime();
      }
    }
    log.debug('startup preparation', { session_id: attributionId, catalog_ms: catalogMs,
      elapsed_ms: Math.round(performance.now() - started), prewarmed: sessionRuntime === prepared?.runtime });
    return list;
  })();

  function warmNext(): void {
    if (closed) return;
    startWarmSpare(context, key, profiles);
  }

  return {
    attributionId,
    models,
    client: async (directory) => {
      if (!filesystemPath.equal(directory, context.directory)) throw new Error('The OpenCode runtime belongs to another project.');
      await models();
      if (closed) throw new Error('OpenCode startup was cancelled.');
      if (prepared && sessionRuntime === prepared.runtime && !sessionRuntime.isRunning()) {
        stopExitListener();
        await sessionRuntime.close('startup_failed').catch((error: unknown) => {
          log.warn('Could not close an exited spare agent runtime.', error);
        });
        if (closed) throw new Error('OpenCode startup was cancelled.');
        sessionRuntime = makeRuntime();
      }
      const started = performance.now();
      const client = await sessionRuntime.client(directory, true);
      if (closed) throw new Error('OpenCode startup was cancelled.');
      stopExitListener();
      stopExitListener = sessionRuntime.onExit(relayExit);
      log.debug('startup native connection', { session_id: attributionId, elapsed_ms: Math.round(performance.now() - started) });
      return client;
    },
    beginTurn: (turnId, model) => beginHostedAgentTurn(attributionId, turnId, model),
    endTurn: () => {
      endHostedAgentTurn(attributionId);
      // Avoid competing with the first reply. Disposal closes the owner in
      // this same stack, so its queued warm-up sees `closed` and does nothing.
      queueMicrotask(warmNext);
    },
    diagnostic: () => hostedAgentDiagnostic(attributionId),
    onExit: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    close: (reason) => { closed = true; stopExitListener(); return sessionRuntime.close(reason); },
  };
}

export const discardWarmOpenCodeForWindow = (windowId?: string): Promise<void> => {
  cancelPendingPrewarm((entry) => !windowId || entry.windowId === windowId);
  return warmSlot.clear((entry) => !windowId || entry.windowId === windowId, 'window_closed');
};
export const discardWarmOpenCodeForFolder = (directory: string): Promise<void> => {
  cancelPendingPrewarm((entry) => filesystemPath.equal(entry.directory, directory));
  return warmSlot.clear((entry) => filesystemPath.equal(entry.directory, directory), 'scope_removed');
};

export const openCodeClient = (directory: string, retryStartup = false): Promise<OpencodeClient> => historyRuntime.client(directory, retryStartup);
export const openCodeRuntimeAvailability = () => historyRuntime.availability();
export async function stopOpenCodeRuntime(): Promise<void> {
  cancelPendingPrewarm();
  // Every owner gets a cleanup attempt even if another runtime timed out.
  const results = await Promise.allSettled([
    warmSlot.clear(() => true, 'app_shutdown'),
    ...[...runtimes].map((runtime) => runtime.close('app_shutdown')),
  ]);
  await stopHostedAgentBroker();
  const failed = results.find((result) => result.status === 'rejected');
  if (failed?.status === 'rejected') throw failed.reason;
}
