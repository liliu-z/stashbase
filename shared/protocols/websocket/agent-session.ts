import { z } from "zod";

import { agentIdSchema } from "../http/agent-runtime";

// A clean server retirement is distinct from a transport that merely closes.
export const AGENT_SESSION_CLOSE = { code: 1000, reason: 'session_disposed' } as const;
export const AGENT_REATTACH_GRACE_MS = 30_000;

const boundedText = (maximum: number) => z.string().max(maximum);
const recordSchema = z.record(z.string(), z.unknown());

const WIRE_LIMITS = {
  id: 512,
  name: 512,
  title: 2_000,
  message: 2_000,
  turnStatusMessage: 500,
  model: 200,
  effort: 64,
  fallback: 500,
  file: 16_384,
  delta: 1_048_576,
  content: 4_194_304,
  skillId: 200,
  skillLabel: 500,
  skillDescription: 2_000,
  skillArgumentHint: 1_000,
  maxModels: 256,
  maxSkills: 2_000,
} as const;

function clampText(value: string, maximum: number): string {
  if (value.length <= maximum) return value;
  return `${value.slice(0, Math.max(0, maximum - 1))}…`;
}

function clampOptionalText(value: string | undefined, maximum: number): string | undefined {
  return value === undefined ? undefined : clampText(value, maximum);
}

/** Clamp server-emitted string/array fields to the wire schema limits so an
 *  oversized upstream command, reason, or error never drops a confirmation card
 *  or invalidates the WebSocket frame on the renderer. */
export function clampAgentServerEvent(event: AgentServerEvent): AgentServerEvent {
  switch (event.t) {
    case 'session-id':
      return { ...event, id: clampText(event.id, WIRE_LIMITS.id) };
    case 'session-title':
      return { ...event, title: clampText(event.title, WIRE_LIMITS.title) };
    case 'models':
      return {
        ...event,
        models: event.models.slice(0, WIRE_LIMITS.maxModels).map((model) => ({
          id: clampText(model.id, WIRE_LIMITS.model),
          label: clampText(model.label, 500),
          ...(model.description !== undefined ? { description: clampText(model.description, 2_000) } : {}),
          ...(model.release !== undefined ? { release: clampText(model.release, 200) } : {}),
          ...(model.supportedEfforts !== undefined
            ? { supportedEfforts: model.supportedEfforts.slice(0, 32).map((effort) => clampText(effort, WIRE_LIMITS.effort)) }
            : {}),
          ...(model.defaultEffort !== undefined ? { defaultEffort: clampText(model.defaultEffort, WIRE_LIMITS.effort) } : {}),
          ...(model.isDefault !== undefined ? { isDefault: model.isDefault } : {}),
        })),
        ...(event.activeModel !== undefined ? { activeModel: clampText(event.activeModel, WIRE_LIMITS.model) } : {}),
        ...(event.effort !== undefined ? { effort: clampText(event.effort, WIRE_LIMITS.effort) } : {}),
        ...(event.fallback !== undefined ? { fallback: clampText(event.fallback, WIRE_LIMITS.fallback) } : {}),
      };
    case 'skills':
      return {
        ...event,
        skills: event.skills.slice(0, WIRE_LIMITS.maxSkills).map((skill) => ({
          id: clampText(skill.id, WIRE_LIMITS.skillId),
          label: clampText(skill.label, WIRE_LIMITS.skillLabel),
          ...(skill.description !== undefined ? { description: clampText(skill.description, WIRE_LIMITS.skillDescription) } : {}),
          ...(skill.argumentHint !== undefined ? { argumentHint: clampText(skill.argumentHint, WIRE_LIMITS.skillArgumentHint) } : {}),
        })),
        ...(event.error !== undefined ? { error: clampText(event.error, WIRE_LIMITS.message) } : {}),
      };
    case 'turn-status':
      return event.message !== undefined
        ? { ...event, message: clampText(event.message, WIRE_LIMITS.turnStatusMessage) }
        : event;
    case 'text':
    case 'thinking':
      return { ...event, delta: clampText(event.delta, WIRE_LIMITS.delta) };
    case 'tool':
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        name: clampText(event.name, WIRE_LIMITS.name),
      };
    case 'tool-delta':
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        delta: clampText(event.delta, WIRE_LIMITS.delta),
      };
    case 'tool-result':
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        content: clampText(event.content, WIRE_LIMITS.content),
      };
    case 'file-diff':
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        file: clampText(event.file, WIRE_LIMITS.file),
        before: clampText(event.before, WIRE_LIMITS.content),
        after: clampText(event.after, WIRE_LIMITS.content),
      };
    case 'permission': {
      const scopes = event.approvalScopes?.filter(
        (scope): scope is 'session' | 'always' => scope === 'session' || scope === 'always',
      ).slice(0, 2);
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        toolUseId: clampText(event.toolUseId, WIRE_LIMITS.id),
        name: clampText(event.name, WIRE_LIMITS.name),
        title: event.title === null ? null : clampText(event.title, WIRE_LIMITS.title),
        ...(event.approvalScopes !== undefined ? { approvalScopes: scopes } : {}),
      };
    }
    case 'steer-result':
      return {
        ...event,
        id: clampText(event.id, WIRE_LIMITS.id),
        ...(event.message !== undefined ? { message: clampText(event.message, WIRE_LIMITS.message) } : {}),
      };
    case 'turn-changes':
      return {
        ...event,
        turnId: clampText(event.turnId, WIRE_LIMITS.id),
        ...(event.promptTurnId !== undefined ? { promptTurnId: clampText(event.promptTurnId, WIRE_LIMITS.id) } : {}),
        files: event.files.slice(0, MAX_TURN_CHANGED_FILES).map((file) => ({
          ...file,
          path: clampText(file.path, WIRE_LIMITS.file),
        })),
      };
    case 'notice':
      return { ...event, message: clampText(event.message, WIRE_LIMITS.message) };
    case 'error':
      return { ...event, message: clampText(event.message, WIRE_LIMITS.message) };
    case 'exit':
      if ('reason' in event) {
        return { ...event, folder: clampText(event.folder, WIRE_LIMITS.file) };
      }
      return {
        ...event,
        ...(event.message !== undefined ? { message: clampOptionalText(event.message, WIRE_LIMITS.message) } : {}),
      };
    default:
      return event;
  }
}

const NON_QUESTION_TOOL_NAMES = new Set([
  'Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit',
  'Read', 'Glob', 'Grep', 'LS', 'List',
  'WebFetch', 'WebSearch', 'ToolSearch',
  'FileDiff', 'File change', 'Permissions',
]);

/** Whether a tool call carries valid interactive clarifying questions, matching
 *  structurally so an upstream rename of `AskUserQuestion` still renders the
 *  question card and carries answers back instead of downgrading or wedging. */
export function isAgentQuestionToolCall(name: string, input: unknown): boolean {
  if (
    NON_QUESTION_TOOL_NAMES.has(name)
    || name.startsWith('mcp__')
    || name.startsWith('stashbase_')
    || name.startsWith('stashbase:')
  ) {
    return false;
  }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const questions = (input as Record<string, unknown>).questions;
  if (!Array.isArray(questions) || questions.length === 0) return false;
  return questions.every((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
    const item = entry as Record<string, unknown>;
    if (typeof item.question !== 'string' || !item.question.trim()) return false;
    if (!Array.isArray(item.options) || item.options.length === 0) return false;
    return item.options.every((option) => (
      !!option
      && typeof option === 'object'
      && !Array.isArray(option)
      && typeof (option as Record<string, unknown>).label === 'string'
      && ((option as Record<string, unknown>).label as string).trim().length > 0
    ));
  });
}

export const agentAccessModeSchema = z.enum(["auto", "turbo"]);

const agentTurnFailureKindSchema = z.enum([
  "rate-limit",
  "quota",
  "allowance-exhausted",
  "access-restricted",
  "auth-expired",
  "network",
  "runtime-outdated",
  "app-outdated",
  "model-changed",
  "context-too-large",
]);

const agentTurnFailureSchema = z.object({ kind: agentTurnFailureKindSchema }).strict();

import { agentModelSchema } from '../agent-model';

const agentSkillSchema = z
  .object({
    id: boundedText(200),
    label: boundedText(500),
    description: boundedText(2_000).optional(),
    argumentHint: boundedText(1_000).optional(),
  })
  .strict();

export const agentClientEventSchema = z.discriminatedUnion("t", [
  z
    .object({
      t: z.literal("prompt"),
      telemetryTurnId: z.string().uuid().optional(),
      text: boundedText(1_048_576),
      attachments: z.array(boundedText(16_384)).max(50).optional(),
      titleHint: boundedText(2_000).optional(),
      skill: boundedText(200).optional(),
    })
    .strict(),
  z.object({ t: z.literal("refresh-skills") }).strict(),
  z.object({ t: z.literal("steer"), id: boundedText(512), text: boundedText(1_048_576) }).strict(),
  z
    .object({
      t: z.literal("permission-reply"),
      id: boundedText(512),
      receipt: z.string().uuid().optional(),
      allow: z.boolean(),
      always: z.boolean().optional(),
      scope: z.enum(["session", "always"]).optional(),
      // Replies to an Agent's clarifying questions, keyed by question text.
      answers: z.record(boundedText(4_000), boundedText(16_384)).optional(),
      // Approves this request (and any other pending non-question approvals)
      // and switches the active session to Turbo mode immediately.
      switchToTurbo: z.boolean().optional(),
    })
    .strict(),
  z.object({ t: z.literal("interrupt"), receipt: z.string().uuid().optional() }).strict(),
  z.object({ t: z.literal("close") }).strict(),
  z.object({ t: z.literal("set-model"), model: boundedText(200).optional() }).strict(),
  z.object({ t: z.literal("set-mode"), mode: boundedText(64) }).strict(),
]);

/** One Markdown file an Agent turn left different on disk. `path` is absolute
 *  POSIX; the counts are lines, not hunks. */
const agentTurnChangedFileSchema = z
  .object({
    path: boundedText(16_384),
    change: z.enum(["created", "edited", "deleted"]),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
  })
  .strict();

/** A turn that rewrites more files than this has stopped being something a
 *  person reviews file by file; the host reports the first ones by path. */
export const MAX_TURN_CHANGED_FILES = 500;

export const agentServerEventSchema = z.union([
  z.object({ t: z.literal("ready") }).strict(),
  z.object({ t: z.literal("access-mode"), mode: agentAccessModeSchema }).strict(),
  z.object({ t: z.literal("session-id"), id: boundedText(512), resumable: z.boolean().optional() }).strict(),
  z.object({ t: z.literal("session-title"), title: boundedText(2_000) }).strict(),
  z
    .object({
      t: z.literal("models"),
      models: z.array(agentModelSchema).max(256),
      activeModel: boundedText(200).optional(),
      effort: boundedText(64).optional(),
      fallback: boundedText(500).optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal("skills"),
      skills: z.array(agentSkillSchema).max(2_000),
      state: z.enum(["available", "empty", "failed"]),
      error: boundedText(2_000).optional(),
    })
    .strict(),
  z.object({ t: z.literal("turn-start") }).strict(),
  z
    .object({
      t: z.literal("turn-status"),
      state: z.enum(["active", "retrying"]),
      message: boundedText(500).optional(),
      attempt: z.number().int().positive().optional(),
      maxAttempts: z.number().int().positive().optional(),
      nextAt: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z.object({ t: z.literal("text"), delta: boundedText(1_048_576) }).strict(),
  z.object({ t: z.literal("thinking"), delta: boundedText(1_048_576) }).strict(),
  z
    .object({
      t: z.literal("tool"),
      id: boundedText(512),
      name: boundedText(512),
      input: recordSchema,
    })
    .strict(),
  z
    .object({ t: z.literal("tool-delta"), id: boundedText(512), delta: boundedText(1_048_576) })
    .strict(),
  z
    .object({
      t: z.literal("tool-result"),
      id: boundedText(512),
      content: boundedText(4_194_304),
      isError: z.boolean(),
    })
    .strict(),
  z
    .object({
      t: z.literal("file-diff"),
      id: boundedText(512),
      file: boundedText(16_384),
      before: boundedText(4_194_304),
      after: boundedText(4_194_304),
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      t: z.literal("permission"),
      id: boundedText(512),
      toolUseId: boundedText(512),
      name: boundedText(512),
      title: boundedText(2_000).nullable(),
      input: recordSchema,
      approvalScopes: z.array(z.enum(["session", "always"])).max(2).optional(),
    })
    .strict(),
  z
    .object({
      t: z.literal("steer-result"),
      id: boundedText(512),
      ok: z.boolean(),
      message: boundedText(2_000).optional(),
    })
    .strict(),
  z.object({ t: z.literal("turn-end"), isError: z.boolean() }).strict(),
  z
    .object({
      t: z.literal("turn-changes"),
      turnId: boundedText(512),
      promptTurnId: boundedText(512).optional(),
      files: z.array(agentTurnChangedFileSchema).max(MAX_TURN_CHANGED_FILES),
      incomplete: z.literal(true).optional(),
    })
    .strict(),
  z.object({ t: z.literal("notice"), message: boundedText(2_000) }).strict(),
  z
    .object({
      t: z.literal("error"),
      message: boundedText(2_000),
      failure: agentTurnFailureSchema.optional(),
    })
    .strict(),
  z.object({ t: z.literal("exit"), message: boundedText(2_000).optional(), failure: agentTurnFailureSchema.optional() }).strict(),
  z
    .object({
      t: z.literal("exit"),
      reason: z.literal("scope-removed"),
      folder: boundedText(16_384),
    })
    .strict(),
]);

const agentSessionConnectFields = {
  telemetryConnectionId: z.string().uuid().optional(),
  access: agentAccessModeSchema.default("auto"),
  agent: agentIdSchema,
  effort: boundedText(64).optional(),
  model: boundedText(200).optional(),
  resume: boundedText(512).optional(),
};

export const agentSessionConnectSchema = z.object({
  ...agentSessionConnectFields,
  folder: boundedText(16_384).min(1),
}).strict();

export const agentReattachSchema = z.object({
  ticket: z.string().uuid(),
  after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  retire: z.literal(true).optional(),
}).strict();

export const agentContinuityFrameSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('connection-ticket'), ticket: z.string().uuid() }).strict(),
  z.object({ t: z.literal('reattached'), through: z.number().int().nonnegative(), receivedTurnId: z.string().uuid().optional() }).strict(),
  z.object({ t: z.literal('reconnect-expired') }).strict(),
  z.object({ t: z.literal('stream'), sequence: z.number().int().positive(), event: z.union([
    z.object({ t: z.literal('command-received'), receipt: z.string().uuid() }).strict(),
    agentServerEventSchema,
  ]) }).strict(),
]);

export type AgentReattach = z.infer<typeof agentReattachSchema>;
export type AgentId = z.infer<typeof agentIdSchema>;
export type AgentAccessMode = z.infer<typeof agentAccessModeSchema>;
export type AgentTurnFailureKind = z.infer<typeof agentTurnFailureKindSchema>;
export type AgentTurnFailure = z.infer<typeof agentTurnFailureSchema>;
export type AgentModel = z.infer<typeof agentModelSchema>;
export type AgentSkill = z.infer<typeof agentSkillSchema>;
export type AgentClientEvent = z.infer<typeof agentClientEventSchema>;
export type AgentServerEvent = z.infer<typeof agentServerEventSchema>;
export type AgentTurnChangedFile = z.infer<typeof agentTurnChangedFileSchema>;
