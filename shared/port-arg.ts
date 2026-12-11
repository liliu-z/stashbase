/** Exit code emitted by the server when binding its configured loopback port
 * fails with `EADDRINUSE` (after any orphan reclaim) or `EACCES`. Must match
 * `SERVER_PORT_BIND_EXIT_CODE` in `electron/main-probe.cjs`. */
export const SERVER_PORT_BIND_EXIT_CODE = 48;

/** The `--port=N` / `--port N` command-line value shared by the server and
 * the stdio MCP host; `fallback` when absent or not a number. */
export function parsePortArg(argv: string[], fallback: number): number {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--port=')) return Number(a.slice(7)) || fallback;
    if (a === '--port') return Number(argv[i + 1]) || fallback;
  }
  return fallback;
}
