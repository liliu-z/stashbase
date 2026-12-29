/**
 * Official provider installer scripts, cross-platform shell selection, Windows
 * user-PATH repair, executable verification, and native Antigravity updates.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { agentInstallerTempRoot, type NativeAgentId } from './agent-runtime-paths.ts';
import { probeAgentCommand } from './agent-probe.ts';
import { agentSetupDiagnostic, loginOutputDetail } from './agent-setup-diagnostic.ts';
import { agentCliEnv, commandDir, environmentValue } from './agent-cli.ts';
import { NATIVE_AGENTS, nativeAgentInstallerUrl } from './native-agents.ts';
import { antigravityHasAcp } from './antigravity-setup.ts';
import { terminateExtractorTree as terminateInstallerTree, waitForExtractorTree } from './extractor-process.ts';
import {
  INSTALLATION_TIMEOUT_MS,
  resolveNativeExecutable,
  type ProgressUpdate,
} from './agent-bootstrap-coordinator.ts';

/** Shared Windows PowerShell bootstrap applied before running any official
 * provider installer script:
 * - enforces terminating errors and strips Electron's node marker;
 * - silences progress bars that slow down / block non-interactive downloads;
 * - ensures TLS 1.2 is enabled on legacy .NET / Windows PowerShell 5.1;
 * - sets finite default timeouts on Invoke-RestMethod / Invoke-WebRequest
 *   (whose PowerShell default is 0 = infinite, causing silent 8-minute hangs
 *   behind corporate proxies/firewalls) while letting explicit script
 *   `-TimeoutSec` values take precedence;
 * - enables `-UseBasicParsing` on Windows PowerShell 5.1 so CVE-2025-54100
 *   MSHTML security prompts / IE first-run checks cannot hang hidden runs.
 * Keep every line pure ASCII so the UTF-8 wrapper stays code-page safe. */
const WINDOWS_PS1_COMMON_BOOTSTRAP = [
  '$ErrorActionPreference = "Stop"',
  '$ProgressPreference = "SilentlyContinue"',
  'Remove-Item Env:\\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue',
  'try { [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 } catch {}',
  'if (-not $global:PSDefaultParameterValues) { $global:PSDefaultParameterValues = @{} }',
  '$global:PSDefaultParameterValues["Invoke-RestMethod:TimeoutSec"] = 60',
  '$global:PSDefaultParameterValues["Invoke-WebRequest:TimeoutSec"] = 300',
  'if ($PSVersionTable.PSVersion.Major -lt 6) {',
  '  $global:PSDefaultParameterValues["Invoke-RestMethod:UseBasicParsing"] = $true',
  '  $global:PSDefaultParameterValues["Invoke-WebRequest:UseBasicParsing"] = $true',
  '}',
] as const;

/** The official installers own their standard install layout and the user's
 * PATH. The Windows bootstrap only enforces failure propagation, strips
 * environment that could redirect or derail the install (stale managed
 * pinning from older StashBase versions, the Electron node marker), and pins
 * non-interactive mode. */
export const CODEX_PS1_BOOTSTRAP = [
  ...WINDOWS_PS1_COMMON_BOOTSTRAP,
  'Remove-Item Env:\\CODEX_INSTALL_DIR -ErrorAction SilentlyContinue',
  'Remove-Item Env:\\CODEX_HOME -ErrorAction SilentlyContinue',
  '$env:CODEX_NON_INTERACTIVE = "true"',
] as const;

export const CLAUDE_PS1_BOOTSTRAP = [
  ...WINDOWS_PS1_COMMON_BOOTSTRAP,
] as const;

export interface CodexInstallerShell {
  command: string;
  args: string[];
  kind: 'posix' | 'powershell-7' | 'windows-powershell';
}

type AgentExecutableVerifier = (
  executable: string,
  label: string,
  env: NodeJS.ProcessEnv,
  timeoutMs?: number,
  signal?: AbortSignal,
) => void | Promise<void>;

type InstallerScriptRunner = (
  shell: CodexInstallerShell,
  script: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onLine: (line: string) => void,
) => Promise<void>;

export interface AgentInstallDependencies {
  verifyExecutable: AgentExecutableVerifier;
  resolveInstallerShell: () => CodexInstallerShell;
  runInstallerScript: InstallerScriptRunner;
  /** Post-install discovery of the freshly installed native executable in
   * the official user-level locations (`~/.local/bin`, the official
   * Windows standalone bin). Injected by tests so a developer machine's own
   * CLIs can never satisfy an install check. */
  resolveInstalledExecutable: () => string | null;
}

interface OfficialInstallProfile {
  resolveShell: () => CodexInstallerShell;
  bootstrap: readonly string[];
  env?: () => NodeJS.ProcessEnv;
  formatLine?: (line: string) => string | null;
  mapError?: (error: unknown, shell: CodexInstallerShell) => Error;
  afterVerify?: (executable: string, update: (next: ProgressUpdate) => void, signal: AbortSignal) => Promise<void> | void;
}

const OFFICIAL_INSTALL_PROFILES: Record<NativeAgentId, OfficialInstallProfile> = {
  claude: {
    resolveShell: resolveClaudeInstallerShell,
    bootstrap: CLAUDE_PS1_BOOTSTRAP,
    // Unlike Codex's Windows installer, `claude.exe install` leaves its bin
    // dir off the user Path, so the CLI would be invisible to the user's own
    // terminal (StashBase discovery scans the directory and is unaffected).
    afterVerify: (_executable, update) => {
      if (process.platform === 'win32') ensureWindowsClaudeOnUserPath(update);
    },
  },
  antigravity: {
    resolveShell: resolveClaudeInstallerShell,
    bootstrap: CLAUDE_PS1_BOOTSTRAP,
    afterVerify: (executable, _update, signal) => verifyAntigravityAcp(executable, signal),
  },
  codex: {
    resolveShell: resolveCodexInstallerShell,
    bootstrap: CODEX_PS1_BOOTSTRAP,
    // The official installer owns its layout and the user's PATH profile:
    // strip any inherited pinning so a stale desktop environment can never
    // redirect it into a private, terminal-invisible location.
    env: () => ({
      CODEX_INSTALL_DIR: undefined,
      CODEX_HOME: undefined,
      CODEX_NON_INTERACTIVE: 'true',
    }),
    formatLine: (line) => {
      const message = line.replace(/^==>\s*/, '').trim();
      if (!message) return null;
      return /^Downloading Codex CLI$/i.test(message)
        ? 'Downloading Codex CLI… this may take several minutes.'
        : message;
    },
    mapError: codexInstallerFailure,
  },
};

async function installOfficialAgent(
  id: NativeAgentId,
  update: (next: ProgressUpdate) => void,
  signal: AbortSignal,
  dependencies: Partial<AgentInstallDependencies> = {},
): Promise<void> {
  const spec = NATIVE_AGENTS[id];
  const profile = OFFICIAL_INSTALL_PROFILES[id];
  const verifyExecutable = dependencies.verifyExecutable ?? verifyAgentExecutable;
  const resolveInstallerShell = dependencies.resolveInstallerShell ?? profile.resolveShell;
  const runScript = dependencies.runInstallerScript ?? ((shell, script, env, sig, onLine) =>
    runInstallerScript(shell, script, env, sig, onLine, {
      tempRoot: agentInstallerTempRoot(id),
      bootstrap: profile.bootstrap,
    }));
  const resolveInstalled = dependencies.resolveInstalledExecutable
    ?? (() => resolveNativeExecutable(id));
  update({ message: `Downloading the official ${spec.label} installer…` });
  const script = await fetchBoundedText(nativeAgentInstallerUrl(id), signal, 2_000_000);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...profile.env?.(),
    ELECTRON_RUN_AS_NODE: undefined,
  };
  const shell = resolveInstallerShell();
  update({ message: `Running the official ${spec.label} installer…` });
  try {
    await runScript(shell, script, env, signal, (line) => {
      const message = profile.formatLine ? profile.formatLine(line) : line.trim();
      if (message) update({ message });
    });
  } catch (error) {
    throw profile.mapError ? profile.mapError(error, shell) : error;
  }
  const executable = resolveInstalled();
  if (!executable) {
    throw new Error(
      `The official ${spec.label} installer exited successfully but no '${spec.bin}' executable `
      + 'was found in its standard install locations (such as ~/.local/bin). '
      + `Check whether security software quarantined ${spec.label}.`,
    );
  }
  update({ message: `Verifying ${spec.label}…` });
  await verifyExecutable(executable, spec.label, agentCliEnv(), 20_000, signal);
  await profile.afterVerify?.(executable, update, signal);
  update({ progress: 1, message: `${spec.label} installed.` });
}

export async function installNativeRuntime(
  id: NativeAgentId,
  update: (next: ProgressUpdate) => void,
  signal: AbortSignal,
  action: 'bootstrap' | 'update',
): Promise<void> {
  if (id === 'antigravity') {
    const managed = action === 'update' ? resolveNativeExecutable(id) : null;
    if (managed) {
      update({ message: 'Updating Antigravity…' });
      await updateAntigravity(managed, signal);
      update({ progress: 1, message: 'Antigravity is up to date.' });
      return;
    }
  }
  return installOfficialAgent(id, update, signal);
}

/** Claude's official installer script is written for bash (it relies on
 * `[[ ]]` and regex matching); Windows shares the Codex PowerShell
 * selection. */
export function resolveClaudeInstallerShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFile: (candidate: string) => boolean = regularFile,
): CodexInstallerShell {
  const shell = resolveCodexInstallerShell(platform, env, isFile);
  return shell.kind === 'posix' ? { ...shell, command: '/bin/bash' } : shell;
}

export function installClaude(
  update: (next: ProgressUpdate) => void,
  signal: AbortSignal,
  dependencies: Partial<AgentInstallDependencies> = {},
): Promise<void> {
  return installOfficialAgent('claude', update, signal, dependencies);
}

export function installCodex(
  update: (next: ProgressUpdate) => void,
  signal: AbortSignal,
  dependencies: Partial<AgentInstallDependencies> = {},
): Promise<void> {
  return installOfficialAgent('codex', update, signal, dependencies);
}

const WINDOWS_LOCAL_BIN_RAW = '%USERPROFILE%\\.local\\bin';

/** Additively repair the per-user Path so a fresh Claude install is usable
 * from the user's own terminal. */
export function windowsUserPathRepairScript(rawEntry = WINDOWS_LOCAL_BIN_RAW): string {
  return [
    '$ErrorActionPreference = "Stop"',
    `$entry = '${rawEntry}'`,
    'if (-not (Test-Path HKCU:\\Environment)) { $null = New-Item -Path HKCU:\\Environment }',
    '$key = Get-Item HKCU:\\Environment',
    "$raw = [string]$key.GetValue('Path', '', 'DoNotExpandEnvironmentNames')",
    "$expandedEntry = [Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\\')",
    '$has = $false',
    "foreach ($part in ($raw -split ';')) {",
    "  if ($part -and ([Environment]::ExpandEnvironmentVariables($part).TrimEnd('\\') -ieq $expandedEntry)) { $has = $true }",
    '}',
    'if (-not $has) {',
    "  $next = if ($raw) { $raw.TrimEnd(';') + ';' + $entry } else { $entry }",
    "  Set-ItemProperty -Path HKCU:\\Environment -Name Path -Value $next -Type ExpandString",
    '}',
    '$signature = \'[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);\'',
    '$native = Add-Type -MemberDefinition $signature -Name PathBroadcast -Namespace StashBase -PassThru',
    '$result = [UIntPtr]::Zero',
    '$null = $native::SendMessageTimeout([IntPtr]0xffff, 0x1A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result)',
  ].join('\r\n');
}

function ensureWindowsClaudeOnUserPath(update: (next: ProgressUpdate) => void): void {
  const shell = resolveCodexInstallerShell();
  const result = spawnSync(
    shell.command,
    ['-NoProfile', '-NonInteractive', '-Command', windowsUserPathRepairScript()],
    { encoding: 'utf8', timeout: 15_000, windowsHide: true },
  );
  if (result.status === 0) {
    update({ message: 'Added %USERPROFILE%\\.local\\bin to your PATH. Open a new terminal to use claude.' });
  } else {
    update({ message: 'Claude installed. To use it from a terminal, add %USERPROFILE%\\.local\\bin to your PATH.' });
  }
}

/** The install script exits early for an existing binary. Let the managed
 * executable update itself and check the replacement before reconnecting. */
export async function updateAntigravity(executable: string, signal: AbortSignal): Promise<void> {
  const env = agentCliEnv({}, [commandDir(executable)]);
  const result = await probeAgentCommand(executable, ['update'], { env, signal, timeoutMs: INSTALLATION_TIMEOUT_MS });
  if (result.status !== 0) {
    const detail = loginOutputDetail(`${result.stderr}\n${result.stdout}`);
    throw new Error(`Antigravity update failed (exit ${result.status ?? 'unknown'}).${detail ? `\n${detail}` : ''}`);
  }
  await verifyAgentExecutable(executable, 'Antigravity', env, 20_000, signal);
  await verifyAntigravityAcp(executable, signal);
}

async function verifyAntigravityAcp(executable: string, signal: AbortSignal): Promise<void> {
  if (!await antigravityHasAcp(executable, signal)) {
    throw new Error('The Antigravity installation does not support browser sign-in. Install the latest Antigravity CLI, then retry.');
  }
}

function regularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

export function resolveCodexInstallerShell(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  isFile: (candidate: string) => boolean = regularFile,
): CodexInstallerShell {
  if (platform !== 'win32') return { command: '/bin/sh', args: [], kind: 'posix' };

  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
  const candidates: string[] = [];
  const pathValue = environmentValue(env, 'PATH');
  for (const entry of pathValue.split(path.win32.delimiter)) {
    const dir = entry.trim().replace(/^"(.*)"$/, '$1');
    if (dir) candidates.push(path.win32.join(dir, 'pwsh.exe'));
  }
  for (const name of ['ProgramW6432', 'ProgramFiles']) {
    const programFiles = environmentValue(env, name);
    if (programFiles) candidates.push(path.win32.join(programFiles, 'PowerShell', '7', 'pwsh.exe'));
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    const key = candidate.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    if (isFile(candidate)) return { command: candidate, args, kind: 'powershell-7' };
  }

  const systemRoot = environmentValue(env, 'SystemRoot');
  const windowsPowerShell = systemRoot
    ? path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe';
  return {
    command: isFile(windowsPowerShell) ? windowsPowerShell : 'powershell.exe',
    args,
    kind: 'windows-powershell',
  };
}

function codexInstallerFailure(error: unknown, shell: CodexInstallerShell): Error {
  const failure = error instanceof Error ? error : new Error(String(error));
  if (
    shell.kind === 'windows-powershell'
    && /property\s+['"]OSArchitecture['"]\s+cannot be found/i.test(failure.message)
  ) {
    return new Error(
      'The official Codex installer is incompatible with Windows PowerShell 5.1 on this PC. '
      + 'Install PowerShell 7 (pwsh.exe).',
    );
  }
  return failure;
}

export async function fetchBoundedText(url: string, signal: AbortSignal, maxBytes: number): Promise<string> {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(60_000)]);
  try {
    const response = await fetch(url, { signal: bounded, redirect: 'follow' });
    if (!response.ok || !response.body) throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) throw new Error('Installer exceeded its size limit.');
        chunks.push(value);
      }
      return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } catch (error) {
    throw new Error(`Download failed from ${new URL(url).host}: ${agentSetupDiagnostic(bounded.aborted ? bounded.reason : error)}`, { cause: bounded.aborted ? bounded.reason : error });
  }
}

export async function verifyAgentExecutable(
  executable: string,
  label: string,
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 20_000,
  signal?: AbortSignal,
): Promise<void> {
  try {
    const result = await probeAgentCommand(executable, ['--version'], { env, timeoutMs, signal });
    if (result.status !== 0) {
      throw Object.assign(new Error(`exited with code ${result.status ?? 'unknown'}: ${[result.stderr, result.stdout].filter(Boolean).join('\n').trim()}`), { exitCode: result.status, stdout: result.stdout, stderr: result.stderr });
    }
  } catch (error) {
    throw new Error(`${label} was downloaded but did not pass its executable check at ${executable}: ${agentSetupDiagnostic(error)}`, { cause: error });
  }
}

async function runInstallerScript(
  shell: CodexInstallerShell,
  script: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal,
  onLine: (line: string) => void,
  options: { tempRoot: string; bootstrap: readonly string[] },
): Promise<void> {
  signal.throwIfAborted();
  let scriptDir: string | null = null;
  let scriptFile: string | null = null;
  if (shell.kind !== 'posix') {
    fs.mkdirSync(options.tempRoot, { recursive: true, mode: 0o700 });
    scriptDir = fs.mkdtempSync(path.join(options.tempRoot, '.installer-script.'));
    // Keep the downloaded official installer untouched in its own `.ps1` file
    // so leading comments, `#Requires`, `[CmdletBinding(...)]`, or `param(...)`
    // declarations never collide with bootstrap statements. Prepend a UTF-8 BOM
    // on both files so Windows PowerShell 5.1 never falls back to a legacy
    // system code page (e.g. GBK on Chinese Windows).
    const upstreamFile = path.join(scriptDir, UPSTREAM_INSTALLER_SCRIPT_NAME);
    fs.writeFileSync(upstreamFile, ensureUtf8Bom(script), { mode: 0o600 });
    scriptFile = path.join(scriptDir, 'install.ps1');
    fs.writeFileSync(
      scriptFile,
      agentPowerShellBootstrapWrapper(UPSTREAM_INSTALLER_SCRIPT_NAME, options.bootstrap),
      { mode: 0o600 },
    );
  }
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(shell.command, scriptFile ? [...shell.args, scriptFile] : shell.args, {
        env,
        detached: shell.kind === 'posix',
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const completion = waitForExtractorTree(child);
      let output = '';
      let stdoutTail = '';
      let stderrTail = '';
      let buffered = '';
      let lastLine = '';
      const append = (chunk: string) => { output = (output + chunk).slice(-4000); };
      const abort = () => terminateInstallerTree(child);
      signal.addEventListener('abort', abort, { once: true });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => {
        append(chunk);
        stdoutTail = (stdoutTail + chunk).slice(-4000);
        buffered += chunk;
        const lines = buffered.split(/\r?\n/);
        buffered = (lines.pop() ?? '').slice(-4000);
        for (const line of lines) {
          const cleaned = agentSetupDiagnostic(line).trim();
          if (cleaned) lastLine = cleaned;
          onLine(agentSetupDiagnostic(line));
        }
      });
      child.stderr.on('data', (chunk: string) => {
        append(chunk);
        stderrTail = (stderrTail + chunk).slice(-4000);
      });
      void completion.then((code) => {
        signal.removeEventListener('abort', abort);
        const trailing = buffered.trim();
        if (trailing) {
          const cleaned = agentSetupDiagnostic(trailing).trim();
          if (cleaned) lastLine = cleaned;
          if (!signal.aborted) onLine(agentSetupDiagnostic(buffered));
        }
        const trimmedOutput = output.trim();
        const trimmedStdout = stdoutTail.trim();
        const trimmedStderr = stderrTail.trim();
        if (signal.aborted) {
          const summaryParts = [
            `shell=${shell.kind}`,
            ...(lastLine ? [`last_line=${lastLine}`] : []),
            ...(trimmedOutput ? [] : ['output=(none)']),
          ];
          const message = `Official agent installer aborted (${summaryParts.join(', ')})${trimmedOutput ? `:\n${trimmedOutput}` : '.'}`;
          reject(Object.assign(new Error(message), {
            code: 'INSTALLER_ABORTED',
            shellKind: shell.kind,
            ...(lastLine ? { lastLine } : {}),
            ...(code !== null ? { exitCode: code } : {}),
            ...(trimmedStdout ? { stdout: trimmedStdout } : {}),
            ...(trimmedStderr ? { stderr: trimmedStderr } : {}),
          }));
        } else if (code === 0) {
          resolve();
        } else {
          reject(Object.assign(
            new Error(`Official agent installer exited with code ${code ?? 'unknown'} (${shell.kind}).\n${trimmedOutput}`),
            {
              exitCode: code,
              shellKind: shell.kind,
              ...(trimmedStdout ? { stdout: trimmedStdout } : {}),
              stderr: trimmedStderr || trimmedOutput,
            },
          ));
        }
      }, (error) => {
        signal.removeEventListener('abort', abort);
        reject(error);
      });
      child.stdin.on('error', (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EPIPE') {
          append(error.message);
          stderrTail = (stderrTail + error.message).slice(-4000);
        }
      });
      if (scriptFile) child.stdin.end();
      else child.stdin.end(script);
    });
  } finally {
    if (scriptDir) {
      try {
        fs.rmSync(scriptDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // The downloaded public installer contains no credentials. A transient
        // Windows lock must not replace the installation result that matters.
      }
    }
  }
}

const UPSTREAM_INSTALLER_SCRIPT_NAME = 'upstream-install.ps1';

function ensureUtf8Bom(content: string): string {
  return content.startsWith('\uFEFF') ? content : `\uFEFF${content}`;
}

/** Generate a tiny PowerShell wrapper that applies StashBase's environment
 * bootstrap and then invokes the unmodified sibling installer script via
 * `& (Join-Path $PSScriptRoot '<name>')`. Using `$PSScriptRoot` plus a UTF-8
 * BOM avoids embedding non-ASCII profile paths or hitting Windows PowerShell
 * 5.1's legacy ANSI code-page fallback. */
export function agentPowerShellBootstrapWrapper(
  upstreamScriptName: string,
  bootstrapLines: readonly string[],
): string {
  if (!upstreamScriptName || /[\\/]/.test(upstreamScriptName) || upstreamScriptName === '.' || upstreamScriptName === '..') {
    throw new Error(`PowerShell bootstrap wrapper requires a sibling script filename, got: ${upstreamScriptName}`);
  }
  const escaped = upstreamScriptName.replace(/'/g, "''");
  return ensureUtf8Bom([
    ...bootstrapLines,
    `& (Join-Path $PSScriptRoot '${escaped}')`,
    '',
  ].join('\r\n'));
}
