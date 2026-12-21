import type express from 'express';

import {
  projectShortcutsSchema,
  shortcutSaveRequestSchema,
  shortcutDeleteRequestSchema,
  shortcutSuggestionDismissRequestSchema,
} from '../../shared/protocols/http/prompt-shortcuts.ts';
import { sendError } from '../http.ts';
import {
  readProjectShortcuts,
  changeShortcut,
  dismissShortcutSuggestion,
} from '../prompt-shortcuts.ts';
import { projectRoot } from './project-root.ts';

export function mount(app: express.Express) {
  const route = '/api/prompt-shortcuts';
  app.get(route, async (req, res) => {
    try {
      const root = await projectRoot(req.query.folder);
      res.json(projectShortcutsSchema.parse(await readProjectShortcuts(root)));
    } catch (error) {
      sendError(res, error);
    }
  });
  app.post(`${route}/dismiss-suggestion`, async (req, res) => {
    try {
      const parsed = shortcutSuggestionDismissRequestSchema.safeParse(req.body);
      if (!parsed.success) {
        return res.status(400).json({ error: 'Invalid suggestion.', code: 'INVALID_SHORTCUT' });
      }
      const root = await projectRoot(parsed.data.folderPath);
      dismissShortcutSuggestion(root, parsed.data.suggestionId);
      res.json(projectShortcutsSchema.parse(await readProjectShortcuts(root)));
    } catch (error) {
      sendError(res, error);
    }
  });
  for (const method of ['put', 'delete'] as const) {
    app[method](route, async (req: express.Request, res: express.Response) => {
      try {
        const parsed = (
          method === 'put' ? shortcutSaveRequestSchema : shortcutDeleteRequestSchema
        ).safeParse(req.body);
        if (!parsed.success)
          return res.status(400).json({ error: 'Invalid shortcut.', code: 'INVALID_SHORTCUT' });
        const data = parsed.data;
        const root = await projectRoot(data.folderPath);
        await changeShortcut(
          root,
          data.baseVersion,
          'shortcut' in data ? data.shortcut : data.shortcutId,
        );
        res.json(projectShortcutsSchema.parse(await readProjectShortcuts(root)));
      } catch (error) {
        sendError(res, error);
      }
    });
  }
}
