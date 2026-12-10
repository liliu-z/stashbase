import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';

import type { McpAccessPort } from '@/features/settings/application/ports';

import { AdvancedPanel } from './advanced-panel';

function Queries({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

/** This page never reads MCP access; the MCP page does, in its own story. */
const pending = () => new Promise<never>(() => {});
const mcp: McpAccessPort = {
  rotateToken: pending,
  setDockerAccess: pending,
  setDockerPort: pending,
  status: pending,
};

const meta = {
  title: 'Settings/AdvancedPanel',
  parameters: { fluidCanvas: { width: '40rem', minHeight: '16rem' } },
  decorators: [
    (Story) => (
      <Queries>
        <Story />
      </Queries>
    ),
  ],
} satisfies Meta;

export default meta;
type Story = StoryObj;

/** The Advanced index: one row per page it opens. */
export const Index: Story = {
  render: () => <AdvancedPanel mcpAccessApi={mcp} />,
};
