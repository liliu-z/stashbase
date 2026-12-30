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
import { createProjectMcpServer } from '../mcp/project-server.ts';
import { createProjectOperations } from './project-operations/index.ts';
import { currentAgentProjectFolder, withAgentProjectScope } from './project-request-scope.ts';
import { attributedAgentSession } from './agent-session-registry.ts';
import { runWithWindowId } from './folder.ts';
import { analyzeHtml } from './html.ts';
import { isDerivedNoteName } from './format.ts';
import { appDataRoot } from './local-data.ts';
import { agentCliPath } from './agent-cli.ts';
import { isPathWithinWorkspace, isProtectedProjectWriteTarget } from './agent-file-permissions.ts';
import { filesystemPath } from './filesystem-path.ts';
import { readPiPdf } from './pi-attachments.ts';
import { rasterImageType } from './raster-image.ts';

const exec = promisify(execFile);
const TEXT_LIMIT = 64 * 1024;
const FETCH_LIMIT = 5 * 1024 * 1024;
const BINARY_SNIFF_BYTES = 8 * 1024;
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

/** Execute against the exact absolute path supplied by the permission hook.
 * Passing a file URL prevents Pi's home/Unicode path conveniences from
 * interpreting the approved spelling as a different path. */
async function approvedPiFileInput<T extends { path: string }>(folder: string, input: T, write: boolean): Promise<T> {
  const resolved = approvedPiNativePath(folder, input.path);
  if (write && await isProtectedProjectWriteTarget(resolved, folder)) {
    throw new Error('This workspace directory is protected in StashBase and cannot be modified.');
  }
  // Pi's native read tool searches alternate spellings for missing files.
  // Only allow it to read when the approved spelling itself exists.
  if (!write) await fs.promises.access(resolved, fs.constants.R_OK);
  return { ...input, path: pathToFileURL(resolved).href };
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
        return textResult(content);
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
 * instead of dumping garbled ZIP/binary bytes into model context. */
export async function assertPiNativeReadable(resolvedPath: string, signal?: AbortSignal): Promise<void> {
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
    return; // Missing or non-openable paths fall through to approvedPiFileInput's standard error.
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size === 0) return;
    const head = Buffer.alloc(Math.min(stat.size, BINARY_SNIFF_BYTES));
    const { bytesRead } = await handle.read(head, 0, head.length, 0);
    const sample = head.subarray(0, bytesRead);
    const image = rasterImageType(sample);
    if (image && image !== 'image/avif') return;
    if (sample.includes(0)) {
      throw new Error(`Cannot read binary file "${path.basename(resolvedPath)}" with the raw read tool. Use stashbase_read_file for supported project documents.`);
    }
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
  question(id: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, string> | undefined>;
}): Promise<ToolDefinition[]> {
  const [sdk, { Type }] = await Promise.all([import('@earendil-works/pi-coding-agent'), import('typebox')]);
  const { folder, home } = options;
  const shellOptions = {
    exposeSessionEnvironment: false,
    spawnHook: (context: { command: string; cwd: string; env: NodeJS.ProcessEnv }) => ({
      ...context, env: piChildEnvironment(home),
    }),
  };
  const shell = process.platform === 'win32'
    ? sdk.createPowerShellToolDefinition(folder, shellOptions) : sdk.createBashToolDefinition(folder, shellOptions);
  const read = sdk.createReadToolDefinition(folder);
  const write = sdk.createWriteToolDefinition(folder);
  const edit = sdk.createEditToolDefinition(folder);
  const native = [sdk.defineTool({ ...read, description: `${read.description} PDFs are sent as complete file attachments up to 8 MiB and 100 pages, without line offsets. For DOCX, spreadsheets, PPTX, and audio/video files, call stashbase_read_file instead.`, async execute(id, args, signal, update, ctx) {
    const resolved = approvedPiNativePath(folder, args.path);
    if (fileCapabilitiesForPath(resolved)?.id === 'pdf') return readPiPdf(resolved, signal);
    await assertPiNativeReadable(resolved, signal);
    return read.execute(id, await approvedPiFileInput(folder, args, false), signal, update, ctx);
  } }), sdk.defineTool({ ...write, async execute(id, args, signal, update, ctx) {
    return write.execute(id, await approvedPiFileInput(folder, args, true), signal, update, ctx);
  } }), sdk.defineTool({ ...edit, async execute(id, args, signal, update, ctx) {
    return edit.execute(id, await approvedPiFileInput(folder, args, true), signal, update, ctx);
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
  const shellDescription = [shell.description, piShellEnvironmentHint()].filter(Boolean).join(' ');
  return [...native, sdk.defineTool({ ...shell, name: 'bash', description: shellDescription }), glob, grep, list, webfetch, question, todo];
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

export function piPermissionExtension(review: (name: string, id: string, input: Record<string, unknown>) => Promise<boolean>): ExtensionFactory {
  return pi => {
    pi.on('tool_call', async (event, ctx) => {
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
