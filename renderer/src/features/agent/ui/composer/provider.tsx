/** Selecting an Agent records project preference; uninstalled external agents
 *  live behind "Connect an agent…" so installed agents always stay visible in
 *  the menu (even if sign-in expires) while uninstalled ones explain their
 *  requirements before installation. */
import { Plus } from 'lucide-react';

import { DropdownContent, DropdownMenu, DropdownSeparator } from '@/components/ui/dropdown';
import { MenuItem } from '@/components/ui/menu-item';
import {
  agentIsInstalled,
  DEFAULT_AGENT_ID,
  type Agent,
} from '@/features/agent/domain/agent-catalog';
import { AGENT_ICONS } from '@/shared/brand/agent-icons';
import {
  agentConnectName,
  EXTERNAL_AGENT_ORDER,
  isExternalAgentId,
} from '@/shared/domain/agent-plan';

import { ComposerMenuTrigger } from './menu-trigger';
import { NARROW_LABEL, NARROW_TRIGGER } from './narrow';

export function AgentProviderControl({
  activeAgent,
  startsNewChat = false,
  agents,
  creditLabel,
  disabled,
  onAgentChange,
  onConnectAgent,
}: {
  activeAgent: Agent;
  startsNewChat?: boolean;
  /** The whole catalog, ready or not. */
  agents: Agent[];
  creditLabel?: string | undefined;
  /** Whether a turn is streaming; the provider is fixed for its run. */
  disabled: boolean;
  onAgentChange(agent: Agent['id']): void;
  /** Opens the external-agent connect dialog. When omitted, all catalog
   *  entries stay directly selectable in the menu. */
  onConnectAgent?: (() => void) | undefined;
}) {
  const visibleAgents = onConnectAgent
    ? agents.filter(
        (agent) =>
          agent.id === DEFAULT_AGENT_ID || agent.id === activeAgent.id || agentIsInstalled(agent),
      )
    : agents;
  const unconnectedAgents = onConnectAgent
    ? EXTERNAL_AGENT_ORDER.map((id) => agents.find((agent) => agent.id === id)).filter(
        (agent): agent is Agent =>
          Boolean(
            agent &&
            !agentIsInstalled(agent) &&
            agent.id !== activeAgent.id &&
            isExternalAgentId(agent.id),
          ),
      )
    : [];
  const connectDescription = unconnectedAgents
    .map((agent) => (isExternalAgentId(agent.id) ? agentConnectName(agent.id) : agent.label))
    .join(', ');

  return (
    <DropdownMenu disabled={disabled}>
      <ComposerMenuTrigger
        className={NARROW_TRIGGER}
        disabled={disabled}
        icon={AGENT_ICONS[activeAgent.id]}
        label={`Provider: ${activeAgent.label}`}
      >
        <span className={NARROW_LABEL}>{activeAgent.label}</span>
      </ComposerMenuTrigger>
      <DropdownContent
        align="end"
        className={
          unconnectedAgents.length > 0 || (creditLabel && activeAgent.id !== DEFAULT_AGENT_ID)
            ? 'w-60'
            : 'w-52'
        }
        selectionAppearance="none"
        side="top"
      >
        {visibleAgents.map((agent) => {
          const checked = agent.id === activeAgent.id;
          const description = [
            startsNewChat && 'Start a new chat',
            agent.id === DEFAULT_AGENT_ID && creditLabel,
          ]
            .filter(Boolean)
            .join(' · ');
          return (
            <MenuItem
              checked={checked}
              {...(!checked && description ? { description } : {})}
              icon={AGENT_ICONS[agent.id]}
              key={agent.id}
              label={agent.label}
              onSelect={() => onAgentChange(agent.id)}
            />
          );
        })}
        {onConnectAgent && unconnectedAgents.length > 0 && (
          <>
            <DropdownSeparator />
            <MenuItem
              description={connectDescription}
              icon={Plus}
              label="Connect an agent…"
              onSelect={onConnectAgent}
            />
          </>
        )}
      </DropdownContent>
    </DropdownMenu>
  );
}
