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
