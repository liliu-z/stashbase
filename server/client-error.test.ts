import assert from 'node:assert/strict';
import test from 'node:test';
import { createClientErrorHandler, prepareClientErrorLog, redactClientErrorText } from './client-error.ts';
import { powerLifecycle } from './power-lifecycle.ts';
import { telemetry } from './telemetry.ts';

test('renderer HTTP errors keep a validated correlation independently of the reporting request', (t) => {
  const captures: unknown[][] = [];
  t.mock.method(telemetry, 'captureError', (...args: unknown[]) => captures.push(args));
  const handler = createClientErrorHandler({ warn() {} });
  const requestId = '11111111-1111-4111-8111-111111111111';
  for (const request_id of [requestId, 'private-invalid-header']) handler({
    body: { operation: 'http-transport', message: 'Failed to fetch', request_id,
      context: { method: 'GET', route: '/api/projects', elapsed_ms: 15000 } },
  } as never, { json() { return this; } } as never, (() => {}) as never);
  assert.equal((captures[0][1] as { request_id: string }).request_id, requestId);
  assert.equal((captures[1][1] as { request_id?: string }).request_id, undefined);
});

test('renderer client errors respect explicit warning severity without polluting application_error', (t) => {
  const errors: unknown[][] = [];
  const warnings: unknown[][] = [];
  t.mock.method(telemetry, 'captureError', (...args: unknown[]) => errors.push(args));
  t.mock.method(telemetry, 'captureWarning', (...args: unknown[]) => warnings.push(args));
  const handler = createClientErrorHandler({ warn() {} });
  handler({
    body: { operation: 'resource', severity: 'warning', message: 'Resource loading or decoding failed: IMG', context: { action: 'IMG' } },
  } as never, { json() { return this; } } as never, (() => {}) as never);
  handler({
    body: { operation: 'render', message: 'Unexpected render crash' },
  } as never, { json() { return this; } } as never, (() => {}) as never);
  assert.equal(warnings.length, 1);
  assert.equal((warnings[0][1] as { operation: string }).operation, 'resource');
  assert.equal(errors.length, 1);
  assert.equal((errors[0][1] as { operation: string }).operation, 'render');
});

test('renderer errors are redacted before entering the application log', () => {
  const homeDir = process.platform === 'win32'
    ? 'C:\\Users\\Sensitive User'
    : '/Users/Sensitive User';
  const separator = process.platform === 'win32' ? '\\' : '/';
  const secrets = {
    message: 'message-secret-value',
    stack: 'stack-secret-value',
    component: 'component-secret-value',
    query: 'query-secret-value',
  };

  const output = prepareClientErrorLog({
    message: `render failed token=${secrets.message}`,
    stack: `at render (${homeDir}${separator}private${separator}view.tsx) password=${secrets.stack}`,
    componentStack: `\nComponent apiKey=${secrets.component}`,
    url: `http://127.0.0.1:8090/?access_token=${secrets.query}`,
    at: '2026-08-11T12:00:00.000Z',
  }, {
    prepareText: (text) => redactClientErrorText(text, homeDir),
  });

  assert.match(output, /^client render error @ 2026-08-11T12:00:00\.000Z/);
  assert.match(output, /\[credential\]/);
  assert.equal(output.includes(homeDir), false);
  for (const secret of Object.values(secrets)) assert.equal(output.includes(secret), false);
});

test('renderer error logging fails closed and still acknowledges the sink request', () => {
  const warnings: string[] = [];
  let response: unknown;
  const handler = createClientErrorHandler({ warn: (message) => warnings.push(message) });

  handler({
    body: { message: 'token=must-not-reach-the-log' },
  } as never, {
    json(value: unknown) {
      response = value;
      return this;
    },
  } as never, (() => {}) as never);

  assert.deepEqual(response, { ok: true });
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].includes('must-not-reach-the-log'), false);

  const rejected = prepareClientErrorLog({ message: 'raw-private-value' }, {
    prepareText: () => null,
  });
  assert.equal(rejected, 'client render error omitted: privacy scan failed');
  assert.equal(rejected.includes('raw-private-value'), false);
});

test('attachment and upload diagnostics preserve bounded file metadata and filter suspend fetch drops', (t) => {
  const errors: unknown[][] = [];
  const warnings: unknown[][] = [];
  t.mock.method(telemetry, 'captureError', (...args: unknown[]) => errors.push(args));
  t.mock.method(telemetry, 'captureWarning', (...args: unknown[]) => warnings.push(args));
  let suspended = false;
  t.mock.method(powerLifecycle, 'isSuspendWindow', () => suspended);
  const handler = createClientErrorHandler({ warn() {} });
  const requestId = '22222222-2222-4222-8222-222222222222';

  handler({
    body: {
      operation: 'attachment',
      message: 'Failed to fetch',
      name: 'TypeError',
      request_id: requestId,
      context: {
        action: 'drop_chat',
        method: 'POST',
        route: '/api/agent/attach',
        reason: 'fetch_failed',
        elapsed_ms: 42,
        file_count: 2,
        total_bytes: 1024,
        max_file_bytes: 1024,
        zero_byte_files: 1,
        file_extensions: Array.from({ length: 12 }, (_, i) => `.ext${i}`),
        file_mime_types: ['application/pdf', '(empty)'],
        unreadable_files: 0,
      },
    },
  } as never, { json() { return this; } } as never, (() => {}) as never);

  assert.equal(errors.length, 1);
  const ctx = (errors[0][1] as { request_id: string; context: Record<string, unknown> });
  assert.equal(ctx.request_id, requestId);
  assert.equal(ctx.context.file_count, 2);
  assert.equal((ctx.context.file_extensions as string[]).length, 10);

  suspended = true;
  handler({
    body: {
      operation: 'attachment',
      message: 'Failed to fetch',
      request_id: requestId,
      context: { reason: 'fetch_failed' },
    },
  } as never, { json() { return this; } } as never, (() => {}) as never);
  handler({
    body: {
      operation: 'attachment',
      severity: 'warning',
      message: 'Failed to fetch',
      request_id: requestId,
      context: { reason: 'file_unreadable', unreadable_files: 1, unreadable_error: 'NotReadableError: denied' },
    },
  } as never, { json() { return this; } } as never, (() => {}) as never);

  // Suspend window suppresses transport fetch_failed drops, but still records unreadable local files.
  assert.equal(errors.length, 1);
  assert.equal(warnings.length, 1);
  assert.equal((warnings[0][1] as { context: Record<string, unknown> }).context.reason, 'file_unreadable');
});
