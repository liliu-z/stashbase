import { extractorVersion, verifyExtractorArchive } from './packaging/extractor-release.mjs';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { stageWindowsSpeechRuntime } from './packaging/speech-runtime.mjs';
import { fileURLToPath } from 'node:url';
import { assertMacosReleaseCredentials } from './macos-release-contract.mjs';
import { resolveWindowsSigningConfiguration } from './windows-release-contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const componentVersion = await extractorVersion(root);
const claudeAgentSdkDir = path.join(root, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
const args = process.argv.slice(2);
const platform = args.includes('--linux') ? 'linux' : args.includes('--win') ? 'win' : 'mac';
const skipComponentDownload = args.includes('--skip-component-download') || process.env.STASHBASE_SKIP_COMPONENT_DOWNLOAD === '1';
const target = args.includes('--dir')
  ? ['dir']
  : platform === 'win'
    ? ['nsis']
    : platform === 'linux'
      ? []
      : ['dmg', 'zip'];
const xattr = fs.existsSync('/usr/bin/xattr') ? '/usr/bin/xattr' : 'xattr';
const packageManagerCli = process.env.npm_execpath;
const electronBuilderCli = path.join(
  root,
  'node_modules',
  'electron-builder',
  'cli.js',
);
const pnpmListFallback = path.join(root, 'scripts', 'pnpm-list-for-electron-builder.mjs');
function run(command, args, env = {}) {
  execFileSync(command, args, {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: 'inherit',
  });
}

function findCommand(command) {
  try {
    const locator = process.platform === 'win32' ? 'where.exe' : '/usr/bin/which';
    const out = execFileSync(locator, [command], { encoding: 'utf8' }).trim();
    return out.split(/\r?\n/).find(Boolean) || null;
  } catch {
    return null;
  }
}

function clearQuarantine(extraCandidates = []) {
  if (process.platform !== 'darwin') return;
  const candidates = [
    'electron',
    'dist',
    'python/sidecar.nosync',
    'package.json',
    'node_modules',
    ...extraCandidates,
  ]
    .map((item) => path.join(root, item))
    .filter((item) => fs.existsSync(item));

  if (candidates.length === 0) return;
  run(xattr, ['-cr', ...candidates]);
}

function runScript(script) {
  if (packageManagerCli) {
    run(process.execPath, [packageManagerCli, 'run', script]);
    return;
  }
  run('npm', ['run', script]);
}

function runElectronBuilder() {
  if (!fs.existsSync(electronBuilderCli)) {
    throw new Error('Missing local electron-builder CLI. Run your package manager install first.');
  }
  assertPnpmCollectorInput();
  const fallback = preparePnpmCollectorFallback();
  const requireMacosSigning = platform === 'mac' && process.env.STASHBASE_RELEASE_BUILD === '1';
  const windowsSigningConfigured = platform === 'win'
    ? resolveWindowsSigningConfiguration(process.env)
    : false;
  if (requireMacosSigning) assertMacosReleaseCredentials(process.env);
  const builderArgs = [electronBuilderCli, `--${platform}`, ...target, `--${targetRuntime().arch}`, '--publish', 'never'];
  if (requireMacosSigning) builderArgs.push('--config.forceCodeSigning=true');
  if (windowsSigningConfigured) builderArgs.push('--config.forceCodeSigning=true');
  try {
    run(process.execPath, builderArgs, fallback.env);
  } finally {
    fallback.cleanup();
  }
}

function assertPnpmCollectorInput() {
  if (!fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return;
  try {
    execFileSync(process.execPath, [pnpmListFallback, root], {
      cwd: root,
      stdio: 'ignore',
    });
  } catch (err) {
    throw new Error(
      `Unable to synthesize electron-builder's pnpm dependency tree fallback: ${err.message}`,
    );
  }
}

function preparePnpmCollectorFallback() {
  if (!fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) {
    return { env: {}, cleanup() {} };
  }
  const realPnpm = findCommand('pnpm');
  if (!realPnpm) return { env: {}, cleanup() {} };

  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stashbase-pnpm-wrapper-'));
  const wrapper = process.platform === 'win32'
    ? path.join(binDir, 'pnpm.cmd')
    : path.join(binDir, 'pnpm');
  if (process.platform === 'win32') {
    fs.writeFileSync(wrapper, `@echo off\r
if "%~1"=="list" (\r
  "${process.execPath}" "${pnpmListFallback}" "${root}"\r
  exit /b %ERRORLEVEL%\r
)\r
"${realPnpm}" %*\r
exit /b %ERRORLEVEL%\r
`);
  } else {
    fs.writeFileSync(wrapper, `#!/bin/sh
if [ "$1" = "list" ]; then
  exec "${process.execPath}" "${pnpmListFallback}" "${root}"
fi
exec "${realPnpm}" "$@"
`);
    fs.chmodSync(wrapper, 0o755);
  }

  return {
    env: {
      PATH: `${binDir}${path.delimiter}${process.env.PATH || ''}`,
      STASHBASE_REAL_PNPM: realPnpm,
    },
    cleanup() {
      fs.rmSync(binDir, { recursive: true, force: true });
    },
  };
}

function targetRuntime() {
  if (platform === 'win') {
    return { nodePlatform: 'win32', arch: 'x64', label: 'Windows', binaryFormat: 'pe' };
  }
  if (platform === 'linux') {
    return { nodePlatform: 'linux', arch: 'x64', label: 'Linux', binaryFormat: 'elf' };
  }
  if (process.platform !== 'darwin' || !['arm64', 'x64'].includes(process.arch)) {
    throw new Error('macOS packaging requires a native arm64 or x64 macOS build host.');
  }
  return { nodePlatform: 'darwin', arch: process.arch, label: 'macOS', binaryFormat: 'macho' };
}

function hostMatchesTarget() {
  const runtime = targetRuntime();
  return process.platform === runtime.nodePlatform && process.arch === runtime.arch;
}

function binaryFormat(file) {
  const header = Buffer.alloc(4);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, header, 0, header.length, 0);
  } finally {
    fs.closeSync(fd);
  }

  const hex = header.toString('hex');
  if (hex === '7f454c46') return 'elf';
  if (header[0] === 0x4d && header[1] === 0x5a) return 'pe';
  if (
    hex === 'feedface' ||
    hex === 'feedfacf' ||
    hex === 'cefaedfe' ||
    hex === 'cffaedfe' ||
    hex === 'cafebabe' ||
    hex === 'cafebabf'
  ) {
    return 'macho';
  }
  return 'unknown';
}

async function assertExtractorComponentForPlatform() {
  const manifestPath = path.join(root, 'python', 'sidecar.nosync', 'extractor-runtime.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  const runtime = targetRuntime();
  if (manifest.version !== componentVersion || manifest.platform !== runtime.nodePlatform || manifest.arch !== runtime.arch) {
    throw new Error('Extractor component manifest does not match this app build');
  }
  await verifyExtractorArchive(path.join(root, 'release.nosync'), componentVersion, runtime.nodePlatform, runtime.arch, manifestPath);
}

function assertClaudeAgentSdkForPlatform() {
  if (!hostMatchesTarget()) return;

  const nodePlatform = targetRuntime().nodePlatform;
  const packageName = `@anthropic-ai/claude-agent-sdk-${nodePlatform}-${process.arch}`;
  const binary = nodePlatform === 'win32' ? 'claude.exe' : 'claude';
  try {
    const sdkRealDir = fs.realpathSync(claudeAgentSdkDir);
    createRequire(path.join(sdkRealDir, 'sdk.mjs')).resolve(`${packageName}/${binary}`);
  } catch {
    throw new Error(
      `${platform} packaging requires ${packageName}. ` +
        `Run \`pnpm install --frozen-lockfile\` on ${targetRuntime().label} before packaging.`,
    );
  }
}

function prepareAgentRipgrep() {
  const runtime = targetRuntime();
  const binary = platform === 'win' ? 'rg.exe' : 'rg';
  const target = path.join(root, 'build', 'native.nosync', 'agent', binary);
  const ripgrep = createRequire(createRequire(import.meta.url).resolve('@vscode/ripgrep'));
  const provider = `@vscode/ripgrep-${runtime.nodePlatform}-${runtime.arch}`;
  let source;
  try { source = ripgrep.resolve(`${provider}/bin/${binary}`); }
  catch { /* A cross-build may supply its target executable in the staging directory. */ }
  source ??= hostMatchesTarget() ? undefined : target;
  if (!source || !fs.existsSync(source) || binaryFormat(source) !== runtime.binaryFormat) {
    throw new Error(`${runtime.label} packaging requires its pinned ripgrep executable (${provider}).`);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (source !== target) fs.copyFileSync(source, target);
  if (platform !== 'win') fs.chmodSync(target, 0o755);
  fs.rmSync(path.join(path.dirname(target), platform === 'win' ? 'rg' : 'rg.exe'), { force: true });
}

if (!hostMatchesTarget()) {
  await assertExtractorComponentForPlatform();
  assertClaudeAgentSdkForPlatform();
  runScript('build');
} else {
  runScript('build');
  if (!skipComponentDownload) {
    run(process.execPath, [path.join(root, 'scripts/prepare-extractor-release.mjs'), 'download']);
  }
  await assertExtractorComponentForPlatform();
  assertClaudeAgentSdkForPlatform();
}
clearQuarantine();
prepareAgentRipgrep();
if (platform === 'win' && hostMatchesTarget()) stageWindowsSpeechRuntime({ root });
runElectronBuilder();
