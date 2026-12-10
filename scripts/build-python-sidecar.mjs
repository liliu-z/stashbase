import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
// `.nosync` suffix keeps iCloud Drive from mangling these build artifacts
// when the repo lives under ~/Documents (it flattens PyInstaller's symlinks
// and evicts the bundled dylibs → the extractor binary stops loading).
const venvRoot = path.join(root, 'python', '.venv.nosync');
const python = process.platform === 'win32'
  ? path.join(venvRoot, 'Scripts', 'python.exe')
  : path.join(venvRoot, 'bin', 'python');
const distPath = path.join(root, 'python', 'sidecar.nosync');
const buildPath = path.join(root, 'dist', 'pyinstaller');
const cachePath = path.join(root, 'python', 'pyinstaller-cache.nosync');
const specPath = path.join(root, 'dist', 'pyinstaller');
const buildReqs = path.join(root, 'python', 'build-requirements.txt');
const setupPython = path.join(root, 'scripts', 'setup-python.mjs');
execFileSync(process.execPath, [path.join(root, 'scripts', 'lock-python.mjs'), '--check'], { cwd: root });
// Keep the constraint in its checkout; pip accepts a file URL without
// splitting spaces or depending on Windows short names.
process.env.PIP_CONSTRAINT = pathToFileURL(path.join(root, 'python', 'constraints.txt')).href;
// Keep the console-enabled bootloader so Node can capture stderr progress and
// failures, but hide consoles owned by the Windows extractor and its frozen
// multiprocessing workers before they can flash or steal focus.
const extractorConsoleArgs = process.platform === 'win32'
  ? ['--hide-console', 'hide-early']
  : [];
const pyinstallerEnv = {
  ...process.env,
  PYINSTALLER_CONFIG_DIR: cachePath,
};
// A developer venv can still hold the retired index daemon's packages; keep
// them out of the extractor bundle.
const extractExcludedModules = [
  'blake3',
  'mfs',
  'milvus',
  'milvus_lite',
  'openai',
  'pyarrow',
  'pymilvus',
  'tiktoken',
];
const extractForbiddenEntries = [
  'blake3',
  'mfs',
  'milvus',
  'milvus_lite',
  'openai',
  'pyarrow',
  'pymilvus',
  'tiktoken',
];

function assertNoBundleEntries(bundleDir, forbiddenNames, label) {
  const internalDir = path.join(bundleDir, '_internal');
  if (!fs.existsSync(internalDir)) return;
  const forbidden = new Set(forbiddenNames.map((name) => name.toLowerCase()));
  const hits = [];
  const stack = [internalDir];

  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const lower = entry.name.toLowerCase();
      const packageName = lower.endsWith('.dist-info') || lower.endsWith('.egg-info')
        ? lower.replace(/[-.].*$/, '')
        : lower;
      if (forbidden.has(lower) || forbidden.has(packageName)) {
        hits.push(path.relative(bundleDir, path.join(current, entry.name)));
        continue;
      }
      if (entry.isDirectory()) {
        stack.push(path.join(current, entry.name));
      }
    }
  }

  if (hits.length > 0) {
    throw new Error(
      `${label} bundle contains excluded heavy modules:\n` +
        hits.slice(0, 20).map((hit) => `  - ${hit}`).join('\n') +
        (hits.length > 20 ? `\n  ... and ${hits.length - 20} more` : ''),
    );
  }
  console.log(`[build:python-sidecar] ${label} excludes verified`);
}

// Always reconcile an existing developer environment with the locked inputs;
// release cache misses use a fresh environment. A successful version probe alone
// does not prove the installed PyInstaller or runtime dependencies are current.
execFileSync(process.execPath, [setupPython, '--with-extract'], {
  cwd: root,
  stdio: 'inherit',
});
execFileSync(python, ['-m', 'pip', 'install', '-r', buildReqs], {
  cwd: root,
  stdio: 'inherit',
});

fs.rmSync(distPath, { recursive: true, force: true });
fs.mkdirSync(distPath, { recursive: true });
fs.mkdirSync(buildPath, { recursive: true });
fs.mkdirSync(cachePath, { recursive: true });

// The one-shot extractors (`python/extract_main.py`, dispatching pdf_extract /
// ocr_extract) bundle onnxruntime + opencv (rapidocr) and the pymupdf data
// files. `--collect-all` is load-bearing: rapidocr ships its ONNX models as
// package data and pymupdf ships layout resources that PyInstaller's static
// analysis misses, so the frozen binary errors at runtime ("No such file or
// directory: .../models/*.onnx" / pymupdf resources) without them. The result
// becomes the downloadable PDF/OCR component; the app itself ships no Python.
const extractEntry = path.join(root, 'python', 'extract_main.py');
execFileSync(
  python,
  [
    '-m',
    'PyInstaller',
    '--clean',
    '--noconfirm',
    '--name',
    'stashbase-extract',
    ...extractorConsoleArgs,
    // pdf_extract.py / ocr_extract.py are sibling modules imported lazily
    // by extract_main; put `python/` on the analysis path and pin them as
    // hidden imports so PyInstaller bundles both branches.
    '--paths',
    path.join(root, 'python'),
    '--hidden-import',
    'pdf_extract',
    '--hidden-import',
    'ocr_extract',
    '--collect-all',
    'rapidocr_onnxruntime',
    '--collect-all',
    'pymupdf4llm',
    '--collect-all',
    'pymupdf',
    ...extractExcludedModules.flatMap((moduleName) => ['--exclude-module', moduleName]),
    '--distpath',
    distPath,
    '--workpath',
    buildPath,
    '--specpath',
    specPath,
    extractEntry,
  ],
  { cwd: root, env: pyinstallerEnv, stdio: 'inherit' },
);

const extractBin = path.join(
  distPath,
  'stashbase-extract',
  process.platform === 'win32' ? 'stashbase-extract.exe' : 'stashbase-extract',
);
if (!fs.existsSync(extractBin)) {
  throw new Error(`PyInstaller did not produce ${extractBin}`);
}
fs.chmodSync(extractBin, 0o755);
assertNoBundleEntries(path.dirname(extractBin), extractForbiddenEntries, 'extractor');
console.log('[build:python-sidecar] done ->', extractBin);
