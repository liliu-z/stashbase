import type express from 'express';

const ALLOWED_METHODS = 'DELETE, GET, HEAD, OPTIONS, PATCH, POST, PUT';
const ALLOWED_HEADERS = 'content-type, x-stashbase-request-id, x-stashbase-agent-turn-id';
const RESOURCE_EXPOSED_HEADERS = 'x-stashbase-file-version, x-stashbase-file-encoding, x-request-id';
const RENDERER_EXPOSED_HEADERS = RESOURCE_EXPOSED_HEADERS + ', x-stashbase-operation-id, x-stashbase-diagnostic-id';

const LOOPBACK_HOST_PATTERN = /^(\[::1\]|127\.0\.0\.1|localhost)(?::(\d{1,5}))?$/iu;

/** Validate the HTTP `Host` header against local loopback hosts to block DNS
 *  rebinding attacks even when same-origin requests omit the `Origin` header. */
export function isAllowedLoopbackHost(
  hostHeader: string | string[] | undefined,
  allowedPort?: number,
): boolean {
  if (typeof hostHeader !== 'string') return false;
  const trimmed = hostHeader.trim();
  const match = LOOPBACK_HOST_PATTERN.exec(trimmed);
  if (!match) return false;
  const portText = match[2];
  if (portText !== undefined) {
    const port = Number(portText);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) return false;
    return allowedPort === undefined || port === allowedPort;
  }
  return allowedPort === undefined || allowedPort === 80;
}

export function createRendererOriginPolicy(
  allowedOrigins: ReadonlySet<string>,
  options: { allowedPort?: number } = {},
): express.RequestHandler {
  return (req, res, next) => {
    if (!isAllowedLoopbackHost(req.headers.host, options.allowedPort)) {
      res.status(403).json({ error: 'invalid host header', code: 'BAD_HOST' });
      return;
    }
    const origin = req.headers.origin;
    if (!origin) return next();
    // Sandboxed HTML has an opaque origin. Fonts and modules use CORS even
    // though ordinary images do not. Only reads of independently scoped
    // resources cross this boundary; an opaque frame gains no API authority.
    const documentResource = origin === 'null'
      && (req.method === 'GET' || req.method === 'HEAD')
      && /^\/(?:asset|pdfjs-assets|api\/publish\/mock\/[^/]+\/__raw)\//u.test(req.path);
    if (!allowedOrigins.has(origin) && !documentResource) {
      res.status(403).json({ error: 'cross-origin request rejected', code: 'BAD_ORIGIN' });
      return;
    }

    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Methods', documentResource ? 'GET, HEAD' : ALLOWED_METHODS);
    res.setHeader('Access-Control-Allow-Headers', ALLOWED_HEADERS);
    res.setHeader('Access-Control-Expose-Headers', documentResource ? RESOURCE_EXPOSED_HEADERS : RENDERER_EXPOSED_HEADERS);
    res.setHeader('Vary', 'Origin');
    if (req.method === 'OPTIONS') {
      res.status(204).end();
      return;
    }
    next();
  };
}
