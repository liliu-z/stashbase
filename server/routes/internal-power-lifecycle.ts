import express from 'express';
import { processPrivateTokenMatches } from '../process-private-token.ts';
import type { PowerLifecycleStage } from '../power-lifecycle.ts';

interface InternalPowerLifecycleOptions {
  token: string;
  record: (stage: PowerLifecycleStage) => void;
}

/** Process-private power lifecycle relay from Electron main.
 * Shares the Electron owner's process-private token so ordinary localhost
 * clients cannot suppress error reporting by forging suspend events. */
export function mountInternalPowerLifecycleRoute(
  app: express.Express,
  { token, record }: InternalPowerLifecycleOptions,
): void {
  app.post('/api/internal/power-lifecycle', (req, res) => {
    if (!processPrivateTokenMatches(req.header('x-stashbase-shutdown-token'), token)) {
      return res.status(403).json({ error: 'forbidden' });
    }
    const stage = req.body && typeof req.body === 'object' ? (req.body as { stage?: unknown }).stage : undefined;
    if (stage !== 'suspend' && stage !== 'resume') {
      return res.status(400).json({ error: 'invalid stage' });
    }
    record(stage);
    return res.json({ ok: true });
  });
}
