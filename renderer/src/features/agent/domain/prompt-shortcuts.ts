/** Mirrors `shared/protocols/http/prompt-shortcuts.ts` (parity enforced by
 *  `prompt-shortcuts-api.test.ts` so domain stays decoupled from wire schemas). */
export const SHORTCUT_LIMITS = {
  shortcuts: 30,
  label: 80,
  prompt: 32_000,
} as const;

export interface ShortcutDraft {
  id?: string | undefined;
  label: string;
  prompt?: string | undefined;
}

export interface Shortcut {
  id: string;
  label: string;
  prompt: string;
  usesLabel: boolean;
  problem: string | null;
}

export interface ProjectShortcuts {
  shortcuts: Shortcut[];
  problem: string | null;
  version: string | null;
}

/** Valid project shortcuts shown beneath the empty-chat composer. */
export function emptyChatShortcutItems(data: ProjectShortcuts | undefined): readonly Shortcut[] {
  if (!data) return [];
  return data.shortcuts.filter((item) => !item.problem);
}
