import './__tests__/isolated-home.ts';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { telemetryEventSchema, type TelemetryEvent } from '../shared/protocols/http/telemetry.ts';
import {
  DEFAULT_DERIVED_MAX_BYTES,
  derivedDir,
  derivedNoteFor,
  enforceDerivedStoreBudget,
  registerDerivedSource,
} from './derived-store.ts';
import {
  clearFolderPreparationPolicy,
  getFolderPreparationPolicy,
  resetPreparationPolicyCache,
} from './preparation-policy.ts';
import {
  classifyPreparedTextGap,
  getFolderPreparationPause,
  resetPreparationDiagnosticsForTests,
} from './preparation-diagnostics.ts';
import {
  AUTO_PREPARE_PAUSE_THRESHOLD,
  continueFolderPreparation,
  deferFolderPreparation,
  discoverConvertibleSources,
  MAX_OPEN_RETRY_ATTEMPTS,
  OPEN_RETRY_COOLDOWN_MS,
  prepareConvertibleSource,
  resetConversionDispatchForTests,
  STREAM_BATCH_SIZE,
} from './conversion-dispatch.ts';
import { isConversionPending } from './conversion.ts';
import { clearRecord, getFailedConversionRecord, markFailed } from './conversion-status.ts';
import { grepFolder } from './retrieval/grep.ts';
import { createTelemetry } from './telemetry.ts';
import type { AppConfigFile } from './app-config.ts';

function writeFileSized(filePath: string, bytes: number, mtimeSec = 1_700_000_000): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, Buffer.alloc(bytes, 0x61));
  fs.utimesSync(filePath, mtimeSec, mtimeSec);
}

test('derived store defaults to 2 GiB and never evicts currently active project files', (t) => {
  assert.equal(DEFAULT_DERIVED_MAX_BYTES, 2 * 1024 * 1024 * 1024);
  const dir = derivedDir();
  fs.rmSync(dir, { recursive: true, force: true });
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const inactive = path.join('/inactive-proj', 'old.pdf');
  const activeA = path.join('/active-proj', 'a.pdf');
  const activeB = path.join('/active-proj', 'b.pdf');
  for (const src of [inactive, activeA, activeB]) registerDerivedSource(src);

  writeFileSized(derivedNoteFor(inactive), 4_000, 1_700_000_001);
  writeFileSized(derivedNoteFor(activeA), 6_000, 1_700_000_002);
  writeFileSized(derivedNoteFor(activeB), 6_000, 1_700_000_003);

  const result = enforceDerivedStoreBudget({
    maxBytes: 10_000,
    targetBytes: 8_500,
    isActiveSource: (abs) => abs.includes('/active-proj/'),
  });

  // Inactive source is evicted, while active sources stay intact even above maxBytes.
  assert.equal(result.evictedInactiveSources, 1);
  assert.equal(result.evictedActiveSources, 0);
  assert.equal(fs.existsSync(derivedNoteFor(inactive)), false);
  assert.equal(fs.existsSync(derivedNoteFor(activeA)), true);
  assert.equal(fs.existsSync(derivedNoteFor(activeB)), true);
  assert.equal(result.activeBytesAfter, 12_000);
});

test('large queue (> threshold) asks before queueing, persists Skip, and resumes on Continue', async (t) => {
  assert.equal(STREAM_BATCH_SIZE, 100);
  assert.equal(AUTO_PREPARE_PAUSE_THRESHOLD, 1_000);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-large-queue-'));
  t.after(() => {
    clearFolderPreparationPolicy(root);
    resetPreparationPolicyCache();
    resetPreparationDiagnosticsForTests();
    resetConversionDispatchForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const files = Array.from({ length: 6 }, (_, i) => path.join(root, `doc-${i + 1}.pdf`));
  for (const file of files) fs.writeFileSync(file, '%PDF-1.4\n');

  const queued: string[] = [];
  const first = await discoverConvertibleSources(root, files, {
    batchSize: 2,
    pauseThreshold: 4,
    queueConversion: (abs) => queued.push(abs),
  });

  // 0 queued before user confirms!
  assert.equal(first.queuedNow, 0);
  assert.equal(queued.length, 0);
  assert.equal(first.pause?.reason, 'large_queue');
  assert.equal(first.pause?.remainingCount, 6);
  assert.equal(getFolderPreparationPause(root)?.reason, 'large_queue');

  // Gap classifier attributes skipped files cleanly as eager_cap.
  const gap = classifyPreparedTextGap({
    sourceAbs: files[0]!,
    folderRoot: root,
    isConversionPending: false,
    diskFull: false,
    activeDerivedAtBudget: false,
  });
  assert.equal(gap.reason, 'eager_cap');

  // User clicks Skip -> persisted as on_demand, future scans queue 0 and never re-prompt large_queue.
  const deferred = deferFolderPreparation(root);
  assert.equal(deferred?.reason, 'on_demand_skipped');
  assert.equal(getFolderPreparationPolicy(root), 'on_demand');

  resetPreparationPolicyCache();
  assert.equal(getFolderPreparationPolicy(root), 'on_demand');

  const afterSkip = await discoverConvertibleSources(root, files, {
    batchSize: 2,
    pauseThreshold: 4,
    queueConversion: (abs) => queued.push(abs),
  });
  assert.equal(afterSkip.queuedNow, 0);
  assert.equal(afterSkip.pause?.reason, 'on_demand_skipped');
  assert.equal(queued.length, 0);

  // Search discloses skipped unprepared files with exact reason counts and samples.
  const search = await grepFolder('needle', root, { caseStrict: false, wholeWord: false });
  assert.equal(search.skippedUnpreparedCount, 6);
  assert.equal(search.diagnostics?.skippedUnpreparedTotal, 6);
  assert.equal(search.diagnostics?.skippedByReason.eager_cap, 6);
  assert.equal(search.diagnostics?.sampleSkippedPaths.length, 5);

  // User clicks Prepare all -> policy flips to approved and batch streaming begins.
  const approvedSummary = await continueFolderPreparation(root, {
    batchSize: 2,
    pauseThreshold: 4,
    queueConversion: (abs) => queued.push(abs),
  });
  assert.equal(getFolderPreparationPolicy(root), 'approved');
  assert.equal(approvedSummary.pause, null);
  assert.equal(approvedSummary.queuedNow, 2);
  assert.equal(approvedSummary.hasMoreToStream, true);
  assert.equal(approvedSummary.skippedEagerCap, 4);
  assert.equal(queued.length, 2);
});

test('new preparation and search telemetry events validate and redact credential-like paths', () => {
  const sampleEvents: TelemetryEvent[] = [
    {
      event: 'project_folder_inventory',
      trigger: 'folder_open',
      folder_path: '/Users/noor/Projects/api_key=sk-secret123456789012/docs',
      total_visible_files: 42,
      searchable_files: 30,
      by_format: {
        direct_text: 10,
        delimited: 2,
        spreadsheet: 1,
        pdf: 12,
        docx: 5,
        image: 8,
        audio_video: 0,
        other_text: 3,
        other_binary: 1,
      },
      excluded_dirs_skipped: 1,
      sample_excluded_dirs: ['vendor'],
      special_skipped: { symlink: 0, cloud_placeholder: 1, unreadable_dir: 0 },
      convertible_total: 17,
      ready_count: 10,
      queued_now: 7,
      already_in_flight: 0,
      failed_count: 0,
      cancelled_count: 0,
      skipped_eager_cap: 0,
      skipped_budget_cap: 0,
      active_evicted_count: 0,
      inactive_evicted_count: 0,
      inventory_ms: 12,
      cleanup_ms: 2,
      discovery_ms: 5,
      total_ms: 19,
      folder_derived_bytes: 1024,
      total_derived_bytes: 2048,
      derived_disk_free_bytes: 50_000_000_000,
    },
    {
      event: 'preparation_wave_finished',
      folder_path: '/Users/noor/Projects/wiki',
      trigger: 'folder_open',
      outcome: 'completed',
      batches_run: 2,
      files_attempted: 10,
      files_succeeded: 9,
      files_failed: 1,
      files_cancelled: 0,
      by_format: { pdf: { succeeded: 6, failed: 1 }, docx: { succeeded: 3, failed: 0 } },
      failed_by_kind: { empty_text: 1 },
      source_bytes_total: 5_000_000,
      extracted_bytes_total: 120_000,
      folder_derived_bytes_after: 120_000,
      total_derived_bytes_after: 240_000,
      derived_disk_free_bytes: 50_000_000_000,
      evicted_inactive_count: 0,
      evicted_active_count: 0,
      wall_ms: 3_200,
      work_ms: 2_900,
      max_file_ms: 950,
      slowest_file_path: '/Users/noor/Projects/wiki/big.pdf',
      sample_failed_paths: [{ path: '/Users/noor/Projects/wiki/scan.pdf', kind: 'empty_text' }],
      remaining_unprepared: 0,
    },
    {
      event: 'project_search_observed',
      origin: 'agent',
      runtime: 'stashbase',
      folder_path: '/Users/noor/Projects/wiki',
      elapsed_ms: 22,
      scanned_files: 15,
      matched_files: 0,
      total_matches: 0,
      file_name_matches: 0,
      truncated: false,
      skipped_unprepared_total: 2,
      skipped_by_reason: { conversion_in_flight: 2 },
      sample_skipped_paths: [{ path: 'cookbook.pdf', reason: 'conversion_in_flight' }],
    },
    {
      event: 'prepared_text_unavailable',
      surface: 'project_read',
      format: 'pdf',
      reason: 'eager_cap',
      origin: 'agent',
      runtime: 'stashbase',
      folder_path: '/Users/noor/Projects/wiki',
      file_path: '/Users/noor/Projects/wiki/cookbook.pdf',
      enqueued_on_demand: true,
    },
    {
      event: 'preparation_user_action',
      action: 'defer_large_queue',
      folder_path: '/Users/noor/Projects/wiki',
      remaining_count: 1420,
    },
  ];

  for (const raw of sampleEvents) {
    const parsed = telemetryEventSchema.safeParse(raw);
    assert.equal(parsed.success, true, `expected schema acceptance for ${raw.event}`);
  }

  let stored: AppConfigFile = {};
  const service = createTelemetry({
    available: true,
    projectToken: 'phc_test',
    host: 'https://telemetry.invalid',
    version: '2.22.5',
    distribution: 'source',
    os: 'darwin',
    read: () => structuredClone(stored),
    write: (next) => { stored = structuredClone(next); },
    fetch: async () => new Response(null, { status: 500 }),
  });

  service.capture(sampleEvents[0]!);
  const queued = stored.telemetry?.queue?.[0];
  assert.ok(queued && queued.event.event === 'project_folder_inventory');
  assert.ok(!queued.event.folder_path.includes('sk-secret123456789012'));
  assert.ok(queued.event.folder_path.includes('[credential]'));
  service.close('host_shutdown');
});

test('opening a failed PDF retries silently within bounded attempts and skips non-retryable failures', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-open-retry-'));
  const encrypted = path.join(root, 'locked.pdf');
  const maxed = path.join(root, 'maxed.pdf');
  const cooling = path.join(root, 'cooling.pdf');
  for (const file of [encrypted, maxed, cooling]) fs.writeFileSync(file, '%PDF-1.4\n');
  t.after(() => {
    for (const file of [encrypted, maxed, cooling]) clearRecord(file);
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Encrypted PDF is not retried on open.
  markFailed(encrypted, 'pdf_extract exit 1: password required / encrypted PDF');
  assert.equal(prepareConvertibleSource(encrypted, encrypted), true);
  assert.equal(isConversionPending(encrypted), false);

  // A file that already hit MAX_OPEN_RETRY_ATTEMPTS is not retried again on open.
  for (let i = 0; i < MAX_OPEN_RETRY_ATTEMPTS; i++) markFailed(maxed, 'pdf_extract exit 1: transient');
  assert.equal(getFailedConversionRecord(maxed)?.attempts, MAX_OPEN_RETRY_ATTEMPTS);
  assert.equal(prepareConvertibleSource(maxed, maxed), true);
  assert.equal(isConversionPending(maxed), false);

  // Attempt 2 within the cooldown window is not immediately retried again.
  markFailed(cooling, 'pdf_extract exit 1: transient');
  markFailed(cooling, 'pdf_extract exit 1: transient');
  assert.equal(getFailedConversionRecord(cooling)?.attempts, 2);
  const now = Date.parse(getFailedConversionRecord(cooling)!.lastAttemptAt);
  assert.equal(prepareConvertibleSource(cooling, cooling, now + OPEN_RETRY_COOLDOWN_MS - 10_000), true);
  assert.equal(isConversionPending(cooling), false);
});

test('discovery queues DOCX and small PDFs ahead of large scanned PDFs regardless of path order', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-size-priority-'));
  t.after(() => {
    resetPreparationDiagnosticsForTests();
    resetConversionDispatchForTests();
    fs.rmSync(root, { recursive: true, force: true });
  });

  // Alphabetically first file is a 6 MiB large PDF; smaller PDF and DOCX come later alphabetically.
  const largePdf = path.join(root, 'a-giant-scan.pdf');
  const smallPdf = path.join(root, 'z-short-memo.pdf');
  const docx = path.join(root, 'm-notes.docx');
  fs.writeFileSync(largePdf, Buffer.alloc(6 * 1024 * 1024, 0x25));
  fs.writeFileSync(smallPdf, '%PDF-1.4\nsmall\n');
  fs.writeFileSync(docx, 'PK small docx');

  const queued: string[] = [];
  await discoverConvertibleSources(root, [largePdf, docx, smallPdf], {
    batchSize: 2,
    pauseThreshold: 100,
    queueConversion: (abs) => queued.push(path.basename(abs)),
  });

  // Batch of 2 takes DOCX first and the small PDF second, deferring the 6 MiB scan to a later wave.
  assert.deepEqual(queued, ['m-notes.docx', 'z-short-memo.pdf']);
});
