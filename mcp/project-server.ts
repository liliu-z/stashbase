/**
 * Project MCP server factory shared by both transports.
 *
 * `mcp/server.ts` (stdio, spawned per client) and `server/routes/mcp-http.ts`
 * (Streamable HTTP on the app server) build their `Server` instances here, so
 * the tool definitions and handlers exist exactly once. Callers provide either
 * the in-process Project Operations adapter (HTTP MCP) or the HTTP adapter
 * used by the separately spawned stdio host.
 *
 * This module must stay transport-free: no stdio-guard (the app server needs
 * its console), no Express, no process-level state. Callers pass the adapter
 * and optional window id instead of reading argv/env here.
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { ProjectOperations } from '../server/project-operations/index.ts';
import { parseProjectReadWindow } from '../shared/project-files.ts';
import { STASHBASE_BUILTIN_AGENT_MCP_TOOLS } from '../shared/stashbase-mcp-tools.ts';
import { isSpreadsheetPath, viewerFormatOfPath } from '../shared/file-formats.ts';
import { createHttpProjectOperations } from './project-operations-http.ts';
import {
  isRetiredSearchMode,
  parseSearchMode,
  parseSearchTypes,
  SEARCH_MODE_VALIDATION_ERROR,
  SEARCH_MODES,
  SEARCH_TYPE_CATEGORIES,
  SEARCH_TYPES_VALIDATION_ERROR,
  SEMANTIC_SEARCH_RETIRED_ERROR,
} from '../shared/search-types.ts';

export interface ProjectMcpServerOptions {
  /** App server base URL, e.g. `http://127.0.0.1:8090`. */
  webBase: string;
  /** Optional window id forwarded as `x-stashbase-window-id`. */
  windowId?: string;
  /** Optional per-session attribution id forwarded as
   * `x-stashbase-agent-session-id` (built-in panel sessions only). */
  agentSessionId?: string;
  /** Direct in-process adapter used by the app's HTTP MCP transport. */
  operations?: ProjectOperations;
  /** Optional prefix applied when the caller exposes these MCP tools under a
   *  prefixed name (e.g. `'stashbase_'` for the bundled Pi runtime). */
  toolNamePrefix?: string;
}

const DEFAULT_TOP_K = 8;
const MAX_TOP_K = 25;

export function createProjectMcpServer(opts: ProjectMcpServerOptions): Server {
  const { webBase, windowId, agentSessionId } = opts;
  const operations = withMcpErrors(opts.operations ?? createHttpProjectOperations(webBase, windowId, agentSessionId));
  const isBuiltInAgent = Boolean(agentSessionId?.trim());
  const readToolName = `${opts.toolNamePrefix ?? ''}read_file`;
  const visibleTools = isBuiltInAgent
    ? BUILTIN_TOOLS
      .filter((tool) => STASHBASE_BUILTIN_AGENT_MCP_TOOLS.has(tool.name))
      .map((tool) => adaptBuiltInToolDefinition(tool, readToolName))
    : BUILTIN_TOOLS;

  function filePathArg(args: Record<string, unknown>): unknown {
    return typeof args.path === 'string' && args.path.trim()
      ? args.path
      : args.file_path;
  }

  const server = new Server(
    { name: 'stashbase', version: '0.1.0' },
    {
      capabilities: { tools: {} },
    },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: visibleTools,
  }));

  server.setRequestHandler(CallToolRequestSchema, async (req, { signal }) => {
    const args = (req.params.arguments ?? {}) as Record<string, unknown>;
    const folder = typeof args.folder === 'string' && args.folder.trim() ? args.folder : undefined;

    if (req.params.name === 'list_projects') {
      const info = await operations.info();
      return {
        content: [{ type: 'text', text: JSON.stringify(info, null, 2) }],
      };
    }

    if (req.params.name === 'search_project') {
      const query = typeof args.query === 'string' ? args.query.trim() : '';
      if (!query) throw new Error('`query` is required');
      const pathPrefix = typeof args.path_prefix === 'string' && args.path_prefix.trim()
        ? args.path_prefix : undefined;
      const parsedTypes = parseSearchTypes(args.types);
      if (parsedTypes == null) {
        return {
          content: [{ type: 'text', text: SEARCH_TYPES_VALIDATION_ERROR }],
          isError: true,
        };
      }
      const types = args.types == null ? undefined : parsedTypes;
      if (isRetiredSearchMode(args.mode)) {
        return {
          content: [{ type: 'text', text: SEMANTIC_SEARCH_RETIRED_ERROR }],
          isError: true,
        };
      }
      if (parseSearchMode(args.mode) === null) {
        return {
          content: [{ type: 'text', text: SEARCH_MODE_VALIDATION_ERROR }],
          isError: true,
        };
      }
      const caseStrict = args.case_strict === true;
      const wholeWord = args.whole_word === true;
      const k = Math.max(
        1,
        Math.min(MAX_TOP_K, Math.floor(typeof args.top_k === 'number' ? args.top_k : DEFAULT_TOP_K)),
      );
      const searchResult = await operations.search(
        { query, topK: k, folder, pathPrefix, types, caseStrict, wholeWord },
        signal,
      );
      const hits = annotateSearchHitsForMcp(searchResult.hits, readToolName);
      const notices: string[] = [];
      if (searchResult.skippedUnpreparedCount) {
        notices.push(`${searchResult.skippedUnpreparedCount} PDF/DOCX file(s) in this scope are not prepared yet and were skipped by keyword search.`);
      }
      if (searchResult.skippedUnsupportedCount && hits.length === 0) {
        notices.push(`${searchResult.skippedUnsupportedCount} binary or unsupported file(s) in this scope were skipped by content search (filenames still appear in file_matches).`);
      }
      return {
        content: [{
          type: 'text',
          text: JSON.stringify({
            query,
            mode: 'keyword',
            folder: searchResult.folder,
            path_prefix: pathPrefix ?? null,
            types: types ?? null,
            top_k: k,
            ...(searchResult.truncated ? { truncated: true } : {}),
            ...(searchResult.truncatedBy ? { truncated_by: searchResult.truncatedBy } : {}),
            ...(searchResult.skippedUnpreparedCount ? {
              skipped_unprepared_count: searchResult.skippedUnpreparedCount,
              ...(searchResult.sampleSkippedPaths && searchResult.sampleSkippedPaths.length > 0
                ? { sample_skipped_paths: searchResult.sampleSkippedPaths }
                : {}),
            } : {}),
            ...(searchResult.skippedUnsupportedCount ? {
              skipped_unsupported_count: searchResult.skippedUnsupportedCount,
            } : {}),
            ...(notices.length > 0 ? { notice: notices.join(' ') } : {}),
            ...(searchResult.fileMatches && searchResult.fileMatches.length > 0
              ? { file_matches: searchResult.fileMatches }
              : {}),
            hits,
          }, null, 2),
        }],
      };
    }

    if (req.params.name === 'list_directory') {
      const result = await operations.listDirectory(args.path, signal);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (req.params.name === 'read_file') {
      const result = await operations.read(
        filePathArg(args),
        parseProjectReadWindow(args),
        signal,
      );
      const formatted = opts.toolNamePrefix && result && typeof result === 'object' && 'content' in result && typeof result.content === 'string'
        ? { ...result, content: result.content.replace('Use read_file with sheet and range', `Use ${readToolName} with sheet and range`) }
        : result;
      return {
        content: [{ type: 'text', text: JSON.stringify(formatted, null, 2) }],
      };
    }

    if (req.params.name === 'write_file') {
      const result = await operations.write({
        path: args.path,
        content: args.content,
        baseVersion: typeof args.baseVersion === 'string' ? args.baseVersion : undefined,
        overwrite: args.overwrite === true,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (req.params.name === 'create_interactive_note') {
      const result = await operations.createInteractiveNote({ path: args.path, name: args.name });
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] };
    }

    if (req.params.name === 'edit_file') {
      const result = await operations.edit({ path: args.path, oldText: args.old_text, newText: args.new_text, replaceAll: args.replace_all === true, baseVersion: typeof args.baseVersion === 'string' ? args.baseVersion : undefined });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (req.params.name === 'move_file') {
      const result = await operations.move({ path: args.path, newPath: args.new_path, cascade: args.cascade !== false });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (req.params.name === 'delete_file') {
      const result = await operations.delete(args.path);
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    if (req.params.name === 'create_project') {
      const result = await operations.createProject({
        name: args.name,
        location: args.location,
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      };
    }

    throw new Error(`unknown tool: ${req.params.name}`);
  });

  return server;
}

function withMcpErrors(operations: ProjectOperations): ProjectOperations {
  return new Proxy(operations, {
    get(target, key, receiver) {
      const value = Reflect.get(target, key, receiver);
      if (typeof value !== 'function') return value;
      return async (...args: unknown[]) => {
        try {
          return await value.apply(target, args);
        } catch (error: unknown) {
          const code = typeof (error as { code?: unknown })?.code === 'string'
            ? (error as { code: string }).code
            : undefined;
          const message = error instanceof Error ? error.message : String(error);
          const alreadyPrefixed = code !== undefined && message.startsWith(`${code}:`);
          throw new Error(code && !alreadyPrefixed ? `${code}: ${message}` : message);
        }
      };
    },
  }) as ProjectOperations;
}

function adaptBuiltInToolDefinition<T extends (typeof BUILTIN_TOOLS)[number]>(
  tool: T,
  readToolName: string,
): T {
  if (tool.name === 'read_file') {
    return {
      ...tool,
      description: tool.description
        .replace(
          'Images are visible in `list_directory` and remain original binary files (not returned as bytes; read directly with native vision tools if supported). Files omitted from `list_directory`, including code and dotfiles, can be read by their exact path.',
          'Images remain original binary files (not returned as bytes; read directly with native vision tools if supported). Any project file, including code and dotfiles, can be read by its exact path.',
        )
        .replace(
          'It also omits `version`, so read the whole file before any `baseVersion` write.',
          'It also omits `version`.',
        ),
    };
  }
  if (tool.name === 'search_project') {
    const properties = tool.inputSchema.properties as Record<string, { description?: string }>;
    return {
      ...tool,
      description: tool.description
        .replace(
          'Every request searches one Folder. A Folder Chat may omit `folder` to use its bound Folder; External clients must pass an absolute root from `list_projects` as `folder`. A bound Chat cannot override its project. Only external clients can select another registered project per request.',
          "Every request searches this chat's bound project; omit `folder`.",
        )
        .replace('use `read_file` on that path', `use \`${readToolName}\` on that path`)
        .replace('pass the returned sheet and range to read_file.', `pass the returned sheet and range to \`${readToolName}\`.`)
        .replace('Read full text documents with `read_file`.', `Read full text documents with \`${readToolName}\`.`),
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...properties,
          folder: {
            ...properties.folder,
            description: 'Optional bound project folder root. Omit this in a Folder Chat to search the bound project.',
          },
        },
      },
    };
  }
  return tool;
}

function annotateSearchHitsForMcp(hits: unknown[], readToolName: string): unknown[] {
  return hits.map((hit) => {
    if (!hit || typeof hit !== 'object' || Array.isArray(hit)) return hit;
    const obj = hit as Record<string, unknown>;
    const fileName = typeof obj.fileName === 'string' ? obj.fileName : '';
    const viewerFormat = viewerFormatOfPath(fileName);
    if (viewerFormat === 'pdf' || viewerFormat === 'docx') {
      return {
        ...obj,
        read_hint: `Use ${readToolName} on this ${viewerFormat.toUpperCase()} path; StashBase returns extracted Markdown when preparation has completed.`,
      };
    }
    if (viewerFormat === 'pptx') {
      return {
        ...obj,
        read_hint: `Use ${readToolName} on this PPTX path (with optional offset/limit) to read extracted slide Markdown and speaker notes.`,
      };
    }
    if (viewerFormat === 'audio') {
      return {
        ...obj,
        read_hint: `Use ${readToolName} on this recording path to read its timestamped transcript (with optional offset/limit). Match timestamps are reported in timestampMs (milliseconds).`,
      };
    }
    if (isSpreadsheetPath(fileName)) {
      return {
        ...obj,
        read_hint: `Use ${readToolName} with this path, sheet and range to retrieve the matched cell. Widen the A1 range for context. If present, startLine also aligns with the default Markdown preview.`,
      };
    }
    return hit;
  });
}

const BUILTIN_TOOLS = [
    {
      name: 'list_projects',
      description:
        'Return StashBase project locations as `{folder_home, folders}`, where `folder_home` is the ' +
        'default new-folder location and `folders` lists "Your ' +
        'Folders", each with an ABSOLUTE `path` (the identity the file tools and ' +
        'search_project use) and a display `name`. Folders can ' +
        'live anywhere on disk. Sandboxed runtime filesystem tools may not be able to ' +
        'see these host paths; the StashBase file tools operate on them.',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
      name: 'list_directory',
      description:
        'List visible files and folders within one registered project. Pass an absolute folder/subfolder path to ' +
        'list its immediate contents. Paths are absolute POSIX paths. Hidden ' +
        'app-maintained derived notes and bundle folders are not surfaced.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Required absolute directory path inside one registered project.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'read_file',
      description:
        'Read a file from StashBase by absolute path ' +
        '(for example `/Users/me/notes/topic/note.md`). Markdown, HTML, JSON, and UTF-8 plain text return source text, ' +
        'including source code, configuration, dotfiles and extensionless files. ' +
        'PDFs and DOCX return extracted Markdown when ready (waiting briefly on small unready files). PPTX presentations return extracted slide Markdown and speaker notes on demand. Transcribed audio and video recordings return timestamped Markdown transcripts when transcribed on demand (otherwise refusing until transcribed in Documents or read with native tools if supported). XLSX and ODS workbooks preview visible worksheets as ' +
        'Markdown tables with sheet names, column letters and row numbers; formula cells show the result ' +
        'saved in the file and are not recalculated. For cells outside the preview, pass sheet and range together, ' +
        'e.g. sheet "Fees", range "B1001:D1010". Read larger areas in batches. In built-in Chat sessions, live files ' +
        'attached to the message for the bound project can also be read read-only by their attached path (extracting ' +
        'PDF text layers, DOCX, PPTX, XLSX, and ODS to Markdown on demand). Images are visible in ' +
        '`list_directory` and remain original binary files (not returned as bytes; read directly with native vision tools if supported). ' +
        'Files omitted from `list_directory`, including code and dotfiles, can be read by their exact path. ' +
        'Supported legacy HTML and TXT encodings return read-only text. Binary sources and unsupported encodings are refused. ' +
        'Use `offset` and `limit` to read a long file one window at a time instead of ' +
        'spending your context on the whole file. A windowed response sets `partial: true`, ' +
        'reports `totalLines`, and returns `nextOffset` until the window reaches the end. ' +
        'It also omits `version`, so read the whole file before any `baseVersion` write. ' +
        'A source above the 8 MiB read ceiling is not served by this tool in any window.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path under one of your folders, or a live file attached in the current Chat project.' },
          file_path: { type: 'string', description: 'Alias for path; accepted for Claude Read-style calls.' },
          sheet: { type: 'string', description: 'Exact visible worksheet name. Use with range only.' },
          range: { type: 'string', description: 'A1 cell or rectangle, up to 1000 rows by 64 columns per request. Do not combine with offset or limit.' },
          offset: { type: 'integer', minimum: 1, description: 'Optional 1-based line to start at. Defaults to the first line.' },
          limit: { type: 'integer', minimum: 1, description: 'Optional maximum number of lines to return. Defaults to the rest of the file.' },
        },
      },
    },
    {
      name: 'write_file',
      description:
        'Create a new UTF-8 text file, or replace an existing one when baseVersion (from read_file) or overwrite=true is explicitly passed. ' +
        'Supports Markdown, HTML, JSON, source code, configuration, dotfiles such as .env, and extensionless files. ' +
        'Without baseVersion or overwrite=true, an existing file with different content is refused with FILE_EXISTS so concurrent edits are never silently overwritten; ' +
        'prefer edit_file for modifying existing files. Preserve the exact requested path; never append .md ' +
        'or change the extension to satisfy a format restriction. Creates parent folders as needed and writes ' +
        'atomically. Binary files and invalid UTF-8 are refused.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path under one of your folders.' },
          content: { type: 'string', description: 'Full literal file content. In JavaScript wrappers, use String.raw or escape every Markdown/LaTeX backslash.' },
          baseVersion: { type: 'string', description: 'Version from read_file required to safely replace an existing file without force-overwriting concurrent edits.' },
          overwrite: { type: 'boolean', description: 'Explicitly replace an existing file without a baseVersion check. Defaults to false.' },
        },
        required: ['path', 'content'],
      },
    },
    {
      name: 'create_interactive_note',
      description:
        'Create a blank interactive HTML note in its own new directory beneath an existing project directory. ' +
        'Creates index.html and assets/note.json with title/body editing and automatic saving, and returns their absolute paths. ' +
        'An omitted name chooses a free Untitled name; an explicit existing name is refused without overwriting. ' +
        'Read and customize the generated files afterwards. Keep external resources under this note’s assets/ ' +
        'and reference them relatively; filenames, subdirectories and JSON structures are freely editable. ' +
        'HTML data uses stashbase.data.load("./assets/name.json"), update(value), and save(); update/save require user interaction. ' +
        'Use ordinary Markdown files for plain writing. This tool creates the blank starter, not a template catalog.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute existing parent directory inside the authorized project.' },
          name: { type: 'string', description: 'Optional name for the new note directory, without path separators.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'edit_file',
      description:
        'Patch a UTF-8 text file, including Markdown, HTML, JSON, source code, configuration, dotfiles and ' +
        'extensionless files, by exact string replacement. Preserve the exact path. Binary files and invalid ' +
        'UTF-8 are refused. By default ' +
        '`old_text` must match exactly once; set `replace_all` for global replacement. Empty `old_text` ' +
        'is allowed only for an existing empty file. Copy old_text from a current read_file result, ' +
        'preserving whitespace and line endings, and pass its version as baseVersion when available. ' +
        'After a mismatch or version conflict, re-read the file and select a unique excerpt before trying again. ' +
        'Changes are saved directly; the reader can review ' +
        'a built-in Chat turn afterwards with Undo/Keep.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path under one of your folders.' },
          old_text: { type: 'string', description: 'Exact text to replace, copied from the current source with its whitespace and line endings.' },
          new_text: { type: 'string', description: 'Literal replacement text. In JavaScript wrappers, use String.raw or escape every Markdown/LaTeX backslash.' },
          replace_all: { type: 'boolean', description: 'Replace every occurrence instead of requiring a single match.' },
          baseVersion: { type: 'string', description: 'Optional version from read_file for optimistic conflict checks.' },
        },
        required: ['path', 'old_text', 'new_text'],
      },
    },
    {
      name: 'move_file',
      description:
        'Rename or move a file within the same folder. Keeps note attachment bundles together, ' +
        'migrates prepared PDF/DOCX text when needed, and optionally cascades Markdown/HTML links.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Existing absolute file path under one of your folders.' },
          new_path: { type: 'string', description: 'New absolute file path in the same folder.' },
          cascade: { type: 'boolean', description: 'Update links that point at the moved file. Defaults true.' },
        },
        required: ['path', 'new_path'],
      },
    },
    {
      name: 'delete_file',
      description:
        'Delete an ordinary project file by exact absolute path, regardless of extension or contents, ' +
        'including code, configuration, and binary files. Requires deletion authorization; ' +
        'directories and protected paths are refused. Also removes note bundles or ' +
        'PDF/DOCX derived artifacts owned by that file.',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Absolute file path under one of your folders.' },
        },
        required: ['path'],
      },
    },
    {
      name: 'search_project',
      description:
        'Search one registered project by filename and content, including current prepared Markdown for PDFs, DOCX, PPTX, transcribed audio and video recordings, spreadsheets, and plain UTF-8 text files. ' +
        'Content search is exact literal (keyword) matching over the project\'s current files and prepared text, ' +
        'so query with the words, names, identifiers, error codes, or phrases you expect in the text; matching filenames ' +
        'appear in `file_matches` even when file contents do not contain the query. ' +
        'If `truncated` is true, some files, rows or matches may be missing. An empty result then cannot rule out a match. ' +
        'It needs no setup. `mode` may be omitted; the only mode is `keyword`. ' +
        'Every request searches one Folder. A Folder Chat may omit `folder` to use its bound Folder; ' +
        'External clients must pass an absolute root from `list_projects` as `folder`. ' +
        'A bound Chat cannot override its project. Only external clients can select another registered project per request. ' +
        'The response `folder` reports the effective root. For finer control, `path_prefix` restricts hits to one ' +
        'existing folder or file (e.g. "/Users/me/notes/transcripts/"). Each hit returns the absolute file path, ' +
        'the matching content, and optional heading and source line range. PDF, DOCX, PPTX, and transcribed recording hits include a `read_hint` (and `timestampMs` in milliseconds for transcripts); use `read_file` on that path to get ' +
        'extracted Markdown. For XLSX and ODS pass the returned sheet and range to read_file. Read full text documents with `read_file`.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Literal text to find in the project files.' },
          mode: {
            type: 'string',
            enum: [...SEARCH_MODES],
            description:
              'Optional. "keyword" (the default and only mode) is exact literal matching over source and prepared text.',
          },
          folder: {
            type: 'string',
            description:
              'Absolute folder root from list_projects (e.g. "/Users/me/notes"). ' +
              'Only a Folder Chat may omit it and use its bound Folder.',
          },
          path_prefix: {
            type: 'string',
            description:
              'Optional absolute path of one existing folder or file (e.g. "/Users/me/notes/transcripts/" ' +
              'or "/Users/me/notes/plan.md"). Must remain inside the effective folder scope.',
          },
          types: {
            type: 'array',
            description:
              'Optional source file categories. Omit for all types; combine categories to ' +
              'search notes, data tables, PDFs, DOCX, or PPTX files.',
            items: { type: 'string', enum: [...SEARCH_TYPE_CATEGORIES] },
            uniqueItems: true,
          },
          case_strict: {
            type: 'boolean',
            description: 'Keyword mode only: match case exactly. Default is smart-case.',
          },
          whole_word: {
            type: 'boolean',
            description: 'Keyword mode only: match whole words, so "agent" does not match "agents".',
          },
          top_k: {
            type: 'integer',
            description: `Maximum number of search hits to return (1-${MAX_TOP_K}). Default ${DEFAULT_TOP_K}.`,
            minimum: 1,
            maximum: MAX_TOP_K,
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'create_project',
      description:
        'Create a NEW project folder and register it in StashBase so it ' +
        'appears in Recent immediately. Use this when the user wants a fresh ' +
        'working context (a new project/topic). `name` is a single folder name (no ' +
        'slashes). By default the project is created under `folder_home`; pass ' +
        '`location` only when the user names an existing directory inside the folder ' +
        'home or inside a project folder. Creation does not move the current chat. ' +
        'Open the created project to start a chat there; external clients can select its returned `path`.',
      inputSchema: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: 'New project folder name — one path segment, cross-platform safe.',
          },
          location: {
            type: 'string',
            description:
              'Optional absolute path of an existing directory to create the project in. ' +
              'Must be the folder home, inside it, or inside a project folder. Omit for ' +
              'the default folder home.',
          },
        },
        required: ['name'],
      },
    },
  ];
