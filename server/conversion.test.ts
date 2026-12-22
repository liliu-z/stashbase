import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  INDEX_EXCLUDED_DIRS,
  isRetrievalEligibleDirectoryPath,
  isRetrievalEligiblePath,
  shouldIndexFilePath,
} from './indexable.ts';
import { closeStateDb } from './state-db.ts';

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

test('path eligibility applies hidden exclusions to both direct and prepared formats', () => {
  assert.equal(isRetrievalEligiblePath('report.pdf'), true);
  assert.equal(isRetrievalEligiblePath('recordings/interview.wav'), true);
  assert.equal(isRetrievalEligiblePath('.private/report.pdf'), false);
  assert.equal(isRetrievalEligiblePath('docs/.cache/interview.wav'), false);
  assert.equal(isRetrievalEligibleDirectoryPath('docs'), true);
  assert.equal(isRetrievalEligibleDirectoryPath('.private'), false);
  assert.equal(isRetrievalEligibleDirectoryPath('docs/.cache'), false);
  assert.equal(shouldIndexFilePath('note.md'), true);
  assert.equal(shouldIndexFilePath('report.pdf'), false, 'prepared sources are not direct-text index inputs');
});

test('conversion discovery skips project directories excluded from indexing', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-conversion-discovery-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  try {
    const { discoverNewSources } = await import('./conversion.ts');
    fs.writeFileSync(path.join(root, 'visible.pdf'), 'visible');
    for (const directory of INDEX_EXCLUDED_DIRS) {
      const excluded = path.join(root, directory);
      fs.mkdirSync(excluded, { recursive: true });
      fs.writeFileSync(path.join(excluded, 'hidden.pdf'), 'hidden');
    }

    const originalReaddirSync = fs.readdirSync;
    fs.readdirSync = (() => {
      throw new Error('conversion discovery used synchronous directory I/O');
    }) as typeof fs.readdirSync;
    const discovered: string[] = [];
    try {
      await discoverNewSources(root, {
        kind: 'discovery_test',
        lane: 'light',
        cost: 0,
        matches: (name: string) => name.endsWith('.pdf'),
        derivedNote: (absPath: string) => `${absPath}.md`,
        convert: async () => undefined,
        cleanupDerived: () => undefined,
      }, (absPath) => discovered.push(path.relative(root, absPath)));
    } finally {
      fs.readdirSync = originalReaddirSync;
    }

    assert.deepEqual(discovered, ['visible.pdf']);
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('reconciliation attempts an updated managed extractor once and preserves explicit cancellation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-extractor-recovery-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const {
    cancelAllConversions,
    discoverCandidateSources,
    getConversionCompletion,
    isConversionPending,
    maybeConvert,
    TransientConversionError,
  } = await import('./conversion.ts');
  const { clearRecord, markCancelled } = await import('./conversion-status.ts');
  const { getConversionStatus } = await import('./state-db.ts');
  const source = path.join(root, 'failed.pdf');
  const cancelled = path.join(root, 'cancelled.pdf');
  fs.writeFileSync(source, 'source');
  fs.writeFileSync(cancelled, 'cancelled');
  t.after(() => { clearRecord(source); clearRecord(cancelled); });
  let version = 'fixture-v1';
  let installed = true;
  let transient = false;
  const installing = deferred();
  const installation = deferred();
  const attempts: string[] = [];
  const versionsAtNativeStart: Array<string | undefined> = [];
  const spec = {
    kind: 'fixture_extract',
    lane: 'light' as const,
    cost: 0,
    extractor: {
      version: async () => version,
      prepare: async (_signal: AbortSignal, yieldLane: (until: Promise<void>) => Promise<void>) => {
        if (!installed) {
          installing.resolve();
          await yieldLane(installation.promise);
        }
        return version;
      },
    },
    matches: (name: string) => name.endsWith('.pdf'),
    derivedNote: (name: string) => `${name}.md`,
    convert: async () => {
      attempts.push(version);
      versionsAtNativeStart.push(getConversionStatus(source)?.extractorVersion);
      if (transient) throw new TransientConversionError('Extractor interrupted');
      throw new Error('Extractor stopped');
    },
  };
  await maybeConvert(source, spec);
  markCancelled(cancelled);
  await discoverCandidateSources([source, cancelled], spec);
  assert.deepEqual(attempts, ['fixture-v1']);

  version = 'fixture-v2';
  installed = false;
  try {
    await discoverCandidateSources([source, cancelled], spec);
    await installing.promise;
    assert.equal(getConversionStatus(source)?.extractorVersion, 'fixture-v1', 'installation cannot consume the native attempt');
    await cancelAllConversions(100);
    closeStateDb();
    assert.equal(getConversionStatus(source)?.extractorVersion, 'fixture-v1');
    assert.deepEqual(attempts, ['fixture-v1']);
  } finally {
    installation.resolve();
  }
  installed = true;
  transient = true;
  await discoverCandidateSources([source, cancelled], spec);
  await getConversionCompletion(source);
  assert.equal(isConversionPending(source), false);
  assert.equal(getConversionStatus(source)?.extractorVersion, 'fixture-v1', 'a known interruption preserves the earlier failure');
  assert.equal(getConversionStatus(source)?.attempts, 1);

  transient = false;
  await Promise.all([
    discoverCandidateSources([source, cancelled], spec),
    discoverCandidateSources([source, cancelled], spec),
  ]);
  await getConversionCompletion(source);
  assert.equal(isConversionPending(source), false);
  assert.equal(getConversionStatus(source)?.extractorVersion, version);
  assert.equal(getConversionStatus(cancelled)?.status, 'cancelled');
  closeStateDb();
  await discoverCandidateSources([source, cancelled], spec);
  assert.deepEqual(attempts, ['fixture-v1', 'fixture-v2', 'fixture-v2']);
  assert.deepEqual(versionsAtNativeStart, [undefined, 'fixture-v2', 'fixture-v2']);
});

test('user cancellation publishes a durable fence before releasing queued work', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-queued-cancel-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { cancelConversionAndWait, discoverCandidateSources, maybeConvert } = await import('./conversion.ts');
  const { clearRecord } = await import('./conversion-status.ts');
  const { getConversionStatus } = await import('./state-db.ts');
  const source = path.join(root, 'waiting.pdf');
  fs.writeFileSync(source, 'fixture');
  t.after(() => clearRecord(source));
  const spec = {
    kind: 'cancel-fixture',
    lane: 'light' as const,
    cost: 0,
    matches: () => true,
    derivedNote: (name: string) => `${name}.md`,
    convert: async () => assert.fail('cancelled work must not run'),
  };
  const queued = maybeConvert(source, spec);
  assert.ok(queued);
  const retiring = cancelConversionAndWait(source);
  assert.equal(getConversionStatus(source)?.status, 'cancelled');
  await discoverCandidateSources([source], spec);
  assert.equal(await retiring, true);
  await queued;
  closeStateDb();
  assert.equal(getConversionStatus(source)?.status, 'cancelled');
  assert.equal(maybeConvert(source, spec), null);
});

test('a draining conversion preserves a later user cancellation', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-cancel-draining-'));
  const { cancelConversionAndWait, maybeConvert } = await import('./conversion.ts');
  const { clearRecord } = await import('./conversion-status.ts');
  const { getConversionStatus } = await import('./state-db.ts');
  const source = path.join(root, 'report.pdf');
  const derived = path.join(root, 'report.md');
  const started = deferred();
  const finishConversion = deferred();
  t.after(() => {
    finishConversion.resolve();
    clearRecord(source);
    fs.rmSync(root, { recursive: true, force: true });
  });
  fs.writeFileSync(source, 'fixture');
  const spec = {
    kind: 'draining-fixture', lane: 'light' as const, cost: 0,
    matches: () => true, derivedNote: () => derived,
    convert: async () => { started.resolve(); await finishConversion.promise; },
  };
  const running = maybeConvert(source, spec);
  assert.ok(running);
  await started.promise;
  const interruption = cancelConversionAndWait(source, 'source-change');
  const cancelled = cancelConversionAndWait(source);
  finishConversion.resolve();
  assert.deepEqual(await Promise.all([interruption, cancelled]), [true, true]);
  assert.equal(getConversionStatus(source)?.status, 'cancelled');
  assert.equal(maybeConvert(source, spec), null);
});

test('format dispatch shares one recursive discovery pass', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-conversion-dispatch-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  try {
    const { discoverConvertibleSources } = await import('./conversion-dispatch.ts');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'main.ts'), 'export {};');
    fs.mkdirSync(path.join(root, 'node_modules'));
    fs.writeFileSync(path.join(root, 'node_modules', 'hidden.pdf'), 'hidden');

    const promises = fs.promises as typeof fs.promises & {
      readdir: (...args: unknown[]) => Promise<unknown>;
    };
    const originalReaddir = promises.readdir;
    let readdirCalls = 0;
    promises.readdir = (async (...args: unknown[]) => {
      readdirCalls += 1;
      return (originalReaddir as (...inner: unknown[]) => Promise<unknown>)(...args);
    }) as typeof promises.readdir;
    try {
      await discoverConvertibleSources(root);
    } finally {
      promises.readdir = originalReaddir;
    }

    assert.equal(readdirCalls, 2, 'root and visible src should each be read once');
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('stale final output is invalidated synchronously when conversion is queued', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-conversion-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  try {
    const { maybeConvert } = await import('./conversion.ts');
    const source = path.join(root, 'report.docx');
    const derived = path.join(root, 'report.html');
    const runGate = deferred();
    fs.writeFileSync(source, 'source');
    fs.writeFileSync(derived, 'stale derived output');
    fs.utimesSync(derived, new Date(1_000), new Date(1_000));
    fs.utimesSync(source, new Date(2_000), new Date(2_000));

    const completion = maybeConvert(source, {
      kind: 'test_extract',
      lane: 'light',
      cost: 0,
      matches: (name: string) => name.endsWith('.docx'),
      derivedNote: () => derived,
      convert: async () => {
        await runGate.promise;
        fs.writeFileSync(derived, '<p>fresh searchable text</p>');
      },
      cleanupDerived: () => fs.rmSync(derived, { force: true }),
    });

    assert.ok(completion);
    assert.equal(fs.existsSync(derived), false);
    runGate.resolve();
    await completion;
    assert.equal(fs.readFileSync(derived, 'utf8'), '<p>fresh searchable text</p>');
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('filesystem-root folder paths retain one separator', async () => {
  const { runWithFolderRoot, toSourcePath } = await import('./folder.ts');
  const { filesystemPath } = await import('./filesystem-path.ts');
  const filesystemRoot = path.parse(process.cwd()).root;
  const child = path.resolve(filesystemRoot, 'nested', 'report.docx');
  assert.equal(filesystemPath.relative(filesystemRoot, child), 'nested/report.docx');
  assert.equal(filesystemPath.join(filesystemRoot, 'nested/report.docx'), filesystemPath.absolute(child));
  await runWithFolderRoot(filesystemRoot, () => {
    assert.equal(toSourcePath('nested/report.docx'), filesystemPath.absolute(child));
  });
  if (process.platform === 'win32') {
    assert.equal(filesystemPath.equal(child, filesystemPath.absolute(child).toUpperCase()), true);
  }
});

test('file operations cancel queued/running conversion work and await release', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-file-guard-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  const source = path.join(root, 'report.docx');
  const secondSource = path.join(root, 'second.docx');
  const queuedSource = path.join(root, 'queued.docx');
  const gate = deferred();
  fs.writeFileSync(source, 'source');
  fs.writeFileSync(secondSource, 'source');
  fs.writeFileSync(queuedSource, 'source');
  try {
    const { cancelConversionAndWait, getScheduledConversion, maybeConvert } = await import('./conversion.ts');
    const { runWithFolderRoot } = await import('./folder.ts');
    const { filesystemPath } = await import('./filesystem-path.ts');
    const { prepareFileOperation } = await import('./file-operation-guard.ts');
    const spec = {
      kind: 'guard_test',
      lane: 'light',
      cost: 0,
      matches: (name: string) => name.endsWith('.docx'),
      derivedNote: (absPath: string) => `${absPath}.html`,
      convert: async (absPath: string, _onProgress?: unknown, signal?: AbortSignal) => {
        await Promise.race([
          gate.promise,
          new Promise<never>((_resolve, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
          }),
        ]);
        fs.writeFileSync(`${absPath}.html`, '<p>done</p>');
      },
      cleanupDerived: (absPath: string) => fs.rmSync(`${absPath}.html`, { force: true }),
    } as const;
    const completion = maybeConvert(source, spec);
    const secondCompletion = maybeConvert(secondSource, spec);
    const queuedCompletion = maybeConvert(queuedSource, spec);
    assert.ok(completion);
    assert.ok(secondCompletion);
    assert.ok(queuedCompletion);
    for (let attempt = 0; attempt < 10 && getScheduledConversion(source)?.state !== 'running'; attempt += 1) {
      await tick();
    }
    assert.equal(getScheduledConversion(source)?.state, 'running');
    assert.equal(getScheduledConversion(queuedSource)?.state, 'queued');
    if (process.platform === 'win32') {
      assert.equal(filesystemPath.canonicalRelative(root, 'REPORT.DOCX'), 'report.docx');
    }
    assert.equal(await runWithFolderRoot(root, () => prepareFileOperation('report.docx')), true);
    assert.equal(getScheduledConversion(source), null);
    assert.equal(await runWithFolderRoot(root, () => prepareFileOperation('queued.docx')), true);
    assert.equal(getScheduledConversion(queuedSource), null);
    await cancelConversionAndWait(secondSource, 'file-operation');
    gate.resolve();
    await Promise.all([completion, secondCompletion, queuedCompletion]);
  } finally {
    gate.resolve();
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test('preparation completes once its derived text is written and is immediately readable', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-derived-projection-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  const source = path.join(root, 'meeting.wav');
  const derived = path.join(root, 'meeting.md');
  fs.writeFileSync(source, 'old source bytes');
  try {
    const { isConversionTextUnavailable, maybeConvert } = await import('./conversion.ts');
    const completion = maybeConvert(source, {
      kind: 'bound_hash_test',
      lane: 'heavy',
      cost: 1,
      matches: () => true,
      derivedNote: () => derived,
      derivedReady: () => true,
      convert: async () => { fs.writeFileSync(derived, 'timestamped transcript'); },
      cleanupDerived: () => fs.rmSync(derived, { force: true }),
    });
    assert.ok(completion);
    await completion;
    const { getConversionStatus } = await import('./state-db.ts');
    assert.equal(getConversionStatus(source), undefined);
    assert.equal(isConversionTextUnavailable(source), false);
    assert.equal(fs.readFileSync(derived, 'utf8'), 'timestamped transcript');
  } finally {
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a full disk records its remedy, holds queued work, and resumes once there is room', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-disk-full-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { discoverCandidateSources, getConversionCompletion, isConversionPending, maybeConvert } = await import('./conversion.ts');
  const { PREPARATION_DISK_FULL_ERROR } = await import('../shared/protocols/http/index-status.ts');
  const { clearRecord, stoppedConversion } = await import('./conversion-status.ts');
  let free = 0;
  t.mock.method(fs, 'statfsSync', () => ({ bavail: free, bsize: 1 }));
  const [first, queued] = ['first.pdf', 'queued.pdf'].map((name) => path.join(root, name));
  fs.writeFileSync(first, 'first disk-full source');
  fs.writeFileSync(queued, 'queued disk-full source');
  t.after(() => { clearRecord(first); clearRecord(queued); });
  const ran: string[] = [];
  let prepared = 0;
  const spec = {
    kind: 'disk_full_test',
    lane: 'light' as const,
    cost: 0,
    matches: (name: string) => name.endsWith('.pdf'),
    derivedNote: (source: string) => `${source}.md`,
    extractor: {
      version: async () => 'v1',
      prepare: async () => { prepared += 1; return 'v1'; },
    },
    convert: async (source: string) => {
      ran.push(path.basename(source));
      if (free === 0) throw new Error('pdf_extract exit 1: [pdf_extract] pymupdf failed: [WinError 112] There is not enough space on the disk');
      fs.writeFileSync(`${source}.md`, 'searchable text');
    },
    cleanupDerived: (source: string) => fs.rmSync(`${source}.md`, { force: true }),
  };
  await maybeConvert(first, spec);
  await maybeConvert(queued, spec);
  assert.deepEqual(ran, ['first.pdf'], 'later work waits without running the extractor');
  assert.equal(prepared, 1, 'later work does not prepare or download an extractor onto a full disk');
  for (const source of [first, queued]) assert.equal(stoppedConversion(source)?.lastError, PREPARATION_DISK_FULL_ERROR);

  await discoverCandidateSources([first, queued], spec);
  assert.deepEqual(ran, ['first.pdf'], 'a scan while the disk is still full retries nothing');

  free = 2 * 1024 ** 3;
  await discoverCandidateSources([first, queued], spec);
  await Promise.all([getConversionCompletion(first), getConversionCompletion(queued)]);
  assert.equal(isConversionPending(first), false);
  assert.equal(isConversionPending(queued), false);
  assert.deepEqual(ran.sort(), ['first.pdf', 'first.pdf', 'queued.pdf'], 'freed space needs no Reprocess per file');
  assert.equal(stoppedConversion(first), undefined);
  assert.equal(stoppedConversion(queued), undefined);
});

test('discoverCandidateSources checks freshness asynchronously and yields on time slices', async (t) => {
  const { discoverCandidateSources } = await import('./conversion.ts');
  const { createEventLoopYielder } = await import('./indexable.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-conv-async-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fresh = path.join(root, 'fresh.pdf');
  const freshDerived = path.join(root, 'fresh.pdf.md');
  const stale = path.join(root, 'stale.pdf');
  fs.writeFileSync(fresh, 'pdf');
  fs.writeFileSync(freshDerived, 'extracted <!-- done -->');
  fs.writeFileSync(stale, 'pdf');

  const syncStatPaths: string[] = [];
  const origStatSync = fs.statSync;
  t.mock.method(fs, 'statSync', (...args: Parameters<typeof fs.statSync>) => {
    syncStatPaths.push(String(args[0]));
    return origStatSync(...args);
  });
  const asyncStatPaths: string[] = [];
  const origStatAsync = fs.promises.stat;
  t.mock.method(fs.promises, 'stat', (...args: Parameters<typeof fs.promises.stat>) => {
    asyncStatPaths.push(String(args[0]));
    return origStatAsync(...args);
  });

  const queued: string[] = [];
  await discoverCandidateSources(
    [fresh, stale],
    {
      kind: 'pdf_extract',
      lane: 'heavy',
      cost: 100,
      matches: (name: string) => name.endsWith('.pdf'),
      derivedNote: (source: string) => `${source}.md`,
      completeMarker: { text: '<!-- done -->', tailBytes: 64 },
      convert: async () => undefined,
    },
    (abs) => queued.push(abs),
  );
  assert.ok(!syncStatPaths.includes(freshDerived), 'derived freshness must not use synchronous fs.statSync');
  assert.ok(asyncStatPaths.includes(freshDerived) && asyncStatPaths.includes(fresh),
    'derived freshness must use async fs.promises.stat');
  assert.deepEqual(queued, [stale]);

  // Time-slice yielder yields well before the entry-count bound when time advances.
  let now = 100;
  t.mock.method(performance, 'now', () => now);
  const maybeYield = createEventLoopYielder(10_000, 20);
  assert.equal(maybeYield(), undefined);
  now = 125;
  const yielded = maybeYield();
  assert.ok(yielded instanceof Promise, 'elapsed slice yields before entry count bound');
  await yielded;
  assert.equal(maybeYield(), undefined, 'slice clock resets after yielding');
});

test('missing extractor environment trips per-kind breaker, suppresses repeat warnings, and retries on interactive reprocess', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-env-unavailable-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const { EnvironmentUnavailableConversionError, maybeConvert } = await import('./conversion.ts');
  const { clearRecord, stoppedConversion } = await import('./conversion-status.ts');
  const { setLogErrorReporter } = await import('./log.ts');
  const [first, second, third] = ['a.jpg', 'b.jpg', 'c.jpg'].map((name) => path.join(root, name));
  for (const source of [first, second, third]) fs.writeFileSync(source, 'img');
  t.after(() => {
    setLogErrorReporter(() => {});
    clearRecord(first);
    clearRecord(second);
    clearRecord(third);
  });

  const warnings: string[] = [];
  setLogErrorReporter((scope, args, level) => {
    if (scope === 'conversion' && level === 'warn') warnings.push(String(args[0] ?? ''));
  });

  let available = false;
  const ran: string[] = [];
  const remedy = 'OCR engine is not installed. Run `pnpm setup:python-extract` and restart StashBase.';
  const spec = {
    kind: 'ocr_breaker_test',
    lane: 'light' as const,
    cost: 0,
    matches: (name: string) => name.endsWith('.jpg'),
    derivedNote: (source: string) => `${source}.md`,
    convert: async (source: string) => {
      ran.push(path.basename(source));
      if (!available) throw new EnvironmentUnavailableConversionError(remedy);
      fs.writeFileSync(`${source}.md`, 'extracted text');
    },
    cleanupDerived: (source: string) => fs.rmSync(`${source}.md`, { force: true }),
  };

  await maybeConvert(first, spec);
  await maybeConvert(second, spec);
  await maybeConvert(third, spec);
  assert.deepEqual(ran, ['a.jpg'], 'subsequent images fail fast without spawning the missing OCR extractor');
  assert.equal(warnings.length, 1, 'only the first missing-environment failure emits a warning');
  for (const source of [first, second, third]) {
    assert.equal(stoppedConversion(source)?.lastError, remedy);
  }

  // An explicit interactive retry re-probes the environment.
  available = true;
  clearRecord(first);
  await maybeConvert(first, spec, { urgency: 'interactive' });
  assert.deepEqual(ran, ['a.jpg', 'a.jpg']);
  assert.equal(stoppedConversion(first), undefined);
});

test('automatic folder discovery and queueing skip standalone image files', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-image-skip-folder-'));
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const images = ['photo.png', 'scan.jpg', 'shot.jpeg', 'banner.webp'].map((name) => {
    const abs = path.join(root, name);
    fs.writeFileSync(abs, 'fake image bytes');
    return abs;
  });

  const { discoverConvertibleSources, queueConvertibleSource } = await import('./conversion-dispatch.ts');
  const { getInFlightConversions } = await import('./conversion.ts');
  const { readAll } = await import('./conversion-status.ts');

  await discoverConvertibleSources(root);
  for (const image of images) {
    assert.equal(queueConvertibleSource(image), false);
  }
  assert.deepEqual(getInFlightConversions(root), []);
  const status = readAll();
  for (const image of images) {
    assert.equal(status[image], undefined);
  }
});

test('discoverCandidateSources caps eager background queueing while skipping already-fresh sources', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-eager-cap-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const files = ['fresh.pdf', 'a.pdf', 'b.pdf', 'c.pdf', 'd.pdf'].map((name) => {
    const abs = path.join(root, name);
    fs.writeFileSync(abs, '%PDF-1.7\n');
    return abs;
  });
  // Make fresh.pdf already have a newer derived note so it does not consume budget.
  const freshNote = `${files[0]}.md`;
  const future = new Date(Date.now() + 10_000);
  fs.writeFileSync(freshNote, 'already extracted');
  fs.utimesSync(freshNote, future, future);

  const { discoverCandidateSources } = await import('./conversion.ts');
  const queued: string[] = [];
  const budget = { remaining: 2 };
  await discoverCandidateSources(
    files,
    {
      kind: 'eager_cap_test',
      lane: 'heavy',
      cost: 0,
      matches: (name) => name.endsWith('.pdf'),
      derivedNote: (abs) => `${abs}.md`,
      convert: async () => undefined,
    },
    (abs) => { queued.push(path.basename(abs)); },
    budget,
  );

  assert.deepEqual(queued, ['a.pdf', 'b.pdf']);
  assert.equal(budget.remaining, 0);
});

test('audio files stay out of automatic discovery and run only via explicit startOnDemandTranscription', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-audio-dispatch-'));
  const previousDataRoot = process.env.STASHBASE_LOCAL_DATA_ROOT;
  process.env.STASHBASE_LOCAL_DATA_ROOT = path.join(root, 'data');
  const wav = path.join(root, 'interview.wav');
  const mp3 = path.join(root, 'music.mp3');
  const txt = path.join(root, 'notes.txt');
  fs.writeFileSync(wav, 'RIFFwav');
  fs.writeFileSync(mp3, 'MP3bytes');
  fs.writeFileSync(txt, 'hello');

  const { discoverConvertibleSources, queueConvertibleSource, startOnDemandTranscription } = await import('./conversion-dispatch.ts');
  const { getAudioTranscriptionProgress } = await import('./audio-transcription.ts');
  const { getInFlightConversions } = await import('./conversion.ts');
  const { clearRecord, markCancelled, readAll } = await import('./conversion-status.ts');
  const { filesystemPath } = await import('./filesystem-path.ts');

  t.after(() => {
    clearRecord(wav);
    clearRecord(mp3);
    closeStateDb();
    if (previousDataRoot == null) delete process.env.STASHBASE_LOCAL_DATA_ROOT;
    else process.env.STASHBASE_LOCAL_DATA_ROOT = previousDataRoot;
    fs.rmSync(root, { recursive: true, force: true });
  });

  await discoverConvertibleSources(root);
  assert.equal(queueConvertibleSource(wav), false);
  assert.equal(queueConvertibleSource(mp3), false);
  assert.deepEqual(getInFlightConversions(root), []);
  assert.equal(startOnDemandTranscription(txt), null);

  // Explicit transcription works for compressed formats too and fails cleanly when model is missing.
  const mp3Task = startOnDemandTranscription(mp3);
  assert.ok(mp3Task);
  await mp3Task;
  assert.equal(readAll()[filesystemPath.absolute(mp3)]?.status, 'failed');

  // Explicit transcription clears prior cancellation and cleans up transient progress on exit.
  markCancelled(wav);
  const task = startOnDemandTranscription(wav);
  assert.ok(task);
  await task;
  assert.equal(getAudioTranscriptionProgress(wav), undefined);
  assert.equal(readAll()[filesystemPath.absolute(wav)]?.status, 'failed');

  // Re-transcribe on an already-ready WAV with a fresh derived note must clear the derived note
  // and bypass the blob cache rather than returning null (which caused HTTP 415 on re-transcribe).
  const { registerDerivedSource, derivedNoteFor } = await import('./derived-store.ts');
  const { currentPreparedTextPathAsync } = await import('./conversion-dispatch.ts');
  const { AUDIO_COMPLETE_MARKER } = await import('./audio-transcription.ts');
  const { markDone } = await import('./conversion-status.ts');
  registerDerivedSource(wav);
  const existingNote = derivedNoteFor(wav);
  fs.mkdirSync(path.dirname(existingNote), { recursive: true });
  fs.writeFileSync(existingNote, `[00:00] Old transcript\n\n${AUDIO_COMPLETE_MARKER}\n`);
  const futureSec = (Date.now() + 60_000) / 1000;
  fs.utimesSync(existingNote, futureSec, futureSec);
  markDone(wav);
  assert.ok(await currentPreparedTextPathAsync(wav, 'interview.wav'));

  const reprocessTask = startOnDemandTranscription(wav);
  assert.ok(reprocessTask, 're-transcribing a ready recording must enqueue work rather than returning null');
  assert.equal(await currentPreparedTextPathAsync(wav, 'interview.wav'), null, 're-transcribe clears prior derived note before conversion');
  await reprocessTask;
});
