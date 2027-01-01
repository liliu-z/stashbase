import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentSession, ExtensionFactory, SessionBeforeCompactEvent, SessionManager, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import type { AgentRuntimeDescriptor } from './agent-contract.ts';
import { getHostedAccountSession } from './app-config.ts';
import { DEFAULT_HOSTED_AGENT_PROFILE, type HostedAgentProfile } from './hosted-agent-models.ts';
import { appDataRoot } from './local-data.ts';
import { isPathWithinWorkspace } from './agent-file-permissions.ts';
import {
  piAnsweredPdfPromptIds,
  piRetiredPdfIds,
  planPiTurnEndContextEdits,
  preparePiProviderRequest,
  retirePiPdfIds,
  type PiNativeMediaBudget,
} from './pi-attachments.ts';

export const BUNDLED_PI_VERSION = '1.9.1';
const SKILL_DIRS = ['.agents/skills', '.claude/skills', '.opencode/skills', '.opencode/skill'];

export function piRuntimeAvailability(): Omit<AgentRuntimeDescriptor, 'id' | 'label' | 'vendor' | 'endpoint' | 'capabilities'> {
  const bundled = { installHint: '', launchCommand: 'Bundled with StashBase', source: 'bundled' as const };
  try {
    fs.accessSync(fileURLToPath(import.meta.resolve('@earendil-works/pi-coding-agent')), fs.constants.R_OK);
  } catch {
    const message = 'The bundled StashBase Agent is missing. Reinstall StashBase to repair it.';
    return { ...bundled, installed: false, state: 'failed', error: message,
      bootstrap: { phase: 'failed', failure: { stage: 'installation', code: 'runtime-unavailable', message, retryable: false } } };
  }
  if (!getHostedAccountSession()) {
    const message = 'Sign in to StashBase to use the StashBase Agent and its free credits.';
    return { ...bundled, installed: true, state: 'failed', error: message,
      bootstrap: { phase: 'failed', failure: { stage: 'authentication', code: 'account-required', message, retryable: true } } };
  }
  return { ...bundled, installed: true, state: 'available',
    bootstrap: { phase: 'ready', progress: 1, message: 'The StashBase Agent is ready.' } };
}

export function piPrivateHome(): string {
  const home = path.join(appDataRoot(), 'pi', 'home');
  fs.mkdirSync(home, { mode: 0o700, recursive: true });
  return home;
}

export async function createBundledPiSession(options: {
  cwd: string;
  manager: SessionManager;
  broker: { apiKey: string; baseUrl: string };
  profile?: HostedAgentProfile;
  resumed?: boolean;
  mediaBudget?: PiNativeMediaBudget;
  extensions: ExtensionFactory[];
  tools: ToolDefinition[];
  instructions(): string;
  allowCompaction(event: SessionBeforeCompactEvent): boolean;
}): Promise<AgentSession> {
  const [sdk, { InMemoryCredentialStore }, { Type }] = await Promise.all([
    import('@earendil-works/pi-coding-agent'), import('@earendil-works/pi-ai'), import('typebox'),
  ]);
  const { broker, profile, cwd, manager, mediaBudget } = options;
  const home = piPrivateHome();
  const modelId = profile?.id ?? DEFAULT_HOSTED_AGENT_PROFILE;
  const rawContextLimit = profile?.contextTokenLimit ?? 128_000;
  const contextWindow = Math.min(rawContextLimit, 200_000);
  const maxTokens = profile?.outputTokenLimit ?? 16_000;
  // Trigger proactive threshold compaction before input + maxOutputTokens hits
  // the hosted gateway's 413 admission cliff, without shrinking 1M-context models early.
  const gatewaySafeInput = Math.max(0, rawContextLimit - maxTokens - 8_192);
  const targetThreshold = Math.min(contextWindow - 16_384, gatewaySafeInput);
  const reserveTokens = Math.max(
    16_384,
    Math.min(contextWindow - targetThreshold, Math.floor(contextWindow * 0.35)),
  );
  const retiredPdfIds = piRetiredPdfIds(manager);
  const minMaxTokens = Math.min(maxTokens, RUNTIME_BUDGETS.pi.minMaxTokensFloor);
  const settingsManager = sdk.SettingsManager.inMemory({
    retry: { enabled: false, provider: { maxRetries: 0 } },
    compaction: {
      enabled: true,
      reserveTokens,
      keepRecentTokens: RUNTIME_BUDGETS.pi.compactionKeepRecentTokens,
    },
    cacheWarming: 'off',
    enableAnalytics: false,
    enableSkillCommands: false,
    images: { autoResize: false },
  });
  const modelRuntime = await sdk.ModelRuntime.create({
    credentials: new InMemoryCredentialStore(), modelsPath: null, allowModelNetwork: false, refreshOnCreate: false,
  });
  modelRuntime.registerProvider('stashbase', {
    name: 'StashBase', api: 'openai-completions', apiKey: broker.apiKey, baseUrl: broker.baseUrl,
    models: [{
      id: modelId, name: profile?.displayName ?? 'StashBase Agent',
      reasoning: true, input: ['text', 'image'],
      contextWindow, maxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      compat: { supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: false,
        supportsStrictMode: false, maxTokensField: 'max_tokens' },
    }],
  });
  const model = modelRuntime.getModel('stashbase', modelId);
  if (!model) throw new Error('The StashBase Agent model is unavailable.');

  const resourceLoader = new sdk.DefaultResourceLoader({
    cwd: home, agentDir: home, settingsManager, noExtensions: true, noContextFiles: true,
    noSkills: true, noPromptTemplates: true, noThemes: true,
    systemPromptOverride: options.instructions,
    appendSystemPromptOverride: () => [],
    skillsOverride: () => {
      const byName = new Map<string, import('@earendil-works/pi-coding-agent').Skill>();
      for (const dir of SKILL_DIRS) {
        const location = path.join(cwd, dir);
        if (!isPathWithinWorkspace(location, cwd)) continue;
        for (const skill of sdk.loadSkillsFromDir({ dir: location, source: 'project' }).skills) {
          if (isPathWithinWorkspace(skill.filePath, cwd) && !byName.has(skill.name)) byName.set(skill.name, skill);
        }
      }
      return { skills: [...byName.values()], diagnostics: [] };
    },
    agentsFilesOverride: () => {
      for (const name of ['AGENTS.md', 'CLAUDE.md', 'CONTEXT.md']) {
        const file = path.join(cwd, name);
        try {
          if (!fs.existsSync(file) || !isPathWithinWorkspace(file, cwd)) continue;
          const stat = fs.statSync(file);
          if (!stat.isFile() || stat.size > 512 * 1024) continue;
          return { agentsFiles: [{ path: file, content: fs.readFileSync(file, 'utf8') }] };
        } catch {
          continue;
        }
      }
      return { agentsFiles: [] };
    },
    extensionFactories: [...options.extensions, pi => {
      pi.registerTool({
        name: 'skill', label: 'Skill', description: 'Load a project skill by its advertised name.',
        parameters: Type.Object({ name: Type.String() }),
        async execute(_id, { name }, signal) {
          const skill = resourceLoader.getSkills().skills.find(item => item.name === name);
          if (!skill || !isPathWithinWorkspace(skill.filePath, cwd)) throw new Error('This project does not have that skill.');
          const body = await fs.promises.readFile(skill.filePath, { encoding: 'utf8', signal });
          return { content: [{ type: 'text', text: `Skill directory: ${skill.baseDir}\n\n${body}` }], details: undefined };
        },
      });
      pi.on('before_provider_request', event => preparePiProviderRequest(event.payload, manager, {
        retiredPdfIds,
        resumed: Boolean(options.resumed),
        minMaxTokens,
        maxTokensLimit: maxTokens,
      }));
      pi.on('session_before_compact', event => {
        if (!options.allowCompaction(event)) return { cancel: true };
        if (event.reason === 'overflow' || event.reason === 'threshold') {
          retirePiPdfIds(manager, piAnsweredPdfPromptIds(manager), retiredPdfIds);
        }
        return undefined;
      });
      pi.on('turn_end', event => {
        mediaBudget?.clearPending();
        if (event.message.role !== 'assistant') return;
        const isOverflowFailure = event.message.stopReason === 'length'
          || (event.message.stopReason === 'error'
            && typeof event.message.errorMessage === 'string'
            && /context|too large|too long|token limit|413|exceeds/i.test(event.message.errorMessage));
        const edits = planPiTurnEndContextEdits(manager, {
          message: event.message,
          messageEntryId: event.messageEntryId,
          contextWindow,
          isOverflowFailure,
        });
        return edits.length ? { entries: edits } : undefined;
      });
    }],
  });
  await resourceLoader.reload();
  const { session, extensionsResult } = await sdk.createAgentSession({
    cwd, agentDir: home, model, modelRuntime, settingsManager, resourceLoader, sessionManager: manager,
    thinkingLevel: 'off', noTools: 'builtin', tools: [...options.tools.map(tool => tool.name), 'skill'], customTools: options.tools,
  });
  try {
    if (extensionsResult.errors.length) throw new Error('The StashBase Agent could not load its tool and permission configuration.');
    await session.bindExtensions({});
    return session;
  } catch (error) {
    session.dispose();
    throw error;
  }
}
