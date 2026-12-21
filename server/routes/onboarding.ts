/**
 * Local onboarding completion/skip preference routes.
 *
 * Mounted outside `requireFolder` so first-run onboarding works before any
 * project folder is open.
 */
import express from 'express';
import {
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
} from '../../shared/protocols/http/onboarding.ts';
import { getOnboardingPreferences, setOnboardingPreferences } from '../app-config.ts';
import { sendError } from '../http.ts';

export function mount(app: express.Express): void {
  app.get('/api/onboarding', (_req, res) => {
    res.json(onboardingPreferencesSchema.parse(getOnboardingPreferences()));
  });

  app.put('/api/onboarding', (req, res) => {
    const parsed = onboardingPreferencesRequestSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'Invalid onboarding preferences payload.' });
      return;
    }
    try {
      const resolved = onboardingPreferencesSchema.parse(setOnboardingPreferences(parsed.data));
      res.json(resolved);
    } catch (err: unknown) {
      sendError(res, err);
    }
  });
}
