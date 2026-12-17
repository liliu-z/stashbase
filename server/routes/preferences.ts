/**
 * Lightweight app-level preference and local-component routes:
 * - `/api/appearance`
 * - `/api/workspace-preferences`
 * - `/api/updates/preferences`
 * - `/api/local-components/extractor`
 */
import type express from 'express';
import { appearancePreferencesRequestSchema } from '../../shared/protocols/http/appearance.ts';
import { localComponentRetryRequestSchema, localComponentStatusSchema } from '../../shared/protocols/http/local-components.ts';
import {
  workspacePreferencesRequestSchema,
  workspacePreferencesSchema,
} from '../../shared/protocols/http/workspace-preferences.ts';
import {
  getAppearancePreferences,
  getUpdatePreferences,
  getWorkspacePreferences,
  setAppearancePreferences,
  setUpdatePreferences,
  setWorkspacePreferences,
} from '../app-config.ts';
import { sendError } from '../http.ts';
import { extractorComponent } from '../python-host.ts';
import { noteTreeChanged } from '../watcher.ts';

export function mount(app: express.Express, component = extractorComponent): void {
  app.get('/api/appearance', (_req, res) => {
    res.json(getAppearancePreferences());
  });

  app.put('/api/appearance', (req, res) => {
    const request = appearancePreferencesRequestSchema.safeParse(req.body);
    if (!request.success) {
      return res.status(400).json({ error: 'invalid appearance preferences' });
    }
    try {
      res.json(setAppearancePreferences(request.data));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.get('/api/workspace-preferences', (_req, res) => {
    res.json(workspacePreferencesSchema.parse(getWorkspacePreferences()));
  });

  app.put('/api/workspace-preferences', (req, res) => {
    const request = workspacePreferencesRequestSchema.safeParse(req.body ?? {});
    if (!request.success) {
      res.status(400).json({ error: 'showHiddenFiles must be a boolean' });
      return;
    }
    try {
      const resolved = workspacePreferencesSchema.parse(setWorkspacePreferences(request.data));
      noteTreeChanged();
      res.json(resolved);
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.get('/api/updates/preferences', (_req, res) => {
    res.json(getUpdatePreferences());
  });

  app.put('/api/updates/preferences', (req, res) => {
    const body = req.body ?? {};
    if (body.autoCheck !== undefined && typeof body.autoCheck !== 'boolean') {
      return res.status(400).json({ error: 'autoCheck must be boolean' });
    }
    try {
      res.json(setUpdatePreferences({
        ...(body.autoCheck !== undefined ? { autoCheck: body.autoCheck } : {}),
      }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.get('/api/local-components/extractor', async (_req, res) => {
    try { res.json(localComponentStatusSchema.parse(await component.status())); }
    catch (error) { sendError(res, error); }
  });

  app.post('/api/local-components/extractor/retry', async (req, res) => {
    if (!localComponentRetryRequestSchema.safeParse(req.body ?? {}).success) {
      res.status(400).json({ error: 'No component options are accepted.' });
      return;
    }
    try { res.status(202).json(localComponentStatusSchema.parse(await component.retry())); }
    catch (error) { sendError(res, error); }
  });
}
