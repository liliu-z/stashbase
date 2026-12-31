import crypto from 'node:crypto';
import http from 'node:http';
import {
  AUTH_PATHS, AUTH_REQUEST_LIMIT, AUTH_RESPONSE_LIMIT, AUTH_TIMEOUT_MS, OAUTH_EXCHANGE_TIMEOUT_MS,
  AUTH_BASE_URL, USAGE_RELAY_PATH, USAGE_REQUEST_LIMIT, authMethod, authNetworkError, usageBatchUrl,
  ALLOWANCE_RELAY_PATH, ALLOWANCE_API_URL, TEMPLATE_DOWNLOAD_RELAY_PATH, TEMPLATE_DOWNLOAD_API_URL,
} from '../../shared/hosted-auth-network.ts';
import destination from '../../shared/telemetry-destination.json' with { type: 'json' };

/** A bounded, process-private relay to Chromium's system-proxy-aware session.
 * It carries hosted Auth, credit reads and usage batches to fixed destinations.
 * No renderer IPC, arbitrary destination, redirects, cookies or session storage. */
export async function createAuthNetworkBridge(options: {
  fetch: typeof fetch;
  oauthFetch?: typeof fetch;
  usageUrl?: string | undefined;
  syncNative?: (input: unknown, signal: AbortSignal) => Promise<boolean>;
  onClockSkew?: (warning: { seconds: number; serverTime: string }) => void;
}) {
  const token = crypto.randomBytes(32).toString('hex');
  const usageUrl = 'usageUrl' in options ? options.usageUrl : usageBatchUrl(destination);
  const pending = new Set<AbortController>();
  let reportedClockSkew = false;
  function observeClock(date: string | null): void {
    const serverTime = Date.parse(date ?? '');
    if (!Number.isFinite(serverTime)) return;
    const seconds = Math.round((Date.now() - serverTime) / 1000);
    // A healthy sample rearms the warning. Hysteresis avoids repeated notices
    // around the threshold, and missing dates do not imply recovery.
    if (Math.abs(seconds) < 60) reportedClockSkew = false;
    if (reportedClockSkew || Math.abs(seconds) < 120) return;
    reportedClockSkew = true;
    try { options.onClockSkew?.({ seconds, serverTime: new Date(serverTime).toISOString() }); }
    catch { /* A warning must not interfere with authentication. */ }
  }
  const server = http.createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    const supplied = request.headers['x-stashbase-auth-network-token'];
    if (request.headers.origin || typeof supplied !== 'string' || !/^[0-9a-f]{64}$/.test(supplied)
      || !crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(token))) {
      response.writeHead(403).end();
      return;
    }
    const syncNative = request.url === '/sync-native';
    const usage = request.url === USAGE_RELAY_PATH;
    const allowance = request.url === ALLOWANCE_RELAY_PATH;
    const templateDownload = request.url === TEMPLATE_DOWNLOAD_RELAY_PATH;
    if (request.method !== 'POST' || (request.url !== '/' && !usage && !allowance && !templateDownload && !syncNative) || (usage && !usageUrl)) {
      response.writeHead(404).end(); return;
    }
    if (pending.size >= 8) { response.writeHead(503).end(); return; }
    const controller = new AbortController();
    pending.add(controller);
    const started = performance.now();
    const timedOut = () => controller.abort(new DOMException('Request timed out', 'TimeoutError'));
    let timeout = setTimeout(timedOut, AUTH_TIMEOUT_MS);
    let networkStage: 'relay' | 'upstream' | 'response' = 'relay';
    const disconnect = () => { if (!response.writableEnded) controller.abort(); };
    response.on('close', disconnect);
    const abort = () => { if (!response.writableEnded) response.destroy(); };
    // Also bound incomplete request bodies, before an upstream fetch exists.
    controller.signal.addEventListener('abort', abort, { once: true });
    try {
      const limit = usage ? USAGE_REQUEST_LIMIT : AUTH_REQUEST_LIMIT;
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > limit) { response.writeHead(413).end(); return; }
        chunks.push(Buffer.from(chunk));
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      let input;
      try { input = JSON.parse(raw); }
      catch { response.writeHead(400).end(); return; }
      if (syncNative) {
        const ok = await options.syncNative?.(input, controller.signal) === true;
        response.writeHead(200, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ status: 200, body: JSON.stringify({ok}) }));
        return;
      }
      let target: { url: string; init: RequestInit };
      let upstreamFetch = options.fetch;
      if (templateDownload) {
        if (!input || typeof input.templateId !== 'string' || !/^[a-z0-9][a-z0-9-]{0,199}$/.test(input.templateId)
          || typeof input.operationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.operationId)
          || Object.keys(input).some(key => key !== 'templateId' && key !== 'operationId')) {
          response.writeHead(400).end(); return;
        }
        target = { url: TEMPLATE_DOWNLOAD_API_URL, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw } };
      } else if (usage) {
        if (!input || typeof input !== 'object' || !Array.isArray(input.batch)) { response.writeHead(400).end(); return; }
        target = { url: usageUrl!, init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: raw } };
      } else if (allowance) {
        if (!input || typeof input.accessToken !== 'string' || !input.accessToken || input.accessToken.length > 16_384
          || typeof input.clientVersion !== 'string' || !/^[\w.+-]{1,64}$/.test(input.clientVersion)
          || Object.keys(input).some(key => key !== 'accessToken' && key !== 'clientVersion')) {
          response.writeHead(400).end(); return;
        }
        target = { url: ALLOWANCE_API_URL, init: { method: 'GET', headers: {
          authorization: `Bearer ${input.accessToken}`,
          'x-stashbase-client-version': input.clientVersion,
          'cache-control': 'no-store',
        } } };
      } else {
        if (!input || !AUTH_PATHS.has(input.path)
          || (input.body !== undefined && typeof input.body !== 'string')
          || (input.requestId !== undefined && (typeof input.requestId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(input.requestId)))
          || (input.accessToken !== undefined && (typeof input.accessToken !== 'string' || input.accessToken.length > 16_384))) {
          response.writeHead(400).end(); return;
        }
        if (input.path === '/electron/token') {
          upstreamFetch = options.oauthFetch ?? options.fetch;
          clearTimeout(timeout);
          timeout = setTimeout(timedOut, Math.max(1, OAUTH_EXCHANGE_TIMEOUT_MS - (performance.now() - started)));
        }
        target = { url: `${AUTH_BASE_URL}${input.path}`, init: {
          method: authMethod(input.path),
          headers: {
            'content-type': 'application/json',
            'cache-control': 'no-store',
            ...(input.requestId ? { 'x-request-id': input.requestId } : {}),
            ...(input.accessToken ? { authorization: `Bearer ${input.accessToken}` } : {}),
          },
          ...(authMethod(input.path) === 'POST' ? { body: input.body } : {}),
        } };
      }
      controller.signal.removeEventListener('abort', abort);
      networkStage = 'upstream';
      const upstream = await upstreamFetch(target.url, {
        ...target.init, credentials: 'omit', redirect: 'error', signal: controller.signal,
      });
      networkStage = 'response';
      const reader = upstream.body?.getReader();
      const parts: Uint8Array[] = [];
      let length = 0;
      try {
        while (reader) {
          const next = await reader.read();
          if (next.done) break;
          length += next.value.length;
          if (length > AUTH_RESPONSE_LIMIT) throw Object.assign(new Error('Response too large'), { code: 'AUTH_RESPONSE_TOO_LARGE' });
          parts.push(next.value);
        }
      } finally { await reader?.cancel().catch(() => {}); }
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({
        status: upstream.status, body: Buffer.concat(parts).toString('utf8'),
        contentType: upstream.headers.get('content-type')?.slice(0, 256),
        requestId: upstream.headers.get('x-request-id')?.slice(0, 256),
        date: upstream.headers.get('date')?.slice(0, 256),
      }));
      if (request.url === '/' && input.path !== '/attribution/claim') observeClock(upstream.headers.get('date'));
    } catch (error) {
      if (!response.destroyed) {
        const failure = authNetworkError(controller.signal.aborted ? controller.signal.reason : error);
        response.writeHead(502, { 'Content-Type': 'application/json' });
        response.end(JSON.stringify({ errorCode: failure.code, networkStage }));
      }
    } finally {
      clearTimeout(timeout);
      response.removeListener('close', disconnect);
      controller.signal.removeEventListener('abort', abort);
      pending.delete(controller);
    }
  });
  server.on('clientError', (_error, socket) => socket.destroy());
  server.requestTimeout = AUTH_TIMEOUT_MS;
  server.headersTimeout = AUTH_TIMEOUT_MS;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { server.removeListener('error', reject); resolve(); });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing authentication relay address');
  return {
    port: address.port, token, usageUrl,
    cancelPending() { for (const controller of pending) controller.abort(); },
    close() {
      for (const controller of pending) controller.abort();
      server.closeAllConnections();
      server.close();
    },
  };
}
