/** Shared mode labels with descriptions of the selected runtime's policy. */
import { Bolt, Zap } from 'lucide-react';

import { DropdownContent, DropdownMenu } from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import { AGENT_ACCESS_MODES, type AgentAccessMode } from '@/features/agent/domain/access';
import type { AgentId } from '@/features/agent/domain/session';
import { cn } from '@/lib/utils';

import { ComposerMenuTrigger } from './menu-trigger';
import { NARROW_LABEL, NARROW_TRIGGER } from './narrow';

const MODE_LABELS = { auto: 'Auto', turbo: 'Turbo' } as const;

const MODE_DESCRIPTIONS = {
  stashbase: {
    auto: 'Allows project reads, searches, writes, safe read commands, and routine web fetches. Other actions ask and can be remembered for this chat',
    turbo:
      'Runs without asking for approval. Protected directories (.git, .stashbase) stay blocked',
  },
  claude: {
    auto: 'Allows project reads, searches, and writes alongside Claude Auto rules. Other actions ask and can be remembered for this chat',
    turbo:
      'Runs without asking for approval. Protected directories and clarifying questions still apply',
  },
  codex: {
    auto: 'Runs in the workspace sandbox with Codex Auto review and allows project writes. Other actions ask and can be remembered for this chat',
    turbo:
      'Runs without asking for approval or sandbox prompts. Protected directories stay blocked',
  },
  antigravity: {
    auto: 'Allows project reads, searches, writes, safe read commands, and routine web reads. Other actions ask and can be remembered for this chat',
    turbo:
      'Runs without asking for approval. Protected directories (.git, .stashbase) stay blocked',
  },
} satisfies Record<AgentId, Record<AgentAccessMode, string>>;

const MODE_ICONS = {
  auto: Bolt,
  turbo: Zap,
} satisfies Record<AgentAccessMode, typeof Bolt>;

export function AgentPermissionMode({
  agent,
  disabled,
  mode,
  modes,
  onChange,
}: {
  agent: AgentId;
  disabled?: boolean;
  mode: AgentAccessMode;
  /** The modes supported by this runtime. */
  modes: readonly AgentAccessMode[];
  onChange(mode: AgentAccessMode): void;
}) {
  const descriptions = MODE_DESCRIPTIONS[agent];
  const offered = AGENT_ACCESS_MODES.filter((entry) => modes.includes(entry));
  return (
    <DropdownMenu>
      <ComposerMenuTrigger
        className={cn(NARROW_TRIGGER, mode === 'turbo' && 'text-decision')}
        description={descriptions[mode]}
        disabled={disabled ?? false}
        icon={MODE_ICONS[mode]}
        label={`Permission mode: ${MODE_LABELS[mode]}`}
      >
        <span className={NARROW_LABEL}>{MODE_LABELS[mode]}</span>
      </ComposerMenuTrigger>
      <DropdownContent align="end" className="w-80" selectionAppearance="none" side="top">
        {offered.map((entry) => (
          <MenuItem
            checked={entry === mode}
            description={descriptions[entry]}
            icon={MODE_ICONS[entry]}
            key={entry}
            label={MODE_LABELS[entry]}
            onSelect={() => onChange(entry)}
          />
        ))}
      </DropdownContent>
    </DropdownMenu>
  );
}
