/** Exit code emitted by the server when binding its configured loopback port
 * fails with `EADDRINUSE` (after any orphan reclaim) or `EACCES`. Must match
 * `SERVER_PORT_BIND_EXIT_CODE` in `electron/main-probe.cjs`. */
export const SERVER_PORT_BIND_EXIT_CODE = 48;

/** The `--port=N` / `--port N` command-line value shared by the server and
 * the stdio MCP host; `fallback` when absent or outside the TCP port range. */
export function parsePortArg(argv: string[], fallback: number): number {
  const validPort = (value: string | undefined): number => {
    if (!value || !/^\d+$/u.test(value)) return fallback;
    const port = Number(value);
    return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : fallback;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--port=')) return validPort(a.slice(7));
    if (a === '--port') return validPort(argv[i + 1]);
  }
  return fallback;
}
