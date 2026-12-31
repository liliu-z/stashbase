import assert from 'node:assert/strict';
import test from 'node:test';
import { runShutdownCleanup } from '../shutdown-cleanup.ts';

test('Publish, Sync and MCP close failures cannot skip subsequent cleanup', async () => {
  const events: string[] = [];
  await runShutdownCleanup({
    closePublish: () => { events.push('publish'); throw new Error('close failed'); },
    closeLocalSync: async () => { events.push('sync'); throw new Error('close failed'); },
    closeMcp: async () => { events.push('mcp'); throw new Error('close failed'); },
    cancelAgentInstalls: async () => { events.push('agent-installs'); return []; },
    closeBundledAgent: async () => { events.push('bundled-agent'); },
    cancelConversions: async () => { events.push('conversions'); return []; },
    closeStateDb: () => { events.push('state-db'); },
    onError: (step) => { events.push(`error:${step}`); },
  });
  assert.deepEqual(events, [
    'publish', 'error:publish', 'sync', 'error:local-sync', 'mcp', 'error:mcp-http',
    'agent-installs', 'bundled-agent', 'conversions', 'state-db',
  ]);
});
