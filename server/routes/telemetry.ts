import type express from 'express';
import { rendererTelemetryRequestSchema, telemetryPreferencesRequestSchema } from '../../shared/protocols/http/telemetry.ts';
import { telemetry } from '../telemetry.ts';
import { installationAttribution } from '../installation-attribution.ts';
import { sendError } from '../http.ts';

export function mount(app: express.Express, service = telemetry): void {
  app.get('/api/telemetry', (_req, res) => {
    try { res.json(service.preferences()); } catch (error) { sendError(res, error); }
  });
  app.get('/api/telemetry/delivery', (_req, res) => {
    res.json({ delivery: service.delivery() });
  });
  app.put('/api/telemetry', (req, res) => {
    const parsed = telemetryPreferencesRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid telemetry preferences' });
    try {
      if (!parsed.data.enabled && service === telemetry) installationAttribution.cancel();
      const preferences = service.update(parsed.data);
      if (parsed.data.enabled && service === telemetry) installationAttribution.resume();
      res.json(preferences);
    } catch (error) { sendError(res, error); }
  });
  app.post('/api/telemetry/events', (req, res) => {
    const parsed = rendererTelemetryRequestSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: 'invalid telemetry event' });
    const status = service.captureRenderer(parsed.data);
    res.status(status === 'retry' ? 503 : 200).json({ status,
      ...(!service.rendererDeliveryCurrent(parsed.data) ? { reset_delivery: true } : {}),
    });
  });
}
