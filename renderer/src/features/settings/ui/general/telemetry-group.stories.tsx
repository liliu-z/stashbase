import type { Meta, StoryObj } from '@storybook/react-vite';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useState } from 'react';

import type { TelemetryPort } from '@/features/settings/application/ports';

import { GeneralPanel } from './general-panel';

function Harness({ enabled = true }: { enabled?: boolean }) {
  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  const [port] = useState<TelemetryPort>(() => {
    let saved = { enabled, available: true };
    return {
      load: async () => saved,
      update: async (change) => {
        saved = { ...saved, ...change };
        return saved;
      },
    };
  });
  return (
    <QueryClientProvider client={client}>
      <GeneralPanel telemetryApi={port} onOpenExternal={() => undefined} softwareUpdate={null} />
    </QueryClientProvider>
  );
}
const meta = {
  title: 'Settings/UsageStatistics',
  parameters: { fluidCanvas: { width: '40rem', minHeight: '20rem' } },
} satisfies Meta;
export default meta;
type Story = StoryObj;
export const Enabled: Story = { render: () => <Harness /> };
export const Disabled: Story = { render: () => <Harness enabled={false} /> };
