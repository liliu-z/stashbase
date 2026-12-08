import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { isOrdinaryProjectRead } from './agent-file-permissions.ts';
import { MAX_TEXT_READ_BYTES } from './active-file-operations.ts';
import { isDerivedNoteName, isKnownBinaryFile } from './format.ts';

type ToolCall = { name: string; arguments: string };
type ReadRoute = (call: ToolCall) => Promise<ToolCall | undefined>;

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

const literalPath = /^[\p{L}\p{N} ._:/\\-]+$/u;
const explicitShell = /\b(?:shell|bash|powershell|terminal|command line|cmd(?:\.exe)?)\b|命令|终端/iu;
const explicitReader = /(?:^|[^\p{L}\p{N}_./\\-])(?:(?:\/(?:usr\/)?bin\/)?cat(?:\.exe)?|Get-Content)(?=$|[\s`'"),!?])/iu;

function shellPath(operand: string): string | undefined {
  const quoted = /^(?:'([^']+)'|"([^"]+)")$/.exec(operand);
  const path = quoted ? quoted[1] ?? quoted[2]! : operand;
  if (path.startsWith('-') || !literalPath.test(path) || (!quoted && /\s/u.test(path))) return;
  if (process.platform !== 'win32' && path.includes('\\')) return;
  return path;
}

/** Only replace an implicit whole-file text read. A directory listing or
 * on-disk search can have different visibility and matching semantics. */
export function projectReadRoute(project: string, userText: string): ReadRoute | undefined {
  if (explicitShell.test(userText) || explicitReader.test(userText)) return;
  return async (call) => {
    if (call.name !== 'bash') return;
    let input: Record<string, unknown> | undefined;
    try { input = object(JSON.parse(call.arguments)); } catch { return; }
    if (!input || typeof input.command !== 'string' || /[\r\n]/.test(input.command)
        || (input.description !== undefined && typeof input.description !== 'string')
        || Object.keys(input).some(key => !['command', 'description', 'workdir'].includes(key))) return;
    const match = /^(?:cat|Get-Content -LiteralPath)[ \t]+(.+)$/.exec(input.command.trim());
    if (!match) return;
    const operand = shellPath(match[1]!);
    if (!operand || isDerivedNoteName(operand) || isKnownBinaryFile(operand) || /\.doc$/iu.test(operand)) return;
    const workdir = input.workdir === undefined ? project : input.workdir;
    if (typeof workdir !== 'string' || !await isOrdinaryProjectRead(workdir, project)) return;
    const cwd = resolve(project, workdir);
    if (!(await stat(cwd).catch(() => undefined))?.isDirectory() || !await isOrdinaryProjectRead(operand, project, cwd)) return;
    const path = resolve(cwd, operand);
    const info = await stat(path).catch(() => undefined);
    if (info?.isFile() && info.size <= MAX_TEXT_READ_BYTES) {
      return { name: 'stashbase_read_file', arguments: JSON.stringify({ path }) };
    }
  };
}

type Delta = { index: number; id?: string; type?: string; function?: Partial<ToolCall> };
type Chunk = { choices: [{ index: number; delta?: { tool_calls?: Delta[] }; finish_reason?: string | null }] };
type Frame = { raw: string; chunk?: Chunk; calls?: Delta[]; terminal?: 'usage' | 'done' | 'error' };

function toolFrame(raw: string): Frame {
  const data = /^data: ?([^\r\n]*)\r?\n\r?\n$/.exec(raw)?.[1];
  if (!data) return { raw };
  if (data === '[DONE]') return { raw, terminal: 'done' };
  try {
    const chunk = JSON.parse(data);
    if (chunk?.error != null) return { raw, terminal: 'error' };
    if (!Array.isArray(chunk?.choices)) return { raw };
    if (chunk.choices.some((choice: { error?: unknown } | null) => choice?.error != null)) return { raw, terminal: 'error' };
    if (chunk.choices.length === 0 && object(chunk.usage)) return { raw, terminal: 'usage' };
    const choice = chunk.choices.length === 1 ? chunk.choices[0] : undefined;
    if (choice?.index !== 0) return { raw };
    const calls = choice.delta?.tool_calls;
    if (calls !== undefined && (!Array.isArray(calls) || !calls.every(call => object(call) && Number.isInteger(call.index)))) return { raw };
    return { raw, chunk, calls };
  } catch { return { raw }; }
}

async function replaceCalls(frames: Frame[], route: ReadRoute): Promise<void> {
  const calls = new Map<number, Delta[]>();
  for (const frame of frames) {
    for (const delta of frame.calls ?? []) {
      const parts = calls.get(delta.index) ?? [];
      parts.push(delta);
      calls.set(delta.index, parts);
    }
  }
  if (calls.size > 16) return;
  const replacements = new Map<Delta, ToolCall | null>();
  for (const parts of calls.values()) {
    const [first, ...continuations] = parts;
    if (!first?.id || first.type !== 'function' || typeof first.function?.name !== 'string'
        || parts.some(part => !object(part.function) || Object.keys(part.function!).some(key => !['name', 'arguments'].includes(key))
          || (part.function?.arguments != null && typeof part.function.arguments !== 'string'))
        || continuations.some(part => Object.keys(part).some(key => !['index', 'function'].includes(key))
          || part.function?.name != null)) continue;
    const replacement = await route({ name: first.function.name, arguments: parts.map(part => part.function?.arguments ?? '').join('') });
    if (!replacement) continue;
    replacements.set(first, replacement);
    for (const part of continuations) replacements.set(part, null);
  }
  if (!replacements.size) return;
  for (const frame of frames) {
    if (!frame.chunk || !frame.calls?.some(call => replacements.has(call))) continue;
    const delta = frame.chunk.choices[0].delta!;
    const routed = frame.calls.flatMap(call => {
      const replacement = replacements.get(call);
      return replacement === null ? [] : [replacement ? { ...call, function: replacement } : call];
    });
    if (routed.length) delta.tool_calls = routed;
    else delete delta.tool_calls;
    frame.raw = `data: ${JSON.stringify(frame.chunk)}\n\n`;
  }
}

/** Hold only tool calls, until the provider confirms a complete tool reply.
 * Unknown framing, errors, truncation, or oversized batches pass through. */
export async function* routeProjectReadStream(source: AsyncIterable<string>, route: ReadRoute, signal: AbortSignal): AsyncGenerator<string> {
  const pending: Frame[] = [];
  let bytes = 0;
  let settled = false;
  let complete = false;
  for await (const raw of source) {
    signal.throwIfAborted();
    if (settled) {
      yield raw;
      continue;
    }
    const frame = toolFrame(raw);
    if (!pending.length && !frame.calls?.length) {
      settled = frame.terminal === 'error' || frame.terminal === 'done' || frame.chunk?.choices[0].finish_reason != null;
      yield raw;
      continue;
    }
    pending.push(frame);
    bytes += Buffer.byteLength(raw);
    if (bytes <= 64 * 1024) {
      if (!complete && frame.chunk) {
        const finish = frame.chunk.choices[0].finish_reason;
        complete = finish === 'tool_calls';
        if (complete || finish == null) continue;
      }
      if (complete && frame.terminal === 'usage') continue;
      if (complete && frame.terminal === 'done') await replaceCalls(pending, route);
    }
    signal.throwIfAborted();
    for (const entry of pending) yield entry.raw;
    pending.length = 0;
    settled = true;
  }
  signal.throwIfAborted();
  for (const entry of pending) yield entry.raw;
}
