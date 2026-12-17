import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildMaskingConfig,
  buildMaskingHash,
  formatPostHogApiError,
  parseArgs,
  selectTargetDestination,
} from './posthog-alert-masking.mjs';

test('builds default 6-hour per-error masking config including app_version', () => {
  const config = buildMaskingConfig();
  assert.deepEqual(config, {
    ttl: 21_600,
    threshold: null,
    hash: "{event.event}|{coalesce(event.properties.source, '')}|{coalesce(event.properties.operation, '')}|{coalesce(event.properties.app_version, '')}|{coalesce(event.properties.diagnostic.code, '')}|{substring(coalesce(event.properties.diagnostic.message, ''), 1, 80)}",
  });

  assert.equal(
    buildMaskingHash({ includeOs: true, includeVersion: false }),
    "{event.event}|{coalesce(event.properties.source, '')}|{coalesce(event.properties.operation, '')}|{coalesce(event.properties.os, '')}|{coalesce(event.properties.diagnostic.code, '')}|{substring(coalesce(event.properties.diagnostic.message, ''), 1, 80)}",
  );
  assert.equal(buildMaskingConfig({ clear: true }), null);
});

test('validates ttl bounds and threshold values', () => {
  assert.throws(() => buildMaskingConfig({ ttl: 30 }), /Invalid --ttl=30/);
  assert.throws(() => buildMaskingConfig({ ttl: 86_401 }), /Invalid --ttl=86401/);
  assert.throws(() => buildMaskingConfig({ threshold: 0 }), /Invalid --threshold=0/);
  assert.equal(buildMaskingConfig({ ttl: 3600, threshold: 20 }).threshold, 20);

  const parsed = parseArgs(['--match=进程崩溃', '--ttl=21600', '--threshold=null', '--hash={event.properties.kind}', '--apply']);
  assert.equal(parsed.match, '进程崩溃');
  assert.equal(parsed.ttl, 21_600);
  assert.equal(parsed.threshold, null);
  assert.equal(parsed.hash, '{event.properties.kind}');
  assert.equal(parsed.apply, true);
  assert.equal(buildMaskingConfig({ ttl: 900, hash: '{event.properties.kind}' }).hash, '{event.properties.kind}');
});

test('selects destination unambiguously by id or substring match and formats missing-scope 403 clearly', () => {
  const destinations = [
    { id: 'fn-1', name: 'StashBase 严重告警 · 进程崩溃', type: 'destination' },
    { id: 'fn-2', name: 'Other Destination', type: 'destination' },
    { id: 'fn-3', name: 'Transform 进程崩溃', type: 'transformation' },
  ];

  assert.equal(selectTargetDestination(destinations, { match: '进程崩溃' }).id, 'fn-1');
  assert.equal(selectTargetDestination(destinations, { id: 'fn-2' }).id, 'fn-2');
  assert.throws(() => selectTargetDestination(destinations, { match: 'missing' }), /No destination name matched/);
  assert.throws(
    () => selectTargetDestination([...destinations, { id: 'fn-4', name: '进程崩溃 2', type: 'destination' }], { match: '进程崩溃' }),
    /Multiple destinations matched/,
  );

  const errMsg = formatPostHogApiError(403, {
    extra: { missing_scopes: ['hog_function:read'] },
  });
  assert.match(errMsg, /hog_function:read/);
  assert.match(errMsg, /hog_function:write/);
});
