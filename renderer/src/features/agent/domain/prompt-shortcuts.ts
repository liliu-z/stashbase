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

export interface ShortcutSuggestion {
  id: string;
  label: string;
  prompt: string;
}

export interface ProjectShortcuts {
  shortcuts: Shortcut[];
  suggestions?: ShortcutSuggestion[] | undefined;
  problem: string | null;
  version: string | null;
}

/** Pills shown beneath the empty-chat greeting: project shortcuts from
 *  `.shortcuts.json` take precedence; built-in suggestions fill in only when
 *  no valid project shortcuts are present. */
export function emptyChatShortcutItems(
  data: ProjectShortcuts | undefined,
): readonly ShortcutSuggestion[] {
  if (!data) return [];
  const valid = data.shortcuts.filter((item) => !item.problem);
  if (valid.length > 0) return valid;
  return data.problem ? [] : (data.suggestions ?? []);
}
