import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import test from 'node:test';
import { extractorAssetName } from '../shared/extractor-runtime.ts';
import { extractorInstallDirName } from './extractor-runtime.ts';
import {
  extractPdfTextInWorker,
  isNativePdfExtractorFallbackActive,
  isUnavailablePdfExtractorError,
  toWindowsLongPath,
} from './pdf.ts';
import { formatPdfTextItems } from './pdf-worker.ts';
import { classifyPreparationFailureKind } from './preparation-diagnostics.ts';

const REPORT_PDF = path.resolve('scripts/fixtures/manual-test/template/project-a/sources/report.pdf');
const EXTERNAL_REPORT_PDF = path.resolve('scripts/fixtures/manual-test/template/drop-files/external-report.pdf');
const SCANNED_PDF = path.resolve('scripts/fixtures/manual-test/template/project-a/sources/scanned.pdf');

test('formatPdfTextItems preserves spaces, line breaks, and paragraph gaps', () => {
  const text = formatPdfTextItems([
    { str: 'Hello', transform: [12, 0, 0, 12, 10, 100], width: 28, height: 12, hasEOL: false },
    { str: 'world', transform: [12, 0, 0, 12, 44, 100], width: 28, height: 12, hasEOL: true },
    { str: 'Second line', transform: [12, 0, 0, 12, 10, 86], width: 60, height: 12, hasEOL: false },
    { str: 'Next paragraph', transform: [12, 0, 0, 12, 10, 56], width: 80, height: 12, hasEOL: false },
  ]);
  assert.equal(text, 'Hello world\nSecond line\n\nNext paragraph');
});

test('isUnavailablePdfExtractorError detects Windows Application Control policy blocks across locales', () => {
  assert.equal(
    isUnavailablePdfExtractorError(
      '[pdf_extract] pymupdf failed: [WinError 4551] Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert',
    ),
    true,
  );
  assert.equal(
    isUnavailablePdfExtractorError(
      'OSError: An Application Control policy has blocked this file.',
    ),
    true,
  );
  assert.equal(
    isUnavailablePdfExtractorError("ModuleNotFoundError: No module named 'pymupdf'"),
    true,
  );
  assert.equal(
    isUnavailablePdfExtractorError('[pdf_extract] pymupdf failed: document is encrypted / needs_pass'),
    false,
  );
});

test('preparation failure classification maps policy/spawn errors and scanned fallback errors accurately', () => {
  assert.equal(
    classifyPreparationFailureKind('[pdf_extract] pymupdf failed: [WinError 4551] Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert'),
    'env_unavailable',
  );
  assert.equal(
    classifyPreparationFailureKind('Could not start the PDF extraction process.'),
    'env_unavailable',
  );
  assert.equal(
    classifyPreparationFailureKind('PDF has no extractable text layer; OCR is unavailable because the native PDF/OCR runtime could not start.'),
    'empty_text',
  );
});

test('extractPdfTextInWorker extracts text from real PDFs and respects cancellation', async () => {
  assert.equal(isNativePdfExtractorFallbackActive(), false);
  const progressPages: number[] = [];
  const extracted = await extractPdfTextInWorker(REPORT_PDF, (progress) => {
    if (progress.phase === 'extracting' && progress.currentPage) progressPages.push(progress.currentPage);
  });
  assert.equal(extracted.hasText, true);
  assert.ok(extracted.pageCount >= 1);
  assert.ok(progressPages.includes(1));
  assert.match(extracted.markdown, /^# report\n\n<!-- stashbase-pdf-page: 1 -->/m);

  const reportBytes = await fs.readFile(REPORT_PDF);
  const fromBytes = await extractPdfTextInWorker(REPORT_PDF, undefined, undefined, { bytes: reportBytes });
  assert.equal(fromBytes.hasText, true);
  assert.equal(fromBytes.markdown, extracted.markdown);

  const scanned = await extractPdfTextInWorker(SCANNED_PDF);
  assert.equal(scanned.hasText, false);
  assert.equal(scanned.markdown, '');

  await assert.rejects(
    extractPdfTextInWorker(REPORT_PDF, undefined, AbortSignal.abort()),
    { name: 'TransientConversionError' },
  );
});

async function runPackagedFallbackScenario(mode: 'winerror-4551' | 'spawn-unknown', t: test.TestContext): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), `stashbase-pdf-fallback-${mode}-`));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const resources = path.join(root, 'resources');
  const data = path.join(root, 'data');
  const manifest = {
    schema: 1,
    version: '1.0.0',
    platform: process.platform,
    arch: process.arch,
    asset: extractorAssetName('1.0.0', process.platform, process.arch),
    sha256: 'b'.repeat(64),
    sizeBytes: 1,
  };
  await fs.mkdir(path.join(resources, 'python'), { recursive: true });
  await fs.writeFile(path.join(resources, 'python', 'extractor-runtime.json'), JSON.stringify(manifest));
  const installed = path.join(data, 'ext', extractorInstallDirName(manifest.sha256));
  await fs.mkdir(installed, { recursive: true });
  await fs.writeFile(path.join(installed, 'installed.json'), JSON.stringify({ sha256: manifest.sha256 }));
  await fs.writeFile(
    path.join(installed, process.platform === 'win32' ? 'stashbase-extract.exe' : 'stashbase-extract'),
    'fixture',
  );

  await promisify(execFile)(process.execPath, [
    '--import', 'tsx', '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import fs from 'node:fs';
      import { EventEmitter } from 'node:events';
      import { syncBuiltinESMExports } from 'node:module';
      import { PassThrough } from 'node:stream';

      let spawnCount = 0;
      childProcess.spawn = () => {
        spawnCount += 1;
        const proc = Object.assign(new EventEmitter(), {
          stderr: new PassThrough(),
          stdout: new PassThrough(),
          exitCode: null,
          signalCode: null,
        });
        setImmediate(() => {
          if (${JSON.stringify(mode)} === 'spawn-unknown') {
            const err = Object.assign(new Error('spawn UNKNOWN'), { code: 'UNKNOWN', errno: -4094 });
            proc.emit('error', err);
          } else {
            proc.exitCode = 1;
            proc.stderr.write('[pdf_extract] pymupdf failed: [WinError 4551] Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert\\n');
            proc.emit('exit', 1, null);
            proc.emit('close', 1, null);
          }
        });
        return proc;
      };
      syncBuiltinESMExports();

      const { PDF_SPEC, isNativePdfExtractorFallbackActive } = await import('./server/pdf.ts');
      const host = await import('./server/python-host.ts');
      try {
        await PDF_SPEC.extractor.prepare();
        assert.equal(isNativePdfExtractorFallbackActive(), false);

        // First PDF hits the OS policy / spawn block, trips the breaker, and succeeds via JS fallback.
        const first = await PDF_SPEC.convert(${JSON.stringify(REPORT_PDF)});
        assert.equal(isNativePdfExtractorFallbackActive(), true);
        const spawnsAfterFirst = spawnCount;
        assert.ok(spawnsAfterFirst >= 1);
        const firstContent = fs.readFileSync(first.notePath, 'utf8');
        assert.match(firstContent, /<!-- stashbase-pdf-page: 1 -->/);
        assert.match(firstContent, /<!-- stashbase-pdf-conversion: complete -->/);

        // Second PDF bypasses external spawn completely and succeeds via JS fallback.
        const second = await PDF_SPEC.convert(${JSON.stringify(EXTERNAL_REPORT_PDF)});
        assert.equal(spawnCount, spawnsAfterFirst, 'subsequent PDFs must not respawn the blocked extractor');
        const secondContent = fs.readFileSync(second.notePath, 'utf8');
        assert.match(secondContent, /<!-- stashbase-pdf-conversion: complete -->/);

        // Scanned PDF without text fails per-file without tripping the queue-wide EnvironmentUnavailableConversionError.
        await assert.rejects(PDF_SPEC.convert(${JSON.stringify(SCANNED_PDF)}), (error) => {
          assert.equal(error.name, 'Error');
          assert.match(error.message, /no extractable text/i);
          return true;
        });
        assert.equal(spawnCount, spawnsAfterFirst);
      } finally {
        await host.closeExtractorRuntime();
      }
    `,
  ], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      STASHBASE_APP_ROOT: path.join(resources, 'app.asar'),
      STASHBASE_RESOURCES_PATH: resources,
      STASHBASE_LOCAL_DATA_ROOT: data,
      STASHBASE_DEV_RUNTIME: '',
      STASHBASE_DEV_VITE: '',
      STASHBASE_PYTHON: '',
      STASHBASE_EXTRACT_BIN: '',
      STASHBASE_TELEMETRY_DISABLED: '1',
    },
  });
}

test('WinError 4551 trips the native PDF breaker once and falls back to built-in JS extraction', async (t) => {
  await runPackagedFallbackScenario('winerror-4551', t);
});

test('EXTRACTOR_SPAWN_FAILED trips the native PDF breaker once and falls back to built-in JS extraction', async (t) => {
  await runPackagedFallbackScenario('spawn-unknown', t);
});

test('toWindowsLongPath adds extended prefix for long Windows drive and UNC paths only', () => {
  const shortDrive = 'C:\\Users\\amacy\\FLEET OS\\report.pdf';
  assert.equal(toWindowsLongPath(shortDrive, 'win32'), shortDrive);

  const segment = 'FLEET_OS_Engineering_Maintenance_Documentation';
  const longDrive = `C:/Users/amacy/SharePoint/${Array(6).fill(segment).join('/')}/../inspection.pdf`;
  const extendedDrive = toWindowsLongPath(longDrive, 'win32');
  assert.ok(extendedDrive.length >= 260);
  assert.ok(extendedDrive.startsWith('\\\\?\\C:\\'));
  assert.ok(!extendedDrive.includes('/'));
  assert.ok(!extendedDrive.includes('..'));
  // Idempotent when already extended.
  assert.equal(toWindowsLongPath(extendedDrive, 'win32'), extendedDrive);

  const longUnc = `//corp-nas/fleet-os/${Array(6).fill(segment).join('/')}/inspection.pdf`;
  const extendedUnc = toWindowsLongPath(longUnc, 'win32');
  assert.ok(extendedUnc.length >= 260);
  assert.ok(extendedUnc.startsWith('\\\\?\\UNC\\corp-nas\\fleet-os\\'));
  assert.equal(toWindowsLongPath(extendedUnc, 'win32'), extendedUnc);

  // Custom threshold for derived output paths that append `.batches/w/b0001-...md`.
  const mediumOut = `C:\\Users\\amacy\\AppData\\Local\\Packages\\StashBase\\${'a'.repeat(170)}.md`;
  assert.ok(mediumOut.length >= 200 && mediumOut.length < 248);
  assert.equal(toWindowsLongPath(mediumOut, 'win32'), mediumOut);
  assert.equal(toWindowsLongPath(mediumOut, 'win32', 200), `\\\\?\\${mediumOut}`);

  // Non-Windows platforms remain unchanged.
  const posixLong = `/${Array(7).fill(segment).join('/')}/inspection.pdf`;
  assert.equal(toWindowsLongPath(posixLong, 'darwin'), posixLong);
  assert.equal(toWindowsLongPath(posixLong, 'linux'), posixLong);
});
