import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { ExtensionFactory, ToolDefinition } from '@earendil-works/pi-coding-agent';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { fileCapabilitiesForPath } from '../shared/file-formats.ts';
import { RUNTIME_BUDGETS } from '../shared/runtime-budgets.ts';
import { createProjectMcpServer } from '../mcp/project-server.ts';
import { createProjectOperations } from './project-operations/index.ts';
import { currentAgentProjectFolder, withAgentProjectScope } from './project-request-scope.ts';
import { attributedAgentSession } from './agent-session-registry.ts';
import { MAX_AGENT_IMAGE_BYTES, MAX_AGENT_IMAGE_DIMENSION_PX } from './agent-attachments.ts';
import { registeredRootForAbs, runWithWindowId } from './folder.ts';
import { analyzeHtml } from './html.ts';
import { isDerivedNoteName } from './format.ts';
import { appDataRoot } from './local-data.ts';
import { agentCliPath } from './agent-cli.ts';
import { isPathWithinWorkspace, isProtectedProjectWriteTarget } from './agent-file-permissions.ts';
import { filesystemPath } from './filesystem-path.ts';
import { type PiNativeMediaBudget, readPiPdf } from './pi-attachments.ts';
import { hasReadyPreparedTextForNativeRead } from './project-file-reader.ts';
import { isAnimatedPng, rasterImageDimensions, rasterImageType } from './raster-image.ts';

const exec = promisify(execFile);
const TEXT_LIMIT = 64 * 1024;
const FETCH_LIMIT = 5 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
const IMAGE_HEADER_BYTES = 64 * 1024;
const EXTRACTABLE_BINARY_FORMAT_IDS = new Set(['docx', 'spreadsheet', 'pptx', 'audio-video']);
const CHILD_ENV = new Set(['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TMP', 'TEMP', 'TMPDIR',
  'LANG', 'LANGUAGE', 'TZ', 'TERM', 'COLORTERM', 'SHELL', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS']);

function piChildEnvironment(home: string, source = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(source)) {
    const upper = name.toUpperCase();
    if (value !== undefined && (CHILD_ENV.has(upper) || upper.startsWith('LC_'))) env[upper] = value;
  }
  return { ...env, PATH: agentCliPath([], env.PATH ?? ''), HOME: home, USERPROFILE: home };
}

/** Resolve existing parents so a permission is about the file actually reached. */
export function piNativePath(folder: string, input?: string): string {
  const absolute = path.resolve(folder, input ?? '.');
  let ancestor = absolute;
  for (;;) {
    try { fs.lstatSync(ancestor); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || ancestor === path.dirname(ancestor)) throw error;
      ancestor = path.dirname(ancestor);
    }
  }
  const result = path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, absolute));
  if ([absolute, result].some(candidate => isDerivedNoteName(candidate)
      || isPathWithinWorkspace(candidate, appDataRoot())
      || candidate.split(path.sep).includes('.derived'))) {
    throw new Error('This path is maintained by StashBase. Use the visible source file instead.');
  }
  return result;
}

function textResult(text: string) {
  return { content: [{ type: 'text' as const, text }], details: undefined };
}

export const PI_PROJECT_READS = new Set(['stashbase_list_projects', 'stashbase_list_directory',
  'stashbase_read_file', 'stashbase_search_project']);
export const PI_NATIVE_READS = new Set(['read', 'glob', 'grep', 'list']);
export const PI_NATIVE_PATH_TOOLS = new Set([...PI_NATIVE_READS, 'edit', 'write']);

/** Pi's shell is bound to the project cwd. Only its command and inert
 * description/timeout metadata may participate in the shared Auto policy. */
export function piShellCommandInput(input: Record<string, unknown>): { command: string } | undefined {
  if (typeof input.command !== 'string' || !input.command.trim()) return undefined;
  if (Object.keys(input).some(key => key !== 'command' && key !== 'description' && key !== 'timeout')) return undefined;
  if ('description' in input && typeof input.description !== 'string') return undefined;
  if ('timeout' in input && (typeof input.timeout !== 'number' || !Number.isFinite(input.timeout) || input.timeout <= 0)) return undefined;
  return { command: input.command };
}

function approvedPiNativePath(folder: string, input?: string): string {
  const resolved = piNativePath(folder, input);
  if (!input || !path.isAbsolute(input) || !filesystemPath.equal(input, resolved)) {
    throw new Error('The file path changed after approval.');
  }
  return resolved;
}

/** Bound `stashbase_*` MCP tool outputs in Pi so an unbounded whole-file read
 *  cannot blow past context budgets in a single tool-calling step. */
export function truncatePiMcpOutput(toolName: string, raw: string, requestedOffset?: unknown): string {
  const readLimit = RUNTIME_BUDGETS.pi.maxProjectReadChars;
  const hardLimit = RUNTIME_BUDGETS.pi.maxMcpToolChars;
  if (toolName === 'read_file' && raw.length > readLimit) {
    try {
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          && typeof parsed.content === 'string' && parsed.content.length > readLimit) {
        const text = parsed.content;
        const lines: string[] = [];
        let lineStart = 0;
        for (const terminator of text.matchAll(/\r\n|\n|\r/g)) {
          const lineEnd = terminator.index + terminator[0].length;
          lines.push(text.slice(lineStart, lineEnd));
          lineStart = lineEnd;
        }
        if (lineStart < text.length || lines.length === 0) lines.push(text.slice(lineStart));

        const kept: string[] = [];
        let keptChars = 0;
        for (const line of lines) {
          if (kept.length > 0 && keptChars + line.length > readLimit) break;
          if (kept.length === 0 && line.length > readLimit) {
            kept.push(`${line.slice(0, readLimit)}\n[line truncated for context budget]`);
            keptChars = readLimit;
            break;
          }
          kept.push(line);
          keptChars += line.length;
        }
        const startOffset = typeof requestedOffset === 'number' && Number.isFinite(requestedOffset) && requestedOffset >= 1
          ? Math.trunc(requestedOffset) : 1;
        const totalLines = typeof parsed.totalLines === 'number' && Number.isFinite(parsed.totalLines)
          ? parsed.totalLines : lines.length;
        const returnedFullLines = lines.length > 0 && lines[0]!.length > readLimit ? 0 : kept.length;
        const nextOffset = returnedFullLines > 0 ? startOffset + returnedFullLines : undefined;
        const { version: _version, ...rest } = parsed;
        const truncated: Record<string, unknown> = {
          ...rest,
          content: kept.join(''),
          partial: true,
          truncated: true,
          totalLines,
          ...(nextOffset !== undefined && nextOffset <= totalLines ? { nextOffset } : {}),
          truncationNotice: nextOffset !== undefined && nextOffset <= totalLines
            ? `Output truncated for context budget. Call stashbase_read_file with offset=${nextOffset} and limit=200 to read further.`
            : 'Output truncated for context budget. Use stashbase_search_project or narrower line windows to inspect specific sections.',
        };
        const serialized = JSON.stringify(truncated, null, 2);
        return serialized.length > hardLimit ? `${serialized.slice(0, hardLimit)}\n[output truncated]` : serialized;
      }
    } catch {
      // Fall through to hard-cap truncation below.
    }
  }
  return raw.length > hardLimit ? `${raw.slice(0, hardLimit)}\n[output truncated]` : raw;
}

export function piShellTimeoutSeconds(raw: unknown): number | undefined {
  if (raw === undefined) return RUNTIME_BUDGETS.pi.defaultShellTimeoutSeconds;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(raw, RUNTIME_BUDGETS.pi.maxShellTimeoutSeconds);
  }
  return undefined;
}

function sanitizeFileUrlInText(text: string, fileUrl: string, displayPath: string): string {
  return text.includes(fileUrl) ? text.replaceAll(fileUrl, displayPath) : text;
}

function sanitizeFileUrlToolResult<T extends { content: Array<{ type: string; text?: string }> }>(
  result: T,
  fileUrl: string,
  displayPath: string,
): T {
  let changed = false;
  const content = result.content.map(part => {
    if (part.type !== 'text' || typeof part.text !== 'string' || !part.text.includes(fileUrl)) return part;
    changed = true;
    return { ...part, text: sanitizeFileUrlInText(part.text, fileUrl, displayPath) };
  });
  return changed ? { ...result, content } : result;
}

/** Execute against the exact absolute path supplied by the permission hook.
 * Passing a file URL prevents Pi's home/Unicode path conveniences from
 * interpreting the approved spelling as a different path. */
async function approvedPiFileInput<T extends { path: string }>(
  folder: string,
  input: T,
  write: boolean,
): Promise<{ args: T; resolved: string; fileUrl: string }> {
  const resolved = approvedPiNativePath(folder, input.path);
  if (write && await isProtectedProjectWriteTarget(resolved, folder)) {
    throw new Error('This workspace directory is protected in StashBase and cannot be modified.');
  }
  // Pi's native read tool searches alternate spellings for missing files.
  // Only allow it to read when the approved spelling itself exists.
  if (!write) await fs.promises.access(resolved, fs.constants.R_OK);
  const fileUrl = pathToFileURL(resolved).href;
  return { args: { ...input, path: fileUrl }, resolved, fileUrl };
}

export async function openPiProjectTools(attributionId: string, windowId: string) {
  const { Type } = await import('typebox');
  const operations = createProjectOperations();
  const server = createProjectMcpServer({ webBase: '', windowId, agentSessionId: attributionId, toolNamePrefix: 'stashbase_', operations: {
    ...operations,
    search: input => operations.search({ ...input, agentSessionId: attributionId, windowId }),
    read(input, range, signal) {
      // Pi can reuse a project-relative citation. Resolve it only in this
      // chat's scope, before the ordinary project read and approval checks.
      const folder = currentAgentProjectFolder();
      const target = folder && typeof input === 'string' && input.trim() && !filesystemPath.isAbsolute(input)
        ? filesystemPath.join(folder, input)
        : input;
      return operations.read(target, range, signal);
    },
  } });
  const client = new Client({ name: 'stashbase-agent', version: '1' });
  const [caller, receiver] = InMemoryTransport.createLinkedPair();
  const close = async () => { await Promise.all([client.close(), server.close()]); };
  try {
    await server.connect(receiver);
    await client.connect(caller);
    const catalog = await client.listTools();
    const tools: ToolDefinition[] = catalog.tools.map(tool => ({
      name: `stashbase_${tool.name}`, label: tool.name, description: tool.description ?? tool.name,
      parameters: Type.Unsafe<Record<string, unknown>>(tool.inputSchema),
      executionMode: 'sequential',
      async execute(_id, args, signal) {
        signal?.throwIfAborted();
        if (!attributedAgentSession(attributionId)?.turnInFlight()) throw new Error('The chat turn is no longer active.');
        const response = await runWithWindowId(windowId, () => withAgentProjectScope(attributionId,
          () => client.callTool({ name: tool.name, arguments: args as Record<string, unknown> }, undefined, { signal }), 'mcp', signal));
        signal?.throwIfAborted();
        const content = Array.isArray(response.content) ? response.content.flatMap(item =>
          item.type === 'text' && typeof item.text === 'string' ? [item.text] : []).join('\n') : '';
        if (response.isError) throw new Error(content || 'The project tool failed.');
        return textResult(truncatePiMcpOutput(tool.name, content, (args as Record<string, unknown> | undefined)?.offset));
      },
    }));
    return { tools, close };
  } catch (error) {
    await close();
    throw error;
  }
}

function searchExecutable(): string {
  const basename = process.platform === 'win32' ? 'rg.exe' : 'rg';
  if (process.env.STASHBASE_PACKAGED === '1') return path.join(process.env.STASHBASE_RESOURCES_PATH!, 'agent', basename);
  return (createRequire(import.meta.url)('@vscode/ripgrep') as { rgPath: string }).rgPath;
}

async function searchFiles(args: string[], directory: string, signal?: AbortSignal): Promise<string> {
  let stdout: string;
  try {
    ({ stdout } = await exec(searchExecutable(), args, { cwd: directory, signal, timeout: 20_000,
      maxBuffer: 2 * 1024 * 1024, windowsHide: true, env: piChildEnvironment(path.join(appDataRoot(), 'pi', 'home')) }));
  } catch (error) {
    if ((error as { code?: unknown }).code !== 1) throw error;
    return 'No matches found.';
  }
  return stdout.length > TEXT_LIMIT ? `${stdout.slice(0, TEXT_LIMIT)}\n[output truncated]` : stdout || 'No matches found.';
}

const ignoreDerived = ['--glob', '!**/.derived/**', '--glob', '!.*.{pdf,docx,mp3,m4a,wav,flac}.md',
  '--glob', '!**/.stashbase/**'];

/** Refuse raw UTF-8 reads of binary documents so Pi redirects to `stashbase_read_file`
 * instead of dumping garbled ZIP/binary bytes into model context. Returns
 * `{ imageBytes }` for supported raster images after enforcing the 8 MiB limit. */
export async function assertPiNativeReadable(resolvedPath: string, signal?: AbortSignal): Promise<{ imageBytes?: number }> {
  signal?.throwIfAborted();
  const capability = fileCapabilitiesForPath(resolvedPath);
  if (capability && EXTRACTABLE_BINARY_FORMAT_IDS.has(capability.id)) {
    const ext = path.extname(resolvedPath).toLowerCase() || capability.id;
    throw new Error(`Cannot read binary ${ext} file with the raw read tool. Call stashbase_read_file to read extracted text, tables, slides, or transcripts from project files.`);
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(resolvedPath, flags);
  } catch {
    return {}; // Missing or non-openable paths fall through to approvedPiFileInput's standard error.
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return {};
    const head = Buffer.alloc(Math.min(stat.size, BINARY_SNIFF_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const sample = head.subarray(0, bytesRead);
    const image = rasterImageType(sample);
    if (image && image !== 'image/avif') {
      if (image === 'image/png' && isAnimatedPng(sample)) {
        throw new Error(`Cannot read animated PNG "${path.basename(resolvedPath)}" directly. Export a static PNG or JPEG before reading it.`);
      }
      if (stat.size > MAX_AGENT_IMAGE_BYTES) {
        throw new Error('The image is larger than the Agent’s 5 MiB image limit. Resize or export a smaller image before reading it.');
      }
      let dims = rasterImageDimensions(sample);
      if (!dims && image === 'image/jpeg' && stat.size > bytesRead) {
        const headerBuf = Buffer.alloc(Math.min(stat.size, IMAGE_HEADER_BYTES));
        const { bytesRead: headerRead } = await handle.read(headerBuf, 0, headerBuf.length, 0);
        dims = rasterImageDimensions(headerBuf.subarray(0, headerRead));
      }
      if (dims && (dims.width > MAX_AGENT_IMAGE_DIMENSION_PX || dims.height > MAX_AGENT_IMAGE_DIMENSION_PX)) {
        throw new Error(`The image "${path.basename(resolvedPath)}" (${dims.width}×${dims.height} px) exceeds the Agent’s ${MAX_AGENT_IMAGE_DIMENSION_PX} px dimension limit. Resize or crop it before reading.`);
      }
      return { imageBytes: stat.size };
    }
    if (sample.includes(0)) {
      throw new Error(`Cannot read binary file "${path.basename(resolvedPath)}" with the raw read tool. Use stashbase_read_file for supported project documents.`);
    }
    return {};
  } finally {
    await handle.close();
  }
}

export function piShellEnvironmentHint(platform: NodeJS.Platform = process.platform): string {
  if (platform === 'darwin') {
    return "Host environment: macOS (BSD shell utilities, not GNU; e.g., `sed -i ''` instead of `sed -i`). Prefer the `edit` tool over `sed` for text edits.";
  }
  if (platform === 'win32') {
    return 'Host environment: Windows (PowerShell). Prefer the `edit` tool for text edits.';
  }
  if (platform === 'linux') {
    return 'Host environment: Linux. Prefer the `edit` tool over `sed` for text edits.';
  }
  return `Host environment: ${platform}. Prefer the \`edit\` tool for text edits.`;
}

export async function piLocalTools(options: {
  folder: string;
  home: string;
  mediaBudget?: PiNativeMediaBudget;
  question(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, string> | undefined>;
}): Promise<ToolDefinition[]> {
  const [sdk, { Type }] = await Promise.all([import('@earendil-works/pi-coding-agent'), import('typebox')]);
  const { folder, home, mediaBudget } = options;
  const redirectedPdfs = new Set<string>();
  const shellOptions = {
    exposeSessionEnvironment: false,
    spawnHook: (context: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({
      ...context, env: piChildEnvironment(home),
    }),
  };
  const shell = process.platform === 'win32'
    ? sdk.createPowerShellToolDefinition(folder, shellOptions) : sdk.createBashToolDefinition(folder, shellOptions);
  const read = sdk.createReadToolDefinition(folder, { autoResizeImages: false });
  const write = sdk.createWriteToolDefinition(folder);
  const edit = sdk.createEditToolDefinition(folder);
  const runApproved = async <T extends { path: string }, R extends { content: Array<{ type: string; text?: string }> }>(
    args: T,
    isWrite: boolean,
    run: (approvedArgs: T) => Promise<R>,
  ): Promise<R> => {
    const { args: approvedArgs, resolved, fileUrl } = await approvedPiFileInput(folder, args, isWrite);
    try {
      const result = await run(approvedArgs);
      return sanitizeFileUrlToolResult(result, fileUrl, resolved);
    } catch (error) {
      if (error instanceof Error && error.message.includes(fileUrl)) {
        throw new Error(sanitizeFileUrlInText(error.message, fileUrl, resolved), { cause: error });
      }
      throw error;
    }
  };
  const native = [sdk.defineTool({ ...read, description: `${read.description} PDFs are sent as complete file attachments up to 8 MiB and 100 pages total across active reads, without line offsets. For project PDFs, DOCX, spreadsheets, PPTX, and audio/video files, call stashbase_read_file first.`, async execute(id, args, signal, update, ctx) {
    const resolved = approvedPiNativePath(folder, args.path);
    if (fileCapabilitiesForPath(resolved)?.id === 'pdf') {
      const key = filesystemPath.identity(resolved);
      const folderRoot = registeredRootForAbs(resolved) ?? registeredRootForAbs(folder);
      const registeredSource = (() => {
        if (!folderRoot) return null;
        try {
          const rootReal = fs.realpathSync.native(folderRoot);
          const rel = filesystemPath.relative(rootReal, resolved);
          return rel ? filesystemPath.join(folderRoot, rel) : null;
        } catch {
          return null;
        }
      })();
      if (folderRoot && !redirectedPdfs.has(key)
          && (await hasReadyPreparedTextForNativeRead(resolved)
            || (registeredSource !== null && !filesystemPath.equal(registeredSource, resolved)
              && await hasReadyPreparedTextForNativeRead(registeredSource)))) {
        redirectedPdfs.add(key);
        const displayPath = registeredSource ?? resolved;
        throw new Error(
          `StashBase has extracted Markdown ready for this PDF. Use stashbase_read_file with {"path":"${displayPath}"} to read that agent-readable text. If stashbase_read_file cannot read it or you specifically need the original visual layout, call read again.`,
        );
      }
      const pdfResult = await readPiPdf(resolved, signal, { budget: mediaBudget, toolCallId: id });
      return { ...pdfResult, details: pdfResult.details as unknown as typeof read extends ToolDefinition<infer _P, infer D> ? D : never };
    }
    const checked = await assertPiNativeReadable(resolved, signal);
    const filename = path.basename(resolved);
    let reservedImage = false;
    if (checked.imageBytes !== undefined && mediaBudget) {
      await mediaBudget.runExclusive(() => mediaBudget.reserve(id, filename, checked.imageBytes!, null));
      reservedImage = true;
    }
    try {
      const result = await runApproved(args, false, approvedArgs => read.execute(id, approvedArgs, signal, update, ctx));
      if (checked.imageBytes !== undefined) {
        const existingDetails = result.details && typeof result.details === 'object' ? result.details as Record<string, unknown> : {};
        return {
          ...result,
          details: { ...existingDetails, filename, rawBytes: checked.imageBytes } as unknown as typeof result.details,
        };
      }
      return result;
    } catch (error) {
      if (reservedImage) mediaBudget?.release(id);
      throw error;
    }
  } }), sdk.defineTool({ ...write, async execute(id, args, signal, update, ctx) {
    return runApproved(args, true, approvedArgs => write.execute(id, approvedArgs, signal, update, ctx));
  } }), sdk.defineTool({ ...edit, async execute(id, args, signal, update, ctx) {
    return runApproved(args, true, approvedArgs => edit.execute(id, approvedArgs, signal, update, ctx));
  } })];
  const optionsSchema = { path: Type.Optional(Type.String()) };
  const glob = sdk.defineTool({
    name: 'glob', label: 'Glob', description: 'Find files by glob pattern relative to the project or an explicitly authorized directory.',
    parameters: Type.Object({ pattern: Type.String(), ...optionsSchema }),
    async execute(_id, { pattern, path: directory }, signal) {
      const cwd = approvedPiNativePath(folder, directory);
      return textResult(await searchFiles(['--no-config', '--files', '--glob', pattern, ...ignoreDerived, '--', '.'], cwd, signal));
    },
  });
  const grep = sdk.defineTool({
    name: 'grep', label: 'Grep', description: 'Search file contents using a regular expression.',
    parameters: Type.Object({ pattern: Type.String(), include: Type.Optional(Type.String()), ...optionsSchema }),
    async execute(_id, { pattern, include, path: directory }, signal) {
      const file = approvedPiNativePath(folder, directory);
      const args = ['--no-config', '--color=never', '--line-number', '--with-filename', '--max-count=100',
        '--max-columns=600', '--max-columns-preview', ...(include ? ['--glob', include] : []), ...ignoreDerived,
        '-e', pattern, '--', file];
      return textResult(await searchFiles(args, folder, signal));
    },
  });
  const list = sdk.defineTool({
    name: 'list', label: 'List', description: 'List visible files and directories in a directory.',
    parameters: Type.Object(optionsSchema),
    async execute(_id, { path: directory }, signal) {
      signal?.throwIfAborted();
      const target = approvedPiNativePath(folder, directory);
      const entries = await fs.promises.readdir(target, { withFileTypes: true });
      return textResult(entries.filter(entry => !entry.name.startsWith('.') && !entry.isSymbolicLink()
        && !isDerivedNoteName(entry.name)).map(entry => entry.name + (entry.isDirectory() ? '/' : '')).sort().slice(0, 500).join('\n'));
    },
  });
  const webfetch = sdk.defineTool({
    name: 'webfetch', label: 'WebFetch', description: 'Fetch a web page and return its text, Markdown, or HTML.',
    parameters: Type.Object({ url: Type.String(), format: Type.Optional(Type.Union([
      Type.Literal('text'), Type.Literal('markdown'), Type.Literal('html'),
    ])), timeout: Type.Optional(Type.Number({ minimum: 1, maximum: 120 })) }),
    async execute(_id, input, signal) { return textResult(await fetchPiPage(input, signal)); },
  });
  const question = sdk.defineTool({
    name: 'question', label: 'AskUserQuestion', description: 'Ask the reader to choose how to proceed.',
    parameters: Type.Object({ questions: Type.Array(Type.Object({
      question: Type.String(), header: Type.String(), multiSelect: Type.Optional(Type.Boolean()),
      options: Type.Array(Type.Object({ label: Type.String(), description: Type.String() }), { minItems: 2, maxItems: 4 }),
    }), { minItems: 1, maxItems: 4 }) }),
    executionMode: 'sequential',
    async execute(id, args, signal) {
      const answers = await options.question(id, args, signal);
      return textResult(answers ? JSON.stringify(answers) : 'The reader skipped the questions.');
    },
  });
  const todo = sdk.defineTool({
    name: 'todowrite', label: 'TodoWrite', description: 'Update the internal list of steps for this task.',
    parameters: Type.Object({ todos: Type.Array(Type.Object({
      content: Type.String(), status: Type.String(), priority: Type.String(),
    }), { maxItems: 100 }) }),
    executionMode: 'sequential',
    async execute(_id, args) { return textResult(JSON.stringify(args.todos)); },
  });
  const baseShellDescription = (shell.description ?? '').replace(/\(optional,\s*no default timeout\)/i, `(optional, defaults to ${RUNTIME_BUDGETS.pi.defaultShellTimeoutSeconds}s)`);
  const shellDescription = [
    baseShellDescription,
    `Commands default to a ${RUNTIME_BUDGETS.pi.defaultShellTimeoutSeconds}s timeout unless timeout is specified.`,
    piShellEnvironmentHint(),
  ].filter(Boolean).join(' ');
  const wrappedShell = sdk.defineTool({
    ...shell,
    name: 'bash',
    description: shellDescription,
    async execute(id, args, signal, update, ctx) {
      const timeout = piShellTimeoutSeconds(args.timeout);
      const effectiveArgs = timeout !== undefined ? { ...args, timeout } : args;
      return shell.execute(id, effectiveArgs, signal, update, ctx);
    },
  });
  return [...native, wrappedShell, glob, grep, list, webfetch, question, todo];
}

async function fetchPiPage(input: { url: string; format?: string; timeout?: number }, signal?: AbortSignal): Promise<string> {
  const url = new URL(input.url);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use an HTTP or HTTPS page URL without credentials.');
  const deadline = AbortSignal.timeout((input.timeout ?? 30) * 1000);
  const result = await fetch(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline });
  if (!result.ok || !result.body) throw new Error(`The page returned HTTP ${result.status}.`);
  const reader = result.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > FETCH_LIMIT) throw new Error('The web page is too large.');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  const text = Buffer.concat(chunks).toString('utf8');
  const output = input.format !== 'html' && result.headers.get('content-type')?.includes('html') ? analyzeHtml(text).plaintext : text;
  return output.length > TEXT_LIMIT ? `${output.slice(0, TEXT_LIMIT)}\n[output truncated]` : output;
}

function canonicalizeForFingerprint(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalizeForFingerprint);
  if (value && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      sorted[key] = canonicalizeForFingerprint((value as Record<string, unknown>)[key]);
    }
    return sorted;
  }
  return value;
}

function stableToolFingerprint(name: string, input: Record<string, unknown>): string {
  try {
    return `${name}:${JSON.stringify(canonicalizeForFingerprint(input))}`;
  } catch {
    return name;
  }
}

export function piPermissionExtension(review: (name: string, id: string, input: Record<string, unknown>) => Promise<boolean>): ExtensionFactory {
  return pi => {
    let lastFingerprint = '';
    let repeatCount = 0;
    pi.on('agent_start', () => {
      lastFingerprint = '';
      repeatCount = 0;
    });
    pi.on('tool_call', async (event, ctx) => {
      const fingerprint = stableToolFingerprint(event.toolName, event.input);
      if (fingerprint === lastFingerprint) {
        repeatCount++;
        if (repeatCount >= RUNTIME_BUDGETS.pi.doomLoopRepeatThreshold) {
          return {
            block: true,
            reason: `Stopped repeated identical ${event.toolName} tool call after ${repeatCount} attempts. Re-read the previous tool output and try a different approach or ask the user.`,
          };
        }
      } else {
        lastFingerprint = fingerprint;
        repeatCount = 1;
      }
      try {
        ctx.signal?.throwIfAborted();
        const allowed = await review(event.toolName, event.toolCallId, event.input);
        ctx.signal?.throwIfAborted();
        if (allowed) return;
      } catch (error) {
        return { block: true, reason: error instanceof Error ? error.message : 'The action was refused.' };
      }
      return { block: true, reason: 'This action was not approved.' };
    });
  };
}
