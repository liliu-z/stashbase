/**
 * One-time Python setup for the source-mode extractors.
 *
 * 1. Find Python 3.13 on PATH: `python/constraints.txt` is resolved for it.
 * 2. Create `python/.venv.nosync` if missing (the `.nosync` suffix keeps
 *    iCloud Drive from corrupting it when the repo is under ~/Documents).
 * 3. With `--with-extract` (the `setup:python-extract` script), install the
 *    PDF/OCR extraction dependencies from `python/requirements-extract.txt`.
 *
 * Without `--with-extract` the venv carries only the standard library, which
 * is enough for `pnpm test:python`; extractor tests that need the heavy
 * dependencies skip with the setup command to run.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const VENV = path.join(ROOT, 'python', '.venv.nosync');
const EXTRACT_REQS = path.join(ROOT, 'python', 'requirements-extract.txt');
// Constrain runtime and isolated build dependencies to the reviewed resolution.
execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'lock-python.mjs'), '--check'], { cwd: ROOT });
// pip splits this environment option on whitespace; a file URL keeps the
// checkout's own constraint readable without short names or temporary copies.
process.env.PIP_CONSTRAINT = pathToFileURL(path.join(ROOT, 'python', 'constraints.txt')).href;
const WITH_EXTRACT = process.argv.includes('--with-extract');
const VENV_PYTHON = process.platform === 'win32'
  ? path.join(VENV, 'Scripts', 'python.exe')
  : path.join(VENV, 'bin', 'python');

const REQUIRED_MAJOR = 3;
const REQUIRED_MINOR = 13;

const CANDIDATES = [
  'python3.13',
  'python3',
  'python',
];

function probe(bin) {
  const r = spawnSync(bin, ['-c', 'import sys; print(sys.version_info[0], sys.version_info[1])'], {
    encoding: 'utf8',
  });
  if (r.status !== 0) return null;
  const [major, minor] = r.stdout.trim().split(/\s+/).map(Number);
  return { bin, major, minor };
}

function findPython() {
  const tried = [];
  for (const c of CANDIDATES) {
    const r = probe(c);
    if (!r) continue;
    tried.push(`${c} (${r.major}.${r.minor})`);
    if (r.major === REQUIRED_MAJOR && r.minor === REQUIRED_MINOR) {
      return r;
    }
  }
  const seen = tried.length ? tried.join(', ') : 'none';
  console.error(
    `[setup:python] Python ${REQUIRED_MAJOR}.${REQUIRED_MINOR} was not found on PATH.\n` +
      `  Probed: ${seen}\n` +
      `  Install Python 3.13 (for example \`brew install python@3.13\`) and re-run.`,
  );
  process.exit(1);
}

const py = findPython();
console.log(`[setup:python] using ${py.bin} (${py.major}.${py.minor})`);

mkdirSync(path.dirname(VENV), { recursive: true });
if (existsSync(VENV)) {
  const existing = probe(VENV_PYTHON);
  if (!existing || existing.major !== REQUIRED_MAJOR || existing.minor !== REQUIRED_MINOR) {
    console.log(`[setup:python] replacing incompatible venv at ${VENV}`);
    rmSync(VENV, { recursive: true, force: true });
  }
}
if (!existsSync(VENV)) {
  console.log(`[setup:python] creating venv at ${VENV}`);
  execFileSync(py.bin, ['-m', 'venv', VENV], { stdio: 'inherit' });
}

execFileSync(VENV_PYTHON, ['-m', 'pip', 'install', '--upgrade', 'pip'], { stdio: 'inherit' });
if (WITH_EXTRACT) {
  console.log(`[setup:python] installing extraction deps from ${EXTRACT_REQS}`);
  execFileSync(VENV_PYTHON, ['-m', 'pip', 'install', '-r', EXTRACT_REQS], { stdio: 'inherit' });
  const probeExtract = `
import sys
try:
    import pymupdf4llm, rapidocr_onnxruntime
    print('[setup:python] ok: pymupdf4llm, rapidocr_onnxruntime')
except Exception as e:
    print(f'[setup:python] extraction import probe failed: {e}', file=sys.stderr)
    sys.exit(1)
`;
  execFileSync(VENV_PYTHON, ['-c', probeExtract], { stdio: 'inherit' });
}
