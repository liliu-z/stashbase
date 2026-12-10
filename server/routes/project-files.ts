import { withAgentProjectScope } from '../project-request-scope.ts';
/**
 * Project routes. External agents talk in absolute source paths because
 * they may run in sandboxes that cannot read the user's local filesystem.
 * These routes are the host-side bridge for project search, index status,
 * orientation, project rules, and file CRUD.
 */
import express from 'express';
import fs from 'node:fs';
import { logger } from '../log.ts';
import { indexer } from '../state.ts';
import { sendError } from '../http.ts';
import { requireProjectStatusFolder } from '../project-file-access.ts';
import { agentContextFile, parseProjectFileLineBound } from '../project-file-reader.ts';
import { AGENT_SESSION_ID_HEADER } from '../agent-session-registry.ts';
import { createProjectOperations, type ProjectOperations } from '../project-operations/index.ts';
import { diagnoseFileWrite } from '../write-diagnostics.ts';
import { writeDiagnosticStep } from '../write-diagnostic-context.ts';
import {
  isRetiredSearchMode,
  parseSearchMode,
  parseSearchTypes,
  SEARCH_MODE_VALIDATION_ERROR,
  SEARCH_TYPES_VALIDATION_ERROR,
  SEMANTIC_SEARCH_RETIRED_CODE,
  SEMANTIC_SEARCH_RETIRED_ERROR,
} from '../../shared/search-types.ts';

const log = logger('routes/project-files');


export function mount(app: express.Express, operations: ProjectOperations = createProjectOperations()): void {
  app.use('/api/project', async (req, res, next) => {
    try {
      const sessionId = req.header(AGENT_SESSION_ID_HEADER);
      const cancellation = sessionId ? new AbortController() : undefined;
      if (cancellation) res.once('close', () => cancellation.abort());
      withAgentProjectScope(sessionId, next,
        req.header('x-stashbase-project-client') === 'mcp' ? 'mcp' : 'http', cancellation?.signal);
    } catch (error) {
      const write = req.method === 'PUT' && req.path === '/file';
      const edit = req.method === 'POST' && req.path === '/file/edit';
      if (write || edit) {
        try {
          await diagnoseFileWrite({ operation: edit ? 'edit' : 'write', path: req.body?.path, origin: 'http' }, async () =>
            writeDiagnosticStep('session_scope', 'session_scope.resolve_session', () => { throw error; }, { session_available: false }));
        } catch { /* Preserve the exact scope rejection below. */ }
      }
      sendError(res, error);
    }
  });

  // Top-level creation in `folderHome` stays open; nesting inside a member
  // project enforces active session scope via `assertProjectPath`.
  app.post('/api/project/create-project', async (req, res) => {
    try {
      res.json(await operations.createProject({
        name: req.body?.name,
        location: req.body?.location,
      }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/project/interactive-note', async (req, res) => {
    try {
      res.json(await operations.createInteractiveNote({ path: req.body?.path, name: req.body?.name }));
    } catch (error) {
      sendError(res, error);
    }
  });

  // Unified source search over one explicit or attributed Folder (optional
  // `path_prefix` and source `types` filters). Powers MCP's
  // `search_project`; keyword is the only mode, so `mode` may be omitted.
  // Hidden derived text is searched but always
  // remapped to its visible source identity.
  app.post('/api/project/search', async (req, res) => {
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    try {
      const query = typeof req.body?.query === 'string' ? req.body.query : '';
      const topK = Number.isFinite(req.body?.top_k) ? Number(req.body.top_k) : 8;
      const types = parseSearchTypes(req.body?.types);
      if (types == null) {
        return res.status(400).json({
          error: SEARCH_TYPES_VALIDATION_ERROR,
          code: 'INVALID_SEARCH_TYPES',
        });
      }
      if (isRetiredSearchMode(req.body?.mode)) {
        return res.status(400).json({
          error: SEMANTIC_SEARCH_RETIRED_ERROR,
          code: SEMANTIC_SEARCH_RETIRED_CODE,
        });
      }
      if (parseSearchMode(req.body?.mode) === null) {
        return res.status(400).json({
          error: SEARCH_MODE_VALIDATION_ERROR,
          code: 'INVALID_SEARCH_MODE',
        });
      }
      const result = await operations.search({
        query,
        topK,
        folder: req.body?.folder,
        pathPrefix: req.body?.path_prefix,
        types,
        caseStrict: req.body?.case_strict === true,
        wholeWord: req.body?.whole_word === true,
        // Session identity constrains project scope. Older native MCP hosts
        // may retain only the window id; the operation owns safe attribution.
        agentSessionId: req.header(AGENT_SESSION_ID_HEADER),
        windowId: req.header('x-stashbase-window-id'),
      }, closed.signal);
      res.json({ ...result, mode: 'keyword' });
    } catch (err: unknown) {
      if (closed.signal.aborted) return;
      sendError(res, err);
    }
  });

  // Keyword search over one `folder`, optionally narrowed to a
  // folder-relative `path_prefix`. Results use visible source paths.
  app.post('/api/project/keyword-search', async (req, res) => {
    const closed = new AbortController();
    res.once('close', () => closed.abort());
    try {
      const query = typeof req.body?.query === 'string' ? req.body.query : '';
      res.json(await operations.keywordSearch({
        query,
        caseStrict: req.body?.case_strict === true,
        wholeWord: req.body?.whole_word === true,
        folder: typeof req.body?.folder === 'string' ? req.body.folder : undefined,
        pathPrefix: typeof req.body?.path_prefix === 'string' ? req.body.path_prefix : undefined,
      }, closed.signal));
    } catch (err: unknown) {
      if (closed.signal.aborted) return;
      sendError(res, err);
    }
  });

  // Index status for one required project.
  app.get('/api/project/index-status', async (req, res) => {
    try {
      const folderRoot = await requireProjectStatusFolder(req.query.folder);
      const status = await indexer.status(folderRoot);
      // Recently-indexed slice: intersect the indexed file set with
      // their on-disk mtime, return top N. Helps an agent answer "what
      // did I just embed?" without a state.db timestamp column. Paths are
      // absolute (members live anywhere).
      let recentlyIndexed: Array<{ path: string; mtimeMs: number }> = [];
      try {
        const indexed = await indexer.listDocuments(folderRoot);
        const enriched: Array<{ path: string; mtimeMs: number }> = [];
        for (const abs of indexed) {
          try {
            const st = await fs.promises.stat(abs);
            enriched.push({ path: abs, mtimeMs: st.mtimeMs });
          } catch { /* file vanished — drop from list */ }
        }
        enriched.sort((a, b) => b.mtimeMs - a.mtimeMs);
        recentlyIndexed = enriched.slice(0, 10);
      } catch (err) {
        log.warn(`recently_indexed enrichment failed:`, err);
      }
      res.json({
        ...status,
        recentlyIndexed,
      });
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Reconcile one required project. Powers MCP `reindex` while
  // keeping membership resolution inside the app server instead of the stdio
  // MCP host.
  app.post('/api/project/reindex', async (req, res) => {
    try {
      const folder = req.body?.folder ?? req.query.folder;
      res.json(await operations.reindex({ folder: typeof folder === 'string' ? folder : undefined }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Project registry = folder_home + folders. Powers MCP's `list_projects` tool — the agent's
  // orientation card at the start of a session.
  app.get('/api/project/info', async (_req, res) => {
    try {
      res.json(await operations.info());
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  // Resolve the best file path to hand to an Agent Panel runtime for a visible
  // source file. PDF/DOCX use app-data extracted text for reading. HTML/images
  // keep the original source as the read path; their extracted text layers
  // are indexing inputs, not source replacements.
  app.get('/api/project/agent-context-file', async (req, res) => {
    try {
      res.json(await agentContextFile(req.query.path));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.get('/api/project/directory', async (req, res) => {
    try {
      res.json(await operations.listDirectory(req.query.path));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.get('/api/project/file', async (req, res) => {
    try {
      const offset = parseProjectFileLineBound(req.query.offset, 'offset');
      const limit = parseProjectFileLineBound(req.query.limit, 'limit');
      res.json(await operations.read(
        req.query.path,
        offset == null && limit == null ? undefined : { offset, limit },
      ));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.put('/api/project/file', async (req, res) => {
    try {
      const filePath = req.body?.path;
      const content = req.body?.content;
      const baseVersion = typeof req.body?.baseVersion === 'string' ? req.body.baseVersion : undefined;
      res.json(await operations.write({ path: filePath, content, baseVersion }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.post('/api/project/file/edit', async (req, res) => {
    try {
      const filePath = req.body?.path;
      const oldText = req.body?.old_text;
      const newText = req.body?.new_text;
      const baseVersion = typeof req.body?.baseVersion === 'string' ? req.body.baseVersion : undefined;
      res.json(await operations.edit({ path: filePath, oldText, newText, replaceAll: req.body?.replace_all === true, baseVersion }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.patch('/api/project/file/move', async (req, res) => {
    try {
      res.json(await operations.move({ path: req.body?.path, newPath: req.body?.new_path, cascade: req.body?.cascade !== false }));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });

  app.delete('/api/project/file', async (req, res) => {
    try {
      res.json(await operations.delete(req.query.path));
    } catch (err: unknown) {
      sendError(res, err);
    }
  });
}
