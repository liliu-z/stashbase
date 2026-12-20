import os from 'node:os';
import { diagnosticText } from '../shared/protocols/diagnostics.ts';
import { boundedDiagnosticContext, diagnosticContextSchema, type DiagnosticContext } from '../shared/protocols/http/telemetry.ts';
import type { RequestHandler } from 'express';
import { powerLifecycle } from './power-lifecycle.ts';
import { telemetry } from './telemetry.ts';
import { validHttpRequestId } from '../shared/protocols/http/request-diagnostics.ts';

const REDACTION_FAILURE_MESSAGE = 'client render error omitted: privacy scan failed';

type ClientErrorLogger = {
  warn(message: string): void;
};

type PrepareText = (input: string) => string | null;

function stringField(body: Record<string, unknown>, key: string, fallback = ''): string {
  return typeof body[key] === 'string' ? body[key] : fallback;
}

export function redactClientErrorText(input: string, homeDir = os.homedir()): string {
  let text = diagnosticText(input, 16_000);
  if (homeDir) {
    const normalizedHome = homeDir.replace(/\\/g, '/');
    text = text.replaceAll(homeDir, '[HOME]');
    if (normalizedHome !== homeDir) text = text.replaceAll(normalizedHome, '[HOME]');
  }
  return text;
}

/**
 * Treat every renderer-supplied field as sensitive before logging it to disk.
 */
export function prepareClientErrorLog(
  input: unknown,
  {
    now = () => new Date(),
    prepareText = redactClientErrorText,
  }: {
    now?: () => Date;
    prepareText?: PrepareText;
  } = {},
): string {
  const body = input && typeof input === 'object'
    ? input as Record<string, unknown>
    : {};
  const message = stringField(body, 'message', '(no message)');
  const at = stringField(body, 'at', now().toISOString());
  const stack = stringField(body, 'stack');
  const componentStack = stringField(body, 'componentStack');
  const url = stringField(body, 'url');
  const raw =
    `client render error @ ${at} (${url}): ${message}`
    + (stack ? `\n${stack}` : '')
    + (componentStack ? `\nComponent stack:${componentStack}` : '');
  try {
    const prepared = prepareText(raw);
    return typeof prepared === 'string' ? prepared : REDACTION_FAILURE_MESSAGE;
  } catch {
    return REDACTION_FAILURE_MESSAGE;
  }
}

function isSuspendTransportDisconnect(operation: string, context: DiagnosticContext | undefined): boolean {
  if (!powerLifecycle.isSuspendWindow()) return false;
  if (operation === 'http-transport') return true;
  if ((operation === 'attachment' || operation === 'upload') && context?.reason === 'fetch_failed') return true;
  return operation === 'agent-connection' && context?.close_reason === 'socket_closed' && context.was_clean === false;
}

export function createClientErrorHandler(logger: ClientErrorLogger): RequestHandler {
  return (req, res) => {
    const body = req.body && typeof req.body === 'object' ? req.body as Record<string, unknown> : {};
    const operation = ['render', 'uncaught', 'unhandled-rejection', 'http-transport', 'http-response', 'startup', 'native', 'agent-connection', 'folder-picker', 'app-update', 'upload', 'attachment', 'docx-preview', 'pdf-preview', 'resource', 'workspace-session', 'project-lifecycle'].includes(String(body.operation))
      ? String(body.operation) : 'render';
    const context = diagnosticContextSchema.safeParse(boundedDiagnosticContext(body.context));
    const parsedContext = context.success ? context.data : undefined;
    const severity = body.severity === 'warning' ? 'warning' : 'error';
    if (!isSuspendTransportDisconnect(operation, parsedContext)) {
      const errorContext = { source: 'renderer' as const, operation,
        ...(validHttpRequestId(body.request_id) ? { request_id: body.request_id } : {}),
        ...(parsedContext?.turn_id ? { turn_id: parsedContext.turn_id } : {}), ...(parsedContext ? { context: parsedContext } : {}) };
      if (severity === 'warning') telemetry.captureWarning(body, errorContext);
      else telemetry.captureError(body, errorContext);
    }
    logger.warn(prepareClientErrorLog(req.body));
    res.json({ ok: true });
  };
}
