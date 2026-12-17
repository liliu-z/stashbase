import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  buildSpikeQuery,
  evaluateSpikes,
  formatSpikeMessage,
  normalizePostHogTimestamp,
  parseArgs,
  parseSpikeRows,
  qualifiesAsSpike,
  readState,
  rowFingerprint,
  writeState,
} from './posthog-crash-spike-alert.mjs';

test('normalizes ClickHouse timestamps into ISO 8601 UTC for PostHog event links', () => {
  assert.equal(normalizePostHogTimestamp('2026-12-17 13:26:40.673000'), '2026-12-17T13:26:40.673Z');
  assert.equal(normalizePostHogTimestamp('2026-12-17 13:26:40'), '2026-12-17T13:26:40Z');
  assert.equal(normalizePostHogTimestamp('2026-12-17T13:26:40.673Z'), '2026-12-17T13:26:40.673Z');
  assert.equal(normalizePostHogTimestamp(''), '');
});

test('qualifies multi-device crashes, volume bursts, and startup failures while ignoring single-device loops', () => {
  const singleDeviceLoop = {
    event: 'application_error',
    source: 'renderer',
    operation: 'uncaught',
    appVersion: '2.22.9',
    code: '',
    message: 'Uncaught TypeError: t.firstElementChild.getBBox is not a function',
    installs: 1,
    total: 47,
  };
  assert.equal(qualifiesAsSpike(singleDeviceLoop), false);

  assert.equal(qualifiesAsSpike({ ...singleDeviceLoop, installs: 3, total: 3 }), true);
  assert.equal(qualifiesAsSpike({ ...singleDeviceLoop, installs: 2, total: 19 }), false);
  assert.equal(qualifiesAsSpike({ ...singleDeviceLoop, installs: 2, total: 20 }), true);

  assert.equal(
    qualifiesAsSpike({ ...singleDeviceLoop, event: 'server_start_failed', installs: 2, total: 2 }),
    true,
  );
  assert.equal(
    qualifiesAsSpike({ ...singleDeviceLoop, event: 'server_start_failed', installs: 1, total: 10 }),
    false,
  );
});

test('enforces 6-hour cooldown per fingerprint and re-escalates only when blast radius doubles', () => {
  const baseRow = {
    event: 'application_error',
    source: 'renderer',
    operation: 'uncaught',
    appVersion: '2.22.10',
    code: '',
    message: 'Uncaught TypeError: boom',
    installs: 3,
    total: 9,
    oses: 'win32,darwin',
    latestUuid: 'uuid-1',
    latestTimestamp: '2026-12-17T13:00:00.000Z',
  };
  const t0 = Date.parse('2026-12-17T13:00:00.000Z');

  // 1st time crossing threshold -> emits new_spike
  const first = evaluateSpikes([baseRow], { version: 1, fingerprints: {} }, { nowMs: t0 });
  assert.equal(first.alerts.length, 1);
  assert.equal(first.alerts[0].reason, 'new_spike');
  assert.equal(first.stateChanged, true);

  // 30 minutes later with 4 devices -> suppressed inside 6h cooldown
  const second = evaluateSpikes(
    [{ ...baseRow, installs: 4, total: 15 }],
    first.nextState,
    { nowMs: t0 + 30 * 60_000 },
  );
  assert.equal(second.alerts.length, 0);
  assert.equal(second.suppressed.length, 1);
  assert.equal(second.stateChanged, false);

  // 1 hour later with 6 devices (doubled from 3 -> 6) -> re-escalates
  const third = evaluateSpikes(
    [{ ...baseRow, installs: 6, total: 30 }],
    second.nextState,
    { nowMs: t0 + 60 * 60_000 },
  );
  assert.equal(third.alerts.length, 1);
  assert.equal(third.alerts[0].reason, 'blast_radius_expanded');
  assert.equal(third.alerts[0].previousInstalls, 3);

  // 6 hours after third alert, still active -> persisting_spike
  const fourth = evaluateSpikes(
    [{ ...baseRow, installs: 6, total: 22 }],
    third.nextState,
    { nowMs: t0 + 60 * 60_000 + 360 * 60_000 },
  );
  assert.equal(fourth.alerts.length, 1);
  assert.equal(fourth.alerts[0].reason, 'persisting_spike');

  // Different version is tracked independently (catches regressions immediately)
  const newerVersion = evaluateSpikes(
    [{ ...baseRow, appVersion: '2.22.11', installs: 3, total: 4 }],
    fourth.nextState,
    { nowMs: t0 + 60 * 60_000 + 365 * 60_000 },
  );
  assert.equal(newerVersion.alerts.length, 1);
  assert.equal(newerVersion.alerts[0].reason, 'new_spike');
  assert.notEqual(rowFingerprint(baseRow), rowFingerprint({ ...baseRow, appVersion: '2.22.11' }));
});

test('formats Feishu escalation message with StashBase keyword, badges, and clickable PostHog event URL', () => {
  const rows = parseSpikeRows([
    [
      'application_error',
      'renderer',
      'uncaught',
      '2.22.10',
      '',
      'Uncaught TypeError: boom',
      6,
      30,
      'win32,darwin',
      '3b3c4872-ab2c-4cc6-bedb-3a81079b31e7',
      '2026-12-17 13:23:52.663000',
    ],
    [
      'server_start_failed',
      'native',
      'startup',
      '2.22.10',
      'EADDRINUSE',
      'Server failed to start',
      2,
      4,
      'darwin',
      '11111111-2222-3333-4444-555555555555',
      '2026-12-17 13:20:00.000000',
    ],
  ]);

  const text = formatSpikeMessage(
    [
      { ...rows[0], reason: 'blast_radius_expanded', previousInstalls: 3 },
      { ...rows[1], reason: 'new_spike', previousInstalls: null },
    ],
    {
      host: 'https://us.posthog.com',
      projectId: '384555',
      dashboardId: '2520647',
      windowMinutes: 60,
      now: new Date('2026-12-17T13:30:00.000Z'),
    },
  );

  assert.match(text, /\[StashBase 崩溃爆发升级\]/);
  assert.match(text, /📈 影响面扩大（3人 → 6人） \[6人\/30次\] renderer\/uncaught · v2\.22\.10 \(win32,darwin\)/);
  assert.match(text, /🚨 启动失败爆发 \[2人\/4次\] native\/startup\/EADDRINUSE · v2\.22\.10 \(darwin\)/);
  assert.match(
    text,
    /https:\/\/us\.posthog\.com\/project\/384555\/events\/3b3c4872-ab2c-4cc6-bedb-3a81079b31e7\/2026-12-17T13%3A23%3A52\.663Z/,
  );
  assert.match(text, /https:\/\/us\.posthog\.com\/project\/384555\/dashboard\/2520647/);
});

test('parses CLI args, builds packaged crash-only HogQL query, and persists state file safely', () => {
  const opts = parseArgs([
    '--window-minutes=45',
    '--cooldown-minutes=360',
    '--min-installs=4',
    '--min-burst-installs=2',
    '--min-burst-occurrences=25',
    '--min-start-failed-installs=2',
    '--state-file=/tmp/spike-state.json',
    '--dry-run',
  ]);
  assert.equal(opts.windowMinutes, 45);
  assert.equal(opts.cooldownMinutes, 360);
  assert.equal(opts.minInstalls, 4);
  assert.equal(opts.minBurstOccurrences, 25);
  assert.equal(opts.dryRun, true);

  const sql = buildSpikeQuery({ windowMinutes: 45 });
  assert.match(sql, /app_distribution = 'packaged'/);
  assert.match(sql, /INTERVAL 45 MINUTE/);
  assert.match(sql, /'uncaught'/);
  assert.match(sql, /event = 'server_start_failed'/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-spike-test-'));
  try {
    const statePath = path.join(tmpDir, 'nested', 'state.json');
    assert.deepEqual(readState(statePath), { version: 1, fingerprints: {} });
    writeState(statePath, { version: 1, fingerprints: { k: { lastAlertedAt: '2026-12-17T13:00:00.000Z', lastInstalls: 3 } } });
    assert.equal(readState(statePath).fingerprints.k.lastInstalls, 3);
    fs.writeFileSync(statePath, '{broken json', 'utf8');
    assert.deepEqual(readState(statePath), { version: 1, fingerprints: {} });
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
