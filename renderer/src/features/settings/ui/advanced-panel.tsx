import { ArrowLeft } from 'lucide-react';
import { useState, type ReactNode } from 'react';

import { Button } from '@/components/ui/button';
import type { McpAccessPort } from '@/features/settings/application/ports';

import { McpAccessPanel } from './mcp/mcp-access-panel';
import { Disclosure, SettingsGroup, SettingsList, SettingsPane, SettingsRow } from './rows';

export function AdvancedPanel({
  mcpAccessApi,
  initialPage = null,
  revisionPreview,
}: {
  mcpAccessApi?: McpAccessPort | undefined;
  initialPage?: 'mcp' | null;
  revisionPreview?: ReactNode;
}) {
  const [page, setPage] = useState(initialPage);
  const content =
    page === 'mcp' && mcpAccessApi ? <McpAccessPanel mcpAccessApi={mcpAccessApi} /> : null;
  if (content)
    return (
      <div className="flex flex-col gap-3">
        {/* The way back is navigation, not an action: an arrow, and its box on
            the pane's own left edge so the label below it starts where the
            title does. Padding rather than a negative margin, so the hover
            pill stops at that edge too. */}
        <Button
          className="self-start px-1.5"
          leadingIcon={ArrowLeft}
          onClick={() => setPage(null)}
          size="compact"
          variant="ghost"
        >
          Back to Advanced
        </Button>
        {content}
      </div>
    );
  return (
    <SettingsPane title="Advanced">
      <SettingsList>
        {/* The row title names the page, so the button says only the verb;
            its accessible name says what it configures. */}
        <SettingsRow
          title="External apps (MCP)"
          detail="Connect other AI apps to your projects."
          trail={
            <Button
              aria-label="Configure external apps"
              disabled={!mcpAccessApi}
              variant="tertiary"
              size="compact"
              onClick={() => setPage('mcp')}
            >
              Configure
            </Button>
          }
        />
      </SettingsList>
      {revisionPreview && (
        <SettingsGroup title="Developer">
          <Disclosure summary="Document revision review">{revisionPreview}</Disclosure>
        </SettingsGroup>
      )}
    </SettingsPane>
  );
}
