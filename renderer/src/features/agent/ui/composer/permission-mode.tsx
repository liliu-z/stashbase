/** Shared permission mode choices for the composer. */
import { ShieldCheck, Zap } from 'lucide-react';

import { DropdownContent, DropdownMenu } from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import { AGENT_ACCESS_MODES, type AgentAccessMode } from '@/features/agent/domain/access';
import { cn } from '@/lib/utils';

import { ComposerMenuTrigger } from './menu-trigger';
import { NARROW_LABEL, NARROW_TRIGGER } from './narrow';

const MODE_LABELS = { auto: 'Auto', turbo: 'Turbo' } as const;

const MODE_DESCRIPTIONS = {
  auto: 'Asks before risky actions. Remembered for this project.',
  turbo: 'Runs without asking. Remembered for this project.',
} satisfies Record<AgentAccessMode, string>;

const MODE_ICONS = {
  auto: ShieldCheck,
  turbo: Zap,
} satisfies Record<AgentAccessMode, typeof ShieldCheck>;

export function AgentPermissionMode({
  busy,
  disabled,
  mode,
  modes,
  onChange,
}: {
  /** While a turn is running, only escalating to Turbo is permitted. */
  busy?: boolean;
  disabled?: boolean;
  mode: AgentAccessMode;
  /** The modes supported by this runtime. */
  modes: readonly AgentAccessMode[];
  onChange(mode: AgentAccessMode): void;
}) {
  const offered = AGENT_ACCESS_MODES.filter((entry) => modes.includes(entry));
  return (
    <DropdownMenu>
      <ComposerMenuTrigger
        className={cn(NARROW_TRIGGER, mode === 'turbo' && 'text-decision')}
        description={MODE_DESCRIPTIONS[mode]}
        disabled={disabled ?? false}
        icon={MODE_ICONS[mode]}
        label={`Permission mode: ${MODE_LABELS[mode]}`}
      >
        <span className={NARROW_LABEL}>{MODE_LABELS[mode]}</span>
      </ComposerMenuTrigger>
      <DropdownContent align="end" className="w-64" selectionAppearance="none" side="top">
        {offered.map((entry) => (
          <MenuItem
            checked={entry === mode}
            description={MODE_DESCRIPTIONS[entry]}
            disabled={Boolean(busy && entry !== 'turbo')}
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
