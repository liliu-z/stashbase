/** One project-scoped history and turn-change surface for built-in Agents. */
import express from 'express';
import {
  agentSessionEmptyResponseSchema,
  agentSessionInfoSchema,
  agentSessionListResponseSchema,
  agentSessionRenameRequestSchema,
  agentSessionReplaySchema,
  boundSessionTitle,
} from '../../shared/protocols/http/agent-sessions.ts';
import {
  turnChangeRequestSchema,
  turnChangeResponseSchema,
} from '../../shared/protocols/http/turn-changes.ts';
import { resolveAgentSessionScope } from '../agent-contract.ts';
import { agentAdapter } from '../agent-registry.ts';
import { filesystemPath } from '../filesystem-path.ts';
import { registeredFolderRoots } from '../folder.ts';
import { sendError, HttpError } from '../http.ts';
import { errorCode } from '../log.ts';
import { requireProjectStatusFolder, routeError } from '../project-file-access.ts';
import { turnChangeBefore } from '../turn-changes.ts';

function historyFor(id: string) {
  const adapter = agentAdapter(id);
  if (!adapter) {
    throw new HttpError('agent runtime not found', 404);
  }
  return adapter.history;
}

/** Validate membership before invoking native history. */
function historyFolderOf(req: express.Request): string {
  const resolved = resolveAgentSessionScope(req.query.scope, req.query.folder, registeredFolderRoots());
  if (!resolved.ok) {
    throw new HttpError(resolved.message, 400);
  }
  return resolved.scope.path;
}

function boundSessionRow(row: unknown): unknown {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
  const record = row as Record<string, unknown>;
  const title = typeof record.title === 'string' ? boundSessionTitle(record.title) : record.title;
  const gitBranch = typeof record.gitBranch === 'string' ? boundSessionTitle(record.gitBranch) : record.gitBranch;
  if (title === record.title && gitBranch === record.gitBranch) return row;
  return {
    ...record,
    title,
    ...(gitBranch !== undefined ? { gitBranch } : {}),
  };
}

function sendSessionError(res: express.Response, err: unknown): void {
  if (errorCode(err) === 'AGENT_NOT_INSTALLED' && res.locals) {
    res.locals.diagnosticReported = true;
  }
  sendError(res, err);
}

export function mount(app: express.Express): void {
  app.get('/api/agents/:agent/sessions', async (req, res) => {
    try {
      const rows = await historyFor(req.params.agent).list(historyFolderOf(req));
      const normalized = Array.isArray(rows) ? rows.map(boundSessionRow) : rows;
      res.json(agentSessionListResponseSchema.parse(normalized));
    } catch (err) {
      sendSessionError(res, err);
    }
  });
  app.get('/api/agents/:agent/sessions/:id/messages', async (req, res) => {
    try {
      res.json(await historyFor(req.params.agent).messages(req.params.id, historyFolderOf(req)));
    } catch (err) {
      sendSessionError(res, err);
    }
  });
  app.get('/api/agents/:agent/sessions/:id/replay', async (req, res) => {
    try {
      const history = historyFor(req.params.agent);
      if (!history.replay) return res.status(404).json({ error: 'replay metadata unavailable' });
      const replay = await history.replay(req.params.id, historyFolderOf(req));
      res.json(agentSessionReplaySchema.parse(replay));
    } catch (err) {
      sendSessionError(res, err);
    }
  });
  app.patch('/api/agents/:agent/sessions/:id', async (req, res) => {
    const request = agentSessionRenameRequestSchema.safeParse(req.body);
    if (!request.success) return res.status(400).json({ error: 'title required' });
    try {
      const { title } = request.data;
      const row = await historyFor(req.params.agent).rename(
        req.params.id,
        title,
        historyFolderOf(req),
      );
      res.json(agentSessionInfoSchema.parse(boundSessionRow(row)));
    } catch (err) {
      sendSessionError(res, err);
    }
  });
  app.delete('/api/agents/:agent/sessions/:id', async (req, res) => {
    try {
      await historyFor(req.params.agent).remove(req.params.id, historyFolderOf(req));
      res.json(agentSessionEmptyResponseSchema.parse({}));
    } catch (err) {
      sendSessionError(res, err);
    }
  });
  app.get('/api/turn-changes', async (req, res) => {
    const request = turnChangeRequestSchema.safeParse(req.query ?? {});
    if (!request.success) {
      res.status(400).json({ error: 'folder, turn and path are required' });
      return;
    }
    try {
      const folder = await requireProjectStatusFolder(request.data.folder);
      const { turn, path } = request.data;
      if (!filesystemPath.isAbsolute(path) || !filesystemPath.contains(folder, path)) {
        throw routeError('The file is not in this project.', 403, 'PROJECT_SCOPE_MISMATCH');
      }
      const recorded = turnChangeBefore(folder, turn, path);
      if (!recorded) {
        throw routeError('This turn is no longer available to review.', 404, 'TURN_CHANGE_EXPIRED');
      }
      res.json(turnChangeResponseSchema.parse({ folder, turnId: turn, path, ...recorded }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });
}
