/**
 * Onboarding preferences and multi-template workspace creation routes.
 *
 * Mounted outside `requireFolder` so first-time onboarding works before any
 * project folder is open, and Settings can revisit preferences anytime.
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  onboardingPreferencesRequestSchema,
  onboardingPreferencesSchema,
  onboardingWorkspaceCreateRequestSchema,
  type OnboardingWorkspaceSeedWire,
} from '../../shared/protocols/http/onboarding.ts';
import {
  getOnboardingPreferences,
  rememberCopyLocation,
  setOnboardingPreferences,
} from '../app-config.ts';
import { errorDiagnostic } from '../error-diagnostics.ts';
import { currentWindowId, getFolderHome } from '../folder.ts';
import { GitHubImportError } from '../github-import-error.ts';
import { sendError } from '../http.ts';
import { createProjectImportOperations } from '../project-import-operations.ts';
import { telemetry } from '../telemetry.ts';
import { createOnboardingWorkspace } from '../workspace-onboarding.ts';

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

  const creations = createProjectImportOperations<{
    status: number;
    body: unknown;
    diagnosticReported?: boolean;
  }>();

  async function createWorkspace(
    input: {
      workspaceName: string;
      location?: string | undefined;
      templates: Array<{ id: string; name: string; repo: string }>;
      seed?: OnboardingWorkspaceSeedWire | undefined;
    },
    signal: AbortSignal,
    operationId: string,
  ) {
    const record = telemetry.scoped();
    try {
      const result = await createOnboardingWorkspace({ ...input, signal });
      for (const template of result.copiedTemplates) {
        record({
          event: 'gallery_download_completed',
          template_id: template.id,
          operation_id: `${operationId}:${template.id}`,
        });
      }
      rememberCopyLocation(path.dirname(result.path));
      return { status: 200, body: result };
    } catch (err: unknown) {
      const status = err instanceof GitHubImportError ? err.status : 500;
      record({
        event: status >= 500 ? 'application_error' : 'application_warning',
        source: 'server',
        operation: 'http.onboarding_workspace',
        diagnostic: errorDiagnostic(err),
        context: {
          operation_id: operationId,
          ...(err instanceof GitHubImportError && err.stage ? { stage: err.stage } : {}),
        },
      });
      if (!(err instanceof GitHubImportError)) {
        return {
          status: 500,
          diagnosticReported: true,
          body: { code: 'LOCAL_IMPORT_FAILED', error: 'The local workspace creation failed.' },
        };
      }
      let destination;
      if (err.code === 'DESTINATION_EXISTS') {
        const target = path.join(input.location ?? getFolderHome(), input.workspaceName);
        const stat = await fs.promises.stat(target).catch(() => null);
        destination = stat ? { path: target, directory: stat.isDirectory() } : undefined;
      }
      return {
        status: err.status,
        diagnosticReported: true,
        body: {
          code: err.code,
          error: err.message,
          ...(destination ? { destination } : {}),
          ...(err.retainedPath ? { retainedPath: err.retainedPath } : {}),
        },
      };
    }
  }

  app.post('/api/onboarding/workspace', async (req, res) => {
    const parsed = onboardingWorkspaceCreateRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({
        code: 'INVALID_FOLDER_NAME',
        error: 'Invalid workspace creation request.',
      });
      return;
    }
    const { operationId, ...input } = parsed.data;
    const controller = new AbortController();
    const abort = () => {
      if (!res.writableEnded) controller.abort();
    };
    if (!operationId) res.once('close', abort);
    try {
      const result = await (operationId
        ? creations.start(currentWindowId(), operationId, JSON.stringify(input), (signal) =>
            createWorkspace(input, signal, operationId),
          )
        : createWorkspace(input, controller.signal, randomUUID()));
      if (!res.destroyed) {
        res.locals.diagnosticReported = result.diagnosticReported;
        res.status(result.status).json(result.body);
      }
    } catch {
      if (!res.destroyed) {
        res.status(409).json({ error: 'That receipt belongs to another workspace request.' });
      }
    } finally {
      res.removeListener('close', abort);
    }
  });

  app.get('/api/onboarding/workspace/:operationId', async (req, res) => {
    const receipt = creations.result(currentWindowId(), req.params.operationId);
    if (!receipt) {
      res.status(404).json({ code: 'OUTCOME_UNKNOWN', error: 'The workspace creation outcome is unknown.' });
      return;
    }
    const result = await receipt;
    res.locals.diagnosticReported = result.diagnosticReported;
    res.status(result.status).json(result.body);
  });

  app.delete('/api/onboarding/workspace/:operationId', (req, res) => {
    creations.cancel(currentWindowId(), req.params.operationId, {
      status: 499,
      body: { code: 'IMPORT_CANCELLED', error: 'Workspace creation was cancelled.' },
    });
    res.json({ ok: true });
  });
}
