/**
 * Antigravity Agent Client Protocol (ACP) types, parsers, and semantic tool policy.
 *
 * A chat runs one `agy acp` stdio JSON-RPC 2.0 server. ACP carries semantic
 * tool kinds (`read`, `edit`, `delete`, `move`, `search`, `execute`, `fetch`,
 * `think`, `switch_mode`, `other`), target `locations`, structured `diff`
 * content, and bidirectional `session/request_permission` requests, so
 * StashBase decides approvals and renders tool cards from ACP semantics rather
 * than maintaining `agy`-version-specific native tool name tables.
 */
import type { AgentModel } from '../shared/agent-protocol.ts';
import type { AgentAccessMode } from './agent-contract.ts';
import { isFailedToolStatus, type ToolFailureEvidence } from './agent-tool-failure.ts';
import {
  classifyProjectNativeWrite,
  isAllowedAgentFileRead,
  isOrdinaryProjectRead,
  isOrdinaryTempRead,
  isProtectedProjectWriteTarget,
  isSensitiveAgentReadPath,
  isStashbaseWorkspaceEdit,
} from './agent-file-permissions.ts';
import {
  classifyAutoProjectCommand,
  type AutoShellGuardrailReason,
} from './agent-shell-policy.ts';
import { isRoutineWebUrl } from './default-agent-permissions.ts';

export type JsonObject = Record<string, unknown>;
export type AcpRpcId = number | string;

export const ANTIGRAVITY_ACP_PROTOCOL_VERSION = 1;

export function antigravityAcpArgs(): string[] {
  return ['acp'];
}

/** Fallback when an ACP server does not advertise `systemPrompt.append`. */
export function antigravityPromptWithInstructions(instructions: string, prompt: string): string {
  return `<stashbase_session_instructions>\n${instructions}\n</stashbase_session_instructions>\n\n${prompt}`;
}

// --- ACP Initialize, Session & Model Catalog ------------------------------

export interface AcpInitializeResult {
  protocolVersion: number;
  supportsLoadSession: boolean;
  supportsResumeSession: boolean;
  supportsSystemPromptAppend: boolean;
}

export function parseAcpInitializeResult(raw: unknown): AcpInitializeResult {
  const result = objectValue(raw);
  const protocolVersion = typeof result.protocolVersion === 'number' && Number.isFinite(result.protocolVersion)
    ? result.protocolVersion
    : 0;
  const caps = objectValue(result.agentCapabilities);
  const sessionCaps = objectValue(caps.sessionCapabilities ?? caps.session_capabilities);
  const meta = objectValue(caps._meta);
  const agyMeta = objectValue(meta.antigravity);
  const systemPrompt = objectValue(agyMeta.systemPrompt ?? agyMeta.system_prompt);
  return {
    protocolVersion,
    supportsLoadSession: caps.loadSession === true || caps.load_session === true || 'load' in sessionCaps,
    supportsResumeSession: 'resume' in sessionCaps,
    supportsSystemPromptAppend: systemPrompt.append === true,
  };
}

interface AcpConfigOptionValue {
  value: string;
  name: string;
}

export interface AcpConfigOption {
  id: string;
  category: string;
  currentValue: string;
  options: AcpConfigOptionValue[];
}

export interface AcpSessionResult {
  sessionId: string;
  configOptions: AcpConfigOption[];
  models: AgentModel[];
  currentModel?: string;
  currentEffort?: string;
  availableModes: string[];
  currentMode?: string;
}

const DEFAULT_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

function parseAcpConfigOptions(raw: unknown): AcpConfigOption[] {
  if (!Array.isArray(raw)) return [];
  const parsed: AcpConfigOption[] = [];
  for (const entry of raw) {
    const obj = objectValue(entry);
    const id = stringValue(obj.id);
    if (!id) continue;
    const category = stringValue(obj.category) || id;
    const currentValue = stringValue(obj.currentValue ?? obj.current_value);
    const options: AcpConfigOptionValue[] = [];
    if (Array.isArray(obj.options)) {
      for (const opt of obj.options) {
        const item = objectValue(opt);
        const value = stringValue(item.value ?? item.id);
        if (!value) continue;
        options.push({ value, name: stringValue(item.name ?? item.label) || value });
      }
    }
    parsed.push({ id, category, currentValue, options });
  }
  return parsed;
}

function findConfigOption(options: readonly AcpConfigOption[], category: string, id = category): AcpConfigOption | undefined {
  return options.find((opt) => opt.category === category || opt.id === id);
}

/** Extract StashBase's model catalog from an ACP `session/new`, `session/resume`,
 * or `config_option_update` payload. Prefers structured `configOptions`
 * (`model` + `thought_level`) enriched with per-model effort variants from
 * `models.availableModels`, falling back to `availableModels` alone. */
export function antigravityModelsFromAcp(raw: unknown): {
  models: AgentModel[];
  defaultModel?: string;
  currentEffort?: string;
} {
  const root = objectValue(raw);
  const configOptions = parseAcpConfigOptions(root.configOptions ?? root.config_options);
  const modelOption = findConfigOption(configOptions, 'model');
  const effortOption = findConfigOption(configOptions, 'thought_level');
  const modelsBlock = objectValue(root.models);
  const rawAvailable = Array.isArray(modelsBlock.availableModels)
    ? modelsBlock.availableModels
    : Array.isArray(modelsBlock.available_models)
      ? modelsBlock.available_models
      : [];
  const available = rawAvailable
    .map((entry) => {
      const item = objectValue(entry);
      const id = stringValue(item.modelId ?? item.model_id ?? item.id);
      const name = stringValue(item.name ?? item.label) || id;
      return id ? { id, name } : null;
    })
    .filter((entry): entry is { id: string; name: string } => entry !== null);

  const effortOrder = effortOption && effortOption.options.length > 0
    ? effortOption.options.map((opt) => opt.value.toLowerCase())
    : [...DEFAULT_EFFORT_ORDER];
  const effortSuffix = new RegExp(`-(${effortOrder.map(escapeRegex).join('|')})$`, 'i');
  const currentEffort = effortOption?.currentValue ? effortOption.currentValue.toLowerCase() : undefined;

  if (modelOption && modelOption.options.length > 0) {
    const currentModelId = modelOption.currentValue
      || stringValue(modelsBlock.currentModelId ?? modelsBlock.current_model_id).replace(effortSuffix, '');
    const currentVariantEffort = currentEffort
      || effortSuffix.exec(stringValue(modelsBlock.currentModelId ?? modelsBlock.current_model_id))?.[1]?.toLowerCase();

    const effortsByBase = new Map<string, Set<string>>();
    for (const variant of available) {
      const match = effortSuffix.exec(variant.id);
      if (!match?.[1]) continue;
      const base = variant.id.slice(0, -match[0].length);
      const set = effortsByBase.get(base) ?? new Set<string>();
      set.add(match[1].toLowerCase());
      effortsByBase.set(base, set);
    }

    const models: AgentModel[] = modelOption.options.map((opt) => {
      const variants = effortsByBase.get(opt.value);
      const supportedEfforts = variants && variants.size > 0
        ? effortOrder.filter((level) => variants.has(level))
        : (available.length === 0 && opt.value === currentModelId && effortOption && effortOption.options.length > 0
            ? effortOption.options.map((level) => level.value.toLowerCase())
            : []);
      const isDefault = opt.value === currentModelId;
      return {
        id: opt.value,
        label: opt.name || opt.value,
        ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
        ...(isDefault ? { isDefault: true } : {}),
        ...(isDefault && currentVariantEffort && supportedEfforts.includes(currentVariantEffort)
          ? { defaultEffort: currentVariantEffort }
          : {}),
      };
    });
    const defaultModel = models.find((model) => model.isDefault)?.id;
    return {
      models,
      ...(defaultModel ? { defaultModel } : {}),
      ...(currentVariantEffort ? { currentEffort: currentVariantEffort } : {}),
    };
  }

  if (available.length === 0) return { models: [] };

  const currentRaw = stringValue(modelsBlock.currentModelId ?? modelsBlock.current_model_id);
  const currentEffortFromId = effortSuffix.exec(currentRaw)?.[1]?.toLowerCase();
  const groups = new Map<string, { label: string; efforts: Set<string>; isDefault: boolean }>();
  for (const entry of available) {
    const match = effortSuffix.exec(entry.id);
    const suffix = match?.[1]?.toLowerCase();
    const baseCandidate = suffix ? entry.id.slice(0, -match![0].length) : entry.id;
    const siblingCount = suffix
      ? available.filter((other) => other.id.replace(effortSuffix, '') === baseCandidate).length
      : 0;
    const base = suffix && siblingCount > 1 ? baseCandidate : entry.id;
    const group = groups.get(base) ?? { label: '', efforts: new Set<string>(), isDefault: false };
    if (base === entry.id) {
      group.label = entry.name;
    } else {
      group.efforts.add(suffix!);
      if (!group.label) group.label = stripEffortLabel(entry.name, effortOrder);
    }
    if (entry.id === currentRaw) group.isDefault = true;
    groups.set(base, group);
  }
  const models: AgentModel[] = [...groups].map(([id, group]) => {
    const supportedEfforts = effortOrder.filter((level) => group.efforts.has(level));
    return {
      id,
      label: group.label || id,
      ...(supportedEfforts.length > 0 ? { supportedEfforts } : {}),
      ...(group.isDefault ? { isDefault: true } : {}),
      ...(group.isDefault && currentEffortFromId && supportedEfforts.includes(currentEffortFromId)
        ? { defaultEffort: currentEffortFromId }
        : {}),
    };
  });
  const defaultModel = models.find((model) => model.isDefault)?.id;
  return {
    models,
    ...(defaultModel ? { defaultModel } : {}),
    ...(currentEffortFromId ? { currentEffort: currentEffortFromId } : {}),
  };
}

export function parseAcpSessionResult(raw: unknown): AcpSessionResult {
  const result = objectValue(raw);
  const sessionId = stringValue(result.sessionId ?? result.session_id);
  const configOptions = parseAcpConfigOptions(result.configOptions ?? result.config_options);
  const catalog = antigravityModelsFromAcp(result);
  const modeOption = findConfigOption(configOptions, 'mode');
  const modesBlock = objectValue(result.modes);
  const availableModes = modeOption && modeOption.options.length > 0
    ? modeOption.options.map((opt) => opt.value)
    : Array.isArray(modesBlock.availableModes)
      ? modesBlock.availableModes.map((entry) => stringValue(objectValue(entry).id)).filter(Boolean)
      : [];
  const currentMode = modeOption?.currentValue || stringValue(modesBlock.currentModeId ?? modesBlock.current_mode_id) || undefined;
  return {
    sessionId,
    configOptions,
    models: catalog.models,
    ...(catalog.defaultModel ? { currentModel: catalog.defaultModel } : {}),
    ...(catalog.currentEffort ? { currentEffort: catalog.currentEffort } : {}),
    availableModes,
    ...(currentMode ? { currentMode } : {}),
  };
}

// --- ACP Tool Calls & Session Updates -------------------------------------

type AcpToolKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'think'
  | 'fetch'
  | 'switch_mode'
  | 'other';

interface AcpToolDiff {
  path: string;
  oldText?: string;
  newText: string;
}

export interface AcpToolCall {
  toolCallId: string;
  name: string;
  kind: AcpToolKind;
  title: string;
  status: string;
  locations: string[];
  rawInput: JsonObject;
  output: string;
  diff?: AcpToolDiff;
  failure?: ToolFailureEvidence;
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind: string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: AcpToolCall;
  options: AcpPermissionOption[];
  fallbackToolCall?: boolean;
}

export type AcpSessionUpdate =
  | { kind: 'text'; delta: string }
  | { kind: 'thinking'; delta: string }
  | { kind: 'tool'; toolCall: AcpToolCall }
  | { kind: 'config'; configOptions: AcpConfigOption[]; catalog: ReturnType<typeof antigravityModelsFromAcp> }
  | { kind: 'ignored' };

const ACP_TOOL_KINDS = new Set<AcpToolKind>([
  'read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other',
]);

function normalizeAcpToolKind(value: unknown): AcpToolKind {
  const lower = stringValue(value).toLowerCase() as AcpToolKind;
  return ACP_TOOL_KINDS.has(lower) ? lower : 'other';
}

function parseAcpLocations(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const paths: string[] = [];
  for (const entry of raw) {
    const loc = objectValue(entry);
    const p = stringValue(loc.path ?? loc.uri);
    if (p) paths.push(p);
  }
  return paths;
}

function parseAcpToolContent(rawContent: unknown, rawOutput: unknown): { output: string; diff?: AcpToolDiff } {
  let diff: AcpToolDiff | undefined;
  const textParts: string[] = [];
  if (Array.isArray(rawContent)) {
    for (const item of rawContent) {
      const block = objectValue(item);
      const type = stringValue(block.type);
      if (type === 'diff') {
        const path = stringValue(block.path);
        const newText = stringValue(block.newText ?? block.new_text);
        const oldText = typeof block.oldText === 'string'
          ? block.oldText
          : typeof block.old_text === 'string'
            ? block.old_text
            : undefined;
        if (path && !diff) {
          diff = { path, ...(oldText !== undefined ? { oldText } : {}), newText };
        }
      } else if (type === 'content') {
        const inner = objectValue(block.content);
        const text = stringValue(inner.text);
        if (text) textParts.push(text);
      } else if (type === 'text') {
        const text = stringValue(block.text);
        if (text) textParts.push(text);
      }
    }
  }
  if (textParts.length > 0) return { output: textParts.join('\n'), ...(diff ? { diff } : {}) };
  if (typeof rawOutput === 'string') return { output: rawOutput, ...(diff ? { diff } : {}) };
  if (rawOutput && typeof rawOutput === 'object' && !Array.isArray(rawOutput)) {
    const record = rawOutput as JsonObject;
    const direct = stringValue(record.output ?? record.text ?? record.message ?? record.error);
    if (direct) return { output: direct, ...(diff ? { diff } : {}) };
    if (Object.keys(record).length > 0) return { output: textOf(record), ...(diff ? { diff } : {}) };
  }
  return { output: '', ...(diff ? { diff } : {}) };
}

export function parseAcpToolCall(raw: unknown): AcpToolCall {
  const obj = objectValue(raw);
  const toolCallId = stringValue(obj.toolCallId ?? obj.tool_call_id ?? obj.id);
  const name = stringValue(obj.name);
  const title = stringValue(obj.title);
  const kind = normalizeAcpToolKind(obj.kind);
  const status = stringValue(obj.status).toLowerCase();
  const locations = parseAcpLocations(obj.locations);
  const rawInput = jsonObjectValue(obj.rawInput ?? obj.raw_input ?? obj.args ?? obj.arguments);
  const rawOutput = obj.rawOutput ?? obj.raw_output;
  const { output, diff } = parseAcpToolContent(obj.content, rawOutput);
  const rawResult = objectValue(rawOutput);
  const exitCode = rawResult.exitCode ?? rawResult.exit_code ?? obj.exitCode ?? obj.exit_code;
  const failureText = stringValue(rawResult.stderr) || stringValue(rawResult.output ?? rawResult.text);
  return {
    toolCallId,
    name,
    kind,
    title,
    status,
    locations,
    rawInput,
    output,
    ...(diff ? { diff } : {}),
    ...(isFailedToolStatus(status) ? {
      failure: {
        status,
        exitCode: typeof exitCode === 'number' && Number.isSafeInteger(exitCode) ? exitCode : undefined,
        error: obj.error ?? rawOutput,
        text: failureText || undefined,
      },
    } : {}),
  };
}

export function parseAcpPermissionRequest(raw: unknown): AcpPermissionRequest | null {
  const params = objectValue(raw);
  const sessionId = stringValue(params.sessionId ?? params.session_id);
  const options: AcpPermissionOption[] = [];
  if (Array.isArray(params.options)) {
    for (const entry of params.options) {
      const opt = objectValue(entry);
      const optionId = stringValue(opt.optionId ?? opt.option_id ?? opt.id);
      if (!optionId) continue;
      options.push({
        optionId,
        name: stringValue(opt.name) || optionId,
        kind: stringValue(opt.kind).toLowerCase(),
      });
    }
  }
  const toolCallObj = params.toolCall ?? params.tool_call;
  if (toolCallObj && typeof toolCallObj === 'object' && !Array.isArray(toolCallObj)) {
    return { sessionId, toolCall: parseAcpToolCall(toolCallObj), options };
  }
  if (options.length === 0) return null;
  const fallbackTitle = stringValue(params.title ?? params.message ?? params.reason) || 'Allow Antigravity action?';
  return {
    sessionId,
    toolCall: {
      toolCallId: stringValue(params.toolCallId ?? params.tool_call_id ?? params.id),
      name: stringValue(params.name) || 'tool',
      kind: 'other',
      title: fallbackTitle,
      status: '',
      locations: [],
      rawInput: params,
      output: '',
    },
    options,
    fallbackToolCall: true,
  };
}

export function parseAcpSessionUpdate(raw: unknown): AcpSessionUpdate {
  const params = objectValue(raw);
  const update = objectValue(params.update);
  const type = stringValue(update.sessionUpdate ?? update.session_update);
  if (type === 'agent_message_chunk') {
    const content = objectValue(update.content);
    const delta = stringValue(content.text);
    return delta ? { kind: 'text', delta } : { kind: 'ignored' };
  }
  if (type === 'agent_thought_chunk') {
    const content = objectValue(update.content);
    const delta = stringValue(content.text);
    return delta ? { kind: 'thinking', delta } : { kind: 'ignored' };
  }
  if (type === 'tool_call' || type === 'tool_call_update') {
    const toolCall = parseAcpToolCall(update);
    return toolCall.toolCallId ? { kind: 'tool', toolCall } : { kind: 'ignored' };
  }
  if (type === 'config_option_update') {
    const configOptions = parseAcpConfigOptions(update.configOptions ?? update.config_options);
    return {
      kind: 'config',
      configOptions,
      catalog: antigravityModelsFromAcp({ configOptions }),
    };
  }
  return { kind: 'ignored' };
}

export function selectAcpPermissionOutcome(
  options: readonly AcpPermissionOption[],
  decision: 'allow' | 'deny' | 'cancel',
): JsonObject {
  if (decision === 'cancel') {
    return { outcome: { outcome: 'cancelled' } };
  }
  if (decision === 'allow') {
    const option = options.find((opt) => opt.kind === 'allow_once')
      ?? options.find((opt) => opt.kind.startsWith('allow'))
      ?? options[0];
    if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
    return { outcome: { outcome: 'cancelled' } };
  }
  const option = options.find((opt) => opt.kind === 'reject_once')
    ?? options.find((opt) => opt.kind.startsWith('reject'));
  if (option) return { outcome: { outcome: 'selected', optionId: option.optionId } };
  return { outcome: { outcome: 'cancelled' } };
}

// --- Semantic Tool Classification & Policy --------------------------------

/** StashBase's own MCP tools, which the routing policy names. */
const STASHBASE_TOOLS = new Set([
  'list_projects', 'list_directory', 'read_file', 'write_file', 'edit_file',
  'move_file', 'delete_file', 'search_project', 'create_project', 'create_interactive_note',
]);
const STASHBASE_READ_TOOLS = new Set(['read_file', 'search_project', 'list_projects', 'list_directory']);
const STASHBASE_WRITE_TOOLS = new Set(['write_file', 'edit_file', 'create_interactive_note']);

type AntigravityToolCategory =
  | 'read'
  | 'file-read'
  | 'search'
  | 'stashbase-read'
  | 'stashbase-write'
  | 'stashbase-other'
  | 'file-write'
  | 'file-destructive'
  | 'command'
  | 'network'
  | 'other';

export interface ClassifiedTool {
  kind: AntigravityToolCategory;
  /** The StashBase tool and its own arguments, for an MCP call to StashBase. */
  stashbase?: { tool: string; arguments: JsonObject };
  /** Target paths reported by ACP `locations` / `diff` (or fallback path args). */
  paths: string[];
  /** Primary target path when unambiguous. */
  path?: string;
  /** The command line a shell tool runs. */
  command?: string;
  cwd?: string;
  /** The URL a web-fetch tool reads. */
  url?: string;
}

function stashbaseToolCall(toolCall: Pick<AcpToolCall, 'name' | 'rawInput'>): { tool: string; arguments: JsonObject } | null {
  const args = toolCall.rawInput;
  const server = stringValue(args.server_name ?? args.serverName ?? args.ServerName ?? args.server).toLowerCase();
  const named = stringValue(args.tool_name ?? args.toolName ?? args.ToolName);
  if (server === 'stashbase' && STASHBASE_TOOLS.has(named)) {
    return { tool: named, arguments: jsonObjectValue(args.arguments ?? args.Arguments ?? args.args ?? args.input) };
  }
  const prefixed = /^(?:mcp(?:__|[_:./-]))?stashbase(?:__|[_:./-])([a-z_]+)$/i.exec(toolCall.name)?.[1];
  return prefixed && STASHBASE_TOOLS.has(prefixed) ? { tool: prefixed, arguments: args } : null;
}

const FALLBACK_PATH_KEYS = ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath', 'DirectoryPath', 'SearchPath'];

function extractToolPaths(toolCall: AcpToolCall): string[] {
  const paths: string[] = [];
  for (const loc of toolCall.locations) {
    if (loc && !paths.includes(loc)) paths.push(loc);
  }
  if (toolCall.diff?.path && !paths.includes(toolCall.diff.path)) {
    paths.push(toolCall.diff.path);
  }
  if (paths.length === 0) {
    for (const key of FALLBACK_PATH_KEYS) {
      const val = stringValue(toolCall.rawInput[key]);
      if (val && !paths.includes(val)) paths.push(val);
    }
  }
  return paths;
}

function extractCommand(toolCall: AcpToolCall): { command?: string; cwd?: string } {
  const args = toolCall.rawInput;
  const command = stringValue(args.CommandLine ?? args.commandLine ?? args.command ?? args.cmd);
  const cwd = stringValue(args.Cwd ?? args.cwd ?? args.workdir);
  return {
    ...(command ? { command } : {}),
    ...(cwd ? { cwd } : {}),
  };
}

function extractUrl(args: JsonObject): string | undefined {
  const url = stringValue(args.Url ?? args.url ?? args.URL ?? args.uri);
  return url || undefined;
}

/** Classify an ACP tool call purely from StashBase MCP identity and ACP's
 * standard semantic `kind`, `locations`, and `diff` — never native tool names. */
export function classifyAcpTool(toolCall: AcpToolCall): ClassifiedTool {
  const stashbase = stashbaseToolCall(toolCall);
  if (stashbase) {
    const kind = STASHBASE_READ_TOOLS.has(stashbase.tool)
      ? 'stashbase-read'
      : STASHBASE_WRITE_TOOLS.has(stashbase.tool)
        ? 'stashbase-write'
        : 'stashbase-other';
    const path = stringValue(stashbase.arguments.path);
    return { kind, stashbase, paths: path ? [path] : [], ...(path ? { path } : {}) };
  }

  const paths = extractToolPaths(toolCall);
  const singlePath = paths.length === 1 ? paths[0] : undefined;

  switch (toolCall.kind) {
    case 'think':
    case 'switch_mode':
      return { kind: 'read', paths };
    case 'read':
      return { kind: 'file-read', paths, ...(singlePath ? { path: singlePath } : {}) };
    case 'search':
      return { kind: 'search', paths, ...(singlePath ? { path: singlePath } : {}) };
    case 'edit':
      return { kind: 'file-write', paths, ...(singlePath ? { path: singlePath } : {}) };
    case 'delete':
    case 'move':
      return { kind: 'file-destructive', paths, ...(singlePath ? { path: singlePath } : {}) };
    case 'execute': {
      const { command, cwd } = extractCommand(toolCall);
      return { kind: 'command', paths, ...(command ? { command } : {}), ...(cwd ? { cwd } : {}) };
    }
    case 'fetch': {
      const url = extractUrl(toolCall.rawInput);
      return { kind: 'network', paths, ...(url ? { url } : {}) };
    }
    default:
      return { kind: 'other', paths, ...(singlePath ? { path: singlePath } : {}) };
  }
}

export type AntigravityPermissionDecision = 'allow' | 'ask' | 'deny';

export interface AntigravityPermissionOutcome {
  decision: AntigravityPermissionDecision;
  reason?: AutoShellGuardrailReason | 'protected_dir' | 'sensitive_read' | 'outside_project' | 'command' | 'network' | 'write' | 'mcp_tool' | 'other';
}

/** What the chat's mode lets a tool call do without asking the reader.
 * - Auto allows ordinary project and `/tmp` reads/searches, ordinary project
 *   writes, routine shell commands (guarded against deletion/destructive ops,
 *   credentials, privilege/network/install CLIs, and protected dirs), and
 *   query-free public web reads; everything else asks (with coarse per-chat memory).
 * - Turbo allows every tool call except writes/deletes into protected project
 *   directories (`.git`, `.hg`, `.stashbase`). */
export async function antigravityToolDecisionDetail(
  mode: AgentAccessMode,
  tool: ClassifiedTool,
  cwd: string | null,
): Promise<AntigravityPermissionOutcome> {
  if (tool.stashbase && STASHBASE_WRITE_TOOLS.has(tool.stashbase.tool) && typeof tool.stashbase.arguments.path === 'string' && cwd) {
    const blocked = await isProtectedProjectWriteTarget(tool.stashbase.arguments.path, cwd);
    if (blocked) return { decision: 'deny', reason: 'protected_dir' };
    if (mode === 'turbo') return { decision: 'allow' };
    return isStashbaseWorkspaceEdit(
      { input: { server: 'stashbase', tool: tool.stashbase.tool, arguments: tool.stashbase.arguments } },
      cwd,
    ) ? { decision: 'allow' } : { decision: 'ask', reason: 'write' };
  }
  if (mode === 'turbo') {
    if ((tool.kind === 'file-write' || tool.kind === 'file-destructive') && cwd) {
      for (const target of tool.paths) {
        if (await isProtectedProjectWriteTarget(target, cwd)) return { decision: 'deny', reason: 'protected_dir' };
      }
    }
    return { decision: 'allow' };
  }
  switch (tool.kind) {
    case 'read':
    case 'stashbase-read':
      return { decision: 'allow' };
    case 'file-read': {
      if (tool.paths.length === 0) return { decision: 'ask', reason: 'outside_project' };
      for (const target of tool.paths) {
        if (!await isAllowedAgentFileRead(target, cwd)) {
          return { decision: 'ask', reason: isSensitiveAgentReadPath(target) ? 'sensitive_read' : 'outside_project' };
        }
      }
      return { decision: 'allow' };
    }
    case 'search': {
      if (tool.paths.length === 0) return { decision: 'ask', reason: 'outside_project' };
      for (const target of tool.paths) {
        if (!await isOrdinaryProjectRead(target, cwd) && !await isOrdinaryTempRead(target, cwd)) {
          return { decision: 'ask', reason: isSensitiveAgentReadPath(target) ? 'sensitive_read' : 'outside_project' };
        }
      }
      return { decision: 'allow' };
    }
    case 'network':
      return isRoutineWebUrl(tool.url) ? { decision: 'allow' } : { decision: 'ask', reason: 'network' };
    case 'command': {
      if (!tool.command) return { decision: 'ask', reason: 'command' };
      const result = await classifyAutoProjectCommand(tool.command, cwd, tool.cwd);
      return result.allowed ? { decision: 'allow' } : { decision: 'ask', reason: result.reason };
    }
    case 'stashbase-write':
      return isStashbaseWorkspaceEdit(
        { input: { server: 'stashbase', tool: tool.stashbase?.tool, arguments: tool.stashbase?.arguments } },
        cwd,
      ) ? { decision: 'allow' } : { decision: 'ask', reason: 'write' };
    case 'file-destructive': {
      if (cwd) {
        for (const target of tool.paths) {
          if (await isProtectedProjectWriteTarget(target, cwd)) return { decision: 'deny', reason: 'protected_dir' };
        }
      }
      return { decision: 'ask', reason: 'write' };
    }
    case 'file-write': {
      if (tool.paths.length === 0 || !cwd) return { decision: 'ask', reason: 'write' };
      let verdict: AntigravityPermissionDecision = 'allow';
      for (const target of tool.paths) {
        const item = await classifyProjectNativeWrite(target, cwd);
        if (item === 'deny') return { decision: 'deny', reason: 'protected_dir' };
        if (item === 'ask') verdict = 'ask';
      }
      return verdict === 'allow' ? { decision: 'allow' } : { decision: 'ask', reason: 'write' };
    }
    case 'stashbase-other':
      return { decision: 'ask', reason: 'mcp_tool' };
    default:
      return { decision: 'ask', reason: 'other' };
  }
}

export async function antigravityToolDecision(
  mode: AgentAccessMode,
  tool: ClassifiedTool,
  cwd: string | null,
): Promise<AntigravityPermissionDecision> {
  return (await antigravityToolDecisionDetail(mode, tool, cwd)).decision;
}

/** Map an ACP tool call to StashBase's canonical transcript / approval card
 * shape using ACP `kind`, `locations`, and `diff` content. */
export function antigravityToolDisplay(
  toolCall: AcpToolCall,
  classified: ClassifiedTool = classifyAcpTool(toolCall),
): { name: string; input: JsonObject } {
  if (classified.stashbase) {
    return {
      name: `stashbase:${classified.stashbase.tool}`,
      input: { server: 'stashbase', tool: classified.stashbase.tool, arguments: classified.stashbase.arguments },
    };
  }
  if (toolCall.diff) {
    if (toolCall.diff.oldText !== undefined) {
      return {
        name: 'Edit',
        input: {
          file_path: toolCall.diff.path,
          old_string: toolCall.diff.oldText,
          new_string: toolCall.diff.newText,
        },
      };
    }
    return {
      name: 'Write',
      input: {
        file_path: toolCall.diff.path,
        content: toolCall.diff.newText,
      },
    };
  }
  if (classified.kind === 'command' && classified.command) {
    return {
      name: 'Bash',
      input: { command: classified.command, ...(classified.cwd ? { cwd: classified.cwd } : {}) },
    };
  }
  const target = classified.paths[0];
  if (toolCall.kind === 'read' && target) {
    return { name: 'Read', input: { file_path: target } };
  }
  if (toolCall.kind === 'delete' && target) {
    return { name: 'delete_file', input: { path: target } };
  }
  if (toolCall.kind === 'edit' && target) {
    return { name: 'Edit', input: { ...toolCall.rawInput, file_path: target } };
  }
  const displayName = toolCall.name || toolCall.title || 'tool';
  return {
    name: displayName,
    input: target ? { ...toolCall.rawInput, file_path: target } : toolCall.rawInput,
  };
}

export function antigravityApprovalTitle(tool: ClassifiedTool, display: { name: string }): string {
  switch (tool.kind) {
    case 'command': return 'Allow Antigravity to run this command?';
    case 'file-read': return 'Allow Antigravity to read this path?';
    case 'search': return 'Allow Antigravity to search using this tool?';
    case 'file-write': return 'Allow Antigravity to change this file?';
    case 'file-destructive': return 'Allow Antigravity to delete or move this file?';
    case 'stashbase-write': return 'Allow Antigravity to change this document?';
    case 'network': return 'Allow Antigravity to access the web?';
    default: return `Allow Antigravity to use ${display.name}?`;
  }
}

/** The structured `AGY_ERROR: {...}` line the CLI prints on stderr for a fatal
 * failure, or its stable `error:` line. */
export function antigravityErrorFromStderr(stderr: string): string {
  const lines = stderr.split(/\r?\n/);
  for (const line of [...lines].reverse()) {
    const marker = /AGY_ERROR:\s*(\{.*\})\s*$/.exec(line);
    if (!marker) continue;
    try {
      const detail = objectValue(JSON.parse(marker[1]));
      const message = stringValue(detail.short_error) || stringValue(detail.message) || stringValue(detail.error);
      if (message) return message;
    } catch {
      return marker[1];
    }
  }
  const fatal = [...lines].reverse().find((line) => /^\s*error:\s*\S/i.test(line));
  return fatal ? fatal.replace(/^\s*error:\s*/i, '').trim() : '';
}

// --- Small readers --------------------------------------------------------

export function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function jsonObjectValue(value: unknown): JsonObject {
  if (typeof value === 'string') {
    try { return objectValue(JSON.parse(value)); } catch { return value ? { value } : {}; }
  }
  return objectValue(value);
}

function textOf(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripEffortLabel(label: string, efforts: readonly string[]): string {
  return label
    .replace(new RegExp(`\\s*[-(]?\\s*(?:${efforts.map(escapeRegex).join('|')})\\)?$`, 'i'), '')
    .trim() || label;
}
