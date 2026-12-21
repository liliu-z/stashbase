import { z } from 'zod';

export const SHORTCUTS_FILE_NAME = '.shortcuts.json';

const PROJECT_INSTRUCTION_FILE_NAMES = new Set(['agents.md', 'claude.md', 'context.md']);

export function isProjectInstructionFileName(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/gu, '/');
  if (normalized.includes('/')) return false;
  return PROJECT_INSTRUCTION_FILE_NAMES.has(normalized.toLowerCase());
}

export const SHORTCUT_LIMITS = {
  shortcuts: 30,
  label: 80,
  prompt: 32_000,
} as const;

const folderPath = z.string().min(1).max(4096);

export const shortcutIdSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/u);

const label = z.string().trim().min(1).max(SHORTCUT_LIMITS.label);

const prompt = z
  .string()
  .max(SHORTCUT_LIMITS.prompt)
  .refine((value) => !!value.trim());

export const shortcutDraftSchema = z
  .object({
    id: shortcutIdSchema.optional(),
    label,
    prompt: prompt.optional(),
  })
  .strict();

const shortcutSchema = z
  .object({
    id: z.string().min(1),
    label: z.string(),
    prompt: z.string(),
    usesLabel: z.boolean(),
    problem: z.string().nullable(),
  })
  .strip();

const shortcutSuggestionSchema = z
  .object({
    id: z.string().min(1),
    label: z.string(),
    prompt: z.string(),
  })
  .strip();

export const projectShortcutsSchema = z
  .object({
    folderPath,
    problem: z.string().nullable(),
    shortcuts: z.array(shortcutSchema),
    suggestions: z.array(shortcutSuggestionSchema).optional(),
    version: z.string().nullable(),
  })
  .strip();

export const shortcutSaveRequestSchema = z
  .object({
    baseVersion: z.string().min(1).max(200).nullable(),
    folderPath,
    shortcut: shortcutDraftSchema,
  })
  .strict();

export const shortcutDeleteRequestSchema = z
  .object({
    baseVersion: z.string().min(1).max(200).nullable(),
    folderPath,
    shortcutId: shortcutIdSchema,
  })
  .strict();

export const shortcutSuggestionDismissRequestSchema = z
  .object({
    folderPath,
    suggestionId: shortcutIdSchema,
  })
  .strict();

export type ShortcutDraftWire = z.infer<typeof shortcutDraftSchema>;

export type ShortcutWire = z.infer<typeof shortcutSchema>;

export type ShortcutSuggestionWire = z.infer<typeof shortcutSuggestionSchema>;

export type ProjectShortcutsWire = z.infer<typeof projectShortcutsSchema>;
