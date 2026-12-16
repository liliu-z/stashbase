import { spawn } from 'node:child_process';
import { agentCliLaunch } from './agent-cli-launch.ts';
import { terminateExtractorTree, waitForExtractorTree } from './extractor-process.ts';

const DEFAULT_MAX_OUTPUT_CHARS = 4000;

/** Bounded, cancellable CLI probes must never block the shared HTTP server. */
export async function probeAgentCommand(
  command: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal; maxOutputChars?: number },
): Promise<{ status: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  options.signal?.throwIfAborted();
  const maxOutputChars = options.maxOutputChars ?? DEFAULT_MAX_OUTPUT_CHARS;
  const launch = agentCliLaunch(command, args);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      env: options.env,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const completion = waitForExtractorTree(child);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const abort = () => terminateExtractorTree(child);
    const timeout = setTimeout(() => {
      timedOut = true;
      abort();
    }, options.timeoutMs);
    const cleanup = () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener('abort', abort);
    };
    options.signal?.addEventListener('abort', abort, { once: true });
    child.stdout.on('data', (chunk) => { stdout = (stdout + chunk.toString()).slice(-maxOutputChars); });
    child.stderr.on('data', (chunk) => { stderr = (stderr + chunk.toString()).slice(-maxOutputChars); });
    void completion.then((status) => {
      cleanup();
      if (options.signal?.aborted) reject(new Error('Agent probe was cancelled.'));
      else if (timedOut) reject(Object.assign(new Error(`Agent probe timed out after ${options.timeoutMs}ms.`),
        { exit_code: status, signal: child.signalCode, stdout: stdout.slice(-DEFAULT_MAX_OUTPUT_CHARS), stderr: stderr.slice(-DEFAULT_MAX_OUTPUT_CHARS) }));
      else resolve({ status, signal: child.signalCode, stdout, stderr });
    }, (error) => { cleanup(); reject(error); });
  });
}
