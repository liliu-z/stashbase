import { isFailedToolStatus, type ToolFailureEvidence } from './agent-tool-failure.ts';

export type JsonObject = Record<string, unknown>;
export type JsonRpcId = string | number;
export type CodexTurnStatus = 'completed' | 'interrupted' | 'failed' | 'inProgress';

export function codexTurnStatus(value: unknown): CodexTurnStatus | '' {
  switch (value) {
    case 'completed':
    case 'interrupted':
    case 'failed':
    case 'inProgress':
      return value;
    case 'cancelled':
    case 'canceled':
      return 'interrupted';
    case 'error':
      return 'failed';
    default:
      return '';
  }
}

export interface ThreadItem {
  type?: unknown;
  id?: unknown;
  [key: string]: unknown;
}
export function toolStartFromItem(item: ThreadItem): { id: string; name: string; input: JsonObject } | null {
  const type = stringValue(item.type);
  const id = stringValue(item.id);
  if (!type || !id) return null;
  switch (type) {
    case 'commandExecution':
      return {
        id,
        name: 'Bash',
        input: {
          command: stringValue(item.command),
          cwd: stringValue(item.cwd),
          // Codex's app-server classifies shell work (read/list/search) as
          // well as carrying the literal command. Preserve that structured
          // data so the renderer can show an activity trace instead of only
          // a generic "Bash" status.
          actions: Array.isArray(item.commandActions) ? item.commandActions : [],
        },
      };
    case 'fileChange':
      return { id, name: 'File change', input: { changes: item.changes ?? [] } };
    case 'mcpToolCall':
      return {
        id,
        name: `${stringValue(item.server) || 'mcp'}:${stringValue(item.tool) || 'tool'}`,
        input: objectValue(item.arguments),
      };
    case 'dynamicToolCall':
      return {
        id,
        name: [stringValue(item.namespace), stringValue(item.tool)].filter(Boolean).join(':') || 'tool',
        input: objectValue(item.arguments),
      };
    case 'webSearch':
      return { id, name: 'Web search', input: { query: stringValue(item.query) } };
    default:
      return null;
  }
}

export function toolResultFromItem(item: ThreadItem): { id: string; content: string; isError: boolean; failure?: ToolFailureEvidence } | null {
  const type = stringValue(item.type);
  const id = stringValue(item.id);
  if (!type || !id) return null;
  const status = stringValue(item.status);
  const failed = isFailedToolStatus(status);
  const result = (content: string, isError: boolean, evidence: ToolFailureEvidence = {}) => ({
    id, content, isError, ...(isError ? { failure: { status, ...evidence } } : {}),
  });
  switch (type) {
    case 'commandExecution': {
      const rawExit = item.exitCode ?? item.exit_code;
      const exitCode = typeof rawExit === 'number' && Number.isSafeInteger(rawExit) ? rawExit : undefined;
      return result(stringValue(item.aggregatedOutput ?? item.aggregated_output) || exitSummary(exitCode),
        failed || (exitCode !== undefined && exitCode !== 0), { exitCode, error: item.error });
    }
    case 'fileChange':
      return result(stringifyCodexValue(item.changes ?? []), failed, { error: item.error });
    case 'mcpToolCall': {
      const error = item.error;
      return result(error ? stringifyCodexValue(error) : stringifyCodexValue(item.result), !!error || failed, { error });
    }
    case 'dynamicToolCall': {
      const items = item.contentItems ?? item.content_items;
      const isError = item.success === false || failed;
      // On an explicitly failed dynamic call, the first text item can carry
      // the failure explanation. Keep the complete display payload intact.
      const text = isError && Array.isArray(items) ? items.map(objectValue).find(entry =>
        ['inputText', 'input_text', 'text'].includes(stringValue(entry.type)) && typeof entry.text === 'string')?.text : undefined;
      return result(stringifyCodexValue(items ?? []), isError, { error: item.error, text: typeof text === 'string' ? text : undefined });
    }
    case 'webSearch':
      return result(stringifyCodexValue(item.action ?? ''), false);
    default:
      return null;
  }
}

export function objectValue(value: unknown): JsonObject {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as JsonObject : {};
}

export function stringValue(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function exitSummary(value: unknown): string {
  return typeof value === 'number' ? `Command exited with code ${value}.` : '';
}

export function rpcError(value: unknown): Error {
  if (value && typeof value === 'object') {
    const obj = value as JsonObject;
    const message = stringValue(obj.message);
    if (message) return new Error(message);
  }
  return new Error('Codex app-server request failed.');
}

export function errorFromUnknown(err: unknown): Error {
  return err instanceof Error ? err : new Error(String(err));
}

export function httpError(status: number, message: string): Error & { status: number } {
  return Object.assign(new Error(message), { status });
}

export function stringifyCodexValue(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
