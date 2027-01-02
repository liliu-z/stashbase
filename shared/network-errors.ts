/**
 * Shared classification for transient Node / Undici / Chromium transport and
 * timeout errors across host error reporting, hosted OAuth recovery, and
 * Electron scheduled-task polling.
 */
const TRANSIENT_NETWORK_ERROR_CODES: ReadonlySet<string> = new Set([
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EPIPE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_SOCKET',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_ABORTED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_NETWORK_CHANGED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'NETWORK_ERROR',
]);

/** Additional transient HTTP/2, HTTP/3 (QUIC), and framing codes seen on upstream HTTPS requests. */
export const TRANSIENT_HTTP_PROTOCOL_ERROR_CODES: ReadonlySet<string> = new Set([
  ...TRANSIENT_NETWORK_ERROR_CODES,
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_EMPTY_RESPONSE',
  'ERR_HTTP2_PROTOCOL_ERROR',
  'ERR_HTTP2_STREAM_ERROR',
  'ERR_QUIC_PROTOCOL_ERROR',
  'ERR_CONTENT_LENGTH_MISMATCH',
  'ERR_INCOMPLETE_CHUNKED_ENCODING',
]);

export function hasTransientNetworkCause(
  error: unknown,
  options: {
    codes?: ReadonlySet<string>;
    includeFetchFailed?: boolean;
    includeTimeoutName?: boolean;
    maxDepth?: number;
  } = {},
): boolean {
  const codes = options.codes ?? TRANSIENT_NETWORK_ERROR_CODES;
  const includeTimeoutName = options.includeTimeoutName ?? true;
  const includeFetchFailed = options.includeFetchFailed ?? false;
  const maxDepth = options.maxDepth ?? 5;
  let current: unknown = error;
  for (let depth = 0; depth < maxDepth && current && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string' && codes.has(candidate.code)) return true;
    if (includeTimeoutName && candidate.name === 'TimeoutError') return true;
    if (
      includeFetchFailed
      && candidate.name === 'TypeError'
      && typeof candidate.message === 'string'
      && /fetch failed/i.test(candidate.message)
    ) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}
